/**
 * Spotify, used only for what its developer policy allows: signing in, reading the host's
 * playlists, searching the catalogue and writing a playlist back. Its audio is never mixed or
 * analysed here; the policy forbids both, and the player does not expose samples anyway.
 *
 * Shapes follow the February 2026 Web API: playlist contents are `items`, and playlist writes go
 * to /playlists/{id}/items. Older field names are still read so a rollback does not break imports.
 */

const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";

export const SPOTIFY_SCOPES = "playlist-read-private playlist-modify-private";
export const REFRESH_COOKIE = "dj_sp_refresh";
export const STATE_COOKIE = "dj_sp_state";

export function spotifyConfigured(): boolean {
  return Boolean(process.env.SPOTIFY_CLIENT_ID?.trim() && process.env.SPOTIFY_CLIENT_SECRET?.trim());
}

function basicAuth(): string {
  return "Basic " + Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString("base64");
}

export function redirectUri(origin: string): string {
  return `${origin}/api/dj/spotify/callback`;
}

export function authorizeUrl(origin: string, state: string): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: process.env.SPOTIFY_CLIENT_ID ?? "",
    scope: SPOTIFY_SCOPES,
    redirect_uri: redirectUri(origin),
    state,
  });
  return `${ACCOUNTS}/authorize?${q}`;
}

async function token(params: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { Authorization: basicAuth(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Spotify token request failed (${res.status})`);
  return res.json();
}

export function exchangeCode(code: string, origin: string) {
  return token({ grant_type: "authorization_code", code, redirect_uri: redirectUri(origin) });
}

export function refreshAccess(refreshToken: string) {
  return token({ grant_type: "refresh_token", refresh_token: refreshToken });
}

let appToken: { value: string; expires: number } | null = null;
/** A token for the app itself, enough for catalogue search on behalf of guests. */
export async function appAccessToken(): Promise<string> {
  if (appToken && appToken.expires > Date.now() + 30_000) return appToken.value;
  const t = await token({ grant_type: "client_credentials" });
  appToken = { value: t.access_token, expires: Date.now() + t.expires_in * 1000 };
  return appToken.value;
}

async function api<T>(access: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Spotify ${path.split("?")[0]} failed (${res.status})`);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface SpotifyTrack {
  uri: string;
  title: string;
  artist: string;
  art?: string;
}

interface RawTrack {
  uri?: string;
  name?: string;
  artists?: { name: string }[];
  album?: { images?: { url: string; width?: number }[] };
}

function toTrack(t: RawTrack | null | undefined): SpotifyTrack | null {
  if (!t?.uri || !t.name || !t.uri.startsWith("spotify:track:")) return null;
  const images = t.album?.images ?? [];
  return {
    uri: t.uri,
    title: t.name,
    artist: (t.artists ?? []).map((a) => a.name).join(", "),
    art: (images[images.length - 1] ?? images[0])?.url,
  };
}

export async function searchTracks(access: string, q: string): Promise<SpotifyTrack[]> {
  // The search limit is capped at 10 since February 2026.
  const data = await api<{ tracks?: { items?: RawTrack[] } }>(access, `/search?${new URLSearchParams({ q, type: "track", limit: "10" })}`);
  return (data.tracks?.items ?? []).map(toTrack).filter((t): t is SpotifyTrack => t !== null);
}

export interface SpotifyPlaylist {
  id: string;
  name: string;
  count: number;
  art?: string;
}

export async function myPlaylists(access: string): Promise<SpotifyPlaylist[]> {
  interface Raw {
    id: string;
    name: string;
    images?: { url: string }[] | null;
    items?: { total?: number };
    tracks?: { total?: number };
  }
  const data = await api<{ items?: Raw[] }>(access, "/me/playlists?limit=50");
  return (data.items ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    count: p.items?.total ?? p.tracks?.total ?? 0,
    art: p.images?.[0]?.url,
  }));
}

export async function playlistTracks(access: string, id: string): Promise<SpotifyTrack[]> {
  interface Page {
    items?: { item?: RawTrack; track?: RawTrack }[];
    next?: string | null;
  }
  const out: SpotifyTrack[] = [];
  let url: string | null = `/playlists/${encodeURIComponent(id)}/items?limit=50`;
  for (let page = 0; url && page < 6; page++) {
    const data: Page = await api<Page>(access, url);
    for (const row of data.items ?? []) {
      const t = toTrack(row.item ?? row.track);
      if (t) out.push(t);
    }
    url = data.next ?? null;
  }
  return out;
}

export async function createPlaylist(access: string, name: string, description: string, uris: string[]): Promise<{ url: string }> {
  const made = await api<{ id: string; external_urls?: { spotify?: string } }>(access, "/me/playlists", {
    method: "POST",
    body: JSON.stringify({ name: name.slice(0, 100), description: description.slice(0, 300), public: false }),
  });
  for (let i = 0; i < uris.length; i += 100) {
    await api(access, `/playlists/${made.id}/items`, { method: "POST", body: JSON.stringify({ uris: uris.slice(i, i + 100) }) });
  }
  return { url: made.external_urls?.spotify ?? `https://open.spotify.com/playlist/${made.id}` };
}
