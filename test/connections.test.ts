import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execute } from "../agent.ts";
import { toClaude } from "../anthropic.ts";
import { parseFeatures } from "../features/index.ts";
import { adapterFor } from "../features/native-tools.ts";
import type { Options } from "../config.ts";
import type { Wire } from "../connections.ts";

const saved = { ...process.env };
let dir: string;
let server: Server | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keel-connection-"));
  for (const name of ["BASE_URL", "API_KEY", "EFFORT", "TRACE", "USAGE_FILE", "CONTEXT_WINDOW"])
    delete process.env[name];
  process.env.RETRY_DELAY_MS = "1";
});
afterEach(async () => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  if (server) await new Promise((done) => server!.close(done));
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

type Sent = { url?: string; headers: Record<string, unknown>; body: any };
type Answer = { status?: number; body?: object; events?: object[]; raw?: string };
async function claude(...answers: Answer[]) {
  const sent: Sent[] = [];
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      sent.push({ url: req.url, headers: req.headers, body: JSON.parse(text) });
      const a = answers[Math.min(sent.length, answers.length) - 1];
      const stream = a.events || a.raw;
      res.writeHead(a.status ?? 200, { "content-type": stream ? "text/event-stream" : "application/json" });
      res.end(
        a.raw ??
          (a.events
            ? a.events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")
            : JSON.stringify(a.body)),
      );
    });
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.API_KEY = "test-key";
  return sent;
}
const usage = { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 4 };
const message = (stop_reason: string, ...content: object[]) => ({
  type: "message",
  role: "assistant",
  content,
  stop_reason,
  usage,
});
const say = (text: string) => ({ type: "text", text });
const use = (id: string, command: string) => ({ type: "tool_use", id, name: "bash", input: { command } });
const done = { body: message("end_turn", say("all done")) };
const run = (spec: string, options: Options = {}, steps = 6) => {
  const f = parseFeatures(spec);
  return execute(adapterFor(f, "test-model"), "the task", steps, f, {
    connection: "anthropic",
    completionPolicy: "none",
    ...options,
  });
};

test("anthropic sends Keel's prompt, tools and history as a Messages request", async () => {
  process.env.EFFORT = "high";
  const sent = await claude(
    { body: message("tool_use", say("look"), use("a", "echo one"), use("b", "echo two")) },
    done,
  );
  const r = await run("-streaming", { maxOutputTokens: 1234 });
  assert.equal(r.output, "all done");
  const { url, headers, body } = sent[0];
  assert.equal(url, "/v1/messages");
  assert.equal(headers["x-api-key"], "test-key");
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["anthropic-version"], "2026-10-21");
  assert.equal(body.max_tokens, 1234);
  assert.deepEqual(body.output_config, { effort: "high" });
  assert.equal(body.stream, undefined);
  assert.match(body.system, /^You are a coding agent/);
  assert.deepEqual(
    body.tools.map((t: any) => t.name),
    ["bash", "read", "write", "edit", "patch"],
  );
  assert.equal(body.tools[0].input_schema.type, "object");
  const [task, asked, results] = sent[1].body.messages;
  assert.deepEqual(task, { role: "user", content: [say("the task")] });
  assert.deepEqual(asked.content, [say("look"), use("a", "echo one"), use("b", "echo two")]);
  assert.equal(results.role, "user");
  assert.deepEqual(
    results.content.map((b: any) => [b.type, b.tool_use_id]),
    [
      ["tool_result", "a"],
      ["tool_result", "b"],
    ],
  );
  assert.equal(r.usage.input_tokens, 34);
  assert.equal(r.usage.output_tokens, 8);
  assert.equal(r.usage.cache_read_tokens, 10);
  assert.equal(r.usage.cache_write_tokens, 4);
});

const thinking = { type: "thinking", thinking: "", signature: "sig-1" };
const hidden = { type: "redacted_thinking", data: "opaque" };
const thoughtful = [thinking, say("one"), hidden, use("a", "echo one")];

test("anthropic returns thinking blocks exactly as they came, in place", async () => {
  const sent = await claude({ body: message("tool_use", ...thoughtful) }, done);
  await run("-streaming");
  assert.deepEqual(sent[1].body.messages[1].content, thoughtful);
});

test("anthropic counts thinking the API had to drop", async () => {
  process.env.TRACE = "metrics";
  process.env.TRACE_DIR = join(dir, "traces");
  const input_transformations = [{ type: "thinking_dropped", path: "messages.1.content.0" }];
  await claude({ body: { ...done.body, input_transformations } });
  await run("-streaming");
  const [id] = readdirSync(process.env.TRACE_DIR);
  assert.match(
    readFileSync(join(process.env.TRACE_DIR, id, "events.jsonl"), "utf8"),
    /"reasoning_blocks_dropped":1/,
  );
});

test("anthropic leaves thinking out when reasoning_replay is off", async () => {
  const sent = await claude({ body: message("tool_use", ...thoughtful) }, done);
  await run("-streaming,-reasoning_replay");
  assert.deepEqual(sent[1].body.messages[1].content, [say("one"), use("a", "echo one")]);
});

const start = (index: number, content_block: object) => ({ type: "content_block_start", index, content_block });
const delta = (index: number, d: object) => ({ type: "content_block_delta", index, delta: d });
const streamed = [
  { type: "message_start", message: { content: [], usage: { ...usage, output_tokens: 1 } } },
  { type: "ping" },
  start(0, { type: "thinking", thinking: "", signature: "" }),
  delta(0, { type: "thinking_delta", thinking: "hm" }),
  delta(0, { type: "signature_delta", signature: "sig" }),
  { type: "content_block_stop", index: 0 },
  { type: "something_new", index: 0 },
  start(1, { type: "tool_use", id: "a", name: "bash", input: {} }),
  delta(1, { type: "input_json_delta", partial_json: '{"command":' }),
  delta(1, { type: "input_json_delta", partial_json: '"echo hi"}' }),
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
];

test("anthropic rebuilds a streamed reply", async () => {
  const sent = await claude({ events: streamed }, done);
  const r = await run("");
  assert.equal(sent[0].body.stream, true);
  assert.deepEqual(sent[1].body.messages[1].content, [
    { type: "thinking", thinking: "hm", signature: "sig" },
    use("a", "echo hi"),
  ]);
  assert.match(sent[1].body.messages[2].content[0].content, /hi/);
  assert.equal(r.usage.output_tokens, 13);
  assert.equal(r.usage.input_tokens, 34);
});

test("anthropic never runs tools from a stream that stopped early", async () => {
  const sent = await claude({ events: streamed.slice(0, -1) }, done);
  const r = await run("");
  assert.equal(r.output, "all done");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body.messages.length, 1);
});

test("anthropic retries an overloaded stream and stops on a bad request", async () => {
  const busy = { type: "error", error: { type: "overloaded_error", message: "busy" } };
  assert.equal((await claude({ events: [streamed[0], busy] }, done)).length, 0);
  assert.equal((await run("")).output, "all done");
  await new Promise((d) => server!.close(d));
  const bad = { type: "error", error: { type: "invalid_request_error", message: "no" } };
  const sent = await claude({ status: 400, body: bad });
  assert.equal((await run("")).termination, "model_error");
  assert.equal(sent.length, 1);
});

test("a refusal stops the run as a failure", async () => {
  await claude({ body: message("refusal", say("I can't")) });
  const r = await run("-streaming");
  assert.equal(r.termination, "refused");
  assert.equal(r.usage.output_tokens, 4);
});

test("an unknown stop reason is never treated as finished", async () => {
  await claude({ body: message("brand_new", say("x")) });
  assert.equal((await run("-streaming")).termination, "invalid_reply");
});

test("text mode works over anthropic without sending tools", async () => {
  const fence = (c: string) => say("Go.\n\n```bash\n" + c + "\n```");
  const sent = await claude(
    { body: message("end_turn", fence("echo hi")) },
    { body: message("end_turn", fence("echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT")) },
  );
  const r = await run("-streaming,-native_tools");
  assert.equal(r.termination, "model_finished");
  assert.equal(sent[0].body.tools, undefined);
  assert.deepEqual(
    sent[1].body.messages.map((m: any) => m.role),
    ["user", "assistant", "user"],
  );
});

test("a tool history without tool definitions becomes plain text", () => {
  const call = { id: "a", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } };
  const wire: Wire = {
    model: "m",
    messages: [
      { role: "system", content: "sum up" },
      { role: "user", content: "task" },
      { role: "assistant", content: null, tool_calls: [call], reasoning_details: { blocks: [thinking] } },
      { role: "tool", tool_call_id: "a", content: "file" },
      { role: "user", content: "write it" },
    ],
  };
  const { messages } = toClaude(wire);
  assert.deepEqual(messages, [
    { role: "user", content: [say("task")] },
    { role: "assistant", content: [say('[called bash with {"command":"ls"}]')] },
    { role: "user", content: [say("[result]\nfile"), say("write it")] },
  ]);
});

test("a recorded anthropic run replays without a connection", async () => {
  const tape = join(dir, "tape.json");
  await claude({ body: message("tool_use", ...thoughtful) }, done);
  await run("-streaming", { record: tape });
  process.env.BASE_URL = "http://127.0.0.1:1/v1";
  assert.equal((await run("-streaming", { replay: tape })).output, "all done");
  const text = readFileSync(tape, "utf8");
  assert.equal(JSON.parse(text).controls.connection, "anthropic");
  assert.doesNotMatch(text, /sig-1|test-key/);
});

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(process.env.FAKE_PLAN, "utf8"));
if (argv[0] === "auth") { console.log(JSON.stringify({ authMethod: plan.auth ?? "claude.ai" })); process.exit(0); }
const input = fs.readFileSync(0, "utf8");
const log = fs.existsSync(plan.log) ? JSON.parse(fs.readFileSync(plan.log, "utf8")) : [];
log.push({ argv, input, cwd: process.cwd(), env: Object.keys(process.env) });
fs.writeFileSync(plan.log, JSON.stringify(log));
const r = plan.replies[Math.min(log.length, plan.replies.length) - 1];
console.log(JSON.stringify({ type: "system", subtype: "init", tools: argv.includes("--json-schema") ? ["StructuredOutput"] : [], mcp_servers: [], claude_code_version: "9.9.9", ...r.init }));
console.log(JSON.stringify({ type: "result", is_error: false, num_turns: 1, stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 }, ...r.result }));
`;
async function signedInClaude(plan: { auth?: string; replies: object[] }) {
  const log = join(dir, "log.json");
  writeFileSync(join(dir, "claude"), FAKE);
  chmodSync(join(dir, "claude"), 0o755);
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ log, ...plan }));
  process.env.PATH = [dir, dirname(process.execPath), saved.PATH].join(delimiter);
  process.env.FAKE_PLAN = join(dir, "plan.json");
  return () => JSON.parse(readFileSync(log, "utf8")) as { argv: string[]; input: string; cwd: string; env: string[] }[];
}
const structured = (text: string, ...calls: [string, object][]) => ({
  result: { structured_output: { text, tool_calls: calls.map(([name, args]) => ({ name, arguments: args })) } },
});

test("claude-code refuses to run unless signed in with a plan", async () => {
  const log = await signedInClaude({ auth: "api_key", replies: [structured("x")] });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.termination, "connection_error");
  assert.match(r.output, /claude auth login/);
  assert.throws(log);
});

test("claude-code answers one turn at a time while Keel runs the tools", async () => {
  Object.assign(process.env, { ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: "x", API_KEY: "x", EFFORT: "low" });
  const log = await signedInClaude({
    replies: [structured("looking", ["bash", { command: "echo from-keel" }]), structured("all done")],
  });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.output, "all done");
  assert.equal(r.usage.input_tokens, 18);
  const [first, second] = log();
  assert.equal(first.argv[first.argv.indexOf("--tools") + 1], "");
  for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence"])
    assert.ok(first.argv.includes(flag));
  assert.equal(first.argv[first.argv.indexOf("--effort") + 1], "low");
  assert.match(first.argv[first.argv.indexOf("--system-prompt") + 1], /^You are a coding agent/);
  assert.ok(!first.env.some((n) => n.startsWith("ANTHROPIC_") || n === "API_KEY"));
  assert.match(second.input, /exit=0|from-keel/);
  assert.match(second.input, /looking/);
});

test("claude-code text mode uses no reply schema", async () => {
  const reply = "Done.\n\n```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```";
  const log = await signedInClaude({ replies: [{ result: { result: reply } }] });
  const r = await run("-native_tools", { connection: "claude-code" });
  assert.equal(r.termination, "model_finished");
  assert.ok(!log()[0].argv.includes("--json-schema"));
});

test("claude-code stops when Claude Code brings tools of its own", async () => {
  await signedInClaude({ replies: [{ ...structured("x"), init: { tools: ["Bash"] } }] });
  assert.equal((await run("", { connection: "claude-code" })).termination, "connection_error");
});

test("claude-code stops at a plan limit without retrying", async () => {
  const limit = { result: { is_error: true, api_error_status: 429, result: "You've hit your session limit" } };
  const log = await signedInClaude({ replies: [limit] });
  assert.equal((await run("", { connection: "claude-code" })).termination, "rate_limit");
  assert.equal(log().length, 1);
});

test("traces record the connection and what it adds", async () => {
  process.env.TRACE = "metrics";
  process.env.TRACE_DIR = join(dir, "traces");
  await signedInClaude({ replies: [structured("all done")] });
  await run("", { connection: "claude-code" });
  const [id] = readdirSync(process.env.TRACE_DIR);
  const read = (f: string) => readFileSync(join(process.env.TRACE_DIR!, id, f), "utf8");
  assert.equal(JSON.parse(read("manifest.json")).connection, "claude-code");
  assert.match(read("events.jsonl"), /"connection.reply".*environment note/);
});
