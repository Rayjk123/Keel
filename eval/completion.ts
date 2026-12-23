// Counterbalanced, tool-free tasks for testing completion behavior on local Ollama.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execute } from "../agent.ts";
import { completionPolicies } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { textOf, toolCallsOf } from "../messages.ts";
import { Halt } from "../trajectory.ts";

const tasks = [
  ["status", "The HTTP response was 201 Created. Return only the numeric status code.", "201"],
  [
    "slice",
    "What does JavaScript 'abcdef'.slice(1,4) return? Return only the letters, without quotes.",
    "bcd",
  ],
  [
    "branch",
    "A threshold is inclusive. The code uses score > 8 instead of score >= 8. At score 8, return only BUG or OK.",
    "BUG",
  ],
  [
    "json",
    "Return a compact JSON object with only key ready and boolean value false, no whitespace or markdown.",
    '{"ready":false}',
  ],
];
const [model, out, port = "11434", order = "forward"] = process.argv.slice(2);
if (
  !["forward", "reverse"].includes(order) ||
  !model ||
  model.includes("cloud") ||
  !out ||
  !/^\d+$/.test(port) ||
  +port > 65535 ||
  +port < 1
)
  throw Error("Use MODEL OUT [local Ollama port] [forward|reverse]");
const host = "http://127.0.0.1:" + port;
const tag = (await (await fetch(host + "/api/tags")).json()).models.find(
  (x: { name: string }) => x.name === model,
);
if (!tag || tag.remote_model || tag.remote_host) throw Error("Choose an installed local model");
const version = (await (await fetch(host + "/api/version")).json()).version;
const root = resolve(out);
mkdirSync(root, { recursive: true });
const id = randomUUID();
const suffix =
  " Do not use tools. Keep the required output format on every reply, including confirmations.";
const schedule = tasks.flatMap(([name, prompt, expected], i) =>
  [0, 1, 3, 2].map((j) => ({
    name,
    task: prompt + suffix,
    expected,
    completionPolicy: completionPolicies[(i + j) % 4],
  })),
);
if (order === "reverse") schedule.reverse();
const options = { temperature: 0, max_tokens: 768 };
const limits = { requests: 3, tools: 1, milliseconds: 180000 };
const flags = parseFeatures("-streaming,-reasoning_replay");
writeFileSync(
  join(root, "protocol.json"),
  JSON.stringify(
    {
      id,
      model,
      order,
      digest: tag.digest,
      version,
      started: new Date(),
      options,
      limits,
      flags,
      schedule,
    },
    null,
    2,
  ) + "\n",
  { flag: "wx" },
);
for (const k of ["API_KEY", "EFFORT", "TRACEPARENT", "USAGE_FILE", "KEEL_REVISION"])
  delete process.env[k];
Object.assign(process.env, {
  BASE_URL: host + "/v1",
  MODEL: model,
  TRACE: "metrics",
  TRACE_PROVIDER: "ollama",
  EXPERIMENT_ID: id,
  CONTEXT_WINDOW: "8192",
});
const send = globalThis.fetch;
globalThis.fetch = (url, init) =>
  send(url, { ...init, body: JSON.stringify({ ...JSON.parse(String(init?.body)), ...options }) });
for (const { name, task, expected, completionPolicy } of schedule) {
  const dir = join(root, name + "-" + completionPolicy);
  process.env.TASK_ID = "completion-" + name;
  process.env.TRACE_DIR = dir;
  const adapter = nativeAdapter(model),
    parse = adapter.fromWire;
  const replies: string[] = [];
  const blocked: string[] = [];
  adapter.fromWire = (wire) => {
    const m = parse(wire);
    const calls = toolCallsOf(m.parts);
    if (calls.length) {
      blocked.push(...calls.map((c) => c.name));
      throw new Halt("guard_blocked");
    }
    replies.push(textOf(m.parts).trim());
    return m;
  };
  const start = Date.now();
  const r = await execute(adapter, task, 3, flags, { completionPolicy, limits });
  const [run] = readdirSync(dir);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, run, file), "utf8"));
  const manifest = read("manifest.json");
  if (!read("summary.json").recording.complete || manifest.completionPolicy !== completionPolicy)
    throw Error("Missing trace or policy");
  const answer = r.output.trim();
  const passed = r.termination === "model_finished" && answer === expected;
  const row = {
    name,
    completionPolicy,
    expected,
    replies,
    blocked,
    answer,
    draftExact: replies[0] === expected,
    passed,
    termination: r.termination,
    input: r.usage.input_tokens,
    output: r.usage.output_tokens,
    ms: Date.now() - start,
    run,
    source: manifest.source_sha256,
  };
  writeFileSync(
    join(dir, run, "verification.json"),
    JSON.stringify({ run_id: run, result: passed ? "passed" : "failed" }),
  );
  appendFileSync(join(root, "results.jsonl"), JSON.stringify(row) + "\n");
  console.log(name, completionPolicy, r.termination, row.draftExact, passed);
  if (r.termination === "model_error") throw Error(answer);
}
