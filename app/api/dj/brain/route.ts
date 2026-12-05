import { NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { brainConfigured, judgeRequest, planSet, suggestTracks, type TrackFacts } from "@/lib/dj/brain";
import { isHost } from "@/lib/dj/host";
import type { CrowdSignal, PartyBrief } from "@/lib/dj/types";

export const maxDuration = 120;

const PHASES = ["warmup", "build", "peak", "cooldown"];

function cleanBrief(b: unknown): PartyBrief {
  const o = (b ?? {}) as Record<string, unknown>;
  return {
    description: typeof o.description === "string" ? o.description.slice(0, 600) : "",
    phase: (PHASES.includes(o.phase as string) ? o.phase : "build") as PartyBrief["phase"],
  };
}
function cleanCrowd(c: unknown): CrowdSignal {
  const o = (c ?? {}) as Record<string, unknown>;
  return {
    fire: Number(o.fire) || 0,
    skip: Number(o.skip) || 0,
    recentRequests: Array.isArray(o.recentRequests) ? o.recentRequests.filter((x) => typeof x === "string").slice(0, 12).map((x) => x.slice(0, 120)) : [],
  };
}
function cleanTracks(t: unknown): TrackFacts[] {
  if (!Array.isArray(t)) return [];
  return t.filter((x) => x && typeof x.id === "string" && typeof x.title === "string").slice(0, 80) as TrackFacts[];
}
const strings = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, max).map((x) => x.slice(0, 160)) : []);

export async function GET(request: Request) {
  return NextResponse.json({ configured: brainConfigured(), host: await isHost(request) });
}

export async function POST(request: Request) {
  if (!(await isHost(request))) return NextResponse.json({ error: "Sign in as the host first." }, { status: 401 });
  if (!brainConfigured()) return NextResponse.json({ error: "No model key is configured on this server." }, { status: 503 });
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  const brief = cleanBrief(body.brief);
  const crowd = cleanCrowd(body.crowd);
  try {
    if (body.action === "plan") {
      const plan = await planSet({
        brief,
        crowd,
        nowPlaying: typeof body.nowPlaying === "string" ? body.nowPlaying.slice(0, 200) : null,
        played: strings(body.played, 60),
        tracks: cleanTracks(body.tracks),
      });
      return NextResponse.json(plan);
    }
    if (body.action === "request") {
      const r = (body.request ?? {}) as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.title !== "string") return NextResponse.json({ error: "Bad request." }, { status: 400 });
      const verdict = await judgeRequest({
        brief,
        crowd,
        request: {
          id: r.id.slice(0, 40),
          title: r.title.slice(0, 160),
          artist: typeof r.artist === "string" ? r.artist.slice(0, 160) : "",
          by: typeof r.by === "string" ? r.by.slice(0, 40) : "",
          hasAudio: Boolean(r.hasAudio),
        },
        nowPlaying: typeof body.nowPlaying === "string" ? body.nowPlaying.slice(0, 200) : null,
        upNext: cleanTracks(body.upNext).slice(0, 12),
        played: strings(body.played, 60),
      });
      return NextResponse.json(verdict);
    }
    if (body.action === "suggest") {
      const suggestions = await suggestTracks({ brief, tracks: cleanTracks(body.tracks), today: new Date().toISOString().slice(0, 10) });
      return NextResponse.json({ suggestions });
    }
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return NextResponse.json({ error: "The model is rate limited. Try again in a moment." }, { status: 429 });
    if (e instanceof Anthropic.AuthenticationError) return NextResponse.json({ error: "The model key on this server was rejected." }, { status: 503 });
    if (e instanceof Anthropic.APIError) return NextResponse.json({ error: `Model error (${e.status ?? "network"}).` }, { status: 502 });
    return NextResponse.json({ error: e instanceof Error ? e.message : "The DJ brain failed." }, { status: 502 });
  }
}
