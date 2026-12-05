"use client";

import { useEffect, useRef } from "react";
import type { SectionKind, TrackAnalysis } from "@/lib/dj/types";

const TONE: Record<SectionKind, string> = {
  intro: "rgba(244,241,234,0.28)",
  outro: "rgba(244,241,234,0.28)",
  verse: "rgba(244,241,234,0.55)",
  build: "#6ea8d4",
  breakdown: "rgba(110,168,212,0.55)",
  drop: "#d6a85a",
};

/** The whole track at a glance: loudness, sections by colour, where we are and where we leave. */
export default function Waveform({ analysis, position, outAt, height = 72 }: { analysis: TrackAnalysis; position: number; outAt?: number; height?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth;
    const h = height;
    if (canvas.width !== w * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const g = canvas.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const n = analysis.waveform.length;
    const bw = w / n;
    let si = 0;
    for (let i = 0; i < n; i++) {
      const t = (i / n) * analysis.duration;
      while (si < analysis.sections.length - 1 && t >= analysis.sections[si].end) si++;
      const amp = Math.max(0.04, analysis.waveform[i]) * (h / 2 - 2);
      g.globalAlpha = t < position ? 0.35 : 1;
      g.fillStyle = TONE[analysis.sections[si]?.kind ?? "verse"];
      g.fillRect(i * bw, h / 2 - amp, Math.max(1, bw - 0.5), amp * 2);
    }
    g.globalAlpha = 1;
    if (outAt !== undefined) {
      const x = (outAt / analysis.duration) * w;
      g.fillStyle = "#6ea8d4";
      g.fillRect(x, 0, 2, h);
    }
    const px = (position / analysis.duration) * w;
    g.fillStyle = "#f4f1ea";
    g.fillRect(px - 1, 0, 2, h);
  }, [analysis, position, outAt, height]);
  return <canvas ref={ref} className="dj-wave" style={{ height }} aria-hidden />;
}
