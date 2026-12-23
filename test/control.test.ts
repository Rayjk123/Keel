import { test, afterEach, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execute } from "../agent.ts";
import { configure, profile, type Options } from "../config.ts";
import { ALL, parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { textAdapter } from "../text-mode.ts";
import { Session } from "../reliability.ts";
import { newUsage } from "../model.ts";
import { contextManager } from "../features/context-management.ts";
import { say, type Message } from "../messages.ts";
const temp = mkdtempSync(join(tmpdir(), "keel-control-"));
const file = join(temp, "input.txt");
const secret = "OBSERVATION-" + "z".repeat(300);
writeFileSync(file, secret);
const original = { ...process.env },
  fetch = globalThis.fetch;
beforeEach(() => {
  Object.assign(process.env, {
    TRACE: "off",
    MODEL: "mock",
    CONTEXT_WINDOW: "32000",
    RETRY_DELAY_MS: "0",
  });
  delete process.env.USAGE_FILE;
});
afterEach(() => {
  process.env = { ...original };
  globalThis.fetch = fetch;
});
after(() => rmSync(temp, { recursive: true, force: true }));
type Request = {
  messages: { content: string | null; role: string; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
};
const seen: Request[] = [];
const call = (name: string, args: unknown) => ({
  function: { name, arguments: JSON.stringify(args) },
});
const ctl = (action: string, args: object = {}) => call("keel", { action, ...args });
const read = call("read", { path: file });
function serve(...turns: unknown[]) {
  seen.length = 0;
  globalThis.fetch = async (_, init) => {
    seen.push(JSON.parse(String(init!.body)));
    const turn = turns.shift() ?? "done";
    const message =
      typeof turn === "string"
        ? { content: turn }
        : { tool_calls: Array.isArray(turn) ? turn : [turn] };
    return Response.json({
      choices: [{ message, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    });
  };
}
const model: Options = { context: { control: "model" } };
const run = (options: Options = {}, steps = 12) =>
  execute(nativeAdapter("mock"), "protected", steps, ALL, options);
const names = (i: number) => seen[i].tools!.map((t) => t.function.name);
const output = (i: number) => seen[i].messages.filter((m) => m.role === "tool").at(-1)!.content!;
test("config accepts legacy flags, validates strategies and respects explicit disable", () => {
  const path = join(temp, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      features: { context_management: { control: "hybrid", fallbackThreshold: 0.8 } },
      tools: { exposure: "progressive" },
      resourceFeedback: true,
    }),
  );
  const c = configure(["--config", path], { FEATURES: "-context_management" });
  assert.equal(c.options.context?.fallbackThreshold, 0.8);
  const s = new Session(newUsage(), parseFeatures(c.features), c.options, "task", "mock");
  assert.equal(s.control.policy.control, "off");
  assert.ok(!s.control.actions.includes("drop"));
  for (const invalid of [
    null,
    "model",
    { control: "bad" },
    { control: "model", fallbackThreshold: 0.5 },
    { control: "hybrid", fallbackThreshold: 0 },
    { control: "hybrid", fallbackThreshold: 1.1 },
    { control: "off", foo: 1 },
  ])
    assert.throws(() => profile({ features: { context_management: invalid } }));
  for (const p of [
    { tools: { exposure: "bad" } },
    { resourceFeedback: 1 },
    { features: { execution_budgets: { control: "model" } } },
  ])
    assert.throws(() => profile(p));
  assert.throws(
    () => new Session(newUsage(), { ...ALL, native_tools: false }, c.options, "task", "mock"),
    /native_tools/,
  );
});
test("legacy runs have no runtime schema, status or extra prompt", async () => {
  serve();
  await run();
  assert.ok(!names(0).includes("keel"));
  assert.doesNotMatch(JSON.stringify(seen[0]), /Keel status/);
});
test("model can inspect, replace, restore and drop an observation without changing task or call pairing", async () => {
  serve(
    read,
    ctl("list"),
    ctl("replace", { id: 1, summary: "short" }),
    ctl("restore", { id: 1 }),
    ctl("drop", { id: 1 }),
    ctl("restore", { id: 1 }),
  );
  const r = await run({ ...model, resourceFeedback: true });
  assert.equal(r.termination, "model_finished");
  assert.ok(names(0).includes("keel"));
  assert.match(seen[1].messages[0].content!, /lastPromptTokens/);
  assert.equal(JSON.parse(output(2))[0].id, 1);
  for (const i of [3, 5]) {
    assert.ok(!JSON.stringify(seen[i]).includes(secret));
    assert.equal(seen[i].messages[1].content, "protected");
  }
  for (const i of [4, 6]) assert.ok(JSON.stringify(seen[i]).includes(secret));
  assert.equal(seen[3].messages[3].tool_call_id, seen[6].messages[3].tool_call_id);
});
test("invalid operations and attempts at protected entries fail closed", async () => {
  serve(
    read,
    ctl("drop", { id: 0 }),
    ctl("replace", { id: 1, summary: "" }),
    ctl("drop", { id: 1, extra: true }),
    ctl("disable_budget"),
  );
  await run(model);
  for (const i of [2, 3, 4, 5]) {
    assert.match(output(i), /Unknown|Invalid|Provide/);
    assert.ok(JSON.stringify(seen[i]).includes(secret));
  }
});
test("progressive schemas require a preceding load turn, even in the same batch", async () => {
  serve(ctl("help"), [ctl("load", { tool: "read" }), read], read);
  const r = await run({ ...model, tools: { exposure: "progressive" } });
  assert.equal(r.termination, "model_finished");
  assert.deepEqual(names(0), ["bash", "keel"]);
  assert.match(output(1), /read/);
  assert.match(output(2), /unavailable/);
  assert.ok(names(2).includes("read"));
  assert.match(output(3), /OBSERVATION/);
  const first = seen[0].messages;
  serve();
  await run({ ...model, tools: { exposure: "all" } });
  assert.deepEqual(seen[0].messages, first);
  assert.ok(names(0).includes("read"));
});
test("runtime requests use the tool allowance", async () => {
  serve(ctl("status"), ctl("help"));
  assert.equal((await run({ ...model, limits: { tools: 1 } })).termination, "tool_limit");
  assert.equal(JSON.parse(output(1)).tools, 1);
});
test("text adapter intercepts runtime commands without shell execution", async () => {
  const block = (s: string) => "```bash\n" + s + "\n```";
  serve(block("keel help"), block("keel list"), block("keel status"));
  const r = await execute(textAdapter("mock"), "task", 3, { ...ALL, native_tools: false }, model);
  assert.equal(r.termination, "step_limit");
  assert.match(JSON.stringify(seen[1]), /archives one output/);
  assert.equal(seen[2].messages.at(-1)?.content, "[]");
});
test("model mode never auto-trims and stops before oversized requests", async () => {
  process.env.CONTEXT_WINDOW = "1000";
  serve();
  assert.equal((await run(model)).termination, "context_exhausted");
  assert.equal(seen.length, 0);
});
test("hybrid delays automatic intervention until its configured threshold", async () => {
  process.env.CONTEXT_WINDOW = "10000";
  for (const [threshold, expected] of [
    [0.85, 0],
    [0.5, 1],
  ]) {
    const u = newUsage();
    new Session(
      u,
      ALL,
      { context: { control: "hybrid", fallbackThreshold: threshold } },
      "task",
      "mock",
    );
    const msgs: Message[] = [say("system", "test"), say("user", "task")];
    for (let i = 0; i < 4; i++)
      msgs.push({
        role: "tool",
        parts: [{ type: "tool_result", callId: String(i), output: i ? "ok" : "x".repeat(15000) }],
      });
    await contextManager(ALL)(nativeAdapter("mock"), msgs, u);
    assert.equal(u.trims, expected);
  }
});
test("checkpoint retains archived content, loaded schemas and next id", async () => {
  const checkpoint = join(temp, "session.json");
  const opts: Options = { ...model, tools: { exposure: "progressive" } };
  serve(ctl("load", { tool: "read" }), read, ctl("drop", { id: 1 }));
  await run({ ...opts, checkpoint }, 3);
  await assert.rejects(run({ resume: checkpoint }), /mismatched/);
  serve(ctl("restore", { id: 1 }), read, ctl("list"));
  await run({ ...opts, resume: checkpoint });
  assert.ok(names(0).includes("read"));
  assert.ok(!JSON.stringify(seen[0]).includes(secret));
  assert.ok(JSON.stringify(seen[1]).includes(secret));
  assert.deepEqual(
    JSON.parse(output(3)).map((p: { id: number }) => p.id),
    [1, 2],
  );
});
test("replay reconstructs edits offline", async () => {
  const record = join(temp, "run.json");
  serve(read, ctl("drop", { id: 1 }), ctl("restore", { id: 1 }));
  await run({ ...model, record });
  assert.equal(JSON.parse(readFileSync(record, "utf8")).controls.context.control, "model");
  globalThis.fetch = async () => {
    throw Error("network");
  };
  assert.equal((await run({ replay: record })).termination, "model_finished");
});
test("metrics include policy, discovery and edit effects without observation contents", async () => {
  const dir = join(temp, "metrics");
  Object.assign(process.env, { TRACE: "metrics", TRACE_DIR: dir });
  serve(ctl("help"), ctl("load", { tool: "read" }), read, ctl("drop", { id: 1 }));
  const r = await run({ ...model, tools: { exposure: "progressive" } });
  assert.equal(r.termination, "model_finished");
  const { readdirSync } = await import("node:fs");
  const path = join(dir, readdirSync(dir)[0]);
  const events = readFileSync(join(path, "events.jsonl"), "utf8");
  assert.doesNotMatch(events, /OBSERVATION-/);
  assert.match(events, /capability.advertised/);
  assert.match(events, /capability.invoked/);
  assert.match(events, /before_chars/);
  assert.equal(
    JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")).controls.context.control,
    "model",
  );
});
test("a provider overflow in model control cannot trigger an automatic recovery", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response("maximum context length exceeded", { status: 400 });
  };
  assert.equal((await run(model)).termination, "context_exhausted");
  assert.equal(requests, 1);
});

test("the offline fixture exercises controls and rejects a changed operation", async () => {
  const tape = JSON.parse(readFileSync("fixtures/control.json", "utf8"));
  const play = (replay: string) =>
    execute(nativeAdapter("offline"), tape.task, 10, ALL, { replay });
  assert.equal((await play("fixtures/control.json")).output, "COPPER-8472");
  tape.entries[6].reply.choices[0].message.tool_calls[0].function.arguments.id = 42;
  tape.entries[7].args.id = 42;
  const changed = join(temp, "changed.json");
  writeFileSync(changed, JSON.stringify(tape));
  assert.equal((await play(changed)).termination, "replay_mismatch");
});
test("optional fields for other actions cannot load a tool or mutate history", async () => {
  serve(
    ctl("list", { tool: "read", id: 1, summary: "" }),
    ctl("drop", { tool: "write", summary: "" }),
  );
  await run({ ...model, tools: { exposure: "progressive" } });
  assert.equal(output(1), "[]");
  assert.match(output(2), /Unknown observation/);
  assert.deepEqual(names(2), ["bash", "keel"]);
});
