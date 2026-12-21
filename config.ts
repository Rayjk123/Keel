// Explicit JSON profiles. No implicit workspace config or secret interpolation.
import { CODING, codingNames, policy, type Policies, type CodingName } from "./features/policies.ts";
import { readFileSync } from "node:fs";
import { FEATURES, parseFeatures, type Features } from "./features/index.ts";

export type Limits = {
  requests?: number;
  tools?: number;
  tokens?: number;
  milliseconds?: number;
  costUsd?: number;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
};
export type ContextPolicy = { control: "off" | "harness" | "model" | "hybrid"; fallbackThreshold?: number };
export const completionPolicies = ["none", "summary", "preserve_format", "self_review"] as const;
export type CompletionPolicy = (typeof completionPolicies)[number];
export type Controls = {
  completionPolicy?: CompletionPolicy;
  coding?: Policies;
  testCommand?: string[];
  context?: ContextPolicy;
  tools?: { exposure: "all" | "progressive" };
  resourceFeedback?: boolean;
};
export type Profile = Pick<Controls, "completionPolicy" | "tools" | "resourceFeedback" | "testCommand"> & {
  model?: string;
  baseUrl?: string;
  maxSteps?: number;
  contextWindow?: number;
  trace?: "off" | "metrics" | "full";
  effort?: string;
  features?: Partial<Omit<Features, "context_management" | CodingName>> &
    Partial<Record<CodingName, boolean | NonNullable<Policies[CodingName]>>> & {
      context_management?: boolean | ContextPolicy;
    };
  limits?: Limits;
  verify?: string[];
  loopRepeats?: number;
  staleSteps?: number;
};
export type Options = Controls &
  Pick<Profile, "limits" | "verify" | "loopRepeats" | "staleSteps"> & {
    record?: string;
    replay?: string;
    checkpoint?: string;
    resume?: string;
    signal?: AbortSignal;
  };

function keys(value: unknown, allowed: string[], label: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(label + " must be an object");
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw Error("unknown " + label + " setting " + key);
}
export function profile(value: unknown): Profile {
  keys(
    value,
    [
      "model",
      "baseUrl",
      "maxSteps",
      "contextWindow",
      "completionPolicy",
      "trace",
      "effort",
      "features",
      "tools",
      "resourceFeedback",
      "limits",
      "verify",
      "testCommand",
      "loopRepeats",
      "staleSteps",
    ],
    "profile",
  );
  const p = value as Profile;
  if ("completionPolicy" in p && !completionPolicies.includes(p.completionPolicy!))
    throw Error("invalid completionPolicy");
  for (const key of ["model", "effort", "baseUrl"] as const)
    if (key in p && (typeof p[key] !== "string" || !p[key]?.trim())) throw Error("invalid " + key);
  if (p.baseUrl) {
    const u = new URL(p.baseUrl);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw Error("invalid baseUrl");
  }
  if ("trace" in p && !["off", "full", "metrics"].includes(p.trace!)) throw Error("invalid trace");
  if ("features" in p) {
    keys(p.features, [...Object.keys(FEATURES), ...codingNames], "features");
    for (const [k, v] of Object.entries(p.features!)) {
      if (typeof v === "boolean") continue;
      if (Object.hasOwn(CODING, k)) {
        policy(k as CodingName, v);
        continue;
      }
      if (k !== "context_management") throw Error("features require booleans");
      keys(v, ["control", "fallbackThreshold"], "context_management");
      const c = v as ContextPolicy;
      if (!["off", "harness", "model", "hybrid"].includes(c.control)) throw Error("invalid context control");
      if (
        "fallbackThreshold" in c &&
        (c.control !== "hybrid" ||
          typeof c.fallbackThreshold !== "number" ||
          !(c.fallbackThreshold > 0 && c.fallbackThreshold <= 1))
      )
        throw Error("invalid fallbackThreshold");
    }
  }
  if (
    "testCommand" in p &&
    (!Array.isArray(p.testCommand) ||
      !p.testCommand[0] ||
      p.testCommand.some((v) => typeof v !== "string" || v.includes("\0")))
  )
    throw Error("testCommand must be an argv array");
  if ("resourceFeedback" in p && typeof p.resourceFeedback !== "boolean")
    throw Error("invalid resourceFeedback");
  if ("tools" in p) {
    keys(p.tools, ["exposure"], "tools");
    if (!["all", "progressive"].includes(p.tools!.exposure)) throw Error("invalid exposure");
  }
  if (
    "verify" in p &&
    (!Array.isArray(p.verify) ||
      !p.verify.length ||
      p.verify.some((v) => typeof v !== "string") ||
      !p.verify[0])
  )
    throw Error("verify must be an argv array");
  for (const key of ["maxSteps", "contextWindow", "loopRepeats", "staleSteps"] as const)
    if (key in p && (!Number.isSafeInteger(p[key]) || p[key]! < (key === "loopRepeats" ? 2 : 1)))
      throw Error("invalid " + key);
  if ("limits" in p) {
    keys(
      p.limits,
      ["requests", "tools", "tokens", "milliseconds", "costUsd", "inputUsdPerMillion", "outputUsdPerMillion"],
      "limits",
    );
    for (const [key, n] of Object.entries(p.limits!)) {
      if (
        !Number.isFinite(n) ||
        n <= 0 ||
        (!key.includes("Usd") && !Number.isSafeInteger(n)) ||
        (key === "milliseconds" && n > 2147483647)
      )
        throw Error("invalid limit " + key);
    }
    if (p.limits?.costUsd && (!p.limits.inputUsdPerMillion || !p.limits.outputUsdPerMillion))
      throw Error("costUsd requires both USD rates per million");
  }
  return p;
}

export function configure(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): { rest: string[]; features: string; steps: number; options: Options } {
  const opts: Options = {};
  let file: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--" || !arg.startsWith("--")) {
      rest.push(...argv.slice(i));
      break;
    }
    const match = /^--(config|record|replay|checkpoint|resume)(?:=(.*))?$/.exec(arg);
    if (!match) {
      rest.push(arg);
      if (arg === "--disable-features") rest.push(argv[++i] ?? "");
      continue;
    }
    const key = match[1] as "config" | "record" | "replay" | "checkpoint" | "resume";
    const path = match[2] ?? argv[++i];
    if (!path || path.startsWith("--")) throw Error("--" + key + " requires a file");
    if (key === "config") file = path;
    else opts[key] = path;
  }
  if ([opts.record, opts.replay, opts.checkpoint, opts.resume].filter(Boolean).length > 1)
    throw Error("use one of --record, --replay, --checkpoint, --resume");
  const p = file ? profile(JSON.parse(readFileSync(file, "utf8"))) : {};
  const context = p.features?.context_management;
  const switches = Object.entries(p.features ?? {}).map(
    ([k, on]) => ((typeof on === "object" ? on.control !== "off" : on) ? "+" : "-") + k,
  );
  const features = [...switches, env.FEATURES ?? ""].join(",");
  parseFeatures(features);
  if (p.model) env.MODEL ??= p.model;
  if (p.baseUrl) env.BASE_URL ??= p.baseUrl;
  if (p.effort) env.EFFORT ??= p.effort;
  if (p.trace) env.TRACE ??= p.trace;
  if (p.contextWindow) env.CONTEXT_WINDOW ??= String(p.contextWindow);
  const steps = Number(env.MAX_STEPS ?? p.maxSteps ?? 200);
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error("invalid maxSteps");
  return {
    rest,
    features,
    steps,
    options: {
      ...opts,
      completionPolicy: p.completionPolicy,
      testCommand: p.testCommand,
      coding: Object.fromEntries(
        codingNames.filter((k) => p.features?.[k] !== undefined).map((k) => [k, policy(k, p.features![k])]),
      ),

      context:
        typeof context === "object"
          ? context
          : typeof context === "boolean"
            ? { control: context ? "harness" : "off" }
            : undefined,
      tools: p.tools,
      resourceFeedback: p.resourceFeedback,
      limits: p.limits,
      verify: p.verify,
      loopRepeats: p.loopRepeats,
      staleSteps: p.staleSteps,
    },
  };
}
