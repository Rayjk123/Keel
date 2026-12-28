import { CODING, codingNames, type CodingName } from "./policies.ts";
// Harness features that switch on and off one at a time, so each one can be benchmarked on its own.
export const FEATURES = {
  native_tools:
    "call bash, read, write, edit and patch as native tools, instead of one fenced bash block per reply",
  streaming: "stream every reply, so a request fails only when the connection goes quiet",
  reasoning_replay: "send the model's reasoning back with its reply on every later turn",
  cut_off_retry: "tell the model when a reply hits the output limit, instead of acting on it",
  context_management:
    "keep long tasks inside the context window: trim old reasoning and tool output, then compact the history into a summary",
  loop_detection: "stop repeated identical actions and short cycles with unchanged results",
  progress_detection: "stop after consecutive turns without new tool observations",
  execution_budgets: "enforce configured request, tool, time, token and cost limits",
  completion_verification: "run the configured independent check on claimed completion",
  checkpoints: "save and resume explicit task checkpoints at step boundaries",
  cancellation: "interrupt active requests, waits and subprocesses on cancellation",
  adaptive_retry: "back off on transient errors and respect provider Retry-After",
  skills_support:
    "read the SKILL.md files from the task's skills directory and append them to the task message",
  personal_instructions:
    "load personal preferences from the Keel home AGENTS.md and inject them before project guidance",
  starting_snapshot:
    "add a short, size-capped view of the working folder and available tools at the start of every task",
  time_awareness:
    "tell the model how much time it has used and how much remains, at sensible intervals, so it can pace its work",
  check_before_finishing:
    "once per task, when the model first claims done, ask it to re-read the original requirements, test each one, and fix what fails before submitting",
  change_of_approach:
    "when loop or no-progress detection would stop the run, tell the model what it is repeating and ask for a different approach, up to two times before stopping normally",
  early_draft:
    "ask the model to produce a rough first draft of the required output early in the task, so it can be improved rather than starting from scratch at the end",
  interactive_bash:
    "add bash_background, bash_read, bash_send and bash_stop tools so the model can run long-lived or interactive commands and read their output incrementally",
  image_view:
    "add a view_image tool so the model can read and interpret image files from the working directory",
} as const;

export type Feature = keyof typeof FEATURES;
export type Features = Record<Feature, boolean> & Partial<Record<CodingName, boolean>>;

const NAMES = Object.keys(FEATURES) as Feature[];
const every = (on: boolean) => Object.fromEntries(NAMES.map((n) => [n, on])) as Features;

// Several features are off by default; enable with KEEL_FEATURES=+<name>.
const DEFAULTS: Features = {
  ...every(true),
  skills_support: false,
  personal_instructions: false,
  starting_snapshot: false,
  time_awareness: false,
  check_before_finishing: false,
  change_of_approach: false,
  early_draft: false,
  interactive_bash: false,
  image_view: false,
};
export const ALL: Features = DEFAULTS;

export function parseFeatures(spec = ""): Features {
  const features = { ...DEFAULTS };
  for (const token of spec.split(/[\s,]+/).filter(Boolean)) {
    if (token === "all" || token === "none") {
      for (const k of codingNames) delete features[k];
      Object.assign(features, every(token === "all"));
      continue;
    }
    const name = token.replace(/^[+-]/, "");
    if (Object.hasOwn(CODING, name)) {
      features[name as CodingName] = !token.startsWith("-");
      continue;
    }
    if (!NAMES.includes(name as Feature)) {
      throw new Error(
        `FEATURES: unknown feature "${name}". Use all, none, or +name / -name with: ${[...NAMES, ...codingNames].join(", ")}`,
      );
    }
    features[name as Feature] = !token.startsWith("-");
  }
  return features;
}

export function describeFeatures(features: Features): string {
  const off = NAMES.filter((n) => !features[n]);
  const coding = codingNames.filter((k) => features[k]);
  if (coding.length)
    return "features: " + [...NAMES.filter((k) => features[k]), ...coding].join(", ");
  return off.length ? `features: all on except ${off.join(", ")}` : "features: all on";
}
