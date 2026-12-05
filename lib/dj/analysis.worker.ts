import { analyseSamples } from "./analysis";

/** Analysis takes a few seconds per track, so it runs off the main thread. */
self.onmessage = (e: MessageEvent<{ id: number; channels: Float32Array[]; sampleRate: number }>) => {
  const { id, channels, sampleRate } = e.data;
  try {
    (self as unknown as Worker).postMessage({ id, analysis: analyseSamples(channels, sampleRate) });
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: err instanceof Error ? err.message : "analysis failed" });
  }
};
