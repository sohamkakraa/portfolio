/** Browser-side test harness: renders transitions offline and reports what came out. */
import { analyseSamples } from "../../lib/dj/analysis";
import { buildDesk, scheduleTransition } from "../../lib/dj/engine";
import { candidates } from "../../lib/dj/planner";
import type { Track, Transition } from "../../lib/dj/types";
import { synthTrack } from "./synth";

const SR = 44100;

function onsets(x: Float32Array, from: number, to: number): number[] {
  // Kick attacks: low-passed envelope crossing a threshold on the way up.
  const out: number[] = [];
  let lp = 0;
  let env = 0;
  let armed = true;
  const a = Math.exp((-2 * Math.PI * 120) / SR);
  for (let i = Math.floor(from * SR); i < Math.min(x.length, Math.floor(to * SR)); i++) {
    lp = a * lp + (1 - a) * x[i];
    env = Math.max(Math.abs(lp), env * 0.9995);
    if (armed && Math.abs(lp) > 0.12 && env <= Math.abs(lp) + 1e-9) {
      out.push(i / SR);
      armed = false;
    }
    if (!armed && env < 0.05) armed = true;
  }
  return out;
}

async function syncTest() {
  const ctx = new OfflineAudioContext(2, SR * 12, SR);
  const { decks } = await buildDesk(ctx, ctx.destination);
  const x = synthTrack({ bpm: 120, rootMidi: 57, minor: true, bars: 16, introBars: 16, outroBars: 0 });
  const results: Record<string, number> = {};
  const d = decks[0];
  await d.load({ id: "x", title: "x", artist: "", hasAudio: true }, [x]);
  d.fader.gain.setValueAtTime(1, 0);
  const rate = 1.06;
  d.play(1, 2.0, rate); // position 2.0 s is a beat at 120 bpm
  await Promise.all(decks.map((d) => d.flush()));
  const buf = await ctx.startRendering();
  const got = onsets(buf.getChannelData(0), 0.9, 6);
  const expected = got.map((_, k) => 1 + (k * 0.5) / rate);
  const errs = got.map((t, k) => (t - expected[k]) * 1000);
  results.firstOnsetMs = errs[0];
  results.maxAbsMs = Math.max(...errs.map(Math.abs));
  results.count = got.length;
  return results;
}

async function transitionTest() {
  const specs = [
    { title: "A", bpm: 126, rootMidi: 57, minor: true, bars: 64, introBars: 16, outroBars: 16 },
    { title: "B", bpm: 122, rootMidi: 57, minor: true, bars: 64, introBars: 16, outroBars: 16 },
    { title: "C", bpm: 98, rootMidi: 60, minor: false, bars: 48, introBars: 8, outroBars: 8 },
  ];
  const audio = specs.map((s, i) => synthTrack({ ...s, seed: i + 3 }));
  const tracks: Track[] = specs.map((s, i) => ({ id: s.title, title: s.title, artist: "", hasAudio: true, analysis: analyseSamples([audio[i]], SR) }));
  const out: unknown[] = [];
  const pairs: [number, number][] = [[0, 1], [0, 2]];
  for (const [ia, ib] of pairs) {
    for (const c of candidates(tracks[ia], tracks[ib])) {
      const tr: Transition = { fromId: tracks[ia].id, toId: tracks[ib].id, ...c };
      const a = tracks[ia].analysis!;
      const b = tracks[ib].analysis!;
      const lead = 12;
      const ctx = new OfflineAudioContext(2, SR * 70, SR);
      const master = ctx.createGain();
      master.gain.value = 0.9;
      master.connect(ctx.destination);
      const { decks, perc, echoDelay } = await buildDesk(ctx, master);
      await decks[0].load(tracks[ia], [audio[ia]]);
      await decks[1].load(tracks[ib], [audio[ib]]);
      decks[0].fader.gain.setValueAtTime(1, 0);
      decks[0].play(0.5, tr.outAt - lead, 1);
      const t0 = 0.5 + lead;
      const sched = scheduleTransition(ctx, decks[0], decks[1], tr, t0, perc, { delay: echoDelay }, a, b);
      await Promise.all(decks.map((d) => d.flush()));
      const buf = await ctx.startRendering();
      const x = buf.getChannelData(0);
      const rms = (from: number, to: number) => {
        let s = 0;
        let n = 0;
        for (let i = Math.floor(from * SR); i < Math.min(x.length, Math.floor(to * SR)); i++) {
          s += x[i] * x[i];
          n++;
        }
        return Math.sqrt(s / Math.max(1, n));
      };
      let peak = 0;
      for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
      // Quietest half second anywhere from the start of the move to ten seconds after it.
      let quietest = Infinity;
      for (let t = sched.begins; t < sched.ends + 10; t += 0.5) quietest = Math.min(quietest, rms(t, t + 0.5));
      // Flam check for beatmatched moves: kicks through the overlap should stay one beat apart.
      let worstGapMs = 0;
      if (["bass_swap", "blend", "filter_fade", "mashup"].includes(tr.type)) {
        const on = onsets(x, sched.inStart, sched.ends);
        const beat = 60 / a.bpm;
        for (let i = 1; i < on.length; i++) {
          const g = on[i] - on[i - 1];
          const off = Math.abs(g - Math.round(g / beat) * beat) * 1000;
          worstGapMs = Math.max(worstGapMs, off);
        }
      }
      out.push({
        pair: `${tracks[ia].title}>${tracks[ib].title}`,
        type: tr.type,
        bars: tr.bars,
        outAt: +tr.outAt.toFixed(1),
        peak: +peak.toFixed(2),
        before: +rms(t0 - 8, t0 - 4).toFixed(3),
        during: +rms(sched.begins, sched.ends + 0.5).toFixed(3),
        after: +rms(sched.ends + 4, sched.ends + 8).toFixed(3),
        quietest: +quietest.toFixed(3),
        worstGapMs: +worstGapMs.toFixed(1),
        span: +(sched.ends - sched.begins).toFixed(2),
      });
    }
  }
  return out;
}

(window as unknown as Record<string, unknown>).runDjTests = async () => ({ sync: await syncTest(), transitions: await transitionTest() });
