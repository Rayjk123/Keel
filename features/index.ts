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
  turn_meter: "append a one-line status footer (turn, context tokens, cost, elapsed time) to each tool-result message",
  editable_transcript: "write the conversation to /work/transcript.json after each turn so the model can edit it",
} as const;

export type Feature = keyof typeof FEATURES;
export type Features = Record<Feature, boolean> & Partial<Record<CodingName, boolean>>;

const NAMES = Object.keys(FEATURES) as Feature[];
const every = (on: boolean) => Object.fromEntries(NAMES.map((n) => [n, on])) as Features;

export const ALL: Features = { ...every(true), turn_meter: false, editable_transcript: false };

// Features that must be explicitly requested; "all" does not enable them.
const OPT_IN: Feature[] = ["turn_meter", "editable_transcript"];

export function parseFeatures(spec = ""): Features {
  const features = every(true);
  for (const f of OPT_IN) features[f] = false;
  for (const token of spec.split(/[\s,]+/).filter(Boolean)) {
    if (token === "all" || token === "none") {
      for (const k of codingNames) delete features[k];
      Object.assign(features, every(token === "all"));
      // "all" does not enable opt-in features; only explicit name tokens do.
      if (token === "all") for (const f of OPT_IN) features[f] = false;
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
