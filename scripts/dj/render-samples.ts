/**
 * Renders short demo mixes offline from real audio files, so a person can listen to what the
 * engine does. Each track is given its own deck because an offline render cannot reload decks.
 */
import { analyseSamples } from "../../lib/dj/analysis";
import { buildDesk, scheduleTransition } from "../../lib/dj/engine";
import { parseFileName } from "../../lib/dj/library";
import { OVERLAPS, exitNear, planTransition } from "../../lib/dj/planner";
import type { Track, TransitionType } from "../../lib/dj/types";

const SR = 44100;
const loaded = new Map<string, { track: Track; audio: Float32Array[] }>();

async function load(name: string) {
  if (loaded.has(name)) return loaded.get(name)!;
  const ctx = new OfflineAudioContext(2, 1, SR);
  const buf = await ctx.decodeAudioData(await (await fetch(`/music/${encodeURIComponent(name)}`)).arrayBuffer());
  const audio = [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)];
  const { title, artist } = parseFileName(name);
  const track: Track = { id: name, title, artist, hasAudio: true, analysis: analyseSamples(audio, SR) };
  const entry = { track, audio };
  loaded.set(name, entry);
  return entry;
}

async function analyseAll(names: string[]) {
  const rows = [];
  for (const n of names) {
    const { track } = await load(n);
    const a = track.analysis!;
    const bar = 240 / a.bpm;
    rows.push({
      title: track.title,
      bpm: a.bpm,
      conf: +a.bpmConfidence.toFixed(2),
      key: a.camelot,
      keyConf: +a.keyConfidence.toFixed(2),
      energy: a.energy,
      mins: +(a.duration / 60).toFixed(1),
      sections: a.sections.map((s) => `${s.kind}:${Math.round((s.end - s.start) / bar)}`).join(" "),
    });
  }
  return rows;
}

/** A mini-mix: about `stay` seconds of each track between transitions. */
async function renderMix(names: string[], stay: number, force: (TransitionType | undefined)[] = []) {
  const entries = [];
  for (const n of names) entries.push(await load(n));
  const total = Math.ceil(names.length * (stay * 1.6 + 70) + 30);
  // Channels 0 and 1 carry the mix. Each deck also gets a channel of its own, taken before its
  // EQ and fader, so the checker can compare the two tracks' kicks during an overlap.
  const N = names.length;
  const ctx = new OfflineAudioContext(2 + N, SR * total, SR);
  ctx.destination.channelCount = 2 + N;
  ctx.destination.channelInterpretation = "discrete";
  const bus = ctx.createChannelMerger(2 + N);
  bus.connect(ctx.destination);
  const master = ctx.createGain();
  master.gain.value = 0.9;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -4;
  limiter.knee.value = 4;
  limiter.ratio.value = 16;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.12;
  master.connect(limiter);
  const split = ctx.createChannelSplitter(2);
  limiter.connect(split);
  split.connect(bus, 0, 0);
  split.connect(bus, 1, 1);
  const { decks, perc, echoDelay } = await buildDesk(ctx, master, names.length);
  for (let i = 0; i < N; i++) {
    await decks[i].load(entries[i].track, entries[i].audio);
    decks[i].tap.connect(bus, 0, 2 + i);
  }

  const notes: string[] = [];
  const timeline: { from: string; to: string; deck: number; type: TransitionType; bars: number; begins: number; inStart: number; ends: number; bpm: number }[] = [];
  const first = entries[0].track.analysis!;
  // Start the first track a little before its exit so the sample gets to the point.
  let ownsFrom = 0.5;
  const recent: TransitionType[] = [];
  let endTime = 0;
  for (let i = 0; i < names.length; i++) {
    const A = entries[i].track;
    const a = A.analysis!;
    const bar = 240 / a.bpm;
    const phrase = bar * 8;
    if (i === 0) {
      const startPos = Math.max(first.cues.mixIn, first.gridStart + Math.round((first.cues.hook - first.gridStart) / phrase) * phrase - phrase);
      decks[0].fader.gain.setValueAtTime(0, 0);
      decks[0].fader.gain.linearRampToValueAtTime(1, 0.6);
      decks[0].play(0.5, startPos, 1);
    }
    if (i === names.length - 1) {
      endTime = ownsFrom + stay * 0.7;
      decks[i].fader.gain.setValueAtTime(1, endTime - 4);
      decks[i].fader.gain.linearRampToValueAtTime(0, endTime);
      break;
    }
    const B = entries[i + 1].track;
    const tr = planTransition(A, B, { type: force[i] }, recent);
    recent.push(tr.type);
    const posNow = decks[i].positionAt(ownsFrom);
    // Stay for about `stay` seconds, but leave where the music says to: after a strong section.
    const room = tr.bars * bar + 1;
    // An overlap ends where the strong section ends; a cut or a bridge starts there. Either way
    // the listener gets about `stay` seconds of the track on its own first.
    const lead = OVERLAPS.includes(tr.type) ? tr.bars * bar : 0;
    const exit = exitNear(a, posNow + stay * 0.6 + lead, posNow + stay + lead, Math.min(posNow + stay * 1.6 + lead, a.duration - room));
    const outAt = exit - lead;
    tr.outAt = outAt;
    const t0 = decks[i].ctxTimeAt(outAt);
    const sched = scheduleTransition(ctx, decks[i], decks[i + 1], tr, t0, perc, { delay: echoDelay }, a, B.analysis!);
    const stamp = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
    notes.push(`${stamp(sched.begins)} to ${stamp(sched.ends)}  ${A.title} into ${B.title}: ${tr.reason}`);
    timeline.push({ from: A.title, to: B.title, deck: i, type: tr.type, bars: tr.bars, begins: sched.begins, inStart: sched.inStart, ends: sched.ends, bpm: a.bpm * decks[i].rateAt(sched.begins) });
    ownsFrom = sched.ends;
  }
  await Promise.all(decks.map((d) => d.flush()));
  const buf = await ctx.startRendering();
  const n = Math.min(buf.length, Math.ceil(endTime * SR));
  const l = buf.getChannelData(0);
  const r = buf.getChannelData(1);
  const pcm = new Int16Array(n * 2);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
    pcm[i * 2] = Math.max(-1, Math.min(1, l[i])) * 32767;
    pcm[i * 2 + 1] = Math.max(-1, Math.min(1, r[i])) * 32767;
  }
  const save = (window as unknown as { savePcm: (which: string, b64: string) => Promise<void> }).savePcm;
  const send = async (which: string, data: Int16Array) => {
    const bytes = new Uint8Array(data.buffer);
    const CH = 3 * 256 * 1024;
    for (let o = 0; o < bytes.length; o += CH) {
      let bin = "";
      const part = bytes.subarray(o, Math.min(bytes.length, o + CH));
      for (let k = 0; k < part.length; k += 0x8000) bin += String.fromCharCode(...part.subarray(k, k + 0x8000));
      await save(which, btoa(bin));
    }
  };
  await send("mix", pcm);
  // Deck channels at a quarter of the rate: plenty for kick timing, and a quarter of the bytes.
  const Q = 4;
  const m = Math.floor(n / Q);
  const stems = new Int16Array(m * N);
  for (let d = 0; d < N; d++) {
    const ch = buf.getChannelData(2 + d);
    for (let i = 0; i < m; i++) {
      const v = (ch[i * Q] + ch[i * Q + 1] + ch[i * Q + 2] + ch[i * Q + 3]) / 4;
      stems[i * N + d] = Math.max(-1, Math.min(1, v)) * 32767;
    }
  }
  await send("stems", stems);
  return { seconds: n / SR, peak: +peak.toFixed(2), notes, timeline };
}

Object.assign(window, { analyseAll, renderMix });
