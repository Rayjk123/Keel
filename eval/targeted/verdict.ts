// One verdict per declared comparison, counting each task once however many times it was repeated.
import { random, type Plan } from "./plan.ts";

export type Row = {
  model: string;
  task: string;
  round: number;
  setup: string;
  valid: boolean;
  passed: boolean;
  requests: number;
  tokens: number | null;
  ms: number;
};
export type Verdict = {
  model: string;
  label: string;
  tasks: number;
  lift: number;
  low: number;
  high: number;
  up: number;
  down: number;
  p: number;
  adjusted: number;
  result: "better" | "worse" | "no clear difference" | "incomplete";
  requests: number;
  tokens: number | null;
  seconds: number;
  notice: number | null;
};

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function signFlip(diffs: number[], draws = 20_000) {
  const moved = diffs.filter((d) => Math.abs(d) > 1e-12);
  if (!moved.length) return 1;
  const observed = Math.abs(moved.reduce((a, b) => a + b, 0)) - 1e-9;
  let extreme = 0;
  if (moved.length <= 16) {
    const total = 2 ** moved.length;
    for (let mask = 0; mask < total; mask++) {
      let sum = 0;
      for (let i = 0; i < moved.length; i++) sum += mask & (1 << i) ? moved[i] : -moved[i];
      if (Math.abs(sum) >= observed) extreme++;
    }
    return extreme / total;
  }
  const next = random(7);
  for (let n = 0; n < draws; n++) {
    let sum = 0;
    for (const d of moved) sum += next() < 0.5 ? d : -d;
    if (Math.abs(sum) >= observed) extreme++;
  }
  return (extreme + 1) / (draws + 1);
}

export function interval(diffs: number[], draws = 5000): [number, number] {
  const next = random(11);
  const means = Array.from({ length: draws }, () =>
    mean(diffs.map(() => diffs[Math.floor(next() * diffs.length)])),
  ).sort((a, b) => a - b);
  return [means[Math.floor(draws * 0.025)], means[Math.ceil(draws * 0.975) - 1]];
}

export function holm(ps: number[]) {
  const order = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  const out: number[] = Array(ps.length);
  let floor = 0;
  order.forEach(([p, i], rank) => {
    floor = Math.max(floor, Math.min(1, p * (ps.length - rank)));
    out[i] = floor;
  });
  return out;
}

export function noticeable(
  rates: number[],
  repeats: number,
  cutoff = 0.05,
  draws = 200,
): number | null {
  const next = random(13);
  const share = (p: number) =>
    Array.from({ length: repeats }, () => +(next() < p)).reduce((a, b) => a + b, 0) / repeats;
  for (let gain = 0.1; gain < 1.01; gain += 0.1) {
    let seen = 0;
    for (let i = 0; i < draws; i++) {
      const diffs = rates.map((p) => share(Math.min(1, p + gain)) - share(p));
      if (mean(diffs) > 0 && signFlip(diffs, 1000) <= cutoff) seen++;
    }
    if (seen >= draws * 0.8) return Math.round(gain * 100) / 100;
  }
  return null;
}

export function verdicts(
  rows: Row[],
  plan: Pick<Plan, "compare" | "interaction" | "schedule">,
): Verdict[] {
  const tasks = [...new Set(plan.schedule.map((s) => s.task))];
  const planned = plan.schedule.reduce((n, s) => Math.max(n, s.round), 0);
  const results: Verdict[] = [];
  const models = new Set(plan.schedule.map((s) => s.model));
  for (const model of models) {
    const cell = (setup: string, task: string) =>
      rows.filter((r) => r.valid && r.model === model && r.setup === setup && r.task === task);
    const tests: { label: string; weights: [string, number][] }[] = plan.compare.map(([a, b]) => ({
      label: `${b} against ${a}`,
      weights: [
        [a, -1],
        [b, 1],
      ],
    }));
    if (plan.interaction) {
      const [none, second, first, both] = plan.interaction;
      tests.push({
        label: "extra effect of both together",
        weights: [
          [none, 1],
          [second, -1],
          [first, -1],
          [both, 1],
        ],
      });
    }
    const found = tests.map(({ label, weights }) => {
      const complete = tasks.every((t) => weights.every(([s]) => cell(s, t).length === planned));
      const per = (pick: (r: Row) => number) =>
        complete
          ? tasks.map((t) =>
              weights.reduce((sum, [s, w]) => sum + w * mean(cell(s, t).map(pick)), 0),
            )
          : [];
      const diffs = per((r) => +r.passed);
      const known = weights.every(([s]) =>
        rows.filter((r) => r.model === model && r.setup === s).every((r) => r.tokens !== null),
      );
      const [low, high] = complete ? interval(diffs) : [NaN, NaN];
      return {
        model,
        label,
        tasks: tasks.length,
        lift: complete ? mean(diffs) : NaN,
        low,
        high,
        up: diffs.filter((d) => d > 1e-12).length,
        down: diffs.filter((d) => d < -1e-12).length,
        p: complete ? signFlip(diffs) : NaN,
        adjusted: NaN,
        result: "incomplete" as Verdict["result"],
        requests: complete ? mean(per((r) => r.requests)) : NaN,
        seconds: complete ? mean(per((r) => r.ms / 1000)) : NaN,
        notice:
          complete && weights.length === 2
            ? noticeable(
                tasks.map((t) => mean(cell(weights[0][0], t).map((r) => +r.passed))),
                planned,
                0.05 / (tests.length * models.size),
              )
            : null,
        tokens: complete && known ? mean(per((r) => r.tokens!)) : null,
      };
    });
    results.push(...found);
  }
  holm(results.map((r) => (Number.isFinite(r.p) ? r.p : 1))).forEach((p, i) => {
    const r = results[i];
    if (!Number.isFinite(r.p)) return;
    r.adjusted = p;
    r.result = p > 0.05 ? "no clear difference" : r.lift > 0 ? "better" : "worse";
  });
  return results;
}
