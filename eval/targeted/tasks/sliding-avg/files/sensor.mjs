import { SlidingAvg } from "./window.mjs";

export function smooth(readings, windowSize) {
  const avg = new SlidingAvg(windowSize);
  return readings.map(r => { avg.add(r); return avg.avg(); });
}
