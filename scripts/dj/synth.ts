/** Synthetic tracks with a known tempo, key and arrangement, for testing analysis and mixing. */
export interface SynthSpec { bpm: number; rootMidi: number; minor: boolean; bars: number; introBars: number; outroBars: number; breakAt?: number; seed?: number }

export function synthTrack(spec: SynthSpec, sr = 44100): Float32Array {
  const beat = 60 / spec.bpm;
  const total = Math.floor(spec.bars * 4 * beat * sr);
  const out = new Float32Array(total);
  const hz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
  const third = spec.minor ? 3 : 4;
  // i - iv - v - i in minor, I - V - vi - IV in major.
  const prog = spec.minor ? [0, 5, 7, 0] : [0, 7, 9, 5];
  const quality = spec.minor ? [third, 3, 3, 3] : [4, 4, 3, 4];
  let rnd = spec.seed ?? 1;
  const rand = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let bar = 0; bar < spec.bars; bar++) {
    const intro = bar < spec.introBars;
    const outro = bar >= spec.bars - spec.outroBars;
    const brk = spec.breakAt !== undefined && bar >= spec.breakAt && bar < spec.breakAt + 8;
    const full = !intro && !outro && !brk;
    const chord = prog[bar % 4];
    const q = quality[bar % 4];
    for (let b = 0; b < 4; b++) {
      const t0 = Math.floor((bar * 4 + b) * beat * sr);
      // Kick on every beat except in the breakdown.
      if (!brk) for (let i = 0; i < sr * 0.22 && t0 + i < total; i++) {
        const t = i / sr;
        const f = 45 + 110 * Math.exp(-t * 28);
        out[t0 + i] += 0.8 * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 14) * (b === 0 ? 1.1 : 1);
      }
      // Off-beat hat.
      const th = t0 + Math.floor(beat * 0.5 * sr);
      for (let i = 0; i < sr * 0.04 && th + i < total; i++) out[th + i] += 0.15 * rand() * Math.exp(-i / (sr * 0.012));
      // Bass and chords only in the full sections, pads in the breakdown.
      const dur = Math.floor(beat * sr);
      for (let i = 0; i < dur && t0 + i < total; i++) {
        const t = i / sr;
        const env = Math.min(1, t * 200) * Math.exp(-t * 3);
        if (full) out[t0 + i] += 0.35 * Math.sin(2 * Math.PI * hz(spec.rootMidi - 24 + chord) * t) * env;
        if (full || brk) {
          const g = full ? 0.1 : 0.14;
          for (const iv of [0, q, 7, 12]) out[t0 + i] += g * Math.sin(2 * Math.PI * hz(spec.rootMidi + chord + iv) * t) * env;
        }
      }
    }
  }
  return out;
}

export function wavBytes(x: Float32Array, sr = 44100): Uint8Array {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + x.length * 2, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i] * 0.7)) * 32767, true);
  return new Uint8Array(buf);
}
