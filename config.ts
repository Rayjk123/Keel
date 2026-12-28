// Explicit JSON profiles. No implicit workspace config or secret interpolation.
import { protocols } from "./protocols/index.ts";
import { connectionNames, type ConnectionName } from "./connections.ts";
import { systemPrompts, type SystemPrompt } from "./prompts.ts";
import {
  activatable,
  completions,
  nativeToolSets,
  textReplies,
  recoveryModes,
  recoveryTriggers,
  strategies,
  type Activation,
  type Recovery,
  type TextReplies,
} from "./features/registry.ts";
import type { Conversation, Message, ToolCallPart } from "./messages.ts";
import type { ToolDef } from "./tools.ts";
import type { Hook } from "./features/lifecycle.ts";
import {
  CODING,
  codingNames,
  policy,
  type Policies,
  type CodingName,
} from "./features/policies.ts";
import { parseGraph, type Graph } from "./features/verification-graph.ts";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
export type ContextPolicy = {
  control: "off" | "harness" | "model" | "hybrid";
  fallbackThreshold?: number;
  strategy?: (typeof strategies)[number];
  threshold?: number;
};
export const completionPolicies = completions;
export type CompletionPolicy = (typeof completionPolicies)[number];
export type Controls = {
  activation?: Activation[];
  recovery?: Recovery;
  completionPolicy?: CompletionPolicy;
  coding?: Policies;
  testCommand?: string[];
  verificationGraph?: Graph;
  context?: ContextPolicy;
  tools?: { exposure?: "all" | "progressive"; native?: (typeof nativeToolSets)[number] };
  systemPrompt?: SystemPrompt;
  textReplies?: TextReplies;
  connection?: ConnectionName;
  maxOutputTokens?: number;
  resourceFeedback?: boolean;
};
export type Profile = Pick<
  Controls,
  | "activation"
  | "recovery"
  | "completionPolicy"
  | "tools"
  | "systemPrompt"
  | "textReplies"
  | "connection"
  | "maxOutputTokens"
  | "resourceFeedback"
  | "testCommand"
> & {
  model?: string;
  baseUrl?: string;
  maxSteps?: number;
  contextWindow?: number;
  trace?: "off" | "metrics" | "full";
  effort?: string;
  provider?: string;
  features?: Partial<Omit<Features, "context_management" | CodingName>> &
    Partial<Record<CodingName, boolean | NonNullable<Policies[CodingName]>>> & {
      context_management?: boolean | ContextPolicy;
    };
  limits?: Limits;
  verify?: string[];
  verificationGraph?: string | Graph;
  hookDefs?: string | HookDef[]; // path to a project hooks file, or an inline array
  loopRepeats?: number;
  staleSteps?: number;
  timeBudgetMs?: number;
};
// A before-tool hook can block a call; an after-tool hook can report a problem to the model.
export type HookDef = {
  event: "before_tool" | "after_tool";
  tools?: string[]; // tool names to match; omit to match all
  files?: string; // glob pattern on the file argument of write/edit/read/patch
  command: string[]; // fixed argv, no shell
  timeout?: number; // seconds; default 10
  unsandboxed?: boolean; // set true to opt out of the macOS sandbox (e.g. a hook that writes outside the project)
};
// Runtime runner passed in Options. The CLI creates it; benchmarks that don't set it run without hooks.
export interface ToolHookRunner {
  before(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined>;
  after(
    call: ToolCallPart,
    output: string,
    isError: boolean,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}
// Decides what a tool call may do. Without one, tools run directly, as benchmarks expect.
export interface Guard {
  readonly sandboxed: boolean;
  describe(tools: ToolDef[]): ToolDef[];
  check(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined>;
  launch(argv: string[], call?: object): { argv: string[]; env: NodeJS.ProcessEnv };
  explain(call: object, output: string): string;
  checks(argv: string[], signal?: AbortSignal): Promise<string | undefined>; // why the project's checks may not run
  secret(file: string): boolean; // whether search and Git output must leave this file out
  question(
    key: string,
    q: { title: string; detail: string; why: string },
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  isFree(call: object): boolean; // whether the call was approved to run without sandbox limits
}
// Tools from outside Keel's own set, such as MCP servers.
export interface ExtraTools {
  definitions: ToolDef[];
  run(call: ToolCallPart, signal?: AbortSignal): Promise<{ output: string; isError: boolean }>;
}
export type Options = Controls &
  Pick<Profile, "limits" | "verify" | "loopRepeats" | "staleSteps" | "timeBudgetMs"> & {
    _startedAtMs?: number;
  } & {
    record?: string;
    replay?: string;
    checkpoint?: string;
    resume?: string;
    hooks?: Hook[];
    conversation?: Conversation;
    onMessage?: (message: Message) => void;
    guard?: Guard;
    extra?: ExtraTools;
    toolHooks?: ToolHookRunner;
    hookDefs?: HookDef[]; // resolved hook definitions; set by configure() from Profile.hookDefs
    changed?: () => Promise<boolean>; // whether files differ from when the task began or the checks last passed
    signal?: AbortSignal;
  };

function keys(value: unknown, allowed: string[], label: string) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error(label + " must be an object");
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
      "activation",
      "recovery",
      "completionPolicy",
      "trace",
      "effort",
      "provider",
      "features",
      "tools",
      "systemPrompt",
      "textReplies",
      "connection",
      "maxOutputTokens",
      "resourceFeedback",
      "limits",
      "verify",
      "testCommand",
      "verificationGraph",
      "hookDefs",
      "loopRepeats",
      "staleSteps",
      "timeBudgetMs",
    ],
    "profile",
  );
  const p = value as Profile;
  if (
    "activation" in p &&
    (!Array.isArray(p.activation) ||
      !p.activation.length ||
      new Set(p.activation).size !== p.activation.length ||
      p.activation.some((n) => !activatable.includes(n)))
  )
    throw Error("invalid activation allowlist");
  if ("recovery" in p) {
    keys(p.recovery, ["strategy", "attempts", "trigger", "protocol"], "recovery");
    const r = p.recovery!;
    if (r.trigger === "invalid_tool_call") {
      if (!r.protocol || !protocols.includes(r.protocol))
        throw Error("invalid_tool_call requires an explicit protocol: " + protocols.join(", "));
    } else if ("protocol" in r) throw Error("protocol requires invalid_tool_call");
    if (
      !recoveryModes.includes(r.strategy) ||
      !Number.isSafeInteger(r.attempts) ||
      r.attempts < 1 ||
      r.attempts > 5 ||
      !recoveryTriggers.includes(r.trigger) ||
      (r.trigger === "invalid_tool_call" && r.strategy !== "retry") ||
      (r.strategy === "rollback" && r.trigger !== "test_failure")
    )
      throw Error("invalid recovery policy");
  }
  if ("completionPolicy" in p && !completionPolicies.includes(p.completionPolicy!))
    throw Error("invalid completionPolicy");
  for (const key of ["model", "effort", "provider", "baseUrl"] as const)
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
      keys(v, ["control", "fallbackThreshold", "strategy", "threshold"], "context_management");
      const c = v as ContextPolicy;
      if (("strategy" in c || "threshold" in c) && !["harness", "hybrid"].includes(c.control))
        throw Error("automatic context control required");
      if ("strategy" in c && !strategies.includes(c.strategy!))
        throw Error("invalid context strategy");
      if (
        "threshold" in c &&
        (typeof c.threshold !== "number" || !(c.threshold >= 0.2 && c.threshold <= 0.95))
      )
        throw Error("invalid context threshold");
      if (!["off", "harness", "model", "hybrid"].includes(c.control))
        throw Error("invalid context control");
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
  if ("verificationGraph" in p) {
    if (typeof p.verificationGraph !== "string") parseGraph(p.verificationGraph);
    else if (!p.verificationGraph.trim()) throw Error("verificationGraph needs a file or a graph");
  }
  if ("hookDefs" in p) {
    if (typeof p.hookDefs === "string") {
      if (!p.hookDefs.trim()) throw Error("hookDefs needs a file path or an array");
    } else {
      parseHookDefs(p.hookDefs);
    }
  }
  if ("resourceFeedback" in p && typeof p.resourceFeedback !== "boolean")
    throw Error("invalid resourceFeedback");
  if ("tools" in p) {
    keys(p.tools, ["exposure", "native"], "tools");
    if (!Object.keys(p.tools!).length) throw Error("tools needs exposure or native");
    if ("exposure" in p.tools! && !["all", "progressive"].includes(p.tools.exposure!))
      throw Error("invalid exposure");
    if ("native" in p.tools! && !nativeToolSets.includes(p.tools.native!))
      throw Error("invalid tools.native");
  }
  if ("systemPrompt" in p) {
    if (typeof p.systemPrompt === "object") {
      keys(p.systemPrompt, ["text"], "systemPrompt");
      if (typeof p.systemPrompt.text !== "string" || !p.systemPrompt.text.trim())
        throw Error("systemPrompt needs text");
    } else if (!systemPrompts.includes(p.systemPrompt!))
      throw Error("invalid systemPrompt: use " + systemPrompts.join(", ") + " or {text}");
  }
  if ("textReplies" in p && !textReplies.includes(p.textReplies!))
    throw Error("invalid textReplies");
  if ("connection" in p && !connectionNames.includes(p.connection!))
    throw Error("invalid connection: use " + connectionNames.join(", "));
  if (p.connection === "claude-code" && p.baseUrl)
    throw Error("connection claude-code takes no baseUrl");
  if ("maxOutputTokens" in p && p.connection !== "anthropic")
    throw Error("maxOutputTokens requires connection anthropic");
  if (
    "verify" in p &&
    (!Array.isArray(p.verify) ||
      !p.verify.length ||
      p.verify.some((v) => typeof v !== "string") ||
      !p.verify[0])
  )
    throw Error("verify must be an argv array");
  for (const key of [
    "maxSteps",
    "contextWindow",
    "maxOutputTokens",
    "loopRepeats",
    "staleSteps",
    "timeBudgetMs",
  ] as const)
    if (key in p && (!Number.isSafeInteger(p[key]) || p[key]! < (key === "loopRepeats" ? 2 : 1)))
      throw Error("invalid " + key);
  if ("limits" in p) {
    keys(
      p.limits,
      [
        "requests",
        "tools",
        "tokens",
        "milliseconds",
        "costUsd",
        "inputUsdPerMillion",
        "outputUsdPerMillion",
      ],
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

// The parser's own message doesn't say which file it was reading.
export function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw Error(file + " is not valid JSON: " + (e as Error).message);
  }
}
export const readJson = (file: string) => parseJson(readFileSync(file, "utf8"), file);

// A profile's path is relative to the profile. Looking in the current folder instead would let any project you open
// choose commands for a profile you trust. Naming the project's own graph takes an explicit --graph.
function loadGraph(source: string | Graph, folder: string) {
  if (typeof source !== "string") return parseGraph(source);
  source = resolve(folder, source);
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch (e) {
    throw Error(
      "verification graph: cannot read " + source + " (" + (e as NodeJS.ErrnoException).code + ")",
    );
  }
  return parseGraph(parseJson(text, source));
}

const KEEL_NATIVE_TOOL_NAMES = new Set(["bash", "read", "write", "edit", "patch", "*"]);

export function parseHookDefs(raw: unknown): HookDef[] {
  if (!Array.isArray(raw)) throw Error("hookDefs must be a JSON array");
  for (const [i, def] of raw.entries()) {
    if (!def || typeof def !== "object" || Array.isArray(def))
      throw Error(`hookDefs[${i}] must be an object`);
    const { event, tools, files, command, timeout, unsandboxed, ...rest } = def as Record<
      string,
      unknown
    >;
    if (Object.keys(rest).length)
      throw Error(`hookDefs[${i}] has unknown key ${Object.keys(rest)[0]}`);
    if (event !== "before_tool" && event !== "after_tool")
      throw Error(`hookDefs[${i}].event must be "before_tool" or "after_tool"`);
    if (
      tools !== undefined &&
      (!Array.isArray(tools) || tools.some((t) => typeof t !== "string" || !t))
    )
      throw Error(`hookDefs[${i}].tools must be an array of strings`);
    if (Array.isArray(tools)) {
      for (const t of tools) {
        if (!KEEL_NATIVE_TOOL_NAMES.has(t) && !t.includes(":") && !t.includes("__")) {
          console.warn(
            `hookDefs[${i}].tools: "${t}" is not a known Keel tool name ` +
              `(known: ${[...KEEL_NATIVE_TOOL_NAMES].filter((n) => n !== "*").join(", ")}). ` +
              `A misspelled blocking hook will silently never run.`,
          );
        }
      }
    }
    if (files !== undefined && (typeof files !== "string" || !files))
      throw Error(`hookDefs[${i}].files must be a non-empty string`);
    if (!Array.isArray(command) || !command[0] || command.some((c) => typeof c !== "string"))
      throw Error(`hookDefs[${i}].command must be a non-empty argv array`);
    if (timeout !== undefined && (!Number.isFinite(timeout) || (timeout as number) <= 0))
      throw Error(`hookDefs[${i}].timeout must be a positive number`);
    if (unsandboxed !== undefined && typeof unsandboxed !== "boolean")
      throw Error(`hookDefs[${i}].unsandboxed must be a boolean`);
  }
  return raw as HookDef[];
}

function loadHookDefs(source: string | HookDef[], folder: string): HookDef[] {
  if (typeof source !== "string") return parseHookDefs(source);
  source = resolve(folder, source);
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch (e) {
    throw Error(
      "hook defs: cannot read " + source + " (" + (e as NodeJS.ErrnoException).code + ")",
    );
  }
  return parseHookDefs(parseJson(text, source));
}

export function configure(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  given?: Profile,
): { rest: string[]; features: string; steps: number; options: Options } {
  const opts: Options = {};
  let file: string | undefined;
  let graph: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--" || !arg.startsWith("--")) {
      rest.push(...argv.slice(i));
      break;
    }
    const match = /^--(config|graph|record|replay|checkpoint|resume)(?:=(.*))?$/.exec(arg);
    if (!match) {
      rest.push(arg);
      if (arg === "--disable-features") rest.push(argv[++i] ?? "");
      continue;
    }
    const key = match[1] as "config" | "graph" | "record" | "replay" | "checkpoint" | "resume";
    const path = match[2] ?? argv[++i];
    if (!path || path.startsWith("--")) throw Error("--" + key + " requires a file");
    if (key === "config") file = path;
    else if (key === "graph") graph = path;
    else opts[key] = path;
  }
  if ([opts.record, opts.replay, opts.checkpoint, opts.resume].filter(Boolean).length > 1)
    throw Error("use one of --record, --replay, --checkpoint, --resume");
  const p = file ? profile(readJson(file)) : profile(given ?? {});
  const context = p.features?.context_management;
  const switches = Object.entries(p.features ?? {}).map(
    ([k, on]) => ((typeof on === "object" ? on.control !== "off" : on) ? "+" : "-") + k,
  );
  // Naming a graph on the command line turns it on. The profile can still choose who controls it.
  if (graph || (p.verificationGraph && p.features?.verification_graph === undefined))
    switches.push("+verification_graph");
  const source = graph ?? p.verificationGraph;
  const features = [...switches, env.FEATURES ?? ""].join(",");
  if (source !== undefined && !parseFeatures(features).verification_graph)
    console.error("verification graph: configured but switched off, so no checks will run");
  parseFeatures(features);
  if (p.model) env.MODEL ??= p.model;
  if (p.baseUrl) env.BASE_URL ??= p.baseUrl;
  if (p.effort) env.EFFORT ??= p.effort;
  if (p.provider) env.PROVIDER ??= p.provider;
  if (p.trace) env.TRACE ??= p.trace;
  if (p.contextWindow) env.CONTEXT_WINDOW ??= String(p.contextWindow);
  const steps = Number(env.MAX_STEPS ?? p.maxSteps ?? 200);
  const timeBudgetFromEnv = env.TIME_BUDGET_MS ? Number(env.TIME_BUDGET_MS) : undefined;
  if (
    timeBudgetFromEnv !== undefined &&
    (!Number.isFinite(timeBudgetFromEnv) || timeBudgetFromEnv <= 0)
  )
    throw Error("invalid TIME_BUDGET_MS");
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error("invalid maxSteps");
  return {
    rest,
    features,
    steps,
    options: {
      ...opts,
      activation: p.activation,
      recovery: p.recovery,
      completionPolicy: p.completionPolicy,
      testCommand: p.testCommand,
      verificationGraph:
        source === undefined ? undefined : loadGraph(source, file && !graph ? dirname(file) : "."),
      coding: Object.fromEntries(
        codingNames
          .filter((k) => p.features?.[k] !== undefined)
          .map((k) => [k, policy(k, p.features![k])]),
      ),

      context:
        typeof context === "object"
          ? context
          : typeof context === "boolean"
            ? { control: context ? "harness" : "off" }
            : undefined,
      tools: p.tools,
      systemPrompt: p.systemPrompt,
      textReplies: p.textReplies,
      connection: p.connection,
      maxOutputTokens: p.maxOutputTokens,
      resourceFeedback: p.resourceFeedback,
      limits: p.limits,
      verify: p.verify,
      hookDefs:
        p.hookDefs !== undefined ? loadHookDefs(p.hookDefs, file ? dirname(file) : ".") : undefined,
      loopRepeats: p.loopRepeats,
      staleSteps: p.staleSteps,
      timeBudgetMs: timeBudgetFromEnv ?? p.timeBudgetMs,
    },
  };
}
