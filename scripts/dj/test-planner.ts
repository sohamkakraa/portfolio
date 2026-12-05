import { analyseSamples } from "../../lib/dj/analysis";
import { candidates, planSet } from "../../lib/dj/planner";
import type { Track } from "../../lib/dj/types";
import { synthTrack } from "./synth";

const specs = [
  { title: "House A", bpm: 126, rootMidi: 57, minor: true, bars: 96, introBars: 16, outroBars: 16, breakAt: 48 },
  { title: "House B", bpm: 124, rootMidi: 57, minor: true, bars: 96, introBars: 16, outroBars: 16, breakAt: 40 },
  { title: "House C", bpm: 128, rootMidi: 52, minor: true, bars: 96, introBars: 16, outroBars: 16 },
  { title: "Bolly 100", bpm: 100, rootMidi: 60, minor: false, bars: 64, introBars: 8, outroBars: 8 },
  { title: "Pop 104", bpm: 104, rootMidi: 55, minor: false, bars: 64, introBars: 4, outroBars: 8 },
  { title: "Punjabi 93", bpm: 93, rootMidi: 62, minor: true, bars: 56, introBars: 8, outroBars: 8 },
];
const tracks: Track[] = specs.map((s, i) => ({ id: `t${i}`, title: s.title, artist: "Test", hasAudio: true, analysis: analyseSamples([synthTrack({ ...s, seed: i + 1 })], 44100) }));
for (const t of tracks) console.log(t.title, t.analysis!.bpm, t.analysis!.camelot, "E" + t.analysis!.energy);
console.log("\nHouse A -> House B:", candidates(tracks[0], tracks[1]).map((c) => `${c.type}:${c.score.toFixed(2)}`).join(" "));
console.log("House A -> Bolly 100:", candidates(tracks[0], tracks[3]).map((c) => `${c.type}:${c.score.toFixed(2)}`).join(" "));
const plan = planSet(tracks, { description: "", phase: "build" });
console.log("\nOrder:", plan.order.map((id) => tracks.find((t) => t.id === id)!.title).join(" > "));
let bad = 0;
for (const tr of plan.transitions) {
  const A = tracks.find((t) => t.id === tr.fromId)!.analysis!;
  const B = tracks.find((t) => t.id === tr.toId)!.analysis!;
  const onGrid = (a: typeof A, t: number) => Math.abs((((t - a.gridStart) / (240 / a.bpm)) % 1 + 1.5) % 1 - 0.5) < 0.02;
  const ok = onGrid(A, tr.outAt) && onGrid(B, tr.inAt) && tr.outAt + tr.bars * 240 / A.bpm <= A.duration + 0.5 && tr.inAt >= 0;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${tr.type} ${tr.bars} bars, out ${tr.outAt.toFixed(1)}s in ${tr.inAt.toFixed(1)}s rate ${tr.inRate.toFixed(3)} :: ${tr.reason}`);
}
process.exit(bad ? 1 : 0);
