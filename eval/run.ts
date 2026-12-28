import { policy, type CodingName } from "../features/policies.ts";
import { codingCases, setup, probe, codingScript } from "./coding.ts";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { execute } from "../agent.ts";
import { configure } from "../config.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseFeatures } from "../features/index.ts";
import { toolCallsOf } from "../messages.ts";
import { load } from "../scripts/traces.mjs";
import { guard, scripted } from "./driver.ts";
import { grade } from "./grade.ts";
import { compareRun, publish } from "./compare.ts";
import { report, type Row } from "./report.ts";
import { behavioral, behaviors, mechanics, id, type Case } from "./tasks.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values: args } = parseArgs({
  options: {
    coding: { type: "boolean" },
    tier: { type: "string" },
    task: { type: "string" },
    model: { type: "string" },
    variants: { type: "string" },
    repeat: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
  },
});
const live = args.model;
if (
  live !== undefined &&
  (!["qwen", "devstral", "gpt-oss"].includes(live) || args.tier !== "E1" || !args.task)
)
  throw Error("Live evaluation requires --tier E1 --task NAME --model qwen|devstral|gpt-oss");
function positive(raw: string, max: number) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw Error("Expected a count from 1 to " + max);
  return n;
}
const variants = positive(args.variants ?? (live ? "1" : "5"), 5);
const repeats = positive(args.repeat ?? "1", 20);
const cases = (
  args.coding
    ? codingCases(variants)
    : [
        ...mechanics(),
        ...Array.from({ length: variants }, (_, i) =>
          behaviors.flatMap((n) => behavioral(i + 1, n)),
        ).flat(),
      ]
).filter(
  (c) =>
    (args.tier === undefined || args.tier === c.tier) &&
    (args.task === undefined || args.task === c.name),
);
if (!cases.length) throw Error("No matching cases");
const plan = Array.from({ length: repeats }, (_, i) =>
  (i % 2 ? [...cases].reverse() : cases).map((c) => ({ c, round: i + 1 })),
).flat();
for (const key of [
  "BASE_URL",
  "MODEL",
  "API_KEY",
  "FEATURES",
  "EFFORT",
  "PROVIDER",
  "USAGE_FILE",
  "MAX_STEPS",
  "CONTEXT_WINDOW",
  "TRACEPARENT",
  "IDLE_TIMEOUT_MS",
  "RETRY_DELAY_MS",
  "KEEL_REVISION",
])
  delete process.env[key];
const profile = live ? join(root, "profiles", live + ".json") : undefined;
const { features, options } = configure(profile ? ["--config", profile] : []);
const flags = parseFeatures(features);
if (
  live &&
  (!flags.native_tools || process.env.BASE_URL !== "http://127.0.0.1:11434/v1" || options.verify)
)
  throw Error("Requires a local native Ollama profile");
if (!live)
  Object.assign(process.env, {
    MODEL: "scripted",
    BASE_URL: "http://offline.invalid/v1",
    CONTEXT_WINDOW: "32768",
    RETRY_DELAY_MS: "0",
  });
const model = process.env.MODEL!;
const controls = {
  context: { control: "model" as const },
  resourceFeedback: true,
  loopRepeats: 3,
  staleSteps: 2,
};
const order: [string, number][] = plan.map(({ c, round }) => [id(c), round]);
const experiment = randomUUID();
const out = resolve(args.out ?? join(root, "traces", "eval", experiment));
mkdirSync(resolve(out, ".."), { recursive: true });
mkdirSync(out, { mode: 0o700 });
function revision() {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}
const commit = revision();
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const sources = Object.fromEntries(
  [".", "features", "eval"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((n) => n.endsWith(".ts"))
      .map((n) => [join(dir, n), hash(readFileSync(join(root, dir, n)))]),
  ),
);
sources["scripts/traces.mjs"] = hash(readFileSync(join(root, "scripts/traces.mjs")));
const save = (path: string, value: unknown) =>
  writeFileSync(join(out, path), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
save("manifest.json", {
  version: 1,
  experiment,
  model,
  provider: live ? "ollama" : "scripted",
  started: new Date().toISOString(),
  keel_commit: commit,
  source_sha256: sources,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  features: flags,
  codingSuite: args.coding,
  codingConditions: args.coding
    ? Object.fromEntries(
        cases.map((c) => {
          const key = c.name.replaceAll("-", "_") as CodingName;
          return [
            id(c),
            {
              [key]: policy(
                key,
                c.tier === "E0" ? false : key === "instructions" ? { control: "model" } : true,
              ),
            },
          ];
        }),
      )
    : undefined,
  ...controls,
  profile_sha256: profile ? hash(readFileSync(profile)) : undefined,
  expected: plan.length,
  cases,
  order,
});
Object.assign(process.env, {
  TRACE: "metrics",
  TRACE_PROVIDER: live ? "ollama" : "scripted",
  KEEL_REVISION: commit,
  EXPERIMENT_ID: experiment,
});
const rows: Row[] = [];
console.log("Evaluation directory", out);
async function trial(c: Case, round: number): Promise<Row> {
  const row: Row = {
    id: id(c),
    round,
    tier: c.tier,
    name: c.name,
    exposure: c.exposure,
    model,
    failed: [],
    termination: "error",
    requests: 0,
    tools: 0,
    input: 0,
    output: 0,
    ms: 0,
  };
  const temp = mkdtempSync(join(tmpdir(), "keel-eval-"));
  const savedEnv = { ...process.env };
  const cwd = process.cwd(),
    fetch = globalThis.fetch;
  const dir = row.id + "-" + round;
  try {
    process.chdir(temp);
    for (const [path, data] of Object.entries(c.files)) {
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, data, { flag: "wx" });
    }
    const codingOptions = args.coding ? setup(c) : {};
    const trialFlags =
      args.coding && c.tier === "E1" ? { ...flags, [c.name.replaceAll("-", "_")]: true } : flags;
    process.env.TASK_ID = (args.coding ? "coding-" : "") + [c.tier, c.name, c.variant].join("-");
    process.env.TRACE_DIR = join(out, dir);
    if (!live) globalThis.fetch = args.coding ? codingScript(c) : scripted(c);
    const adapter = nativeAdapter(model),
      parse = adapter.fromWire;
    const reads: string[] = [],
      ranges: { offset?: unknown; limit?: unknown }[] = [];
    const codingGrade = args.coding ? probe(c, adapter) : undefined;
    if (!args.coding)
      adapter.fromWire = (wire) => {
        const m = parse(wire),
          calls = toolCallsOf(m.parts);
        guard(c, calls);
        for (const t of calls)
          if (t.name === "read") {
            const { path, offset, limit } = t.args as {
              path: string;
              offset?: unknown;
              limit?: unknown;
            };
            reads.push(path);
            ranges.push({ offset, limit });
          }
        return m;
      };
    const result = await execute(adapter, c.task, c.steps, trialFlags, {
      ...options,
      ...codingOptions,
      ...controls,
      tools: { exposure: c.exposure },
      limits: c.limits,
    });
    const traces = await load(process.env.TRACE_DIR);
    if (traces.length !== 1) throw Error("Expected one trace");
    const trace = traces[0];
    const events = trace.events;
    const failed = (codingGrade ?? grade.bind(null, c))({
      complete: trace.complete,
      termination: result.termination,
      output: result.output,
      events,
      reads,
      ranges,
    });
    const run = trace.meta.run_id;
    row.trace = dir + "/" + run;
    save(row.trace + "/verification.json", {
      run_id: run,
      result: failed.length ? "failed" : "passed",
      reads,
      answerMatched: c.expected ? result.output.trim() === c.expected : undefined,
      failed,
    });
    return {
      ...row,
      termination: result.termination,
      failed,
      requests: events.filter((e: { name: string }) => e.name === "model.started").length,
      tools: events.filter((e: { name: string }) => e.name === "tool.ended").length,
      input: result.usage.input_tokens,
      output: result.usage.output_tokens,
      ms: trace.ms,
    };
  } catch (error) {
    console.error(row.id, error);
    return { ...row, failed: ["runner error"] };
  } finally {
    process.env = savedEnv;
    globalThis.fetch = fetch;
    process.chdir(cwd);
    rmSync(temp, { recursive: true, force: true });
  }
}
for (const { c, round } of plan) {
  const row = await trial(c, round);
  rows.push(row);
  appendFileSync(join(out, "results.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
}
const summary = report(rows, plan.length, order);
writeFileSync(join(out, "report.md"), summary);
console.log(summary);
if (rows.some((r) => r.failed.length)) process.exitCode = 1;

if (args.baseline !== undefined) {
  try {
    publish(compareRun(args.baseline, out), out);
  } catch (error) {
    const reason = (error as Error).message;
    save("comparison.json", { incompatible: true, reason });
    writeFileSync(join(out, "comparison.md"), "## Comparison unavailable\n\n" + reason + "\n");
    console.error(reason);
    process.exitCode = 2;
  }
}
