import { FEATURES } from "./index.ts";
import { memories, CODING, codingNames, type CodingName } from "./policies.ts";

export const strategies = ["balanced", "truncate", "summarize"] as const;
export const recoveryModes = ["retry", "replan", "rollback"] as const;

export const completions = ["none", "summary", "preserve_format", "self_review"] as const;
// Only explicitly configured, optional, model-controlled capabilities may be delegated.
export const activatable = [
  "instructions",
  "repository_map",
  "code_search",
  "planning",
  "working_memory",
] as const satisfies readonly CodingName[];
export type Activation = (typeof activatable)[number];
export type Recovery = {
  strategy: (typeof recoveryModes)[number];
  attempts: number;
  trigger: "stall" | "tool_error" | "test_failure";
};
export const registry = [
  ...Object.entries(FEATURES).map(([name, description]) => ({
    name,
    description,
    path: "features." + name,
    default: true,
    choices: name === "context_management" ? ["off", "harness", "model", "hybrid"] : [false, true],
    ...(name === "context_management" ? { strategies } : {}),
  })),
  ...codingNames.map((name) => ({
    name,
    path: "features." + name,
    default: false,
    choices: ["off", ...CODING[name]],
    ...(name === "working_memory" ? { architectures: memories } : {}),
    activation: activatable.some((n) => n === name),
  })),
  {
    name: "completion",
    path: "completionPolicy",
    default: "native: summary, text: none",
    choices: completions,
  },
  {
    name: "recovery",
    path: "recovery",
    default: null,
    choices: recoveryModes,
    triggers: ["stall", "tool_error", "test_failure"],
  },
  { name: "activation", path: "activation", default: [], choices: activatable },
  { name: "tool_discovery", path: "tools.exposure", default: "all", choices: ["all", "progressive"] },
  { name: "resource_feedback", path: "resourceFeedback", default: false, choices: [false, true] },
];
