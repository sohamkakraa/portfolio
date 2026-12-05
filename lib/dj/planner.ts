/**
 * The deterministic half of the DJ: given analysed tracks, work out which transitions are
 * physically possible between any two of them, score them, and order a set.
 *
 * The language model proposes (order, technique, which songs to play short) because it knows the
 * songs and the room. This module verifies and repairs every proposal against the audio, so a
 * confident but wrong suggestion never reaches the speakers. It also plans a full set on its own
 * when no model is available.
 */

import type { PartyBrief, Section, SetPlan, Track, TrackAnalysis, Transition, TransitionType } from "./types";
import { clamp, keyCompat, tempoCompat, tempoGap, tempoRate } from "./theory";

/** Largest tempo change we beatmatch through. Beyond this the stretch is audible on vocals. */
const MAX_MATCH_GAP = 0.08;
/** Below this the grid is not trusted for a long overlap. */
const STEADY = 0.3;

const barOf = (a: TrackAnalysis) => 240 / a.bpm;

function sectionAt(a: TrackAnalysis, t: number): Section {
  if (t <= a.sections[0].start) return a.sections[0];
  return a.sections.find((s) => t >= s.start - 0.01 && t < s.end - 0.01) ?? a.sections[a.sections.length - 1];
}

function snapPhrase(a: TrackAnalysis, t: number): number {
  const phrase = barOf(a) * 8;
  return a.gridStart + Math.round((t - a.gridStart) / phrase) * phrase;
}

/** Bars of intro before the track's first full section. 0 when it starts hot. */
function introBars(a: TrackAnalysis): number {
  const first = sectionAt(a, a.cues.mixIn);
  if (first.kind !== "intro") return 0;
  return Math.round((first.end - a.cues.mixIn) / barOf(a));
}

/**
 * Where the outgoing track should start leaving.
 * A short play exits after the first big section, the way an open-format DJ plays one verse and
 * one chorus of a song and moves on.
 */
export function exitPoint(a: TrackAnalysis, short: boolean): number {
  if (!short) return a.cues.mixOut;
  const bar = barOf(a);
  const firstBig = a.sections.find((s) => s.kind === "drop") ?? a.sections.find((s) => s.kind !== "intro");
  let t = firstBig ? firstBig.end : a.cues.hook + 16 * bar;
  // A drop that runs to the outro is the whole song: cap the stay at 24 bars past its start.
  if (firstBig && firstBig.end - firstBig.start > 24 * bar) t = firstBig.start + 16 * bar;
  t = snapPhrase(a, t);
  const min = snapPhrase(a, a.cues.mixIn + 45);
  return clamp(t, min, a.cues.mixOut);
}

/**
 * The best phrase boundary to leave a track between two positions, for a short play or a
 * "mix now". A DJ leaves when a strong section has just finished, never as one is about to
 * hit and never halfway up a build. Ties go to the boundary nearest `ideal`.
 */
export function exitNear(a: TrackAnalysis, earliest: number, ideal: number, latest: number): number {
  const phrase = barOf(a) * 8;
  let best = snapPhrase(a, ideal);
  let bestScore = -Infinity;
  for (let t = snapPhrase(a, earliest); t <= latest + 0.01; t += phrase) {
    if (t < earliest - 0.01 || t > a.duration - phrase / 2) continue;
    const before = sectionAt(a, t - phrase / 2);
    const after = sectionAt(a, t + phrase / 2);
    let score = 0;
    if (before !== after) {
      const fall = before.energy - after.energy;
      score = fall >= -0.1 ? 0.4 + fall : -1 + fall;
      if (before.kind === "drop") score += 0.3;
      if (after.kind === "drop" || after.kind === "build") score -= 0.6;
    } else if (before.kind === "build") score = -0.8;
    else if (before.kind === "breakdown" || before.kind === "intro") score = -0.4;
    score -= (0.15 * Math.abs(t - ideal)) / phrase;
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}

/** Techniques where both tracks play together for the length of the transition. */
export const OVERLAPS: TransitionType[] = ["blend", "bass_swap", "filter_fade", "mashup"];

export interface Candidate {
  type: TransitionType;
  bars: number;
  score: number;
  reason: string;
  outAt: number;
  inAt: number;
  inRate: number;
}

/**
 * Every transition that can physically work between two tracks, best first.
 * `shortA` means the outgoing track is being played as a filler.
 */
export function candidates(A: Track, B: Track, shortA = false): Candidate[] {
  const a = A.analysis!;
  const b = B.analysis!;
  const barA = barOf(a);
  const barB = barOf(b);
  const gap = tempoGap(a.bpm, b.bpm);
  const steady = a.bpmConfidence >= STEADY && b.bpmConfidence >= STEADY;
  const matchable = steady && gap <= MAX_MATCH_GAP;
  const rate = tempoRate(b.bpm, a.bpm);
  const key = keyCompat(a.camelot, b.camelot);
  const tempo = tempoCompat(a.bpm, b.bpm);

  const outBase = exitPoint(a, shortA);
  const availBars = Math.floor((a.duration - outBase) / barA + 0.05);
  const bIntro = introBars(b);
  const exitSection = sectionAt(a, outBase + barA);
  const aVocal = exitSection.vocal;
  const bStart = sectionAt(b, b.cues.mixIn + barB);
  const bVocal = bStart.vocal;
  const lift = b.energy - a.energy;
  const fourFloor = (x: TrackAnalysis) => x.bpm >= 114 && x.bpm <= 136;

  /** Start the incoming track so that its first full section lands as the overlap ends. */
  const inFor = (bars: number) => {
    if (bIntro > bars) return b.cues.mixIn + (bIntro - bars) * barB;
    return b.cues.mixIn;
  };
  const fit = (want: number) => {
    let bars = want;
    while (bars > availBars && bars > 4) bars /= 2;
    return bars;
  };
  const list: Candidate[] = [];
  // A short play leaves at the end of a strong section. An overlap has to sit inside that
  // section, ending as it ends: started any later, the outgoing track is already in its quiet
  // part and the blend has nothing to carry it.
  const add = (type: TransitionType, bars: number, score: number, reason: string, outAt = outBase, inAt = inFor(bars), inRate = rate) =>
    list.push({ type, bars, score: clamp(score, 0, 1), reason, outAt: shortA && OVERLAPS.includes(type) ? outAt - bars * barA : outAt, inAt, inRate });

  if (matchable) {
    const clash = aVocal > 0.6 && bVocal > 0.6 ? 0.2 : 0;

    if (availBars >= 8) {
      const bars = fit(bIntro >= 16 ? 16 : 8);
      const introFit = bIntro >= bars ? 1 : bIntro >= bars / 2 ? 0.6 : 0.25;
      add(
        "bass_swap",
        bars,
        0.45 + 0.25 * introFit + 0.2 * tempo + 0.1 * key - clash,
        `${bars}-bar blend, basslines swapped on the phrase (${a.bpm.toFixed(0)} into ${b.bpm.toFixed(0)} bpm${bIntro >= bars ? ", incoming intro is clean" : ""})`
      );
    }
    if (availBars >= 32 && bIntro >= 16 && gap <= 0.04 && key >= 0.7 && fourFloor(a) && fourFloor(b)) {
      add("blend", 32, 0.6 + 0.2 * key + 0.15 * tempo - clash, `long 32-bar blend, keys ${a.camelot} and ${b.camelot} sit together`);
    }
    if (availBars >= 8) {
      add("filter_fade", 8, 0.5 + 0.15 * tempo + (bIntro < 8 ? 0.12 : 0) - clash, "8-bar filter sweep, outgoing thins out as the new one opens up");
    }
    if (gap <= 0.06 && key >= 0.9 && aVocal >= 0.5 && bVocal < 0.45 && availBars >= 16 && bIntro >= 8) {
      add(
        "mashup",
        16,
        0.82 + 0.1 * tempo,
        `mashup: ${A.title} vocal rides the ${B.title} groove for 16 bars (${a.camelot} over ${b.camelot})`,
        outBase,
        b.cues.mixIn
      );
    }
    if (b.cues.drop !== null && b.cues.drop - b.cues.mixIn >= 4 * barB && lift >= 0) {
      add(
        "drop_swap",
        2,
        0.58 + 0.06 * clamp(lift, 0, 3) + 0.1 * tempo,
        `riser, then straight into the ${B.title} drop on the one`,
        outBase,
        b.cues.drop
      );
    }
  }
  if (steady && gap > MAX_MATCH_GAP && gap <= 0.42) {
    add(
      "drum_bridge",
      8,
      0.66,
      `tempo bridge: drums carry the room from ${a.bpm.toFixed(0)} to ${b.bpm.toFixed(0)} bpm over 8 bars`,
      outBase,
      // Skip a long intro: the bridge already did its job.
      bIntro > 8 ? b.cues.mixIn + (bIntro - 4) * barB : b.cues.mixIn,
      1
    );
  }
  // Always possible, whatever the grids say.
  const hotStart = bIntro > 16 && b.cues.drop !== null ? Math.max(b.cues.mixIn, b.cues.drop - 8 * barB) : b.cues.mixIn;
  add(
    "echo_out",
    2,
    matchable ? 0.45 : 0.6,
    matchable ? "echo out on the last bar, new track in on the one" : `tempos are too far apart to blend (${a.bpm.toFixed(0)} and ${b.bpm.toFixed(0)}): echo out, clean start`,
    outBase,
    hotStart,
    1
  );
  add("cut", 1, (matchable ? 0.38 : 0.45) + (bIntro === 0 && lift > 0 ? 0.15 : 0), "hard cut on the first beat of the phrase", outBase, hotStart, 1);

  return list.sort((x, y) => y.score - x.score);
}

export interface TransitionHint {
  type?: TransitionType;
  shortA?: boolean;
}

/**
 * Pick the transition for a pair. A hinted technique is used when the audio allows it; otherwise
 * the best feasible one is used and the reason says the hint was repaired.
 */
export function planTransition(A: Track, B: Track, hint: TransitionHint = {}, recent: TransitionType[] = []): Transition {
  const list = candidates(A, B, hint.shortA);
  const varied = list
    .map((c) => {
      // Doing the same move every time is the tell of an automix.
      const repeat = recent[recent.length - 1] === c.type ? 0.15 : recent[recent.length - 2] === c.type ? 0.07 : 0;
      return { ...c, score: c.score - repeat };
    })
    .sort((x, y) => y.score - x.score);
  let pick = varied[0];
  let repaired = "";
  if (hint.type) {
    const wanted = list.find((c) => c.type === hint.type);
    if (wanted) pick = wanted;
    else repaired = ` (asked for ${hint.type.replace("_", " ")}, which this pair cannot do)`;
  }
  return {
    fromId: A.id,
    toId: B.id,
    type: pick.type,
    bars: pick.bars,
    outAt: pick.outAt,
    inAt: pick.inAt,
    inRate: pick.inRate,
    score: pick.score,
    reason: pick.reason + repaired,
  };
}

/** Energy the room should be at, 1..10, at fraction `f` of the remaining set. */
function targetEnergy(f: number, phase: PartyBrief["phase"]): number {
  switch (phase) {
    case "warmup":
      return 4 + 3 * f;
    case "build":
      return 5.5 + 3 * f;
    case "peak":
      // Stay high, with a dip two thirds through so the floor can breathe before the last push.
      return 8.5 - 1.5 * Math.exp(-Math.pow((f - 0.6) / 0.12, 2));
    case "cooldown":
      return 7.5 - 3.5 * f;
  }
}

function pairCost(A: Track, B: Track): number {
  const best = candidates(A, B)[0];
  let cost = 1 - best.score;
  if (A.meta && B.meta) {
    // Songs travel in pockets: two or three from one world, then a bridge to the next.
    if (A.meta.genre === B.meta.genre) cost -= 0.12;
    const shared = A.meta.vibe.filter((v) => B.meta!.vibe.includes(v)).length;
    cost -= Math.min(0.1, shared * 0.04);
  }
  if (A.artist && A.artist === B.artist) cost += 0.25;
  const jump = Math.abs(B.analysis!.energy - A.analysis!.energy);
  if (jump > 3) cost += 0.1 * (jump - 3);
  return cost;
}

function orderCost(seq: Track[], phase: PartyBrief["phase"], fixedHead: boolean): number {
  let cost = 0;
  for (let i = 0; i < seq.length; i++) {
    const f = seq.length > 1 ? i / (seq.length - 1) : 0;
    if (!(fixedHead && i === 0)) cost += 0.09 * Math.abs(seq[i].analysis!.energy - targetEnergy(f, phase));
    if (i > 0) cost += pairCost(seq[i - 1], seq[i]);
  }
  return cost;
}

/**
 * Order tracks for flow. `head` is the track already playing, which cannot move.
 * Greedy start, then pairwise improvement until nothing gets better.
 */
export function orderTracks(tracks: Track[], phase: PartyBrief["phase"], head?: Track): Track[] {
  const pool = tracks.filter((t) => t.analysis && t.id !== head?.id);
  if (!pool.length) return head ? [head] : [];
  const seq: Track[] = [];
  const rest = [...pool];
  if (head) seq.push(head);
  else {
    const want = targetEnergy(0, phase);
    rest.sort((x, y) => Math.abs(x.analysis!.energy - want) - Math.abs(y.analysis!.energy - want));
    seq.push(rest.shift()!);
  }
  while (rest.length) {
    const last = seq[seq.length - 1];
    const f = seq.length / (seq.length + rest.length - 1 || 1);
    let bi = 0;
    let bc = Infinity;
    rest.forEach((t, i) => {
      const c = pairCost(last, t) + 0.09 * Math.abs(t.analysis!.energy - targetEnergy(f, phase));
      if (c < bc) {
        bc = c;
        bi = i;
      }
    });
    seq.push(rest.splice(bi, 1)[0]);
  }
  const fixed = Boolean(head);
  let best = orderCost(seq, phase, fixed);
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 40) {
    improved = false;
    for (let i = fixed ? 1 : 0; i < seq.length - 1; i++) {
      for (let j = i + 1; j < seq.length; j++) {
        [seq[i], seq[j]] = [seq[j], seq[i]];
        const c = orderCost(seq, phase, fixed);
        if (c < best - 1e-6) {
          best = c;
          improved = true;
        } else {
          [seq[i], seq[j]] = [seq[j], seq[i]];
        }
      }
    }
  }
  return seq;
}

export interface PlanHints {
  transitions?: Record<string, TransitionType>;
  shortPlay?: string[];
}

/** Transitions for a fixed order, honouring hints where the audio allows. */
export function planTransitions(seq: Track[], hints: PlanHints = {}): Transition[] {
  const out: Transition[] = [];
  const recent: TransitionType[] = [];
  for (let i = 0; i + 1 < seq.length; i++) {
    const A = seq[i];
    const B = seq[i + 1];
    if (!A.analysis || !B.analysis) continue;
    const short = hints.shortPlay?.includes(A.id) || A.meta?.role === "filler";
    const t = planTransition(A, B, { type: hints.transitions?.[`${A.id}>${B.id}`], shortA: short }, recent);
    out.push(t);
    recent.push(t.type);
  }
  return out;
}

/** A complete plan with no model involved. */
export function planSet(tracks: Track[], brief: PartyBrief, head?: Track): SetPlan {
  const seq = orderTracks(tracks, brief.phase, head);
  const shortPlay = seq.filter((t) => t.meta?.role === "filler").map((t) => t.id);
  return {
    order: seq.map((t) => t.id),
    transitions: planTransitions(seq, { shortPlay }),
    shortPlay,
    commentary: "Ordered by tempo, key and energy. Connect the AI brain for song knowledge and crowd sense.",
  };
}

/** Compact facts about a track for the model: enough to reason with, small enough to send fifty. */
export function trackFacts(t: Track) {
  const a = t.analysis;
  return {
    id: t.id,
    title: t.title,
    artist: t.artist,
    hasAudio: t.hasAudio,
    requestedBy: t.requestedBy,
    ...(a
      ? {
          bpm: Math.round(a.bpm),
          steadyTempo: a.bpmConfidence >= STEADY,
          key: a.camelot,
          energy: a.energy,
          minutes: Math.round((a.duration / 60) * 10) / 10,
          introBars: introBars(a),
          hasDrop: a.cues.drop !== null,
        }
      : {}),
    ...(t.meta ? { genre: t.meta.genre, role: t.meta.role, vibe: t.meta.vibe, familiarity: t.meta.familiarity } : {}),
  };
}
