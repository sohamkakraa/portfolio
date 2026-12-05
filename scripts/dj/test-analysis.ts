import { analyseSamples } from "../../lib/dj/analysis";
import { synthTrack } from "./synth";

const cases = [
  { name: "A minor 126", bpm: 126, rootMidi: 57, minor: true, bars: 96, introBars: 16, outroBars: 16, breakAt: 48, want: "8A" },
  { name: "C major 100", bpm: 100, rootMidi: 60, minor: false, bars: 64, introBars: 8, outroBars: 8, want: "8B" },
  { name: "F# minor 128.5", bpm: 128.5, rootMidi: 54, minor: true, bars: 96, introBars: 16, outroBars: 16, breakAt: 40, want: "11A" },
  { name: "G major 93", bpm: 93, rootMidi: 55, minor: false, bars: 56, introBars: 8, outroBars: 8, want: "9B" },
];
let fail = 0;
for (const c of cases) {
  const t0 = Date.now();
  const a = analyseSamples([synthTrack(c)], 44100);
  const bar = 240 / c.bpm;
  const okBpm = Math.abs(a.bpm - c.bpm) < 0.06;
  const okKey = a.camelot === c.want;
  const gridErr = Math.abs(((a.gridStart / bar) % 1 + 0.5) % 1 - 0.5) * bar;
  const okGrid = gridErr < 0.008;
  const phraseOk = Math.abs((a.gridStart / (bar * 8)) % 1) < 0.02 || Math.abs((a.gridStart / (bar * 8)) % 1) > 0.98;
  if (!okBpm || !okKey || !okGrid || !phraseOk) fail++;
  console.log(`${okBpm && okKey && okGrid && phraseOk ? "ok  " : "FAIL"} ${c.name}: bpm ${a.bpm} (conf ${a.bpmConfidence.toFixed(2)}), key ${a.camelot} want ${c.want}, grid ${a.gridStart.toFixed(3)}s err ${(gridErr * 1000).toFixed(0)}ms phrase ${phraseOk}, energy ${a.energy}, ${Date.now() - t0}ms`);
  console.log("     sections:", a.sections.map((s) => `${s.kind}@${(s.start / bar).toFixed(0)}-${(s.end / bar).toFixed(0)}`).join(" "), "| mixOut bar", (a.cues.mixOut / bar).toFixed(1), "drop bar", a.cues.drop === null ? "-" : (a.cues.drop / bar).toFixed(1));
}
process.exit(fail ? 1 : 0);
