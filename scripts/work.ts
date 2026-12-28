// One task, start to finish, with nobody there: a model changes the project in this folder until the profile's checks pass.
// The loop in improve/ starts it for each task, anything else that hands out work can do the same, and `npm run eval:self` can grade it.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execute } from "../agent.ts";
import { KEEL_ENV, readable, TrackingGuard, type Permissions } from "../cli/guard.ts";
import { chatPrompt } from "../cli/prompt.ts";
import { configure } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { glob, type Graph } from "../features/verification-graph.ts";
import { discard, revisionOf, snapshot } from "../features/workspace.ts";
import { textOf } from "../messages.ts";
import { Halt } from "../trajectory.ts";

export type Work = {
  state: "finished" | "unfinished" | "blocked"; // blocked: it could not work at all, which says nothing about the task
  reason: string;
  answer: string;
  path: string[];
  repairs: number;
  usage: { requests: number; input: number; output: number };
  reviews?: { requests: number; input_tokens: number; output_tokens: number };
  files?: Record<string, string>; // every file that passed, with a hash of what was in it
};
// The files in the current folder, as the checks see them.
export const filesNow = (graph: Graph, signal?: AbortSignal) =>
  snapshot((f) => graph.ignore.some((g) => glob(f, g)), new Map(), signal);
export const PLEASE_RETRY = 75;
// Ends that come from the connection, the plan or a check that could not run.
const BLOCKED = [
  "rate_limit",
  "connection_error",
  "model_error",
  "provider_timeout",
  "verification_error",
  "cancelled",
];

const PROMPT = (folder: string) => `${chatPrompt(folder)}

This is one task from a list, and nobody is here to answer. Never ask a question. Make the most ordinary choice and mention it at the end. Commands that need the network or files outside this folder don't run, so do without them. Don't look for ways around that.

Read the code around the change first, including what else calls it. If the project has tests, add one that fails without your change. Update its documentation and changelog when the change is one a user would notice. Never weaken or delete a test or a check to make it pass.

If the task is already done, or is wrong about how the project works, change nothing and say so.`;

// Works in the current folder.
export async function work(
  file: string,
  task: string,
  signal?: AbortSignal,
  permissions: Permissions = {},
): Promise<Work> {
  const root = realpathSync(process.cwd());
  // Settings meant for another run must not change this one.
  for (const k of [
    "MODEL",
    "EFFORT",
    "PROVIDER",
    "FEATURES",
    "MAX_STEPS",
    "CONTEXT_WINDOW",
    "USAGE_FILE",
    "TRACEPARENT",
  ])
    delete process.env[k];
  process.env.TRACE = process.env.TRACE_DIR ? "full" : "off";
  const { features, steps, options } = configure(["--config", file]);
  const on = parseFeatures(features);
  const model = process.env.MODEL;
  if (!model) throw Error("the profile needs a model");
  if (!on.native_tools) throw Error("the profile needs native_tools switched on");
  const control = options.coding?.verification_graph?.control ?? "harness";
  if (
    !options.verificationGraph ||
    !on.verification_graph ||
    !["harness", "hybrid"].includes(control)
  )
    throw Error(
      "the profile needs a verification graph that Keel enforces, because nobody checks the work before it is handed over",
    );
  on.cancellation = true;
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "keel-work-")));
  const scratch = path.join(temp, "scratch");
  mkdirSync(scratch);
  let guard: TrackingGuard | undefined;
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !KEEL_ENV.includes(k)),
    );
    guard = new TrackingGuard(root, permissions, env, scratch);
    guard.groups = path.join(temp, "groups"); // Its commands can only write in scratch.
    const r = await execute(nativeAdapter(model), task, steps, on, {
      ...options,
      systemPrompt: options.systemPrompt ?? { text: PROMPT(root) },
      conversation: { messages: [], files: new Map() },
      onMessage: (m) => {
        const text = m.role === "assistant" && textOf(m.parts);
        if (text) console.error(readable(text));
      },
      guard,
      signal,
    });
    const passed = r.graph?.result === "passed";
    const done = r.termination === "model_finished";
    guard.stop();
    const files = done && passed ? await filesNow(options.verificationGraph, signal) : undefined;
    const moved = !!files && revisionOf(files) !== r.graph!.revision;
    return {
      state:
        files && !moved ? "finished" : BLOCKED.includes(r.termination) ? "blocked" : "unfinished",
      reason: !done
        ? r.output
        : moved
          ? "files changed after the checks passed"
          : passed
            ? ""
            : "it changed nothing",
      answer: done ? r.output : "",
      path: r.graph?.path ?? [],
      repairs: r.graph?.repairs ?? 0,
      usage: {
        requests: r.usage.steps,
        input: r.usage.input_tokens,
        output: r.usage.output_tokens,
      },
      reviews: r.graph?.reviews,
      files: files && Object.fromEntries(files),
    };
  } finally {
    guard?.stop();
    discard(temp);
  }
}

async function main() {
  const [file, out] = process.argv.slice(2);
  if (!file)
    throw Error(
      'usage: node scripts/work.ts PROFILE.json [RESULT.json], with {"task": "..."} as input',
    );
  const { task } = JSON.parse(readFileSync(0, "utf8")) as { task?: unknown };
  if (typeof task !== "string" || !task.trim()) throw Error('expected {"task": "..."} as input');
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(s, () => stop.abort(new Halt("cancelled")));
  const done = await work(path.resolve(file), task, stop.signal);
  if (out) writeFileSync(out, JSON.stringify(done));
  if (done.reason) console.error(done.reason);
  process.exitCode = done.state === "finished" ? 0 : done.state === "blocked" ? PLEASE_RETRY : 1;
}
if (import.meta.main ?? process.argv[1]?.endsWith("work.ts"))
  main().catch((e) => {
    console.error((e as Error).message);
    process.exitCode = PLEASE_RETRY;
  });
