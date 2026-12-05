/**
 * Audio analysis: tempo, beat grid, key, energy and song structure from raw samples.
 *
 * Pure functions over Float32Array so the same code runs in a Web Worker in the browser and in
 * Node for tests. It assumes a steady tempo, which holds for almost everything produced to a
 * click (dance, pop, hip hop) and fails for live bands; bpmConfidence says which case this is.
 */

import type { Section, SectionKind, TrackAnalysis } from "./types";
import { clamp, toCamelot } from "./theory";

const ANALYSIS_RATE = 22050;
const FRAME = 1024;
const HOP = 256;
const FPS = ANALYSIS_RATE / HOP;

/* ── FFT ─────────────────────────────────────────────────────────────── */

function makeFft(n: number) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float32Array(n / 2);
  const sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  /** Writes magnitudes of the first n/2 bins into `out`. */
  return function magnitudes(input: Float32Array, offset: number, window: Float32Array, out: Float32Array) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      re[j] = (input[offset + i] || 0) * window[i];
      im[j] = 0;
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * step];
          const s = sin[k * step];
          const tr = re[i + k + half] * c + im[i + k + half] * s;
          const ti = -re[i + k + half] * s + im[i + k + half] * c;
          re[i + k + half] = re[i + k] - tr;
          im[i + k + half] = im[i + k] - ti;
          re[i + k] += tr;
          im[i + k] += ti;
        }
      }
    }
    for (let i = 0; i < n / 2; i++) out[i] = Math.hypot(re[i], im[i]);
  };
}

function hann(n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/** Averages channels and resamples to the analysis rate by linear interpolation of a box-filtered signal. */
export function toAnalysisMono(channels: Float32Array[], sampleRate: number): Float32Array {
  const len = channels[0].length;
  const ratio = sampleRate / ANALYSIS_RATE;
  const outLen = Math.floor(len / ratio);
  const out = new Float32Array(outLen);
  const nCh = channels.length;
  const box = Math.max(1, Math.floor(ratio));
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    let sum = 0;
    for (let k = 0; k < box; k++) {
      const idx = Math.min(len - 1, start + k);
      for (let c = 0; c < nCh; c++) sum += channels[c][idx];
    }
    out[i] = sum / (box * nCh);
  }
  return out;
}

/* ── Frame features ──────────────────────────────────────────────────── */

interface Frames {
  count: number;
  /** Half-wave rectified spectral flux, all bands. */
  flux: Float32Array;
  /** Flux below ~200 Hz, where kicks live. */
  lowFlux: Float32Array;
  energy: Float32Array;
  low: Float32Array;
  mid: Float32Array;
  chroma: Float32Array[];
}

function frameFeatures(x: Float32Array): Frames {
  const count = Math.max(0, Math.floor((x.length - FRAME) / HOP));
  const fft = makeFft(FRAME);
  const win = hann(FRAME);
  const bins = FRAME / 2;
  const mag = new Float32Array(bins);
  const prev = new Float32Array(bins);
  const flux = new Float32Array(count);
  const lowFlux = new Float32Array(count);
  const energy = new Float32Array(count);
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const binHz = ANALYSIS_RATE / FRAME;
  const lowEdge = Math.round(200 / binHz);
  const bassEdge = Math.round(150 / binHz);
  const midLo = Math.round(300 / binHz);
  const midHi = Math.round(3400 / binHz);

  for (let f = 0; f < count; f++) {
    fft(x, f * HOP, win, mag);
    let fl = 0;
    let lf = 0;
    let e = 0;
    let lo = 0;
    let mi = 0;
    for (let b = 1; b < bins; b++) {
      const m = Math.log1p(100 * mag[b]);
      const d = m - prev[b];
      if (d > 0) {
        fl += d;
        if (b <= lowEdge) lf += d;
      }
      prev[b] = m;
      const p = mag[b] * mag[b];
      e += p;
      if (b <= bassEdge) lo += p;
      else if (b >= midLo && b <= midHi) mi += p;
    }
    flux[f] = fl;
    lowFlux[f] = lf;
    energy[f] = e;
    low[f] = lo;
    mid[f] = mi;
  }
  return { count, flux, lowFlux, energy, low, mid, chroma: [] };
}

/* ── Tempo and grid ──────────────────────────────────────────────────── */

function normalise(env: Float32Array): Float32Array {
  // Subtract a moving mean so loud sections do not dominate the periodicity search.
  const n = env.length;
  const out = new Float32Array(n);
  const w = Math.round(FPS * 0.5);
  let sum = 0;
  for (let i = 0; i < Math.min(n, w); i++) sum += env[i];
  let lo = 0;
  let hi = Math.min(n, w);
  for (let i = 0; i < n; i++) {
    while (hi < Math.min(n, i + w)) sum += env[hi++];
    while (lo < i - w) sum -= env[lo++];
    const mean = sum / (hi - lo);
    out[i] = Math.max(0, env[i] - mean);
  }
  return out;
}

function sampleAt(env: Float32Array, pos: number): number {
  const i = Math.floor(pos);
  if (i < 0 || i + 1 >= env.length) return 0;
  const frac = pos - i;
  return env[i] * (1 - frac) + env[i + 1] * frac;
}

/** Mean onset strength on the best-aligned grid of this period, plus where that grid starts. */
function combScore(env: Float32Array, period: number): { score: number; phase: number } {
  const steps = Math.max(8, Math.round(period));
  let best = -1;
  let bestPhase = 0;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * period;
    let sum = 0;
    let n = 0;
    for (let p = phase; p < env.length - 1; p += period) {
      sum += sampleAt(env, p);
      n++;
    }
    const score = n ? sum / n : 0;
    if (score > best) {
      best = score;
      bestPhase = phase;
    }
  }
  return { score: best, phase: bestPhase };
}

function estimateTempo(env: Float32Array): { bpm: number; phase: number; confidence: number } {
  const n = env.length;
  if (n < FPS * 8) return { bpm: 120, phase: 0, confidence: 0 };

  // Coarse: autocorrelation over lags for 60..200 bpm.
  const minLag = Math.floor((60 / 200) * FPS);
  const maxLag = Math.ceil((60 / 60) * FPS);
  const ac = new Float32Array(maxLag * 2 + 2);
  const limit = Math.min(n, Math.round(FPS * 240));
  for (let lag = minLag; lag <= maxLag * 2 + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < limit; i++) s += env[i] * env[i + lag];
    ac[lag] = s / (limit - lag);
  }
  let bestLag = minLag;
  let bestVal = -1;
  let total = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * FPS) / lag;
    // Reward lags whose double is also periodic, and lean towards the middle of dance tempos.
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 122) / 0.55, 2));
    const v = (ac[lag] + 0.5 * ac[lag * 2]) * prior;
    total += v;
    if (v > bestVal) {
      bestVal = v;
      bestLag = lag;
    }
  }
  const coarse = (60 * FPS) / bestLag;

  // Fine: a tempo error of 0.1 bpm drifts a beat out of place within a few minutes, so search
  // the neighbourhood with a comb over the whole track.
  let bpm = coarse;
  let best = combScore(env, (60 * FPS) / coarse);
  for (const span of [{ range: 0.03, step: 0.0008 }, { range: 0.0012, step: 0.00005 }]) {
    const centre = bpm;
    for (let r = -span.range; r <= span.range; r += span.step) {
      const cand = centre * (1 + r);
      const c = combScore(env, (60 * FPS) / cand);
      if (c.score > best.score) {
        best = c;
        bpm = cand;
      }
    }
  }
  // Most produced music sits on a whole number. Take it when the grid is as good there.
  const whole = Math.round(bpm);
  if (Math.abs(whole - bpm) < 0.15) {
    const c = combScore(env, (60 * FPS) / whole);
    if (c.score >= best.score * 0.97) {
      best = c;
      bpm = whole;
    }
  }
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n;
  const confidence = clamp((best.score / (mean + 1e-9) - 1) / 4, 0, 1);
  void total;
  return { bpm, phase: best.phase, confidence };
}

/**
 * The spectral frames place a beat to within a frame or two. Beatmatching needs better than that:
 * two kicks 25 ms apart are heard as a flam. This slides the grid over a 1 ms envelope of the low
 * band and keeps the shift where the attacks line up.
 */
function refineBeatPhase(x: Float32Array, firstBeat: number, beatSec: number): number {
  const step = Math.round(ANALYSIS_RATE / 1000);
  const n = Math.floor(x.length / step);
  const envLow = new Float32Array(n);
  const envAll = new Float32Array(n);
  const a = Math.exp((-2 * Math.PI * 160) / ANALYSIS_RATE);
  let lp = 0;
  let sumLow = 0;
  let sumAll = 0;
  for (let i = 0; i < n; i++) {
    let lo = 0;
    let all = 0;
    for (let k = 0; k < step; k++) {
      const v = x[i * step + k];
      lp = a * lp + (1 - a) * v;
      lo += lp * lp;
      all += v * v;
    }
    envLow[i] = Math.sqrt(lo / step);
    envAll[i] = Math.sqrt(all / step);
    sumLow += envLow[i];
    sumAll += envAll[i];
  }
  const env = sumLow > sumAll * 0.25 ? envLow : envAll;
  const rise = new Float32Array(n);
  for (let i = 3; i < n; i++) rise[i] = Math.max(0, env[i] - env[i - 3]);
  const msPerStep = (step / ANALYSIS_RATE) * 1000;
  let best = -1;
  let bestShift = 0;
  for (let shift = -60; shift <= 60; shift++) {
    let s = 0;
    for (let t = firstBeat; t < x.length / ANALYSIS_RATE; t += beatSec) {
      const idx = Math.round((t * 1000 + shift) / msPerStep);
      if (idx >= 0 && idx < n) s += rise[idx];
    }
    if (s > best) {
      best = s;
      bestShift = shift;
    }
  }
  // `rise` peaks a couple of milliseconds into the attack; step back to where it begins.
  let t = firstBeat + (bestShift - 3) / 1000;
  if (t < 0 && t > -0.01) t = 0;
  while (t < 0) t += beatSec;
  while (t >= beatSec) t -= beatSec;
  return t;
}

/* ── Key ─────────────────────────────────────────────────────────────── */

const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function correlate(a: number[], b: number[]): number {
  const ma = a.reduce((s, v) => s + v, 0) / 12;
  const mb = b.reduce((s, v) => s + v, 0) / 12;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < 12; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return num / (Math.sqrt(da * db) + 1e-12);
}

function estimateKey(x: Float32Array): { key: number; mode: "major" | "minor"; confidence: number } {
  const N = 8192;
  const fft = makeFft(N);
  const win = hann(N);
  const mag = new Float32Array(N / 2);
  const chroma = new Array<number>(12).fill(0);
  const binHz = ANALYSIS_RATE / N;
  const lo = Math.ceil(65 / binHz);
  const hi = Math.floor(2000 / binHz);
  const pc = new Int8Array(N / 2);
  for (let b = lo; b <= hi; b++) {
    const midi = 69 + 12 * Math.log2((b * binHz) / 440);
    pc[b] = ((Math.round(midi) % 12) + 12) % 12;
  }
  const hop = N;
  for (let off = 0; off + N <= x.length; off += hop) {
    fft(x, off, win, mag);
    const frame = new Array<number>(12).fill(0);
    let total = 0;
    for (let b = lo; b <= hi; b++) {
      // Keep peaks only, so broadband noise and drums do not smear every pitch class.
      if (mag[b] > mag[b - 1] && mag[b] >= mag[b + 1]) {
        frame[pc[b]] += mag[b];
        total += mag[b];
      }
    }
    if (total > 0) for (let i = 0; i < 12; i++) chroma[i] += frame[i] / total;
  }
  let best = -2;
  let second = -2;
  let key = 0;
  let mode: "major" | "minor" = "major";
  for (let k = 0; k < 12; k++) {
    const rotated = chroma.map((_, i) => chroma[(i + k) % 12]);
    for (const [profile, m] of [
      [KS_MAJOR, "major"],
      [KS_MINOR, "minor"],
    ] as const) {
      const c = correlate(rotated, profile);
      if (c > best) {
        second = best;
        best = c;
        key = k;
        mode = m;
      } else if (c > second) {
        second = c;
      }
    }
  }
  return { key, mode, confidence: clamp((best - second) * 4 + best * 0.3, 0, 1) };
}

/* ── Structure ───────────────────────────────────────────────────────── */

function median(v: number[]): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function analyseSamples(channels: Float32Array[], sampleRate: number): TrackAnalysis {
  const duration = channels[0].length / sampleRate;
  const x = toAnalysisMono(channels, sampleRate);
  const fr = frameFeatures(x);

  const env = normalise(fr.flux);
  const tempo = estimateTempo(env);
  const bpm = tempo.bpm;
  const beatFrames = (60 * FPS) / bpm;
  const beatSec = 60 / bpm;
  const barSec = beatSec * 4;

  // Beat phase: hats and claps sit between kicks and are louder in the full-band flux, so lock
  // the grid to low-frequency onsets when the track has them.
  const lowEnv = normalise(fr.lowFlux);
  let lowMean = 0;
  for (let i = 0; i < lowEnv.length; i++) lowMean += lowEnv[i];
  lowMean /= Math.max(1, lowEnv.length);
  const lowComb = combScore(lowEnv, beatFrames);
  const beatPhase = lowComb.score > lowMean * 2.5 ? lowComb.phase : tempo.phase;

  // Per-beat energy, then one search for both the downbeat and the phrase start. Arrangement
  // changes (drums in, bass out, the drop) land on the first beat of an 8-bar phrase, so the
  // offset whose 32-beat grid collects the most change is the phrase grid.
  const firstBeat = refineBeatPhase(x, (beatPhase % beatFrames) / FPS, beatSec);
  const nBeats = Math.max(4, Math.floor((duration - firstBeat) / beatSec));
  const beatE = new Float32Array(nBeats);
  const beatLow = new Float32Array(nBeats);
  const beatMid = new Float32Array(nBeats);
  const beatHit = new Float32Array(nBeats);
  for (let b = 0; b < nBeats; b++) {
    const f0 = Math.max(0, Math.floor((firstBeat + b * beatSec) * FPS));
    const f1 = Math.min(fr.count, Math.floor((firstBeat + (b + 1) * beatSec) * FPS));
    let e = 0;
    let lo = 0;
    let mi = 0;
    for (let f = f0; f < f1; f++) {
      e += fr.energy[f];
      lo += fr.low[f];
      mi += fr.mid[f];
    }
    const n = Math.max(1, f1 - f0);
    beatE[b] = Math.sqrt(e / n);
    beatLow[b] = Math.sqrt(lo / n);
    beatMid[b] = Math.sqrt(mi / n);
    beatHit[b] = sampleAt(lowEnv, (firstBeat + b * beatSec) * FPS) + 0.5 * sampleAt(env, (firstBeat + b * beatSec) * FPS);
  }
  let beMax = 1e-9;
  let blMax = 1e-9;
  let hitMean = 1e-9;
  for (let b = 0; b < nBeats; b++) {
    beMax = Math.max(beMax, beatE[b]);
    blMax = Math.max(blMax, beatLow[b]);
    hitMean += beatHit[b] / nBeats;
  }
  const span = (arr: Float32Array, from: number, to: number, max: number) => {
    let s = 0;
    let n = 0;
    for (let i = Math.max(0, from); i < Math.min(arr.length, to); i++) {
      s += arr[i];
      n++;
    }
    return n ? s / n / max : 0;
  };
  const novelty = new Float32Array(nBeats);
  // Two bars either side, squared: a real section change is one big step, while a chord loop
  // makes many small ones that would otherwise add up and win.
  for (let b = 8; b < nBeats - 8; b++) {
    const d =
      Math.abs(span(beatE, b, b + 8, beMax) - span(beatE, b - 8, b, beMax)) +
      Math.abs(span(beatLow, b, b + 8, blMax) - span(beatLow, b - 8, b, blMax));
    novelty[b] = d * d;
  }
  const PHRASE = 8;
  const PB = PHRASE * 4;
  let bestOffset = 0;
  let bestOffsetScore = -1;
  for (let o = 0; o < PB; o++) {
    let s = 0;
    let n = 0;
    for (let b = o; b < nBeats; b += PB) {
      s += novelty[b];
      n++;
    }
    // A small nudge from accent strength separates otherwise equal candidates.
    let accent = 0;
    let an = 0;
    for (let b = o % 4; b < nBeats; b += 4) {
      accent += beatHit[b];
      an++;
    }
    const score = (n ? s / n : 0) + 0.05 * (an ? accent / an / hitMean : 0);
    if (score > bestOffsetScore) {
      bestOffsetScore = score;
      bestOffset = o;
    }
  }
  const firstBar = firstBeat + (bestOffset % 4) * beatSec;
  const phraseOffset = Math.floor(bestOffset / 4);

  // Per-bar energy.
  const nBars = Math.max(1, Math.floor((duration - firstBar) / barSec));
  const barE: number[] = [];
  const barLow: number[] = [];
  const barMid: number[] = [];
  for (let b = 0; b < nBars; b++) {
    const b0 = (bestOffset % 4) + b * 4;
    let e = 0;
    let lo = 0;
    let mi = 0;
    for (let k = b0; k < b0 + 4 && k < nBeats; k++) {
      e += beatE[k] * beatE[k];
      lo += beatLow[k] * beatLow[k];
      mi += beatMid[k] * beatMid[k];
    }
    barE.push(Math.sqrt(e / 4));
    barLow.push(Math.sqrt(lo / 4));
    barMid.push(Math.sqrt(mi / 4));
  }
  const maxE = Math.max(...barE, 1e-9);
  const maxLow = Math.max(...barLow, 1e-9);
  const barEnergy = barE.map((v) => v / maxE);
  const barBass = barLow.map((v) => v / maxLow);
  let gridStart = firstBar + phraseOffset * barSec;
  while (gridStart - PHRASE * barSec > -0.02) gridStart -= PHRASE * barSec;
  gridStart = Math.max(0, gridStart);

  interface Phrase {
    start: number;
    end: number;
    energy: number;
    bass: number;
    vocal: number;
  }
  const phrases: Phrase[] = [];
  const pushPhrase = (b0: number, b1: number) => {
    if (b1 <= b0) return;
    const e = barEnergy.slice(b0, b1);
    const bs = barBass.slice(b0, b1);
    const midShare = barMid.slice(b0, b1).map((m, i) => m / (barE[b0 + i] + 1e-9));
    phrases.push({
      start: firstBar + b0 * barSec,
      end: firstBar + b1 * barSec,
      energy: median(e),
      bass: median(bs),
      vocal: clamp(median(midShare) * 1.4, 0, 1),
    });
  };
  if (phraseOffset > 0) pushPhrase(0, phraseOffset);
  for (let b = phraseOffset; b < nBars; b += PHRASE) pushPhrase(b, Math.min(nBars, b + PHRASE));
  if (!phrases.length) phrases.push({ start: 0, end: duration, energy: 1, bass: 1, vocal: 0.5 });

  const peak = Math.max(...phrases.map((p) => p.energy));
  const kinds: SectionKind[] = phrases.map((p) => {
    const rel = p.energy / (peak + 1e-9);
    if (rel >= 0.82 && p.bass >= 0.6) return "drop";
    if (p.bass < 0.35) return "breakdown";
    return "verse";
  });
  // Edges: quiet or bassless phrases at either end are the intro and the outro.
  const firstDrop = kinds.indexOf("drop");
  for (let i = 0; i < phrases.length; i++) {
    if (firstDrop >= 0 && i >= firstDrop) break;
    if (i > 3) break;
    if (kinds[i] === "breakdown" || phrases[i].energy / peak < 0.7 || i === 0) kinds[i] = "intro";
    else break;
  }
  const lastDrop = kinds.lastIndexOf("drop");
  for (let i = phrases.length - 1; i > Math.max(lastDrop, 0); i--) {
    if (phrases.length - 1 - i > 3) break;
    if (kinds[i] === "breakdown" || phrases[i].energy / peak < 0.75 || i === phrases.length - 1) {
      kinds[i] = "outro";
    } else break;
  }
  for (let i = 1; i < phrases.length; i++) {
    if (kinds[i] === "drop" && (kinds[i - 1] === "breakdown" || kinds[i - 1] === "verse")) {
      if (phrases[i - 1].energy < phrases[i].energy * 0.9 && kinds[i - 1] !== "intro") kinds[i - 1] = "build";
    }
  }

  const sections: Section[] = [];
  phrases.forEach((p, i) => {
    const last = sections[sections.length - 1];
    if (last && last.kind === kinds[i]) {
      const wOld = last.end - last.start;
      const wNew = p.end - p.start;
      last.energy = (last.energy * wOld + (p.energy / peak) * wNew) / (wOld + wNew);
      last.bass = (last.bass * wOld + p.bass * wNew) / (wOld + wNew);
      last.vocal = (last.vocal * wOld + p.vocal * wNew) / (wOld + wNew);
      last.end = p.end;
    } else {
      sections.push({ start: p.start, end: p.end, kind: kinds[i], energy: p.energy / peak, bass: p.bass, vocal: p.vocal });
    }
  });
  if (sections.length) {
    sections[0].start = 0;
    sections[sections.length - 1].end = duration;
  }

  const dropSection = sections.find((s) => s.kind === "drop") ?? null;
  const outro = sections[sections.length - 1].kind === "outro" ? sections[sections.length - 1] : null;
  const strongest = phrases.reduce((a, b) => (b.energy > a.energy ? b : a), phrases[0]);
  const snap = (t: number) => gridStart + Math.round((t - gridStart) / (barSec * PHRASE)) * barSec * PHRASE;
  let mixOut = outro ? outro.start : snap(duration - 16 * barSec);
  // Leave at least 16 bars of runway, and never start leaving in the first half.
  if (duration - mixOut < 8 * barSec) mixOut = snap(duration - 16 * barSec);
  mixOut = Math.max(mixOut, snap(duration * 0.5));
  // Play from the first phrase boundary: a pickup of a few bars before it is skipped.
  const mixIn = gridStart;

  // Overall energy, 1..10: loudness, how much of the track is at full tilt, bass weight and pace.
  let sq = 0;
  for (let i = 0; i < x.length; i++) sq += x[i] * x[i];
  const rms = Math.sqrt(sq / Math.max(1, x.length));
  const loud = clamp((20 * Math.log10(rms + 1e-9) + 30) / 22, 0, 1);
  const density = barEnergy.filter((v) => v > 0.75).length / barEnergy.length;
  let onsetMean = 0;
  for (let i = 0; i < env.length; i++) onsetMean += env[i];
  onsetMean /= Math.max(1, env.length);
  const punch = clamp(combScore(env, beatFrames).score / (onsetMean * 6 + 1e-9), 0, 1);
  const pace = clamp((bpm - 85) / 60, 0, 1);
  const energy = Math.round(clamp(1 + 9 * (0.35 * loud + 0.25 * density + 0.2 * punch + 0.2 * pace), 1, 10));

  const key = estimateKey(x);

  const WAVE = 600;
  const waveform: number[] = [];
  const src = channels[0];
  const block = Math.max(1, Math.floor(src.length / WAVE));
  let wavePeak = 1e-9;
  for (let i = 0; i < WAVE; i++) {
    let m = 0;
    const s0 = i * block;
    for (let k = 0; k < block; k += 16) m = Math.max(m, Math.abs(src[s0 + k] || 0));
    waveform.push(m);
    wavePeak = Math.max(wavePeak, m);
  }

  return {
    duration,
    bpm: Math.round(bpm * 100) / 100,
    bpmConfidence: tempo.confidence,
    gridStart: Math.max(0, gridStart),
    key: key.key,
    mode: key.mode,
    camelot: toCamelot(key.key, key.mode),
    keyConfidence: key.confidence,
    energy,
    rms,
    barEnergy: barEnergy.map((v) => Math.round(v * 100) / 100),
    sections,
    cues: {
      mixIn: Math.max(0, mixIn),
      mixOut,
      drop: dropSection ? dropSection.start : null,
      hook: strongest.start,
    },
    waveform: waveform.map((v) => Math.round((v / wavePeak) * 100) / 100),
  };
}

/** Nearest bar line at or after `t` on the track's grid. */
export function snapToBar(a: Pick<TrackAnalysis, "bpm" | "gridStart">, t: number): number {
  const bar = (60 / a.bpm) * 4;
  return a.gridStart + Math.round((t - a.gridStart) / bar) * bar;
}
