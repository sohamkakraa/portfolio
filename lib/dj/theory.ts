/**
 * The parts of DJ craft that are arithmetic: keys, tempo ratios and how well two tracks sit on
 * top of each other. Everything here is deterministic so the planner can be tested without audio
 * and without a model.
 */

const CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"];
const CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function toCamelot(key: number, mode: "major" | "minor"): string {
  const k = ((key % 12) + 12) % 12;
  return mode === "major" ? CAMELOT_MAJOR[k] : CAMELOT_MINOR[k];
}

export function keyName(key: number, mode: "major" | "minor"): string {
  return `${NOTE_NAMES[((key % 12) + 12) % 12]}${mode === "minor" ? "m" : ""}`;
}

function parseCamelot(c: string): { n: number; letter: "A" | "B" } | null {
  const m = /^(\d{1,2})([AB])$/.exec(c);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 12) return null;
  return { n, letter: m[2] as "A" | "B" };
}

/**
 * How well two keys blend when both are heard at once, 0..1.
 *
 * Same key and the three neighbours on the wheel are the safe moves. A two-step clockwise move
 * and a semitone lift (seven steps) are the classic "energy boost" moves: they work as a quick
 * change but not as a long overlap, so they score in the middle.
 */
export function keyCompat(a: string, b: string): number {
  const x = parseCamelot(a);
  const y = parseCamelot(b);
  if (!x || !y) return 0.5;
  const d = (((y.n - x.n) % 12) + 12) % 12;
  const same = x.letter === y.letter;
  if (d === 0) return same ? 1 : 0.9;
  if (same && (d === 1 || d === 11)) return 0.9;
  if (!same && ((x.letter === "A" && d === 1) || (x.letter === "B" && d === 11))) return 0.7;
  if (same && d === 2) return 0.6;
  if (same && d === 7) return 0.55;
  if (same && d === 10) return 0.4;
  return 0.15;
}

/**
 * The rate that makes `from` play at `to` bpm, allowing half and double time.
 * 85 into 170 is a rate of 1, not 2.
 */
export function tempoRate(fromBpm: number, toBpm: number): number {
  let r = toBpm / fromBpm;
  while (r > 1.42) r /= 2;
  while (r < 0.71) r *= 2;
  return r;
}

/** Tempo gap as a fraction after folding octaves. 0.03 means three percent apart. */
export function tempoGap(aBpm: number, bBpm: number): number {
  return Math.abs(tempoRate(bBpm, aBpm) - 1);
}

/** How comfortable a beatmatch is, 0..1, from the tempo gap alone. */
export function tempoCompat(aBpm: number, bBpm: number): number {
  const g = tempoGap(aBpm, bBpm);
  if (g <= 0.02) return 1;
  if (g <= 0.04) return 0.85;
  if (g <= 0.06) return 0.65;
  if (g <= 0.08) return 0.4;
  return 0.1;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
