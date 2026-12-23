import { transitions } from "./transitions.ts";
import { profile, type Profile } from "../config.ts";
import { registry } from "../features/registry.ts";
import { interaction } from "./interaction.ts";

export const scenarios = ["lookup", "format", "recover", "memory"] as const;
type Definition = {
  base: Profile;
  models: string[];
  tasks: string[];
  repetitions: number;
  seed: number;
  sweep: Record<string, unknown[]>;
};
export type Row = {
  model: string;
  task: string;
  round: number;
  levels: number[];
  passed: boolean;
  draft: boolean | null;
  missing?: number;
  input: number;
  output: number;
  requests: number;
  ms: number;
};
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );
const unique = (xs: unknown[]) => new Set(xs.map(canonical)).size === xs.length;
export function allowed(path: string) {
  return (
    registry.some((r) => r.path === path) ||
    /^features\.context_management\.(control|strategy|threshold|fallbackThreshold)$/.test(path) ||
    /^features\.working_memory\.(control|capacity|architecture)$/.test(path) ||
    /^recovery\.(strategy|attempts|trigger|protocol)$/.test(path)
  );
}
export function set(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  for (const key of parts.slice(0, -1)) {
    const obj = (target[key] ??= {});
    if (typeof obj !== "object" || Array.isArray(obj))
      throw Error("Cannot vary a subfield of " + key);
    target = obj as Record<string, unknown>;
  }
  if (value === null) delete target[parts.at(-1)!];
  else target[parts.at(-1)!] = structuredClone(value);
}
export function design(input: unknown, cases?: ReadonlyMap<string, unknown>) {
  const d = input as Definition;
  if (
    !d ||
    typeof d !== "object" ||
    Object.keys(d).some(
      (k) => !["base", "models", "tasks", "repetitions", "seed", "sweep"].includes(k),
    )
  )
    throw Error("Invalid experiment");
  if (
    !Array.isArray(d.models) ||
    !d.models.length ||
    !unique(d.models) ||
    d.models.some(
      (m) =>
        typeof m !== "string" ||
        !/^(scripted|ollama\/[A-Za-z0-9._:/-]+)$/.test(m) ||
        /cloud/i.test(m),
    )
  )
    throw Error("Invalid models");
  if (
    !Array.isArray(d.tasks) ||
    !d.tasks.length ||
    !unique(d.tasks) ||
    d.tasks.some((t) => (cases ? !cases.has(t) : !scenarios.some((s) => s === t)))
  )
    throw Error("Invalid tasks");
  if (
    !Number.isInteger(d.repetitions) ||
    d.repetitions < 1 ||
    d.repetitions > 50 ||
    !Number.isSafeInteger(d.seed) ||
    d.seed < 0 ||
    d.seed > 0xffffffff
  )
    throw Error("Invalid repetitions or seed");
  if (
    d.base === null ||
    typeof d.base !== "object" ||
    Array.isArray(d.base) ||
    Object.keys(d.base).some(
      (k) =>
        ![
          "features",
          "tools",
          "systemPrompt",
          "textReplies",
          "completionPolicy",
          "activation",
          "recovery",
          "resourceFeedback",
          "contextWindow",
          "loopRepeats",
          "staleSteps",
        ].includes(k),
    )
  )
    throw Error("Unsafe experiment base");
  if (!d.sweep || Array.isArray(d.sweep) || typeof d.sweep !== "object")
    throw Error("Invalid sweep");
  const axes = Object.keys(d.sweep).sort();
  let size = d.tasks.length * d.repetitions * d.models.length;
  if (axes.length > 10 || (!axes.length && !cases)) throw Error("Use 1–10 axes");
  for (const key of axes) {
    const values = d.sweep[key];
    if (
      !allowed(key) ||
      axes.some((k) => k.startsWith(key + ".")) ||
      !Array.isArray(values) ||
      values.length < 2 ||
      !unique(values)
    )
      throw Error("Invalid axis " + key);
    for (let i = 0; i < values.length; i++) {
      if (!Object.hasOwn(values, i) || values[i] === undefined) throw Error("Invalid axis " + key);
    }
    size *= values.length;
  }
  if (size > 4096) throw Error("Sweep exceeds 4096 trials");
  const conditions = axes
    .reduce<number[][]>((acc, k) => acc.flatMap((xs) => d.sweep[k].map((_, i) => [...xs, i])), [[]])
    .map((levels) => {
      const raw = structuredClone(d.base);
      axes.forEach((k, i) => set(raw, k, d.sweep[k][levels[i]]));
      const p = profile(raw);
      if (
        p.features?.native_tools === false ||
        p.features?.execution_budgets === false ||
        p.features?.test_feedback ||
        p.features?.verification_graph ||
        p.verificationGraph ||
        p.verify ||
        p.testCommand
      )
        throw Error("Lab requires native tools, budgets and no command execution");
      return { levels, profile: p };
    });
  if (
    d.sweep.systemPrompt?.includes("shared") &&
    d.sweep.systemPrompt.some((p) => p === "default" || p === null)
  )
    throw Error("default and shared are the same prompt with native tools");
  if (!unique(conditions.map((x) => x.profile))) throw Error("Duplicate conditions");
  let seed = d.seed;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const schedule = [];
  for (let round = 1; round <= d.repetitions; round++)
    for (const model of d.models)
      for (const task of d.tasks) {
        const order = conditions.map((_, i) => i);
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [order[j], order[i]] = [order[i], order[j]];
        }
        for (const index of order) schedule.push({ model, task, round, index });
      }
  return { axes, conditions, schedule };
}
export function analysis(rows: Row[], plan: ReturnType<typeof design>) {
  const id = (r: Pick<Row, "model" | "task" | "round" | "levels">) =>
    JSON.stringify([r.model, r.task, r.round, r.levels]);
  const expected = new Set(
    plan.schedule.map((x) => id({ ...x, levels: plan.conditions[x.index].levels })),
  );
  for (const r of rows)
    if (
      !expected.delete(id(r)) ||
      typeof r.passed !== "boolean" ||
      (r.draft !== null && typeof r.draft !== "boolean")
    )
      throw Error("Unexpected or duplicate trial");
  if (expected.size) throw Error("Incomplete experiment");
  const { axes, conditions } = plan;
  const results = [];
  for (const model of new Set(rows.map((r) => r.model)))
    for (const task of new Set(rows.map((r) => r.task))) {
      const selected = rows.filter((r) => r.model === model && r.task === task);
      const cells = conditions.map(({ levels }) => {
        const group = selected.filter((r) => r.levels.every((l, i) => l === levels[i]));
        return {
          levels,
          n: group.length,
          passed: group.filter((r) => r.passed).length,
          ...transitions(group),
          requests: group.reduce((s, r) => s + r.requests, 0),
          ms: group.reduce((s, r) => s + r.ms, 0),
          missing: group.reduce((s, r) => s + (r.missing ?? 0), 0),
          tokens: group.reduce((s, r) => s + r.input + r.output, 0),
        };
      });
      const interactions = [];
      for (let i = 0; i < axes.length; i++)
        for (let j = i + 1; j < axes.length; j++) {
          const groups = [0, 1, 2, 3].map(() => [] as number[]);
          for (const r of selected)
            if (r.levels[i] < 2 && r.levels[j] < 2)
              groups[r.levels[i] * 2 + r.levels[j]].push(+r.passed);
          interactions.push({
            axes: [axes[i], axes[j]],
            levels: [0, 1],
            difference: interaction(groups),
          });
        }
      results.push({ model, task, cells, interactions });
    }
  return results;
}
