import { baseline, compare, describe } from "./pairs.ts";
import { parseArgs } from "node:util";
import { suite, guard, check, workspace, hash } from "./suite.ts";
import { behavior as gradeBehavior, type Observation } from "./evidence.ts";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { analysis, design } from "./design.ts";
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

const {
  positionals: [file, output, ...extra],
  values: args,
} = parseArgs({
  allowPositionals: true,
  options: {
    registry: { type: "boolean" },
    live: { type: "boolean" },
    model: { type: "string" },
    repeat: { type: "string" },
    baseline: { type: "string" },
  },
});
if (extra.length || args.model === "" || args.baseline === "") throw Error("Unexpected arguments");
if (args.registry) {
  console.log(JSON.stringify(registry, null, 2));
  process.exit(0);
}
if (!file || !output) throw Error("Use CONFIG.json NEW_OUTPUT_DIR");
const out = resolve(output);
const input = JSON.parse(readFileSync(file, "utf8"));
const dataset = input?.cases !== undefined ? suite(input, !args.model) : undefined;
if (!dataset && (args.model || args.repeat))
  throw Error("Legacy sweeps set models and repetitions in JSON");
const spec = dataset
  ? {
      base: input.base === undefined ? {} : input.base,
      models: [args.model ? "ollama/" + args.model : "scripted"],
      tasks: [...dataset.keys()],
      repetitions: Number(args.repeat ?? 1),
      seed: 42,
      sweep:
        input.sweep === undefined ? { completionPolicy: ["none", "preserve_format"] } : input.sweep,
    }
  : input;
const plan = design(spec, dataset);
const host = "http://127.0.0.1:11434";
const live = new Set(plan.schedule.map((r) => r.model).filter((m) => m !== "scripted"));
if (live.size && !args.live) throw Error("Pass --live explicitly to run installed local models");
const limits = { requests: 10, tools: 8, milliseconds: 180000 };
const cwd = process.cwd(),
  send = globalThis.fetch,
  id = randomUUID();
const save = (path: string, x: unknown) =>
  writeFileSync(join(out, path), JSON.stringify(x, null, 2) + "\n", { flag: "wx" });
const tags: Record<string, string> = {};
if (live.size) {
  const models = (
    await (await fetch(host + "/api/tags", { signal: AbortSignal.timeout(5000) })).json()
  ).models;
  for (const m of live) {
    const tag = models.find((x: { name: string }) => x.name === m.slice(7));
    if (!tag?.digest || tag.remote_model || tag.remote_host)
      throw Error("Missing local model " + m);
    tags[m] = tag.digest;
  }
}
const contract = hash({
  input,
  spec,
  tags,
  limits,
  code: ["lab", "suite", "pairs", "design", "evidence", "transitions", "interaction"].map((n) =>
    readFileSync(new URL(n + ".ts", import.meta.url), "utf8"),
  ),
});
const prior = args.baseline ? resolve(args.baseline) : undefined;
const previous = prior ? baseline(prior, contract, plan) : undefined;
mkdirSync(out, { recursive: false, mode: 0o700 });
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
  contract,
  dataset: dataset ? input : undefined,
  spec,
  ...plan,
  limits: dataset ? undefined : limits,
  tags,
  node: process.version,
  driver: createHash("sha256")
    .update(readFileSync(new URL(import.meta.url)))
    .digest("hex"),
});
for (const k of [
  "API_KEY",
  "EFFORT",
  "PROVIDER",
  "USAGE_FILE",
  "TRACEPARENT",
  "KEEL_REVISION",
  "MAX_STEPS",
  "FEATURES",
  "IDLE_TIMEOUT_MS",
  "RETRY_DELAY_MS",
])
  delete process.env[k];
const rows: Parameters<typeof compare>[0] = [];
for (const [n, { model, task, round, index }] of plan.schedule.entries()) {
  const { flags, options } = configs[index];
  const { levels, profile } = plan.conditions[index];
  const local = model !== "scripted",
    tag = local ? model.slice(7) : model;
  const work = mkdtempSync(join(tmpdir(), "keel-lab-"));
  const dir = join(out, String(n));
  const item = dataset?.get(task);
  const budget = item?.limits ?? limits;
  const value = "PINE-" + (3500 + round * 19);
  const expected = item?.expect.answer.trim() ?? (task === "format" ? "7" : value);
  const prompt =
    item?.prompt ??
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
    )[task] +
      " Use separate turns. Never run shell commands. Return only the answer, even on confirmation.";
  try {
    process.chdir(work);
    if (item) {
      for (const [name, body] of Object.entries(item.files))
        writeFileSync(name, body, { flag: "wx" });
    } else writeFileSync("data.txt", "old=PINE-0000\nactive=" + value + "\n");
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
    let turn = 0,
      context = "",
      firstContext = "";
    const pending = new Map<string, Observation>();
    adapter.toWire = (messages, tools) => {
      if (item) {
        context =
          messages[1]?.role === "user" && textOf(messages[1].parts).startsWith(prompt)
            ? textOf(messages[1].parts).slice(prompt.length)
            : "";
        tools = tools.filter(
          (t) =>
            ["read", "working_memory", "planning", "keel"].includes(t.name) ||
            (t.name === "edit" && item.tier === "E3"),
        );
      }
      for (const m of messages.slice().reverse())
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
        if (!answers.length) firstContext = context;
        if (!answers.length)
          firstEvidence = item
            ? !check(item, observedCalls, workspace()).length &&
              (!item.expect.context || firstContext.includes(item.expect.context))
            : gradeBehavior(task, expected, observedCalls, !!flags.code_search);
        answers.push(textOf(m.parts).trim());
      }
      step++;
      const seen = new Set<string>();
      for (const c of actions) {
        const a = c.args as Record<string, unknown> | null;
        if (!a) throw new Halt("guard_blocked");
        if (item) {
          guard(item, c.name, a);
          if (seen.has(c.id)) throw new Halt("invalid_reply");
          seen.add(c.id);
        } else if (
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
        return send(url, {
          ...init,
          body: JSON.stringify({ ...wire, temperature: 0, max_tokens: 768 }),
        });
      const visible = (tool: string) =>
        wire.tools?.some((x: { function: { name: string } }) => x.function.name === tool);
      const reply = (message: object) =>
        Response.json({ choices: [{ message, finish_reason: "stop" }] });
      const call = (name: string, args: object) =>
        reply({ tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] });
      if (item) {
        const script = item.script!;
        const action = script[Math.min(turn++, script.length - 1)];
        return typeof action === "string"
          ? reply({ content: action })
          : call(action.tool, action.args);
      }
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
            path:
              task === "recover" && !calls.includes("read:missing.txt")
                ? "missing.txt"
                : "data.txt",
          })
        );
      }
      const found = evidence.join("\n").match(/PINE-[1-9]\d+/)?.[0];
      return reply({ content: task === "format" ? "7" : (found ?? "missing") });
    };
    const result = await execute(adapter, prompt, budget.requests, flags, {
      ...options,
      limits: budget,
    });
    const traces = await load(dir);
    if (traces.length !== 1 || !traces[0].complete) throw Error("Incomplete trace");
    const { meta, events } = traces[0];
    const decisions = events
      .filter((e: { name: string }) => e.name === "feature.decision")
      .map((e: { data: unknown }) => e.data);
    const decision = (feature: string, reason: string) =>
      decisions.some(
        (e: { feature: string; reason: string }) => e.feature === feature && e.reason === reason,
      );
    const required =
      task === "memory"
        ? "working_memory"
        : task === "lookup" && flags.code_search
          ? "code_search"
          : undefined;
    const activated =
      !required || !options.activation?.includes(required) || decision(required, "activate");
    const recovered =
      task !== "recover" ||
      options.recovery?.trigger !== "tool_error" ||
      decision("recovery", options.recovery.strategy + "_tool_error");
    const files = item ? workspace() : undefined;
    const failed = item
      ? check(item, observedCalls, files!)
      : activated && recovered && gradeBehavior(task, expected, observedCalls, !!flags.code_search)
        ? []
        : ["trajectory"];
    if (pending.size) failed.push("missing tool evidence");
    if (item?.expect.context && !firstContext.includes(item.expect.context))
      failed.push("injected context");
    const requiredDecision = item?.expect.decision;
    if (requiredDecision && !decision(requiredDecision.feature, requiredDecision.reason))
      failed.push("decision");
    const behavior = !failed.length;
    if (result.termination !== "model_finished") failed.push(result.termination);
    if (result.output.trim() !== expected) failed.push("answer");
    const passed = failed.length === 0;
    const row = {
      model,
      task,
      round,
      index,
      levels,
      passed,
      failed,
      classification: passed
        ? "none"
        : result.termination === "model_finished"
          ? "grade"
          : result.termination === "guard_blocked"
            ? "policy"
            : result.classification,
      tools: observedCalls.length,
      tier: item?.tier,
      behavior,
      draft:
        answers.length &&
        (result.resources.completion?.requests || result.resources.self_review?.requests)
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
    if (item) {
      const evidence = {
        run: meta.run_id,
        task,
        prompt,
        firstContext,
        answer: result.output,
        answers,
        observations: observedCalls,
        files,
      };
      save(join(String(n), "evidence.json"), evidence);
      if (item.rubric)
        appendFileSync(
          join(out, "review.jsonl"),
          JSON.stringify({ ...evidence, rubric: item.rubric }) + "\n",
        );
    }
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
for (const priorRows of previous ? [undefined, previous] : [undefined]) {
  const pairs = compare(rows, plan, priorRows);
  const report = describe(pairs, !!priorRows);
  save(priorRows ? "comparison.json" : "pairs.json", pairs);
  writeFileSync(join(out, priorRows ? "comparison.md" : "pairs.md"), report.md + "\n");
  console.log(report.summary);
  if (report.excluded || (priorRows && report.regressions)) process.exitCode = 1;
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
md.push("## Failed checks", "");
for (const row of rows.filter((r) => !r.passed).slice(0, 100))
  md.push(
    "- " +
      row.task +
      " · " +
      row.model +
      " · round " +
      row.round +
      " · " +
      row.levels +
      " · " +
      row.classification +
      " · " +
      row.failed.join(", "),
  );
if (rows.every((r) => r.passed)) md.push("None.");
md.push("", readFileSync(join(out, "pairs.md"), "utf8"));
writeFileSync(join(out, "report.md"), md.join("\n"));
if (rows.some((r) => r.model === "scripted" && !r.passed)) process.exitCode = 1;
