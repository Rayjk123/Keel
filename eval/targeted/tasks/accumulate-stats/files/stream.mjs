import { Stats } from "./stats.mjs";

export function summarize(values) {
  const s = new Stats();
  for (const v of values) s.add(v);
  return { mean: s.mean(), min: s.min(), max: s.max(), count: s.count() };
}
