import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

const baseHeaders = [
  { key: "X-DNS-Prefetch-Control", value: "on" },
  // SAMEORIGIN, not DENY, because the admin replay stages a live copy of the site in an iframe.
  // Clickjacking needs a third-party page to do the framing, which this still refuses.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // Two years, subdomains included, and preload-eligible. Without this a first visit over
  // plaintext http can be intercepted before the redirect to https ever happens.
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
];

/**
 * `extra` loosens the policy for one route only. The DJ at /dj needs two things the rest of the
 * site does not: WebAssembly for its time-stretcher, and album art from Spotify's image host.
 */
function csp(extra: { script?: string; img?: string; worker?: string } = {}) {
  return {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      // unsafe-eval is React Refresh in dev only, so production does not carry it. unsafe-inline
      // stays for now because App Router emits inline hydration scripts; removing it needs a
      // nonce threaded through middleware, which is a change worth making on its own.
      `script-src 'self' ${isDev ? "'unsafe-eval' " : ""}'unsafe-inline'${extra.script ?? ""}`,
      "style-src 'self' 'unsafe-inline'",
      // data: for SVG grain overlay; blob: for image previews; book covers proxied via /api/book-cover
      `img-src 'self' data: blob: https://*.public.blob.vercel-storage.com https://photography.sohamkakra.com${extra.img ?? ""}`,
      // Measurement is first-party now, so it needs nothing beyond the site's own origin.
      ...(extra.worker ? [`worker-src 'self'${extra.worker}`] : []),
      "connect-src 'self'",
      "font-src 'self'",
      "frame-ancestors 'self'",
      "form-action 'self'",
      "base-uri 'self'",
      // Falls back to default-src, but stating it means a future default-src loosening cannot
      // silently re-enable plugin content.
      "object-src 'none'",
    ].join("; "),
  };
}

const securityHeaders = [...baseHeaders, csp()];
// In dev the bundler starts the analysis worker from a blob URL; a production build serves it as a file.
const djHeaders = [...baseHeaders, csp({ script: " 'wasm-unsafe-eval'", img: " https://i.scdn.co", worker: isDev ? " blob:" : "" })];

const nextConfig: NextConfig = {
  async headers() {
    return [
      { source: "/(.*)", headers: securityHeaders },
      // Listed after the catch-all so its policy is the one that applies under /dj.
      { source: "/dj/:path*", headers: djHeaders },
      { source: "/dj", headers: djHeaders },
      {
        // The worker decides what every other request does, so it must never be served from a cache
        // itself: a stale copy would keep an old caching policy alive indefinitely.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
  images: {
    formats: ["image/avif", "image/webp"],
    // Admin uploads can return Vercel Blob URLs; next/image rejects unknown hosts with 400.
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.public.blob.vercel-storage.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "photography.sohamkakra.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "**.r2.cloudflarestorage.com",
        pathname: "/**",
      },
    ],
  },
  // Allow large image uploads in API routes
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
  // Exclude heavy static assets from serverless function bundles
  outputFileTracingExcludes: {
    "*": ["public/photography/**", "public/about/**", "public/books/**"],
  },
};

export default nextConfig;
