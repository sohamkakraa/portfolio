/**
 * Browser-side crate handling: turning dropped files into tracks, analysing them in a worker and
 * remembering the result so a reload does not analyse the same file twice.
 *
 * Decoded audio is large (about 100 MB for a five minute song), so it is never kept: a file is
 * decoded once for analysis and again when it is loaded onto a deck.
 */

import type { TrackAnalysis } from "./types";

const CACHE_VERSION = 3;

export function parseFileName(name: string): { title: string; artist: string } {
  let base = name.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/_/g, " ");
  // Leading track numbers and trailing site tags are noise.
  base = base.replace(/^\s*\d{1,3}[\s.\-)]+(?=\S)/, "").replace(/\s*[\[(](official|lyrics?|audio|video|hd|hq|full song|320\s?kbps)[^\])]*[\])]/gi, "");
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
  return { artist: "", title: base.trim() };
}

/** Lowercase letters and digits only, with bracketed extras removed, for matching names loosely. */
export function normaliseName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\[(][^\])]*[\])]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/, " ")
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Whether a file-derived name and a requested or imported name are the same song. */
export function sameSong(a: { title: string; artist: string }, b: { title: string; artist: string }): boolean {
  const ta = normaliseName(a.title);
  const tb = normaliseName(b.title);
  if (!ta || !tb) return false;
  const titles = ta === tb || (ta.length > 5 && tb.length > 5 && (ta.includes(tb) || tb.includes(ta)));
  if (!titles) return false;
  const aa = normaliseName(a.artist);
  const ab = normaliseName(b.artist);
  if (!aa || !ab) return true;
  const firstA = aa.split(" ")[0];
  const firstB = ab.split(" ")[0];
  return aa.includes(firstB) || ab.includes(firstA);
}

export async function decodeFile(ctx: BaseAudioContext, file: File): Promise<Float32Array[]> {
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const out: Float32Array[] = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) out.push(buf.getChannelData(c));
  return out;
}

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, { resolve: (a: TrackAnalysis) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("./analysis.worker.ts", import.meta.url));
    worker.onmessage = (e: MessageEvent<{ id: number; analysis?: TrackAnalysis; error?: string }>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if (e.data.analysis) w.resolve(e.data.analysis);
      else w.reject(new Error(e.data.error ?? "analysis failed"));
    };
  }
  return worker;
}

const cacheKey = (file: File) => `dj:analysis:v${CACHE_VERSION}:${file.name}:${file.size}`;

/** A context used only for decoding, so analysis never waits on the playback engine. */
let decodeCtx: OfflineAudioContext | null = null;

export async function analyseFile(file: File): Promise<TrackAnalysis> {
  const ctx = (decodeCtx ??= new OfflineAudioContext(2, 1, 44100));
  try {
    const hit = localStorage.getItem(cacheKey(file));
    if (hit) return JSON.parse(hit) as TrackAnalysis;
  } catch {
    /* storage unavailable: analyse every time */
  }
  const decoded = await decodeFile(ctx, file);
  // Copies, so the buffers can be handed to the worker without detaching the decoder's own.
  const channels = decoded.map((c) => new Float32Array(c));
  const id = ++seq;
  const analysis = await new Promise<TrackAnalysis>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    getWorker().postMessage({ id, channels, sampleRate: ctx.sampleRate }, channels.map((c) => c.buffer));
  });
  try {
    localStorage.setItem(cacheKey(file), JSON.stringify(analysis));
  } catch {
    /* quota: fine */
  }
  return analysis;
}
