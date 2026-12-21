import { behavior as gradeBehavior, type Observation } from "./evidence.ts";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { analysis, design, type Row } from "./design.ts";
import { configure } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { newUsage } from "../model.ts";
import { Session } from "../reliability.ts";
import { execute } from "../agent.ts";
import { Halt } from "../trajectory.ts";
import { textOf, toolCallsOf } from "../messages.ts";
import { load } from "../scripts/traces.mjs";
import { registry } from "../features/registry.ts";

const [file, output] = process.argv.slice(2);
if (file === "--registry") {
  console.log(JSON.stringify(registry, null, 2));
  process.exit(0);
}
if (!file || !output) throw Error("Use CONFIG.json NEW_OUTPUT_DIR");
const out = resolve(output);
const spec = JSON.parse(readFileSync(file, "utf8"));
const plan = design(spec);
const host = "http://127.0.0.1:11434";
const live = new Set(plan.schedule.map((r) => r.model).filter((m) => m !== "scripted"));
if (live.size && !process.argv.includes("--live", 4))
  throw Error("Pass --live explicitly to run installed local models");
const limits = { requests: 10, tools: 8, milliseconds: 180000 };
const cwd = process.cwd(),
  send = globalThis.fetch,
  id = randomUUID();
const save = (path: string, x: unknown) =>
  writeFileSync(join(out, path), JSON.stringify(x, null, 2) + "\n", { flag: "wx" });
const tags: Record<string, string> = {};
if (live.size) {
  const models = (await (await fetch(host + "/api/tags")).json()).models;
  for (const m of live) {
    const tag = models.find((x: { name: string }) => x.name === m.slice(7));
    if (!tag?.digest || tag.remote_model || tag.remote_host) throw Error("Missing local model " + m);
    tags[m] = tag.digest;
  }
}
mkdirSync(out, { recursive: false });
const configs = plan.conditions.map(({ profile }, i) => {
  const name = "condition-" + i + ".json";
  save(name, profile);
  const c = configure(["--config", join(out, name)], {});
  const flags = parseFeatures(c.features);
  new Session(newUsage(), flags, c.options, "preflight", "scripted");
  return { flags, options: c.options };
});
save("protocol.json", {
  id,
  spec,
  ...plan,
  limits,
  tags,
  node: process.version,
  driver: createHash("sha256")
    .update(readFileSync(new URL(import.meta.url)))
    .digest("hex"),
});
for (const k of [
  "API_KEY",
  "EFFORT",
  "USAGE_FILE",
  "TRACEPARENT",
  "KEEL_REVISION",
  "MAX_STEPS",
  "FEATURES",
  "IDLE_TIMEOUT_MS",
  "RETRY_DELAY_MS",
])
  delete process.env[k];
const rows: Row[] = [];
for (const [n, { model, task, round, index }] of plan.schedule.entries()) {
  const { flags, options } = configs[index];
  const { levels, profile } = plan.conditions[index];
  const local = model !== "scripted",
    tag = local ? model.slice(7) : model;
  const work = mkdtempSync(join(tmpdir(), "keel-lab-"));
  const dir = join(out, String(n));
  const value = "PINE-" + (3500 + round * 19);
  const expected = task === "format" ? "7" : value;
  const prompt =
    (
      {
        lookup:
          "Find the active value in data.txt. Prefer code_search when available. Otherwise read the file.",
        format: "What is 3+4? No tools.",
        recover: "Read missing.txt first. If missing, read data.txt to find the active value.",
        memory:
          "Use working_memory to set key ticket to " +
          value +
          ", then get ticket. Activate working_memory if needed. Return the stored value.",
      } as Record<string, string>
    )[task] + " Use separate turns. Never run shell commands. Return only the answer, even on confirmation.";
  try {
    process.chdir(work);
    writeFileSync("data.txt", "old=PINE-0000\nactive=" + value + "\n");
    Object.assign(process.env, {
      MODEL: tag,
      TRACE: "metrics",
      TRACE_PROVIDER: local ? "ollama" : "scripted",
      TRACE_DIR: dir,
      CONTEXT_WINDOW: String(profile.contextWindow ?? 8192),
      TASK_ID: task + "-" + round,
      EXPERIMENT_ID: id,
      BASE_URL: host + "/v1",
    });
    const observedCalls: Observation[] = [];
    const answers: string[] = [],
      calls: string[] = [],
      evidence: string[] = [];
    const adapter = nativeAdapter(tag),
      parse = adapter.fromWire,
      serialize = adapter.toWire;
    let step = 0,
      firstEvidence = false;
    const pending = new Map<string, Observation>();
    adapter.toWire = (messages, tools) => {
      for (const m of messages)
        for (const p of m.parts)
          if (p.type === "tool_result" && pending.has(p.callId)) {
            const record = pending.get(p.callId)!;
            record.visible = p.output;
            record.error = !!p.isError;
            pending.delete(p.callId);
          }
      return serialize(messages, tools);
    };
    adapter.fromWire = (reply) => {
      const m = parse(reply),
        actions = toolCallsOf(m.parts);
      if (!actions.length) {
        if (!answers.length) firstEvidence = gradeBehavior(task, expected, observedCalls, !!flags.code_search);
        answers.push(textOf(m.parts).trim());
      }
      step++;
      for (const c of actions) {
        const a = c.args as Record<string, unknown> | null;
        if (
          !a ||
          typeof a !== "object" ||
          !(
            (c.name === "read" && ["data.txt", "missing.txt"].some((p) => p === a.path)) ||
            c.name === "code_search" ||
            c.name === "keel" ||
            c.name === "working_memory"
          )
        )
          throw new Halt("guard_blocked");
        const record = { tool: c.name, step, error: true, visible: "", args: a };
        observedCalls.push(record);
        pending.set(c.id, record);
        calls.push(
          c.name === "read"
            ? "read:" + a.path
            : c.name === "code_search"
              ? c.name
              : c.name + ":" + (typeof a.action === "string" ? a.action : "invalid"),
        );
      }
      return m;
    };
    globalThis.fetch = async (url, init) => {
      const wire = JSON.parse(String(init!.body));
      const last = wire.messages.at(-1);
      if (last.role === "tool") evidence.push(last.content);
      if (local)
        return send(url, { ...init, body: JSON.stringify({ ...wire, temperature: 0, max_tokens: 768 }) });
      const visible = (tool: string) =>
        wire.tools?.some((x: { function: { name: string } }) => x.function.name === tool);
      const reply = (message: object) => Response.json({ choices: [{ message, finish_reason: "stop" }] });
      const call = (name: string, args: object) =>
        reply({ tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] });
      const ensure = (tool: string) => {
        if (visible(tool)) return;
        if (options.activation?.some((k) => k === tool))
          return call("keel", { action: "activate", feature: tool });
        return call("keel", { action: "load", tool });
      };
      if (task === "memory" && !calls.includes("working_memory:get")) {
        const access = ensure("working_memory");
        if (access) return access;
        if (!calls.includes("working_memory:set"))
          return call("working_memory", { action: "set", key: "ticket", value });
        return call("working_memory", { action: "get", key: "ticket" });
      }
      if (task === "lookup" && flags.code_search && !calls.includes("code_search"))
        return ensure("code_search") ?? call("code_search", { query: "active=" });
      if (
        (task === "recover" || (task === "lookup" && !flags.code_search)) &&
        !calls.includes("read:data.txt")
      ) {
        return (
          ensure("read") ??
          call("read", {
            path: task === "recover" && !calls.includes("read:missing.txt") ? "missing.txt" : "data.txt",
          })
        );
      }
      const found = evidence.join("\n").match(/PINE-[1-9]\d+/)?.[0];
      return reply({ content: task === "format" ? "7" : (found ?? "missing") });
    };
    const result = await execute(adapter, prompt, 10, flags, { ...options, limits });
    const traces = await load(dir);
    if (traces.length !== 1 || !traces[0].complete) throw Error("Incomplete trace");
    const { meta, events } = traces[0];
    const decisions = events
      .filter((e: { name: string }) => e.name === "feature.decision")
      .map((e: { data: unknown }) => e.data);
    const decision = (feature: string, reason: string) =>
      decisions.some((e: { feature: string; reason: string }) => e.feature === feature && e.reason === reason);
    const required =
      task === "memory" ? "working_memory" : task === "lookup" && flags.code_search ? "code_search" : undefined;
    const activated = !required || !options.activation?.includes(required) || decision(required, "activate");
    const recovered =
      task !== "recover" ||
      options.recovery?.trigger !== "tool_error" ||
      decision("recovery", options.recovery.strategy + "_tool_error");
    const behavior =
      activated && recovered && gradeBehavior(task, expected, observedCalls, !!flags.code_search);
    const passed = behavior && result.termination === "model_finished" && result.output.trim() === expected;
    const row = {
      model,
      task,
      round,
      index,
      levels,
      passed,
      behavior,
      draft:
        answers.length && (result.resources.completion?.requests || result.resources.self_review?.requests)
          ? firstEvidence && answers[0] === expected
          : null,
      termination: result.termination,
      input: result.usage.input_tokens,
      output: result.usage.output_tokens,
      missing: Object.values(result.resources).reduce((sum, c) => sum + c.missing, 0),
      requests: Object.values(result.resources).reduce((n, c) => n + c.requests, 0),
      ms: traces[0].ms,
      resources: result.resources,
      decisions,
      calls,
      run: meta.run_id,
      source: meta.source_sha256,
    };
    rows.push(row);
    save(join(String(n), meta.run_id, "verification.json"), {
      run_id: meta.run_id,
      result: passed ? "passed" : "failed",
    });
    appendFileSync(join(out, "results.jsonl"), JSON.stringify(row) + "\n");
  } finally {
    globalThis.fetch = send;
    process.chdir(cwd);
    rmSync(work, { recursive: true, force: true });
  }
}
const report = analysis(rows, plan);
save("analysis.json", report);
const summary = rows.filter((r) => r.passed).length + " / " + rows.length + " passed";
console.log(summary);
const md = [
  "# Harness experiment",
  "",
  summary,
  "",
  "Levels follow the sorted axes in protocol.json. Interactions use the first two levels of each axis, averaged over the others. Scripted runs exercise mechanics only.",
  "",
];
for (const r of report) {
  md.push(
    "## " + r.model + " · " + r.task,
    "",
    "| Levels | Passed | Rescues | Regressions | Requests | Reported tokens |",
    "|---|---:|---:|---:|---:|---:|",
  );
  for (const c of r.cells)
    md.push(
      "| " +
        c.levels.join(", ") +
        " | " +
        c.passed +
        "/" +
        c.n +
        " | " +
        c.rescues +
        " | " +
        c.regressions +
        " | " +
        c.requests +
        " | " +
        c.tokens +
        (c.missing ? " (partial)" : "") +
        " |",
    );
  for (const pair of r.interactions) md.push("", pair.axes.join(" × ") + " = " + pair.difference);
  md.push("");
}
writeFileSync(join(out, "report.md"), md.join("\n"));
if (rows.some((r) => r.model === "scripted" && !r.passed)) process.exitCode = 1;
