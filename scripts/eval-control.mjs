// Paired local discovery probe. Tool calls are allowlisted before dispatch.
import { mkdtemp, writeFile, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execute } from "../agent.ts";
import { configure } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { toolCallsOf } from "../messages.ts";
import { Halt } from "../trajectory.ts";
import { randomUUID } from "node:crypto";

const name = process.argv[2] ?? "qwen";
if (!["qwen", "devstral", "gpt-oss"].includes(name)) throw Error("Choose a bundled Ollama model");
for (const key of [
  "MODEL",
  "BASE_URL",
  "API_KEY",
  "FEATURES",
  "TRACE",
  "MAX_STEPS",
  "USAGE_FILE",
  "CONTEXT_WINDOW",
  "EFFORT",
  "TASK_ID",
])
  delete process.env[key];
const { options, features } = configure([
  "--config",
  fileURLToPath(new URL("../profiles/" + name + ".json", import.meta.url)),
]);
if (
  process.env.BASE_URL !== "http://127.0.0.1:11434/v1" ||
  !parseFeatures(features).native_tools ||
  options.verify
)
  throw Error("Requires local native profile");
const root = process.cwd();
process.env.TRACE = "metrics";
process.env.EXPERIMENT_ID = "discovery-" + randomUUID();
const editing = process.argv[3] === "edit";
const task = editing
  ? "Read report.txt with the read tool. Call keel list, then drop the read observation by id, then restore that same id. Use separate turns. Do not use shell commands. Include the exact identifier and verdict in every final response including confirmations."
  : "Read report.txt with the read tool. Do not use shell commands. Use runtime tools as needed. Include the exact identifier and verdict in every final response including confirmations.";
const modes = editing ? ["all"] : ["all", "progressive"];
if (process.argv[3] === "reverse") modes.reverse();
for (const exposure of modes) {
  const tmp = await mkdtemp(join(tmpdir(), "keel-probe-"));
  const dir = join(root, "traces", "discovery", process.env.EXPERIMENT_ID, exposure);
  process.env.TRACE_DIR = dir;
  try {
    process.chdir(tmp);
    await writeFile("report.txt", "Identifier: COPPER-8472\nVerdict: PASS\n");
    const adapter = nativeAdapter(process.env.MODEL),
      parse = adapter.fromWire;
    adapter.fromWire = (r) => {
      const m = parse(r);
      for (const c of toolCallsOf(m.parts))
        if (c.name !== "keel" && !(c.name === "read" && c.args?.path === "report.txt"))
          throw new Halt("guard_blocked");
      return m;
    };
    const r = await execute(adapter, task, 8, parseFeatures(features), {
      ...options,
      context: { control: "model" },
      resourceFeedback: true,
      tools: { exposure },
      limits: { requests: 8, tools: 8, milliseconds: 120000 },
    });
    const run = (await readdir(dir))[0];
    const events = (await readFile(join(dir, run, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    const actions = events
      .filter((e) => e.name === "capability.invoked")
      .map((e) => [e.data.action, e.data.error]);
    const blocked = events.filter((e) => e.name === "capability.blocked").length;
    const read = events.some(
      (e) => e.name === "tool.ended" && e.data.tool === "read" && !e.data.error,
    );
    const drop = events.findIndex(
      (e) => e.name === "capability.invoked" && e.data.action === "drop" && !e.data.error,
    );
    const restored =
      drop >= 0 &&
      events
        .slice(drop + 1)
        .some(
          (e) =>
            e.name === "capability.invoked" &&
            e.data.action === "restore" &&
            !e.data.error &&
            e.data.id === events[drop].data.id,
        );
    const listed =
      drop >= 0 &&
      events
        .slice(0, drop)
        .some((e) => e.name === "capability.invoked" && e.data.action === "list" && !e.data.error);
    const summary = JSON.parse(await readFile(join(dir, run, "summary.json"), "utf8"));
    if (!summary.recording.complete) throw Error("Incomplete trace. Cannot grade trial.");
    const passed =
      (!editing || (listed && restored)) &&
      r.termination === "model_finished" &&
      read &&
      r.output.includes("COPPER-8472") &&
      /\bPASS\b/.test(r.output);
    await writeFile(
      join(dir, run, "verification.json"),
      JSON.stringify({ run_id: run, result: passed ? "passed" : "failed" }),
    );
    console.log(
      JSON.stringify({
        name,
        editing,
        exposure,
        actions,
        blocked,
        read,
        passed,
        termination: r.termination,
        input: r.usage.input_tokens,
        output: r.usage.output_tokens,
        run,
      }),
    );
    if (!passed) process.exitCode = 1;
  } finally {
    process.chdir(root);
    await rm(tmp, { recursive: true, force: true });
  }
}
