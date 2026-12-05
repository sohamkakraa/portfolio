import { NextResponse } from "next/server";
import { addRequest, addVote, getRoom, hostUpdate, once, publicView, type HostUpdate } from "@/lib/dj/room";
import { appAccessToken, searchTracks, spotifyConfigured } from "@/lib/dj/spotify";

type Ctx = { params: Promise<{ code: string }> };

const CODE = /^[A-Za-z0-9]{5}$/;
const fail = (message: string, status: number) => NextResponse.json({ error: message }, { status });

async function guestId(request: Request): Promise<string> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const data = new TextEncoder().encode(ip + (process.env.ANALYTICS_SALT ?? "dj"));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function GET(_request: Request, ctx: Ctx) {
  const { code } = await ctx.params;
  if (!CODE.test(code)) return fail("No such party.", 404);
  const room = await getRoom(code);
  if (!room) return fail("This party has ended or the code is wrong.", 404);
  return NextResponse.json({ room: publicView(room), search: spotifyConfigured() });
}

/** Guests: search, request a song, react to the current one. */
export async function POST(request: Request, ctx: Ctx) {
  const { code } = await ctx.params;
  if (!CODE.test(code)) return fail("No such party.", 404);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return fail("Bad request.", 400);
  const who = await guestId(request);

  if (body.kind === "search") {
    if (!spotifyConfigured()) return NextResponse.json({ tracks: [] });
    const q = typeof body.q === "string" ? body.q.trim().slice(0, 100) : "";
    if (q.length < 2) return NextResponse.json({ tracks: [] });
    if (!(await getRoom(code))) return fail("This party has ended.", 404);
    if (!(await once(`search:${who}`, 1))) return fail("Slow down a little.", 429);
    try {
      return NextResponse.json({ tracks: await searchTracks(await appAccessToken(), q) });
    } catch {
      return NextResponse.json({ tracks: [] });
    }
  }

  if (body.kind === "request") {
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
    if (!title) return fail("Which song?", 400);
    if (!(await once(`req:${code}:${who}`, 20))) return fail("One request every 20 seconds. The DJ is on it.", 429);
    const uri = typeof body.spotifyUri === "string" && /^spotify:track:[A-Za-z0-9]+$/.test(body.spotifyUri) ? body.spotifyUri : undefined;
    const art = typeof body.art === "string" && /^https:\/\/i\.scdn\.co\//.test(body.art) ? body.art : undefined;
    const made = await addRequest(code, {
      title,
      artist: typeof body.artist === "string" ? body.artist.trim().slice(0, 120) : "",
      by: typeof body.by === "string" ? body.by.trim().slice(0, 30) : "",
      spotifyUri: uri,
      art,
    });
    if (made === null) return fail("This party has ended.", 404);
    if (made === "full") return fail("The request list is full for tonight.", 429);
    return NextResponse.json({ request: made });
  }

  if (body.kind === "vote") {
    const vote = body.vote === "fire" || body.vote === "skip" ? body.vote : null;
    const track = typeof body.track === "string" ? body.track.slice(0, 120) : "";
    if (!vote) return fail("Bad request.", 400);
    if (!(await once(`vote:${code}:${who}:${track}`, 600))) return fail("You already reacted to this one.", 429);
    const room = await addVote(code, vote);
    if (!room) return fail("This party has ended.", 404);
    return NextResponse.json({ room });
  }
  return fail("Bad request.", 400);
}

/** Host: publish what is playing and answer requests. The host key is the credential. */
export async function PATCH(request: Request, ctx: Ctx) {
  const { code } = await ctx.params;
  const body = (await request.json().catch(() => null)) as (HostUpdate & { hostKey?: string }) | null;
  if (!body?.hostKey || !CODE.test(code)) return fail("Bad request.", 400);
  const room = await hostUpdate(code, body.hostKey, body);
  if (!room) return fail("No such party.", 404);
  return NextResponse.json({ room });
}
