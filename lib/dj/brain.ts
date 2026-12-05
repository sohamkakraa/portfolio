import Anthropic from "@anthropic-ai/sdk";
import { DJ_PLAYBOOK, TRENDS_NOTE } from "./playbook";
import { TRANSITION_TYPES } from "./types";
import type { CrowdSignal, PartyBrief, TrackMeta, TransitionType } from "./types";

/**
 * The model side of the DJ. Every function returns suggestions only; the planner in the browser
 * checks each one against the audio before anything is scheduled.
 */

const MODEL = process.env.DJ_MODEL?.trim() || "claude-opus-5-5";

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) client = new Anthropic();
  return client;
}

export function brainConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim());
}

export type TrackFacts = Record<string, unknown> & { id: string; title: string; artist: string };

const META_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "genre", "era", "vibe", "familiarity", "role", "note"],
  properties: {
    id: { type: "string" },
    genre: { type: "string", description: "Short label, e.g. Bollywood dance, Punjabi, Indian indie, house, EDM, pop, alt." },
    era: { type: "string", description: "Decade or year." },
    vibe: { type: "array", items: { type: "string" }, description: "Two to four lowercase tags." },
    familiarity: { type: "number", description: "0 to 1: how likely this crowd knows it." },
    role: { type: "string", enum: ["warmup", "builder", "anthem", "singalong", "filler", "closer"] },
    note: { type: "string", description: "One line a DJ would jot on the sleeve." },
  },
} as const;

const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["order", "shortPlay", "transitions", "commentary", "meta"],
  properties: {
    order: { type: "array", items: { type: "string" }, description: "Track ids in play order. Every mixable id exactly once." },
    shortPlay: { type: "array", items: { type: "string" }, description: "Ids to play short, as fillers." },
    transitions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to", "type"],
        properties: { from: { type: "string" }, to: { type: "string" }, type: { type: "string", enum: TRANSITION_TYPES } },
      },
    },
    commentary: { type: "string", description: "Two or three sentences to the host on the shape of the set and why." },
    meta: { type: "array", items: META_SCHEMA, description: "One entry for each track that arrived without genre and role." },
  },
} as const;

const REQUEST_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "reply", "meta"],
  properties: {
    decision: { type: "string", enum: ["accepted", "later", "declined"] },
    reply: { type: "string", description: "One short friendly line to the guest." },
    meta: META_SCHEMA,
  },
} as const;

async function ask<T>(schema: object, user: string, effort: "low" | "medium" | "high", extraSystem = ""): Promise<T> {
  const body = {
    model: MODEL,
    max_tokens: 16000,
    system: [{ type: "text", text: DJ_PLAYBOOK + extraSystem, cache_control: { type: "ephemeral" } }],
    output_config: { effort, format: { type: "json_schema", schema } },
    // If a safety classifier declines, let the API retry on its default fallback model.
    fallbacks: "default",
    messages: [{ role: "user", content: user }],
  };
  let res: Anthropic.Message;
  try {
    res = await anthropic().messages.create(body as unknown as Anthropic.MessageCreateParamsNonStreaming, {
      headers: { "anthropic-beta": "server-side-fallback-2026-07-01" },
    });
  } catch (e) {
    // A platform that does not know the fallback field rejects the request outright; the plan
    // matters more than the safety net, so send it again without.
    if (!(e instanceof Anthropic.BadRequestError)) throw e;
    const { fallbacks: _unused, ...plain } = body;
    void _unused;
    res = await anthropic().messages.create(plain as unknown as Anthropic.MessageCreateParamsNonStreaming);
  }
  if (res.stop_reason === "refusal") throw new Error("The model declined this request.");
  if (res.stop_reason === "max_tokens") throw new Error("The model ran out of room before finishing.");
  const text = res.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") throw new Error("The model returned no text.");
  return JSON.parse(text.text) as T;
}

export interface BrainPlan {
  order: string[];
  shortPlay: string[];
  transitions: { from: string; to: string; type: TransitionType }[];
  commentary: string;
  meta: (TrackMeta & { id: string })[];
}

export interface PlanInput {
  brief: PartyBrief;
  crowd: CrowdSignal;
  nowPlaying: string | null;
  played: string[];
  tracks: TrackFacts[];
}

export function planSet(input: PlanInput): Promise<BrainPlan> {
  const user = [
    `The night: ${input.brief.description || "No description given. Assume a mixed house party."}`,
    `Where the night is: ${input.brief.phase}.`,
    `Room signals for the current song: ${input.crowd.fire} fire, ${input.crowd.skip} skip. Recent requests: ${input.crowd.recentRequests.join("; ") || "none"}.`,
    input.nowPlaying ? `Playing now (must stay first in the order): ${input.nowPlaying}.` : "Nothing is playing yet. Choose the opener.",
    `Already played tonight: ${input.played.join("; ") || "nothing yet"}.`,
    "",
    "The crate, as JSON. Only tracks with hasAudio true can be ordered; leave the others out of the order.",
    JSON.stringify(input.tracks),
    "",
    "Plan the rest of the set from here: the order, which songs to play short, and a transition for each consecutive pair. For any track without a genre and role, add a meta entry.",
  ].join("\n");
  return ask<BrainPlan>(PLAN_SCHEMA, user, "medium");
}

export interface RequestVerdict {
  decision: "accepted" | "later" | "declined";
  reply: string;
  meta: TrackMeta & { id: string };
}

export function judgeRequest(input: {
  brief: PartyBrief;
  crowd: CrowdSignal;
  request: { id: string; title: string; artist: string; by: string; hasAudio: boolean };
  nowPlaying: string | null;
  upNext: TrackFacts[];
  played: string[];
}): Promise<RequestVerdict> {
  const user = [
    `The night: ${input.brief.description || "A mixed house party."} Phase: ${input.brief.phase}.`,
    `Playing now: ${input.nowPlaying ?? "nothing yet"}. Already played: ${input.played.join("; ") || "nothing"}.`,
    `Room signals: ${input.crowd.fire} fire, ${input.crowd.skip} skip.`,
    `Coming up: ${JSON.stringify(input.upNext)}`,
    "",
    `${input.request.by || "A guest"} requested "${input.request.title}" by ${input.request.artist || "unknown artist"} (id ${input.request.id}, hasAudio ${input.request.hasAudio}).`,
    "Decide, write the reply to the guest, and fill in meta for the song.",
  ].join("\n");
  return ask<RequestVerdict>(REQUEST_SCHEMA, user, "low");
}

export interface Suggestion {
  title: string;
  artist: string;
  why: string;
}

/** Songs worth adding, with a web search so "what is working right now" is not from memory. */
export async function suggestTracks(input: { brief: PartyBrief; tracks: TrackFacts[]; today: string }): Promise<Suggestion[]> {
  const user = [
    `Today is ${input.today}. The night: ${input.brief.description || "A mixed house party."} Phase: ${input.brief.phase}.`,
    `The crate so far: ${JSON.stringify(input.tracks.map((t) => ({ title: t.title, artist: t.artist, genre: t.genre, bpm: t.bpm, key: t.key })))}`,
    "",
    "Suggest eight songs to add that this crate is missing: bridges between its pockets, current songs this crowd will know, and one or two that mix well with tracks already here (say which). Search for what is current before answering.",
    'Finish with a JSON array and nothing after it, in this shape: [{"title":"...","artist":"...","why":"one short line"}]',
  ].join("\n");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: DJ_PLAYBOOK + "\n\n" + TRENDS_NOTE,
    output_config: { effort: "medium" },
    tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 4 }],
    messages: [{ role: "user", content: user }],
  });
  if (res.stop_reason === "refusal") throw new Error("The model declined this request.");
  const text = res.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const start = text.lastIndexOf("[{");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as Suggestion[];
    return parsed.filter((s) => s && typeof s.title === "string" && typeof s.artist === "string").slice(0, 10);
  } catch {
    return [];
  }
}
