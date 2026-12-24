// Turns an eval file into setups, a shuffled schedule and the comparisons that were declared up front.
import { configure, profile, type Options, type Profile } from "../../config.ts";
import { parseFeatures, type Features } from "../../features/index.ts";
import { newUsage } from "../../model.ts";
import { Session } from "../../reliability.ts";
import { allowed, canonical, set } from "../design.ts";
import { checkModes, type CheckMode } from "./checks.ts";

export type Setup = {
  name: string;
  levels?: number[];
  profile: Profile;
  checks?: CheckMode;
  keel?: string;
};
export type Limits = { requests: number; tools: number; milliseconds: number };
export type Price = { input: number; output: number };
export type Trial = { model: string; task: string; round: number; setup: string };
export type Plan = {
  name: string;
  setups: Setup[];
  axes: { path: string; values: unknown[] }[];
  impossible: string[];
  compare: [string, string][];
  interaction?: [string, string, string, string];
  schedule: Trial[];
  limits: Limits;
  contextWindow: number;
  maxReplyTokens: number;
  temperature?: number;
  prices: Record<string, Price>;
  maxSpendUsd: number;
};

const KEYS = [
  "version",
  "name",
  "models",
  "tasks",
  "base",
  "setups",
  "sweep",
  "coverage",
  "compare",
  "repetitions",
  "seed",
  "limits",
  "contextWindow",
  "maxReplyTokens",
  "temperature",
  "prices",
  "maxSpendUsd",
];
const BASE = [
  "features",
  "tools",
  "completionPolicy",
  "activation",
  "recovery",
  "resourceFeedback",
  "systemPrompt",
  "textReplies",
  "loopRepeats",
  "staleSteps",
  "commandTimeoutFixed",
  "systemPromptSuffix",
];
const MODEL = /^(scripted\/[a-z-]+|ollama\/[A-Za-z0-9._:/-]+|hosted\/[A-Za-z0-9._:/-]+)$/;

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle<T>(items: T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[j], out[i]] = [out[i], out[j]];
  }
  return out;
}

export function resolveProfile(p: Profile): {
  features: Features;
  options: Options;
  session: Session;
} {
  const env: NodeJS.ProcessEnv = {};
  const c = configure([], env, p);
  const features = parseFeatures(c.features);
  if (features.test_feedback)
    throw Error("test_feedback needs a test command per task, which is not supported yet");
  if (features.verification_graph)
    throw Error("Use checks to give each task its own verification graph");
  const session = new Session(newUsage(), features, c.options, "preflight", "scripted");
  return { features, options: c.options, session };
}
const INERT = ["completion_verification", "checkpoints", "cancellation"];
function contextOf(policy: Session["control"]["policy"]) {
  if (!policy || policy.control === "off" || policy.control === "model") return policy;
  const strategy = policy.strategy ?? "balanced";
  return {
    ...policy,
    strategy,
    threshold: policy.threshold ?? (strategy === "truncate" ? 0.75 : 0.85),
    ...(policy.control === "hybrid" ? { fallbackThreshold: policy.fallbackThreshold ?? 0.85 } : {}),
  };
}
function effective(p: Profile) {
  const { features, options, session } = resolveProfile(p);
  const prompt = options.systemPrompt ?? "default";
  const { context, ...others } = options;
  const coding = session.coding.policies;
  const memory = coding.working_memory;
  return [
    Object.fromEntries(
      Object.entries(features).filter(([name, on]) => on && !INERT.includes(name)),
    ),
    {
      ...others,
      context: contextOf(session.control.policy),
      coding: {
        ...coding,
        ...(memory && memory.control !== "harness"
          ? { working_memory: { architecture: "pinned", capacity: 12, ...memory } }
          : {}),
      },
      completionPolicy: session.completion,
      resourceFeedback: options.resourceFeedback ?? false,
      systemPrompt: features.native_tools && prompt === "shared" ? "default" : prompt,
      textReplies: options.textReplies ?? "strict",
      tools: { native: options.tools?.native ?? "all", exposure: options.tools?.exposure },
    },
  ];
}
function unset(target: Record<string, unknown>, [key, ...rest]: string[]) {
  const inner = target[key];
  if (!rest.length) delete target[key];
  else if (object(inner)) {
    unset(inner, rest);
    if (!Object.keys(inner).length) delete target[key];
  }
}
function build(base: Profile, changes: [string, unknown][]): Profile {
  const raw = structuredClone(base) as Record<string, unknown>;
  for (const [path, value] of changes)
    if (value === null) unset(raw, path.split("."));
    else set(raw, path, value);
  const p = profile(raw);
  resolveProfile(p);
  return p;
}

export function coverPairs(sizes: number[], valid: (row: number[]) => boolean, seed: number) {
  const next = random(seed);
  const key = (i: number, a: number, j: number, b: number) => [i, a, j, b].join();
  const missing = new Map<string, [number, number, number, number]>();
  for (let i = 0; i < sizes.length; i++)
    for (let j = i + 1; j < sizes.length; j++)
      for (let a = 0; a < sizes[i]; a++)
        for (let b = 0; b < sizes[j]; b++) missing.set(key(i, a, j, b), [i, a, j, b]);
  const pairsOf = (row: number[]) =>
    row.flatMap((a, i) => row.slice(i + 1).map((b, k) => key(i, a, i + 1 + k, b)));
  const rows: number[][] = [];
  const impossible: [number, number, number, number][] = [];
  const add = (row: number[]) => {
    rows.push(row);
    pairsOf(row).forEach((k) => missing.delete(k));
  };
  if (sizes.length === 1)
    return {
      rows: Array.from({ length: sizes[0] }, (_, level) => [level]).filter(valid),
      impossible,
    };
  const start = sizes.map(() => 0);
  if (valid(start)) add(start);
  while (missing.size) {
    const [id, pair] = missing.entries().next().value!;
    const [i, a, j, b] = pair;
    const pinned = sizes.map((_, k) => (k === i ? a : k === j ? b : 0));
    const free = sizes.flatMap((size, k) =>
      k === i || k === j ? [] : Array.from({ length: size }, (_, level) => [k, level] as const),
    );
    const put = (row: number[], k: number, level: number) =>
      row.map((x, at) => (at === k ? level : x));
    const total = free.length
      ? sizes.reduce((n, size, k) => (k === i || k === j ? n : n * size), 1)
      : 1;
    const near = function* () {
      yield pinned;
      for (const [k, level] of free) yield put(pinned, k, level);
      for (const known of rows) yield put(put(known, i, a), j, b);
      for (const [k, level] of free)
        for (const [m, other] of free) if (m > k) yield put(put(pinned, k, level), m, other);
      for (const known of rows)
        for (const [k, level] of free) yield put(put(put(known, i, a), j, b), k, level);
    };
    let row: number[] | undefined;
    for (const tried of near())
      if (valid(tried)) {
        row = tried;
        break;
      }
    if (!row && total <= 4096)
      for (let n = 0; n < total && !row; n++) {
        let rest = n;
        const tried = pinned.map((x, k) => {
          if (k === i || k === j) return x;
          const level = rest % sizes[k];
          rest = Math.floor(rest / sizes[k]);
          return level;
        });
        if (valid(tried)) row = tried;
      }
    if (!row) {
      impossible.push(pair);
      missing.delete(id);
      continue;
    }
    const gain = (r: number[]) => pairsOf(r).filter((k) => missing.has(k)).length;
    for (const k of shuffle(
      [...sizes.keys()].filter((k) => k !== i && k !== j),
      next,
    ))
      for (let level = 0; level < sizes[k]; level++) {
        const tried = put(row, k, level);
        if (gain(tried) > gain(row) && valid(tried)) row = tried;
      }
    add(row);
  }
  const made = new Set(rows.flatMap(pairsOf));
  return { rows, impossible: impossible.filter((pair) => !made.has(key(...pair))) };
}

const positive = (x: unknown, max: number): x is number =>
  Number.isSafeInteger(x) && Number(x) > 0 && Number(x) <= max;
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);

export function makePlan(input: unknown, tasks: string[], models?: string[]): Plan {
  if (!object(input)) throw Error("An eval file must be a JSON object");
  const unknown = Object.keys(input).filter((k) => !KEYS.includes(k));
  if (unknown.length) throw Error("Unknown eval settings: " + unknown.join(", "));
  if (
    input.version !== 1 ||
    typeof input.name !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(input.name)
  )
    throw Error("An eval needs version 1 and a lowercase name");
  const chosen = models?.length ? models : input.models;
  if (
    !Array.isArray(chosen) ||
    !chosen.length ||
    new Set(chosen).size !== chosen.length ||
    chosen.some(
      (m) =>
        typeof m !== "string" || !MODEL.test(m) || (m.startsWith("ollama/") && /cloud/i.test(m)),
    )
  )
    throw Error("models must list scripted/NAME, ollama/TAG or hosted/ID");
  const base = (input.base ?? {}) as Profile;
  if (!object(base) || Object.keys(base).some((k) => !BASE.includes(k)))
    throw Error("base may only set " + BASE.join(", "));
  if (!!input.setups === !!input.sweep) throw Error("Use either setups or sweep");

  const axes: Plan["axes"] = [];
  let setups: Setup[];
  const impossible: string[] = [];
  const coverage = input.coverage ?? "full";
  if (coverage !== "full" && coverage !== "pairs") throw Error("coverage must be full or pairs");
  if (!Number.isSafeInteger(input.seed ?? 42)) throw Error("Invalid seed");
  const seed = Number(input.seed ?? 42);
  if (input.setups) {
    if (!object(input.setups) || coverage === "pairs")
      throw Error("setups is an object, and pairs needs a sweep");
    setups = Object.entries(input.setups).map(([name, change]) => {
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || !object(change))
        throw Error("Invalid setup " + name);
      const { checks, keel, ...settings } = change;
      if (checks !== undefined && !checkModes.includes(checks as CheckMode))
        throw Error(`${name}: checks must be ${checkModes.join(", ")}`);
      if (
        keel !== undefined &&
        (typeof keel !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/~^@-]*$/.test(keel))
      )
        throw Error(`${name}: keel must be a Git commit, tag or branch`);
      const bad = Object.keys(settings).find((path) => !allowed(path));
      if (bad) throw Error(`${name}: ${bad} is not a registered setting`);
      return {
        name,
        profile: build(base, Object.entries(settings)),
        ...(checks ? { checks: checks as CheckMode } : {}),
        ...(keel ? { keel: keel as string } : {}),
      };
    });
  } else {
    if (!object(input.sweep)) throw Error("Invalid sweep");
    for (const path of Object.keys(input.sweep).sort()) {
      const values = input.sweep[path];
      if (
        !allowed(path) ||
        !Array.isArray(values) ||
        values.length < 2 ||
        new Set(values.map(canonical)).size !== values.length
      )
        throw Error("Invalid axis " + path);
      axes.push({ path, values });
    }
    if (!axes.length || axes.length > 40) throw Error("Use 1 to 40 axes");
    if (axes.some((a) => axes.some((b) => b.path.startsWith(a.path + "."))))
      throw Error("Overlapping axes");
    const make = (row: number[]) =>
      build(
        base,
        axes.map((a, i) => [a.path, a.values[row[i]]]),
      );
    let rows: number[][];
    if (coverage === "pairs") {
      const covered = coverPairs(
        axes.map((a) => a.values.length),
        (row) => {
          try {
            make(row);
            return true;
          } catch {
            return false;
          }
        },
        seed,
      );
      rows = covered.rows;
      axes.forEach((axis, i) =>
        axis.values.forEach((value, level) => {
          if (!rows.some((row) => row[i] === level))
            throw Error(`No working setup has ${axis.path}=${JSON.stringify(value)}`);
        }),
      );
      for (const [i, a, j, b] of covered.impossible)
        impossible.push(
          `${axes[i].path}=${JSON.stringify(axes[i].values[a])} with ${axes[j].path}=${JSON.stringify(axes[j].values[b])}`,
        );
    } else {
      if (axes.reduce((n, a) => n * a.values.length, 1) > 256)
        throw Error("Over 256 setups. Use coverage pairs");
      rows = axes.reduce<number[][]>(
        (acc, a) => acc.flatMap((r) => a.values.map((_, i) => [...r, i])),
        [[]],
      );
    }
    setups = rows.map((levels) => ({
      name: "s" + levels.join("-"),
      levels,
      profile: make(levels),
    }));
  }
  if (!setups.length) throw Error("No setups");
  const seen = new Map<string, string>();
  for (const s of setups) {
    const key = canonical([effective(s.profile), s.checks ?? null, s.keel ?? null]);
    if (coverage === "full" && seen.has(key))
      throw Error(`${s.name} and ${seen.get(key)} are the same setup`);
    seen.set(key, s.name);
  }

  if (coverage === "full") {
    const chosen = setups.map((s) => resolveProfile(s.profile).features);
    if (new Set(chosen.map((f) => f.streaming)).size > 1)
      throw Error(
        "Setups that differ in streaming cannot be compared here, because replies are never streamed",
      );
    if (chosen.some((f) => !f.execution_budgets))
      throw Error("Keep execution_budgets on, so every setup has the same limits");
  }

  const names = setups.map((s) => s.name);
  const compare = (input.compare ?? []) as [string, string][];
  if (
    !Array.isArray(compare) ||
    compare.some(
      (p) =>
        !Array.isArray(p) || p.length !== 2 || p[0] === p[1] || p.some((n) => !names.includes(n)),
    )
  )
    throw Error("compare must list pairs of setup names: " + names.join(", "));
  if (coverage === "pairs" && compare.length)
    throw Error("A pairs run finds breakage and cannot compare setups");
  if (new Set(compare.map((p) => [...p].sort().join())).size !== compare.length)
    throw Error("compare lists the same pair twice");
  const square =
    coverage === "full" && axes.length === 2 && axes.every((a) => a.values.length === 2);

  const limits = input.limits as Limits;
  if (
    !object(limits) ||
    Object.keys(limits).sort().join() !== "milliseconds,requests,tools" ||
    !positive(limits.requests, 200) ||
    !positive(limits.tools, 400) ||
    !positive(limits.milliseconds, 3_600_000)
  )
    throw Error("limits needs requests, tools and milliseconds");
  const repetitions = input.repetitions ?? 1;
  const contextWindow = input.contextWindow ?? 32768;
  const maxReplyTokens = input.maxReplyTokens ?? 8192;
  if (!positive(repetitions, 50)) throw Error("Invalid repetitions");
  if (!positive(contextWindow, 2_000_000) || !positive(maxReplyTokens, 200_000))
    throw Error("Invalid contextWindow or maxReplyTokens");
  const temperature = input.temperature;
  if (
    temperature !== undefined &&
    (typeof temperature !== "number" || !(temperature >= 0 && temperature <= 2))
  )
    throw Error("Invalid temperature");
  if (repetitions > 1 && temperature === 0)
    throw Error("Repeats at temperature 0 are near copies. Raise it or run once");

  const prices = (input.prices ?? {}) as Record<string, Price>;
  const maxSpendUsd = Number(input.maxSpendUsd ?? 0);
  if (!object(prices) || !Number.isFinite(maxSpendUsd) || maxSpendUsd < 0)
    throw Error("Invalid prices or maxSpendUsd");
  for (const model of chosen.filter((m) => m.startsWith("hosted/"))) {
    const p = prices[model];
    if (!p || ![p.input, p.output].every((n) => Number.isFinite(n) && n > 0) || !maxSpendUsd)
      throw Error(model + " needs prices per million tokens and maxSpendUsd");
  }

  const next = random(seed);
  const schedule: Trial[] = [];
  for (const model of chosen)
    for (let round = 1; round <= repetitions; round++)
      for (const task of shuffle(tasks, next))
        for (const setup of shuffle(names, next)) schedule.push({ model, task, round, setup });
  return {
    name: input.name,
    setups,
    axes,
    impossible,
    compare,
    interaction: square ? (names as [string, string, string, string]) : undefined,
    schedule,
    limits,
    contextWindow,
    maxReplyTokens,
    temperature: temperature as number | undefined,
    prices,
    maxSpendUsd,
  };
}
