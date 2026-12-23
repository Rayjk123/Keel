import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { configure, profile, type Options } from "../config.ts";
import { design } from "../eval/design.ts";
import { parseFeatures } from "../features/index.ts";
import { adapterFor } from "../features/native-tools.ts";
import { NATIVE_SYSTEM, TEXT_SYSTEM } from "../prompts.ts";

const realFetch = globalThis.fetch;
const env = { ...process.env };
let dir: string;
let sent: any[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keel-settings-"));
  sent = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  rmSync(dir, { recursive: true, force: true });
});
const call = (name: string, args: object) => ({
  tool_calls: [{ id: "c" + Math.random(), function: { name, arguments: JSON.stringify(args) } }],
});
function script(...replies: object[]) {
  globalThis.fetch = async (_, init) => {
    sent.push(JSON.parse(String(init!.body)));
    return Response.json({
      choices: [
        { message: replies[Math.min(sent.length, replies.length) - 1], finish_reason: "stop" },
      ],
    });
  };
}
const run = (spec: string, options: Options = {}) => {
  const f = parseFeatures("-streaming," + spec);
  return execute(adapterFor(f, "fake"), "task", 5, f, { completionPolicy: "none", ...options });
};
const names = (i = 0) => sent[i].tools.map((t: any) => t.function.name);
const system = (i = 0) => sent[i].messages[0].content;

test("spelling out the defaults sends the same request as leaving them out", async () => {
  script({ content: "done" });
  await run("");
  await run("", {
    systemPrompt: "default",
    tools: { native: "all" },
    textReplies: "strict",
    connection: "openai",
  });
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(system(), NATIVE_SYSTEM);
});

test("a bash-only tool set offers bash, fits the prompt and refuses the rest", async () => {
  const file = join(dir, "made.txt");
  script(call("write", { path: file, content: "x" }), { content: "done" });
  const r = await run("", { tools: { native: "bash" } });
  assert.deepEqual(names(), ["bash"]);
  assert.doesNotMatch(system(), /\bpatch\b|\bedit to\b/);
  assert.match(sent[1].messages.at(-1).content, /unknown tool "write". Available tools: bash/);
  assert.equal(r.termination, "model_finished");
  assert.throws(() => rmSync(file));
});

test("a bash-only tool set works with coding features and tool loading", async () => {
  script({ content: "done" });
  await run("planning", { tools: { native: "bash" } });
  assert.deepEqual(names(), ["bash", "planning"]);
  await run("planning", { tools: { native: "bash", exposure: "progressive" } });
  assert.deepEqual(names(1), ["bash", "keel"]);
  assert.doesNotMatch(JSON.stringify(sent[1].tools), /Available: [^"]*(read|patch)/);
});

test("the shared prompt gives both modes the same core instructions", async () => {
  script({ content: "```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```" });
  await run("-native_tools", { systemPrompt: "shared" });
  await run("-native_tools");
  assert.equal(system(1), TEXT_SYSTEM);
  const first = (s: string) => s.split("\n")[0];
  assert.equal(first(system(0)), first(NATIVE_SYSTEM));
  assert.match(system(0), /EXACTLY ONE command/);
});

test("a profile can carry its own prompt text", async () => {
  script({ content: "done" });
  await run("", { systemPrompt: { text: "Be brief." } });
  assert.equal(system(), "Be brief.");
});

test("replay restores the prompt and tool set and rejects different ones", async () => {
  const tape = join(dir, "tape.json");
  script(call("read", { path: "x" }), { content: "done" });
  const options: Options = { tools: { native: "bash" }, systemPrompt: { text: "Mine." } };
  await run("", { ...options, record: tape });
  assert.equal((await run("", { replay: tape })).output, "done");
  await assert.rejects(run("", { replay: tape, systemPrompt: "shared" }), /prompt, tool set/);
});

test("a checkpoint does not resume under another prompt", async () => {
  const checkpoint = join(dir, "state.json");
  script(call("bash", { command: "true" }));
  const f = parseFeatures("-streaming");
  await execute(adapterFor(f, "fake"), "task", 1, f, { checkpoint, systemPrompt: "shared" });
  await assert.rejects(
    execute(adapterFor(f, "fake"), "task", 3, f, { resume: checkpoint }),
    /unsafe or mismatched/,
  );
});

test("profiles validate the new settings", () => {
  const ok = [
    { systemPrompt: "shared" },
    { systemPrompt: { text: "x" } },
    { tools: { native: "bash" } },
    { tools: { exposure: "progressive", native: "bash" } },
    { textReplies: "strict" },
    { connection: "anthropic", maxOutputTokens: 100 },
  ];
  for (const p of ok) assert.deepEqual(profile(p), p);
  const bad = [
    { systemPrompt: "other" },
    { systemPrompt: null },
    { systemPrompt: { text: " " } },
    { tools: {} },
    { tools: { native: "read" } },
    { textReplies: "tolerant" },
    { connection: "https://example.com" },
    { connection: "toString" },
    { maxOutputTokens: 100 },
    { connection: "claude-code", baseUrl: "http://localhost/v1" },
  ];
  for (const p of bad) assert.throws(() => profile(p), Error, JSON.stringify(p));
});

test("the bundled Sonnet profiles load", () => {
  for (const [name, connection] of [
    ["sonnet", "anthropic"],
    ["sonnet-claude-code", "claude-code"],
  ]) {
    const file = new URL(`../profiles/${name}.json`, import.meta.url).pathname;
    assert.equal(configure(["--config", file], {}).options.connection, connection);
  }
});

test("a config file carries every new setting to the run", () => {
  const file = join(dir, "p.json");
  const p = {
    systemPrompt: "shared",
    tools: { native: "bash" },
    textReplies: "strict",
    connection: "openai",
  };
  writeFileSync(file, JSON.stringify(p));
  const { options } = configure(["--config", file], {});
  assert.deepEqual({ ...options, ...p }, options);
});

test("experiments can sweep the prompt and tool set", () => {
  const plan = design({
    base: { completionPolicy: "none", textReplies: "strict" },
    models: ["scripted"],
    tasks: ["lookup"],
    repetitions: 1,
    seed: 1,
    sweep: { "tools.native": ["all", "bash"], systemPrompt: ["default", { text: "Mine." }] },
  });
  assert.equal(plan.conditions.length, 4);
  const base = { completionPolicy: "none" as const };
  const same = { base, models: ["scripted"], tasks: ["lookup"], repetitions: 1, seed: 1 };
  for (const usual of ["default", null])
    assert.throws(
      () => design({ ...same, sweep: { systemPrompt: [usual, "shared"] } }),
      /same prompt/,
    );
});
