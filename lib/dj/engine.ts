/**
 * The mixing desk. Two decks, each with a three-band EQ, a high-pass and a low-pass filter, a
 * fader and an echo send, into a limiter. Every transition is a set of automation curves
 * scheduled on the audio clock, so timing does not depend on the UI thread.
 *
 * Tempo changes go through Signalsmith Stretch (MIT), which keeps pitch constant: a track sped up
 * six percent to match another stays in its key, the way key lock works on club players.
 *
 * It runs on any BaseAudioContext, so the same code renders offline in tests.
 */

import SignalsmithStretch from "signalsmith-stretch";
import type { Track, TrackAnalysis, Transition } from "./types";
import { clamp } from "./theory";

interface StretchChange {
  active?: boolean;
  input?: number;
  rate?: number;
  semitones?: number;
}

interface StretchNode extends AudioNode {
  inputTime: number;
  schedule(opts: StretchChange & { output: number; outputTime: number }): Promise<unknown>;
  addBuffers(buffers: Float32Array[]): Promise<number>;
  dropBuffers(): Promise<unknown>;
  latency(): number;
}

/** Served from public/dj. A copy of node_modules/signalsmith-stretch (MIT, Signalsmith Audio)
 * with one line patched so several changes can be scheduled ahead: search it for "AI DJ patch". */
function workletUrl(): string {
  if (typeof window === "undefined") return "";
  return (window as unknown as { DJ_WORKLET_URL?: string }).DJ_WORKLET_URL ?? "/dj/signalsmith-stretch.mjs";
}

const KILL_DB = -30;
const TARGET_RMS = 0.11;

interface Segment {
  ctx: number;
  pos: number;
  rate: number;
}

export class Deck {
  readonly low: BiquadFilterNode;
  readonly mid: BiquadFilterNode;
  readonly high: BiquadFilterNode;
  readonly hp: BiquadFilterNode;
  readonly lp: BiquadFilterNode;
  readonly fader: GainNode;
  readonly send: GainNode;
  private readonly trim: GainNode;
  track: Track | null = null;
  private segments: Segment[] = [];
  private events: { at: number; change: StretchChange }[] = [];
  private pending: Promise<unknown>[] = [];
  stopAt = Infinity;

  constructor(
    readonly ctx: BaseAudioContext,
    readonly stretch: StretchNode,
    out: AudioNode,
    echoIn: AudioNode
  ) {
    this.trim = ctx.createGain();
    this.low = ctx.createBiquadFilter();
    this.low.type = "lowshelf";
    this.low.frequency.value = 180;
    this.mid = ctx.createBiquadFilter();
    this.mid.type = "peaking";
    this.mid.frequency.value = 1000;
    this.mid.Q.value = 0.7;
    this.high = ctx.createBiquadFilter();
    this.high.type = "highshelf";
    this.high.frequency.value = 5000;
    this.hp = ctx.createBiquadFilter();
    this.hp.type = "highpass";
    this.hp.Q.value = 0.9;
    this.lp = ctx.createBiquadFilter();
    this.lp.type = "lowpass";
    this.lp.Q.value = 0.9;
    this.fader = ctx.createGain();
    this.send = ctx.createGain();
    stretch.connect(this.trim);
    this.trim.connect(this.low);
    this.low.connect(this.mid);
    this.mid.connect(this.high);
    this.high.connect(this.hp);
    this.hp.connect(this.lp);
    this.lp.connect(this.fader);
    this.fader.connect(out);
    this.lp.connect(this.send);
    this.send.connect(echoIn);
    this.reset(0);
  }

  /** The deck's signal before EQ, filters and fader. For meters and for the mix checker. */
  get tap(): AudioNode {
    return this.trim;
  }

  /** Return every control to neutral with the fader closed. */
  reset(at: number) {
    for (const p of [this.low.gain, this.mid.gain, this.high.gain]) {
      p.cancelScheduledValues(at);
      p.setValueAtTime(0, at);
    }
    this.hp.frequency.cancelScheduledValues(at);
    this.hp.frequency.setValueAtTime(20, at);
    this.lp.frequency.cancelScheduledValues(at);
    this.lp.frequency.setValueAtTime(20000, at);
    this.fader.gain.cancelScheduledValues(at);
    this.fader.gain.setValueAtTime(0, at);
    this.send.gain.cancelScheduledValues(at);
    this.send.gain.setValueAtTime(0, at);
  }

  async load(track: Track, channels: Float32Array[]) {
    this.events = [];
    this.stretch.schedule({ output: this.ctx.currentTime, outputTime: this.ctx.currentTime, active: false });
    await this.stretch.dropBuffers();
    const stereo = channels.length >= 2 ? [channels[0], channels[1]] : [channels[0], channels[0]];
    await this.stretch.addBuffers(stereo);
    this.track = track;
    this.segments = [];
    this.stopAt = Infinity;
    const rms = track.analysis?.rms ?? TARGET_RMS;
    this.trim.gain.value = clamp(TARGET_RMS / Math.max(rms, 1e-4), 0.35, 2.5);
    this.reset(this.ctx.currentTime);
  }

  /**
   * Send one change to the stretcher. The library drops every change it holds at or after the
   * time it is told about (the current time, unless `outputTime` says otherwise), so a change
   * sent without care wipes later ones: a tempo nudge would erase the stop that follows it, and
   * in an offline render everything but the last call would vanish. So the deck keeps its own
   * list, and after each new change it sends again whatever comes later, in order.
   */
  private sendChange(at: number, change: StretchChange) {
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].at > at) i--;
    this.events.splice(i, 0, { at, change });
    for (const e of this.events.slice(i)) {
      this.pending.push(this.stretch.schedule({ ...e.change, output: e.at, outputTime: e.at }));
    }
    if (this.pending.length > 64) this.pending = this.pending.slice(-16);
  }

  /**
   * Resolves once the stretcher has received everything sent so far. Live playback never needs
   * this, since changes are sent ahead of time. An offline render does: it runs faster than the
   * messages travel, so it must wait here before it starts.
   */
  async flush() {
    await Promise.all(this.pending);
    this.pending = [];
  }

  play(at: number, pos: number, rate: number) {
    this.events = this.events.filter((e) => e.at < at);
    this.sendChange(at, { input: pos, rate, semitones: 0, active: true });
    this.segments = [{ ctx: at, pos, rate }];
    this.stopAt = Infinity;
  }

  setRate(at: number, rate: number) {
    const pos = this.positionAt(at);
    this.sendChange(at, { rate });
    this.segments.push({ ctx: at, pos, rate });
  }

  stop(at: number) {
    this.events = this.events.filter((e) => e.at < at);
    this.sendChange(at, { active: false });
    this.stopAt = at;
  }

  get playing(): boolean {
    return this.segments.length > 0 && this.ctx.currentTime < this.stopAt;
  }

  /** Position in the track, in seconds, at a given time on the audio clock. */
  positionAt(ctxTime: number): number {
    if (!this.segments.length) return 0;
    let seg = this.segments[0];
    for (const s of this.segments) if (s.ctx <= ctxTime) seg = s;
    return seg.pos + Math.max(0, Math.min(ctxTime, this.stopAt) - seg.ctx) * seg.rate;
  }

  /** When the audio clock will read `pos`, following the last scheduled rate. */
  ctxTimeAt(pos: number): number {
    const seg = this.segments[this.segments.length - 1];
    if (!seg) return Infinity;
    return seg.ctx + (pos - seg.pos) / seg.rate;
  }

  rateAt(ctxTime: number): number {
    let rate = 1;
    for (const s of this.segments) if (s.ctx <= ctxTime) rate = s.rate;
    return rate;
  }
}

/* ── Generated percussion: the DJ's own sounds ───────────────────────── */

function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let seed = 22222;
  for (let i = 0; i < d.length; i++) {
    seed = (seed * 16807) % 2147483647;
    d[i] = (seed / 2147483647) * 2 - 1;
  }
  return buf;
}

class Percussion {
  private readonly noise: AudioBuffer;
  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly out: AudioNode
  ) {
    this.noise = noiseBuffer(ctx);
  }

  kick(at: number, level = 0.9) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.frequency.setValueAtTime(150, at);
    osc.frequency.exponentialRampToValueAtTime(46, at + 0.09);
    g.gain.setValueAtTime(level, at);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.28);
    osc.connect(g).connect(this.out);
    osc.start(at);
    osc.stop(at + 0.3);
  }

  private burst(at: number, dur: number, level: number, type: BiquadFilterType, freq: number, q = 1) {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(level, at);
    g.gain.exponentialRampToValueAtTime(0.001, at + dur);
    src.connect(f).connect(g).connect(this.out);
    src.start(at, (at * 7) % 0.5);
    src.stop(at + dur + 0.02);
  }

  hat(at: number, level = 0.16) {
    this.burst(at, 0.05, level, "highpass", 8000);
  }

  clap(at: number, level = 0.4) {
    this.burst(at, 0.16, level, "bandpass", 1700, 1.2);
    this.burst(at + 0.012, 0.12, level * 0.6, "bandpass", 2300, 1.5);
  }

  /** Filtered noise that climbs in pitch and level: the universal "something is coming". */
  riser(from: number, to: number, level = 0.3) {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = this.ctx.createBiquadFilter();
    f.type = "bandpass";
    f.Q.value = 2.5;
    f.frequency.setValueAtTime(350, from);
    f.frequency.exponentialRampToValueAtTime(9000, to);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, from);
    g.gain.exponentialRampToValueAtTime(level, to - 0.02);
    g.gain.linearRampToValueAtTime(0, to);
    src.connect(f).connect(g).connect(this.out);
    src.start(from);
    src.stop(to + 0.01);
  }

  crash(at: number, level = 0.3) {
    this.burst(at, 1.6, level, "highpass", 4500);
  }
}

/* ── Transition recipes ──────────────────────────────────────────────── */

function ramp(p: AudioParam, v0: number, t0: number, v1: number, t1: number) {
  p.setValueAtTime(v0, t0);
  p.linearRampToValueAtTime(v1, t1);
}
function sweep(p: AudioParam, v0: number, t0: number, v1: number, t1: number) {
  p.setValueAtTime(v0, t0);
  p.exponentialRampToValueAtTime(v1, t1);
}

export interface Scheduled {
  /** When work on the outgoing deck begins (risers and echoes start before the incoming track). */
  begins: number;
  /** When the incoming track starts. */
  inStart: number;
  /** When the outgoing track is silent and the incoming one owns the mix. */
  ends: number;
}

/**
 * Schedule one transition. `t0` is the audio-clock time at which the outgoing deck reaches
 * `tr.outAt`. Everything is laid down in one go; nothing here runs on a timer.
 */
export function scheduleTransition(
  ctx: BaseAudioContext,
  A: Deck,
  B: Deck,
  tr: Transition,
  t0: number,
  perc: Percussion,
  echo: { delay: DelayNode },
  a: TrackAnalysis,
  b: TrackAnalysis
): Scheduled {
  const rateA = A.rateAt(t0);
  const bpmA = a.bpm * rateA;
  const beat = 60 / bpmA;
  const bar = beat * 4;
  const L = tr.bars * bar;
  const end = t0 + L;
  const mid = t0 + L / 2;
  let begins = t0;
  let inStart = t0;
  let ends = end;
  let rateB = tr.inRate;

  switch (tr.type) {
    case "bass_swap":
    case "blend": {
      const long = tr.type === "blend";
      B.low.gain.setValueAtTime(KILL_DB, t0);
      ramp(B.fader.gain, 0, t0, 1, long ? mid : t0 + L * 0.25);
      // The swap: one bassline leaves as the other arrives, across a single beat on the phrase.
      ramp(B.low.gain, KILL_DB, mid - beat / 2, 0, mid + beat / 2);
      ramp(A.low.gain, 0, mid - beat / 2, KILL_DB, mid + beat / 2);
      ramp(A.high.gain, 0, mid, -9, end);
      ramp(A.fader.gain, 1, long ? mid : t0 + L * 0.6, 0, end);
      break;
    }
    case "filter_fade": {
      // The outgoing track loses its low end by the halfway point, which is where the incoming
      // bassline arrives: one bassline at a time. Both faders sit a little under full while the
      // two share the room, so the overlap is not louder than either track alone.
      sweep(A.hp.frequency, 20, t0, 260, mid);
      sweep(A.hp.frequency, 260, mid, 1900, end);
      ramp(A.fader.gain, 1, t0, 0.8, mid);
      ramp(A.fader.gain, 0.8, t0 + L * 0.7, 0, end);
      B.low.gain.setValueAtTime(KILL_DB, t0);
      ramp(B.low.gain, KILL_DB, mid - beat / 2, 0, mid + beat / 2);
      sweep(B.lp.frequency, 280, t0, 20000, mid);
      ramp(B.fader.gain, 0.0, t0, 0.8, t0 + bar);
      ramp(B.fader.gain, 0.8, mid, 1, t0 + L * 0.7);
      break;
    }
    case "mashup": {
      // The outgoing track loses its drums and bass and keeps its voice; the incoming groove
      // makes room in the midrange until the voice is done.
      sweep(A.hp.frequency, 20, t0, 380, t0 + beat);
      ramp(A.fader.gain, 1, end - 2 * bar, 0, end);
      B.fader.gain.setValueAtTime(0, t0 - 0.01);
      ramp(B.fader.gain, 0, t0, 1, t0 + beat / 2);
      ramp(B.mid.gain, -7, t0, -7, end - 2 * bar);
      B.mid.gain.linearRampToValueAtTime(0, end);
      break;
    }
    case "drop_swap": {
      begins = t0 - L;
      sweep(A.hp.frequency, 20, begins, 2600, t0);
      perc.riser(begins, t0, 0.28);
      A.fader.gain.setValueAtTime(1, t0 - 0.012);
      A.fader.gain.linearRampToValueAtTime(0, t0);
      B.fader.gain.setValueAtTime(1, t0);
      perc.crash(t0, 0.22);
      ends = t0 + 0.05;
      break;
    }
    case "echo_out": {
      begins = t0 - beat;
      echo.delay.delayTime.setValueAtTime(clamp(beat * 0.75, 0.05, 1.9), begins - 0.05);
      A.send.gain.setValueAtTime(1, begins);
      A.send.gain.setValueAtTime(0, t0);
      A.fader.gain.setValueAtTime(1, t0 - 0.012);
      A.fader.gain.linearRampToValueAtTime(0, t0);
      B.fader.gain.setValueAtTime(1, t0);
      rateB = 1;
      ends = t0 + 0.05;
      break;
    }
    case "cut": {
      A.fader.gain.setValueAtTime(1, t0 - 0.01);
      A.fader.gain.linearRampToValueAtTime(0, t0);
      B.fader.gain.setValueAtTime(1, t0);
      rateB = 1;
      ends = t0 + 0.05;
      break;
    }
    case "drum_bridge": {
      // The DJ's own drums carry the room between two tempos. First half: drums come in under
      // the outgoing track at its tempo while it thins out, and it leaves on an echo. Then the
      // drums slide to the new tempo. Last two bars: the drums hold the new tempo and the
      // incoming track is teased in under them, filtered, so that when it lands on the one
      // with its bass the room already knows it. Bare drums alone sound like a gap.
      const beats = tr.bars * 4;
      const hold = beats / 2;
      const beatB = 60 / b.bpm;
      const tease = b.bpmConfidence >= 0.5 && tr.inAt >= 8 * beatB ? 8 : 0;
      const slideEnd = beats - tease;
      const times: number[] = [];
      let t = t0;
      for (let i = 0; i <= beats; i++) {
        times.push(t);
        const f = i < hold ? 0 : i >= slideEnd ? 1 : (i - hold) / (slideEnd - hold);
        t += 60 / (bpmA * Math.pow(b.bpm / bpmA, f));
      }
      const bridgeEnd = times[beats];
      const leave = times[hold];
      sweep(A.hp.frequency, 20, t0, 700, leave);
      ramp(A.fader.gain, 1, t0, 0.7, leave - 0.012);
      A.fader.gain.linearRampToValueAtTime(0, leave);
      echo.delay.delayTime.setValueAtTime(clamp(beat * 0.75, 0.05, 1.9), times[hold - 1] - 0.05);
      A.send.gain.setValueAtTime(1, times[hold - 1]);
      A.send.gain.setValueAtTime(0, leave);
      for (let i = 0; i < beats; i++) {
        const dur = times[i + 1] - times[i];
        const level = Math.min(1, (i + 1) / 4);
        perc.kick(times[i], 0.7 * level);
        perc.hat(times[i] + dur / 2, 0.13 * level);
        if (i >= hold) {
          perc.hat(times[i] + dur / 4, 0.07);
          perc.hat(times[i] + (dur * 3) / 4, 0.07);
        }
        if (i % 4 === 1 || i % 4 === 3) perc.clap(times[i], 0.3 * level);
        // A roll into the landing.
        if (i >= beats - 2) perc.clap(times[i] + dur / 2, 0.24);
      }
      perc.riser(leave, bridgeEnd, 0.2);
      perc.crash(bridgeEnd, 0.2);
      rateB = 1;
      if (tease) {
        const from = times[slideEnd];
        B.hp.frequency.setValueAtTime(900, from);
        B.hp.frequency.exponentialRampToValueAtTime(20, bridgeEnd);
        B.low.gain.setValueAtTime(KILL_DB, from);
        B.low.gain.setValueAtTime(KILL_DB, bridgeEnd - 0.03);
        B.low.gain.linearRampToValueAtTime(0, bridgeEnd);
        ramp(B.fader.gain, 0, from, 0.7, times[slideEnd + 4]);
        B.fader.gain.setValueAtTime(0.7, bridgeEnd - 0.03);
        B.fader.gain.linearRampToValueAtTime(1, bridgeEnd);
        inStart = from;
        ends = bridgeEnd + 0.05;
        B.play(inStart, tr.inAt - tease * beatB, 1);
        A.stop(leave + 0.25);
        return { begins, inStart, ends };
      }
      B.fader.gain.setValueAtTime(1, bridgeEnd);
      inStart = bridgeEnd;
      ends = bridgeEnd + 0.05;
      break;
    }
  }

  B.play(inStart, tr.inAt, rateB);
  A.stop(ends + (tr.type === "echo_out" ? 0.02 : 0.25));

  // Let the incoming track settle back to its own tempo over eight bars once it is alone.
  if (Math.abs(rateB - 1) > 0.002) {
    const steps = 16;
    const settle = 8 * (240 / (b.bpm * rateB));
    for (let i = 1; i <= steps; i++) {
      B.setRate(ends + bar + (settle * i) / steps, rateB + ((1 - rateB) * i) / steps);
    }
  }
  return { begins, inStart, ends };
}

/** Seconds of lead a transition needs before `t0`, for arming it in time. */
export function preRoll(tr: Transition, a: TrackAnalysis, rateA: number): number {
  const bar = 240 / (a.bpm * rateA);
  if (tr.type === "drop_swap") return tr.bars * bar;
  if (tr.type === "echo_out") return bar / 4;
  return 0;
}

/* ── Engine ──────────────────────────────────────────────────────────── */

export interface EngineSnapshot {
  playing: boolean;
  current: { id: string; position: number; rate: number } | null;
  incoming: { id: string; position: number } | null;
  /** Seconds until the next transition starts, if one is lined up. */
  nextIn: number | null;
  transitioning: boolean;
  level: number;
}

export interface EngineHost {
  /** Decoded samples for a track at the context's sample rate. */
  loadAudio(track: Track): Promise<Float32Array[]>;
  /** The track to mix into after `current`, with how. Called until the transition is armed. */
  next(current: Track): { track: Track; transition: Transition } | null;
  onAdvance(nowPlaying: Track, transition: Transition | null): void;
  onLog(line: string): void;
}

export class Engine {
  readonly master: GainNode;
  readonly analyser: AnalyserNode;
  private decks: Deck[] = [];
  private perc!: Percussion;
  private echoDelay!: DelayNode;
  private active = 0;
  private armed: { transition: Transition; to: Track; sched: Scheduled } | null = null;
  private loadingFor: string | null = null;
  private loadedNext: string | null = null;
  private forceAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private levelBuf: Float32Array<ArrayBuffer>;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];

  private constructor(
    readonly ctx: AudioContext,
    private readonly host: EngineHost
  ) {
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -4;
    limiter.knee.value = 4;
    limiter.ratio.value = 16;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.12;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.levelBuf = new Float32Array(this.analyser.fftSize);
    this.master.connect(limiter);
    limiter.connect(this.analyser);
    this.analyser.connect(ctx.destination);
  }

  static async create(host: EngineHost): Promise<Engine> {
    const ctx = new AudioContext({ latencyHint: "playback" });
    // The stretch worklet only finishes loading on a running context, and browsers keep a
    // context suspended until a click. Call this from a click handler.
    await ctx.resume();
    const engine = new Engine(ctx, host);
    const { decks, perc, echoDelay } = await buildDesk(ctx, engine.master);
    engine.decks = decks;
    engine.perc = perc;
    engine.echoDelay = echoDelay;
    return engine;
  }

  private get deck(): Deck {
    return this.decks[this.active];
  }
  private get other(): Deck {
    return this.decks[1 - this.active];
  }

  /** Begin the set with this track. */
  async start(track: Track) {
    await this.ctx.resume();
    const audio = await this.host.loadAudio(track);
    await this.deck.load(track, audio);
    const at = this.ctx.currentTime + 0.35;
    this.deck.fader.gain.setValueAtTime(1, at);
    this.deck.play(at, track.analysis?.cues.mixIn ?? 0, 1);
    this.armed = null;
    this.loadedNext = null;
    this.forceAt = null;
    this.host.onAdvance(track, null);
    if (!this.timer) this.timer = setInterval(() => void this.tick(), 200);
  }

  /** Bring the next transition forward to the next four-bar line. */
  mixNow() {
    const d = this.deck;
    const a = d.track?.analysis;
    if (!a || this.armed) return;
    const now = this.ctx.currentTime;
    const pos = d.positionAt(now + 2.5);
    const four = (240 / a.bpm) * 4;
    this.forceAt = a.gridStart + Math.ceil((pos - a.gridStart) / four) * four;
    this.host.onLog("Mixing out at the next phrase.");
  }

  stopAll() {
    const now = this.ctx.currentTime;
    for (const d of this.decks) {
      d.fader.gain.cancelScheduledValues(now);
      d.fader.gain.setTargetAtTime(0, now, 0.05);
      d.stop(now + 0.3);
    }
    this.armed = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick() {
    const now = this.ctx.currentTime;
    const d = this.deck;
    const cur = d.track;
    if (!cur?.analysis) return;

    if (this.armed) {
      if (now >= this.armed.sched.ends) {
        const { to, transition } = this.armed;
        this.armed = null;
        this.active = 1 - this.active;
        this.loadedNext = null;
        this.forceAt = null;
        this.host.onAdvance(to, transition);
      }
      return;
    }

    const plan = this.host.next(cur);
    if (!plan || !plan.track.analysis) {
      if (d.positionAt(now) >= cur.analysis.duration - 0.3 && d.playing) {
        d.stop(now);
        this.host.onLog("End of the queue.");
      }
      return;
    }
    const tr = { ...plan.transition };
    if (this.forceAt !== null) tr.outAt = this.forceAt;
    // Too late for the planned point (a slow load, or a queue change): take the next bar that
    // leaves room for the whole move.
    const rateA = d.rateAt(now);
    const lead = preRoll(tr, cur.analysis, rateA) + 1.2;
    let t0 = d.ctxTimeAt(tr.outAt);
    if (t0 - now < lead) {
      const bar = 240 / cur.analysis.bpm;
      const pos = d.positionAt(now + lead);
      tr.outAt = cur.analysis.gridStart + Math.ceil((pos - cur.analysis.gridStart) / bar) * bar;
      t0 = d.ctxTimeAt(tr.outAt);
    }
    const untilStart = t0 - now;

    if (untilStart < 25 && this.loadedNext !== plan.track.id && this.loadingFor !== plan.track.id) {
      this.loadingFor = plan.track.id;
      try {
        const audio = await this.host.loadAudio(plan.track);
        await this.other.load(plan.track, audio);
        this.loadedNext = plan.track.id;
      } catch (e) {
        this.host.onLog(`Could not load ${plan.track.title}: ${e instanceof Error ? e.message : "unknown error"}`);
      } finally {
        this.loadingFor = null;
      }
      return;
    }
    if (this.loadedNext !== plan.track.id) return;
    if (untilStart > lead + 0.6) return;

    // Clamp the overlap to what is left of the outgoing track.
    const left = (cur.analysis.duration - tr.outAt) / rateA;
    const bar = 240 / (cur.analysis.bpm * rateA);
    while (tr.bars > 1 && tr.bars * bar > left - 0.2 && tr.type !== "drum_bridge" && tr.type !== "drop_swap") tr.bars /= 2;

    const sched = scheduleTransition(this.ctx, d, this.other, tr, t0, this.perc, { delay: this.echoDelay }, cur.analysis, plan.track.analysis);
    this.armed = { transition: tr, to: plan.track, sched };
    this.host.onLog(`${cur.title} into ${plan.track.title}: ${tr.reason}.`);
  }

  snapshot(): EngineSnapshot {
    const now = this.ctx.currentTime;
    const d = this.deck;
    this.analyser.getFloatTimeDomainData(this.levelBuf);
    let peak = 0;
    for (let i = 0; i < this.levelBuf.length; i++) peak = Math.max(peak, Math.abs(this.levelBuf[i]));
    let nextIn: number | null = null;
    if (this.armed) nextIn = Math.max(0, this.armed.sched.begins - now);
    const inc = this.armed && now >= this.armed.sched.inStart ? this.other : null;
    return {
      playing: d.playing,
      current: d.track ? { id: d.track.id, position: d.positionAt(now), rate: d.rateAt(now) } : null,
      incoming: inc?.track ? { id: inc.track.id, position: inc.positionAt(now) } : null,
      nextIn,
      transitioning: Boolean(this.armed && now >= this.armed.sched.begins),
      level: peak,
    };
  }

  /** Capture the master output, for keeping a set. */
  startRecording() {
    if (this.recorder) return;
    const dest = this.ctx.createMediaStreamDestination();
    this.analyser.connect(dest);
    this.chunks = [];
    this.recorder = new MediaRecorder(dest.stream);
    this.recorder.ondataavailable = (e) => {
      if (e.data.size) this.chunks.push(e.data);
    };
    this.recorder.start(1000);
  }

  stopRecording(): Promise<Blob | null> {
    const rec = this.recorder;
    if (!rec) return Promise.resolve(null);
    return new Promise((resolve) => {
      rec.onstop = () => resolve(new Blob(this.chunks, { type: rec.mimeType }));
      rec.stop();
      this.recorder = null;
    });
  }

  get recording(): boolean {
    return Boolean(this.recorder);
  }
}

/** Build two decks, the echo bus and the percussion voice on a context. */
export async function buildDesk(ctx: BaseAudioContext, out: AudioNode, deckCount = 2) {
  const echoIn = ctx.createGain();
  const echoDelay = ctx.createDelay(2);
  echoDelay.delayTime.value = 0.36;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.55;
  const echoTone = ctx.createBiquadFilter();
  echoTone.type = "highpass";
  echoTone.frequency.value = 300;
  echoIn.connect(echoDelay);
  echoDelay.connect(echoTone);
  echoTone.connect(feedback);
  feedback.connect(echoDelay);
  echoTone.connect(out);

  // The library normally builds its worklet from its own source text, which a bundler has
  // rewritten by the time it runs here. Pointing it at an untouched copy of the file avoids that.
  const url = workletUrl();
  if (url) (SignalsmithStretch as unknown as { moduleUrl?: string }).moduleUrl = url;
  const decks: Deck[] = [];
  for (let i = 0; i < deckCount; i++) {
    const stretch = (await SignalsmithStretch(ctx, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    })) as unknown as StretchNode;
    decks.push(new Deck(ctx, stretch, out, echoIn));
  }
  const percBus = ctx.createGain();
  percBus.gain.value = 0.8;
  percBus.connect(out);
  return { decks, perc: new Percussion(ctx, percBus), echoDelay };
}
