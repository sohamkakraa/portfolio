/**
 * Renders short demo mixes offline from real audio files, so a person can listen to what the
 * engine does. Each track is given its own deck because an offline render cannot reload decks.
 */
import { analyseSamples } from "../../lib/dj/analysis";
import { buildDesk, scheduleTransition } from "../../lib/dj/engine";
import { parseFileName } from "../../lib/dj/library";
import { planTransition } from "../../lib/dj/planner";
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
  const total = Math.ceil(names.length * (stay + 45) + 30);
  const ctx = new OfflineAudioContext(2, SR * total, SR);
  const master = ctx.createGain();
  master.gain.value = 0.9;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -4;
  limiter.knee.value = 4;
  limiter.ratio.value = 16;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.12;
  master.connect(limiter);
  limiter.connect(ctx.destination);
  const { decks, perc, echoDelay } = await buildDesk(ctx, master, names.length);
  for (let i = 0; i < names.length; i++) await decks[i].load(entries[i].track, entries[i].audio);

  const notes: string[] = [];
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
    let outAt = a.gridStart + Math.ceil((posNow + stay - a.gridStart) / phrase) * phrase;
    const room = tr.bars * bar + 1;
    while (outAt + room > a.duration && outAt - phrase > posNow + 8) outAt -= phrase;
    tr.outAt = outAt;
    const t0 = decks[i].ctxTimeAt(outAt);
    const sched = scheduleTransition(ctx, decks[i], decks[i + 1], tr, t0, perc, { delay: echoDelay }, a, B.analysis!);
    const stamp = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
    notes.push(`${stamp(sched.begins)} to ${stamp(sched.ends)}  ${A.title} into ${B.title}: ${tr.reason}`);
    ownsFrom = sched.ends;
  }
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
  const bytes = new Uint8Array(pcm.buffer);
  const save = (window as unknown as { savePcm: (b64: string) => Promise<void> }).savePcm;
  const CH = 3 * 256 * 1024;
  for (let o = 0; o < bytes.length; o += CH) {
    let bin = "";
    const part = bytes.subarray(o, Math.min(bytes.length, o + CH));
    for (let k = 0; k < part.length; k += 0x8000) bin += String.fromCharCode(...part.subarray(k, k + 0x8000));
    await save(btoa(bin));
  }
  return { seconds: n / SR, peak: +peak.toFixed(2), notes };
}

Object.assign(window, { analyseAll, renderMix });
