import { NextResponse } from "next/server";
import { isHost } from "@/lib/dj/host";
import {
  REFRESH_COOKIE,
  STATE_COOKIE,
  authorizeUrl,
  createPlaylist,
  exchangeCode,
  myPlaylists,
  playlistTracks,
  refreshAccess,
  searchTracks,
  spotifyConfigured,
} from "@/lib/dj/spotify";

type Ctx = { params: Promise<{ action: string }> };

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

const cookieBase = { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/" };

const accessCache = new Map<string, { value: string; expires: number }>();
async function accessFor(request: Request): Promise<string | null> {
  const refresh = readCookie(request, REFRESH_COOKIE);
  if (!refresh) return null;
  const hit = accessCache.get(refresh);
  if (hit && hit.expires > Date.now() + 30_000) return hit.value;
  const t = await refreshAccess(refresh);
  accessCache.set(refresh, { value: t.access_token, expires: Date.now() + t.expires_in * 1000 });
  return t.access_token;
}

const fail = (message: string, status: number) => NextResponse.json({ error: message }, { status });

export async function GET(request: Request, ctx: Ctx) {
  const { action } = await ctx.params;
  const url = new URL(request.url);

  if (action === "status") {
    return NextResponse.json({ configured: spotifyConfigured(), connected: Boolean(readCookie(request, REFRESH_COOKIE)) });
  }
  if (!(await isHost(request))) return fail("Sign in as the host first.", 401);
  if (!spotifyConfigured()) return fail("Spotify is not configured on this server.", 503);

  try {
    if (action === "login") {
      const state = crypto.randomUUID();
      const res = NextResponse.redirect(authorizeUrl(url.origin, state));
      res.cookies.set(STATE_COOKIE, state, { ...cookieBase, maxAge: 600 });
      return res;
    }
    if (action === "callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state || state !== readCookie(request, STATE_COOKIE)) {
        return NextResponse.redirect(`${url.origin}/dj?spotify=failed`);
      }
      const t = await exchangeCode(code, url.origin);
      const res = NextResponse.redirect(`${url.origin}/dj?spotify=connected`);
      if (t.refresh_token) res.cookies.set(REFRESH_COOKIE, t.refresh_token, { ...cookieBase, maxAge: 60 * 60 * 24 * 30 });
      res.cookies.delete(STATE_COOKIE);
      return res;
    }
    const access = await accessFor(request);
    if (!access) return fail("Connect Spotify first.", 401);
    if (action === "playlists") return NextResponse.json({ playlists: await myPlaylists(access) });
    if (action === "playlist") {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return fail("Bad playlist id.", 400);
      return NextResponse.json({ tracks: await playlistTracks(access, id) });
    }
    if (action === "search") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
      if (q.length < 2) return NextResponse.json({ tracks: [] });
      return NextResponse.json({ tracks: await searchTracks(access, q) });
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Spotify request failed.", 502);
  }
  return fail("Unknown action.", 404);
}

export async function POST(request: Request, ctx: Ctx) {
  const { action } = await ctx.params;
  if (!(await isHost(request))) return fail("Sign in as the host first.", 401);
  if (action === "logout") {
    const res = NextResponse.json({ ok: true });
    res.cookies.delete(REFRESH_COOKIE);
    return res;
  }
  if (action !== "export") return fail("Unknown action.", 404);
  if (!spotifyConfigured()) return fail("Spotify is not configured on this server.", 503);
  try {
    const access = await accessFor(request);
    if (!access) return fail("Connect Spotify first.", 401);
    const body = (await request.json()) as { name?: string; description?: string; uris?: string[] };
    const uris = (body.uris ?? []).filter((u) => typeof u === "string" && /^spotify:track:[A-Za-z0-9]+$/.test(u)).slice(0, 500);
    if (!uris.length) return fail("No Spotify tracks in this set to export.", 400);
    const made = await createPlaylist(access, body.name || "AI DJ set", body.description || "Ordered by the AI DJ.", uris);
    return NextResponse.json(made);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Spotify request failed.", 502);
  }
}
