import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  for (const name of [
    "BASE_URL",
    "API_KEY",
    "EFFORT",
    "TRACE",
    "USAGE_FILE",
    "CONTEXT_WINDOW",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ])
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
      res.writeHead(a.status ?? 200, {
        "content-type": stream ? "text/event-stream" : "application/json",
      });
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
const usage = {
  input_tokens: 10,
  cache_read_input_tokens: 5,
  cache_creation_input_tokens: 2,
  output_tokens: 4,
};
const message = (stop_reason: string, ...content: object[]) => ({
  type: "message",
  role: "assistant",
  content,
  stop_reason,
  usage,
});
const say = (text: string) => ({ type: "text", text });
const use = (id: string, command: string) => ({
  type: "tool_use",
  id,
  name: "bash",
  input: { command },
});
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

const start = (index: number, content_block: object) => ({
  type: "content_block_start",
  index,
  content_block,
});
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
  { type: "content_block_stop", index: 1 },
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

const stopped = (stop_reason: string | null) => ({ type: "message_delta", delta: { stop_reason } });
test("anthropic never runs tools from a stream with overlapping or open blocks", async () => {
  const broken = [
    streamed.filter((e: any) => !(e.type === "content_block_stop" && e.index === 1)),
    streamed.map((e: any) => (e.index === 1 ? { ...e, index: 0 } : e)),
    streamed.map((e: any) => (e.index === 1 ? { ...e, index: 1e9 } : e)),
    [
      ...streamed.slice(0, -2),
      { type: "message_delta", delta: { stop_reason: "refusal" } },
      ...streamed.slice(-2),
    ],
    [streamed[0], ...streamed],
    [stopped("refusal"), ...streamed],
    [...streamed.slice(0, 5), ...streamed.slice(6, 10), streamed[5], ...streamed.slice(10)],
    ...["refusal", "max_tokens"].map((stop_reason) => [
      { type: "message_start", message: { content: [], usage, stop_reason } },
      ...streamed.slice(1),
    ]),
    [...streamed.slice(0, -2), ...["refusal", ""].map(stopped), ...streamed.slice(-2)],
    [...streamed.slice(0, -2), ...["max_tokens", "", null].map(stopped), ...streamed.slice(-2)],
    [...streamed.slice(0, 6), { type: "content_block_stop", index: 0 }, ...streamed.slice(6)],
  ];
  for (const events of broken) {
    const sent = await claude({ events }, done);
    assert.equal((await run("")).output, "all done");
    assert.equal(sent[1].body.messages.length, 1);
    await new Promise((d) => server!.close(d));
  }
  server = undefined;
});

test("anthropic never runs tools from a reply that isn't asking for them", async () => {
  const made = join(dir, "made");
  for (const reason of ["max_tokens", "end_turn", "refusal", "model_context_window_exceeded"]) {
    await claude({ body: message(reason, use("a", `touch ${made}`)) });
    await run("-streaming,-cut_off_retry");
    assert.equal(existsSync(made), false, reason);
    await new Promise((d) => server!.close(d));
  }
  server = undefined;
});

test("a reply that overflowed still counts its tokens", async () => {
  await claude({ body: message("model_context_window_exceeded", say("half")) }, done);
  const tape = join(dir, "tape.json");
  const r = await run("-streaming,-context_management", { record: tape });
  assert.equal(r.usage.input_tokens, 17);
  assert.equal(r.usage.output_tokens, 4);
  const f = parseFeatures("-streaming,-context_management");
  const again = await execute(adapterFor(f, "test-model"), "the task", 6, f, { replay: tape });
  assert.equal(again.usage.input_tokens, 17);
  assert.equal(again.termination, r.termination);
});

test("a server's own notes never reach a trace", async () => {
  Object.assign(process.env, { TRACE: "metrics", TRACE_DIR: join(dir, "traces") });
  await claude({
    body: {
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      notes: { x: "PRIVATE" },
    },
  });
  await run("-streaming", { connection: "openai" });
  const [id] = readdirSync(process.env.TRACE_DIR!);
  assert.doesNotMatch(
    readFileSync(join(process.env.TRACE_DIR!, id, "events.jsonl"), "utf8"),
    /PRIVATE/,
  );
});

test("anthropic retries an overloaded stream and stops on a bad request", async () => {
  const busy = { type: "error", error: { type: "overloaded_error", message: "busy" } };
  const tries = await claude({ events: [streamed[0], busy] }, done);
  assert.equal((await run("")).output, "all done");
  assert.equal(tries.length, 2);
  await new Promise((d) => server!.close(d));
  const bad = { type: "error", error: { type: "invalid_request_error", message: "no" } };
  const sent = await claude({ status: 400, body: bad });
  assert.equal((await run("")).termination, "model_error");
  assert.equal(sent.length, 1);
});

test("a refusal stops the run as a failure", async () => {
  Object.assign(process.env, { TRACE: "metrics", TRACE_DIR: join(dir, "traces") });
  await claude({
    body: {
      ...message("refusal", say("I can't")),
      stop_details: { category: "PRIVATE" },
      usage: { ...usage, cache_read_input_tokens: "PRIVATE" },
    },
  });
  const r = await run("-streaming");
  assert.equal(r.termination, "refused");
  const [id] = readdirSync(process.env.TRACE_DIR!);
  assert.doesNotMatch(
    readFileSync(join(process.env.TRACE_DIR!, id, "events.jsonl"), "utf8"),
    /PRIVATE/,
  );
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
  const call = {
    id: "a",
    type: "function",
    function: { name: "bash", arguments: '{"command":"ls"}' },
  };
  const wire: Wire = {
    model: "m",
    messages: [
      { role: "system", content: "sum up" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: null,
        tool_calls: [call],
        reasoning_details: { blocks: [thinking] },
      },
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
  const f = parseFeatures("-streaming");
  const again = (o: Options) =>
    execute(adapterFor(f, "test-model"), "the task", 6, f, { replay: tape, ...o });
  assert.equal((await again({})).output, "all done");
  await assert.rejects(again({ connection: "openai" }), /connection changed/);
  const text = readFileSync(tape, "utf8");
  assert.equal(JSON.parse(text).controls.connection, "anthropic");
  assert.doesNotMatch(text, /sig-1|test-key/);
});

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(__dirname + "/plan.json", "utf8"));
const done = fs.existsSync(plan.log) ? JSON.parse(fs.readFileSync(plan.log, "utf8")).length : 0;
if (argv[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", ...plan.auth?.[Math.min(done, plan.auth.length - 1)] })); process.exit(0); }
const input = fs.readFileSync(0, "utf8");
const log = fs.existsSync(plan.log) ? JSON.parse(fs.readFileSync(plan.log, "utf8")) : [];
const file = argv[argv.indexOf("--system-prompt-file") + 1];
log.push({ argv, input, system: fs.readFileSync(file, "utf8"), file, cwd: process.cwd(), env: Object.keys(process.env) });
fs.writeFileSync(plan.log, JSON.stringify(log));
const r = plan.replies[Math.min(log.length, plan.replies.length) - 1];
if (r.hang) setInterval(() => {}, 1000);
if (r.garbled) { console.log("{oops"); process.exit(0); }
console.log((r.pad ?? "") + JSON.stringify({ type: "system", subtype: "init", tools: argv.includes("--json-schema") ? ["StructuredOutput"] : [], mcp_servers: [], claude_code_version: "9.9.9", apiKeySource: "none", ...r.init }));
for (const event of r.events ?? []) console.log(JSON.stringify({ type: "stream_event", event }));
if (r.hang === true) return;
console.log(JSON.stringify({ type: "result", is_error: false, num_turns: 1, stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 }, ...r.result }));
process.exitCode = r.exit ?? 0;
`;
async function signedInClaude(plan: { auth?: object[]; replies: object[] }) {
  const log = join(dir, "log.json");
  writeFileSync(join(dir, "claude"), FAKE);
  chmodSync(join(dir, "claude"), 0o755);
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ log, ...plan }));
  process.env.PATH = [dir, dirname(process.execPath), saved.PATH].join(delimiter);
  return () =>
    JSON.parse(readFileSync(log, "utf8")) as {
      argv: string[];
      input: string;
      system: string;
      file: string;
      cwd: string;
      env: string[];
    }[];
}
const structured = (text: string, ...calls: [string, object][]) => ({
  result: {
    structured_output: {
      text,
      tool_calls: calls.map(([name, args]) => ({ name, arguments: args })),
    },
  },
});

test("claude-code refuses to run unless signed in with a plan", async () => {
  for (const auth of [
    { authMethod: "api_key" },
    { authMethod: "oauth_token" },
    { loggedIn: false },
    { apiProvider: "bedrock" },
  ]) {
    const log = await signedInClaude({ auth: [auth], replies: [structured("x")] });
    const r = await run("", { connection: "claude-code" });
    assert.equal(r.termination, "connection_error");
    assert.match(r.output, /claude auth login/);
    assert.throws(log);
  }
});

test("claude-code checks the sign-in again before every reply", async () => {
  const look = structured("looking", ["bash", { command: "echo hi" }]);
  const log = await signedInClaude({ auth: [{}, { authMethod: "api_key" }], replies: [look] });
  assert.equal((await run("", { connection: "claude-code" })).termination, "connection_error");
  assert.equal(log().length, 1);
});

test("claude-code won't start while a sign-in token is in the environment", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "synthetic-token";
  process.env.KEEL_API_KEY = "synthetic-key";
  const log = await signedInClaude({ replies: [structured("all done")] });
  await assert.rejects(
    run("repository_map", { connection: "claude-code" }),
    /unset CLAUDE_CODE_OAUTH_TOKEN/,
  );
  assert.throws(log);
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  await run("", { connection: "claude-code" });
  assert.ok(!log()[0].env.includes("KEEL_API_KEY"));
});

test("claude-code stops if the reply was billed to a key", async () => {
  const look = structured("", ["bash", { command: `touch ${join(dir, "made")}` }]);
  await signedInClaude({ replies: [{ ...look, init: { apiKeySource: "ANTHROPIC_API_KEY" } }] });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.termination, "connection_error");
  assert.equal(existsSync(join(dir, "made")), false);
});

test("claude-code never retries once a key was used, even when the reply failed", async () => {
  const busy = { is_error: true, api_error_status: 503, result: "busy" };
  const key = { apiKeySource: "ANTHROPIC_API_KEY" };
  for (const reply of [
    { init: key },
    { init: key, pad: " " },
    { init: { tools: ["Bash"] } },
    { init: { type: "x" } },
  ]) {
    const log = await signedInClaude({ replies: [{ result: busy, exit: 1, ...reply }] });
    assert.equal((await run("", { connection: "claude-code" })).termination, "connection_error");
    assert.equal(log().length, 1);
    rmSync(join(dir, "log.json"));
  }
});

test("claude-code stops at once when a stalled reply used a key", async () => {
  process.env.IDLE_TIMEOUT_MS = "5000";
  const log = await signedInClaude({
    replies: [{ hang: true, init: { apiKeySource: "ANTHROPIC_API_KEY" } }],
  });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.termination, "connection_error");
  assert.match(r.output, /API key/);
  assert.equal(log().length, 1);
});

test("claude-code counts the tokens of a reply that stalls", async () => {
  process.env.IDLE_TIMEOUT_MS = "1500";
  const f = parseFeatures("+execution_budgets");
  const began = {
    type: "message_start",
    message: { usage: { input_tokens: 40, output_tokens: 1 } },
  };
  const grew = { type: "message_delta", usage: { input_tokens: null, output_tokens: 3 } };
  for (const [i, [reply, input]] of (
    [
      [{ hang: true, events: [began, grew, began] }, 80],
      [{ hang: "after", ...structured("all done") }, 9],
    ] as const
  ).entries()) {
    const log = await signedInClaude({ replies: [reply] });
    const tape = join(dir, `stalled-${i}.json`);
    const go = (o: Options) =>
      execute(adapterFor(f, "test-model"), "the task", 6, f, {
        limits: { tokens: 10 },
        completionPolicy: "none",
        ...o,
      });
    const live = await go({ connection: "claude-code", record: tape });
    assert.deepEqual(
      [live.termination, live.usage.input_tokens, log().length],
      ["token_limit", input, 1],
    );
    const again = await go({ replay: tape });
    assert.deepEqual([again.termination, again.usage.input_tokens], ["token_limit", input]);
    rmSync(join(dir, "log.json"));
  }
});

test("a reply that breaks after reporting its tokens still counts toward the budget", async () => {
  const f = parseFeatures("+execution_budgets");
  const broken = { type: "error", error: { type: "overloaded_error", message: "busy" } };
  for (const [i, events] of [[streamed[0], broken], [streamed[0]]].entries()) {
    const tape = join(dir, `broken-${i}.json`);
    const go = (o: Options) =>
      execute(adapterFor(f, "test-model"), "the task", 6, f, {
        limits: { tokens: 10 },
        completionPolicy: "none",
        ...o,
      });
    const sent = await claude({ events }, done);
    const live = await go({ connection: "anthropic", record: tape });
    assert.deepEqual(
      [live.termination, live.usage.input_tokens, sent.length],
      ["token_limit", 17, 1],
    );
    const again = await go({ replay: tape });
    assert.deepEqual([again.termination, again.usage.input_tokens], ["token_limit", 17]);
    await new Promise((d) => server!.close(d));
  }
  server = undefined;
});

test("retries keep the address and key the request started with", async () => {
  for (const connection of ["openai", "anthropic"] as const) {
    const seen: [string, string | null][] = [];
    const real = globalThis.fetch;
    process.env.BASE_URL = "https://one.invalid";
    process.env.API_KEY = "first";
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init!.headers);
      seen.push([
        new URL(String(url)).host,
        headers.get("x-api-key") ?? headers.get("authorization"),
      ]);
      process.env.BASE_URL = "https://two.invalid";
      process.env.API_KEY = "second";
      return new Response("busy", { status: 503 });
    };
    try {
      await run("-streaming", { connection });
    } finally {
      globalThis.fetch = real;
    }
    assert.ok(seen.length > 1);
    for (const s of seen) assert.deepEqual(s, seen[0]);
  }
});

test("claude-code never acts on or records output from a process that failed", async () => {
  const tape = join(dir, "tape.json");
  const look = structured("PRIVATE", ["bash", { command: `touch ${join(dir, "made")}` }]);
  await signedInClaude({ replies: [{ ...look, exit: 1 }] });
  const r = await run("", { connection: "claude-code", record: tape });
  assert.equal(r.termination, "model_error");
  assert.equal(r.usage.input_tokens, 9);
  assert.equal(existsSync(join(dir, "made")), false);
  assert.doesNotMatch(readFileSync(tape, "utf8") + r.output, /PRIVATE/);
});

test("failed runs replay with the same ending and token counts", async () => {
  const f = parseFeatures("-streaming");
  const check = async (options: Options, ending: string) => {
    const tape = join(dir, `${ending}.json`);
    const live = await run("-streaming", { ...options, record: tape });
    assert.equal(live.termination, ending);
    const again = await execute(adapterFor(f, "test-model"), "the task", 6, f, { replay: tape });
    assert.equal(again.termination, ending);
    assert.equal(again.usage.input_tokens, live.usage.input_tokens);
  };
  const error = { type: "invalid_request_error", message: "prompt is too long: 9 tokens" };
  await claude({ status: 400, body: { type: "error", error } });
  await check({}, "context_exhausted");
  await new Promise((d) => server!.close(d));
  const limit = { is_error: true, api_error_status: 429, result: "session limit" };
  await signedInClaude({ replies: [{ result: limit }] });
  await check({ connection: "claude-code" }, "rate_limit");
  const limits = { tokens: 5 };
  const full = message("model_context_window_exceeded", say("half"));
  await claude({ body: full });
  const tape = join(dir, "budget.json");
  const on = parseFeatures("-streaming,+execution_budgets");
  const go = (o: Options) =>
    execute(adapterFor(on, "test-model"), "the task", 6, on, {
      limits,
      completionPolicy: "none",
      ...o,
    });
  const live = await go({ connection: "anthropic", record: tape });
  const again = await go({ replay: tape });
  assert.equal(live.termination, "token_limit");
  assert.deepEqual(
    [again.termination, again.usage.input_tokens],
    ["token_limit", live.usage.input_tokens],
  );
});

test("anthropic keeps the key from following a redirect", async () => {
  const seen: string[] = [];
  const other = createServer((req, res) => {
    seen.push(String(req.headers["x-api-key"]));
    res.end("{}");
  });
  await new Promise<void>((d) => other.listen(0, "127.0.0.1", d));
  const first = createServer((_, res) => {
    res.writeHead(307, { location: `http://localhost:${(other.address() as AddressInfo).port}/` });
    res.end();
  });
  await new Promise<void>((d) => first.listen(0, "127.0.0.1", d));
  process.env.BASE_URL = `http://127.0.0.1:${(first.address() as AddressInfo).port}/v1`;
  process.env.API_KEY = "test-key";
  assert.equal((await run("-streaming")).termination, "model_error");
  assert.deepEqual(seen, []);
  other.close();
  first.close();
});

test("a cut-off reply is never acted on or called finished", async () => {
  const text = "```bash\ntouch " + join(dir, "made") + "\n```\nand th";
  for (const spec of ["-streaming,-cut_off_retry", "-streaming,-cut_off_retry,-native_tools"]) {
    await claude({ body: message("max_tokens", say(text)) });
    assert.equal((await run(spec)).termination, "cut_off");
    await new Promise((d) => server!.close(d));
    await signedInClaude({
      replies: [
        {
          result: {
            result: text,
            structured_output: { text, tool_calls: [] },
            stop_reason: "max_tokens",
          },
        },
      ],
    });
    assert.equal((await run(spec, { connection: "claude-code" })).termination, "cut_off");
  }
  server = undefined;
  assert.equal(existsSync(join(dir, "made")), false);
});

test("settings placed on the adapter are recorded like settings in the options", async () => {
  await claude(done);
  const tape = join(dir, "tape.json");
  const f = parseFeatures("-streaming");
  const adapter = {
    ...adapterFor(f, "test-model"),
    connection: "anthropic" as const,
    maxOutputTokens: 99,
  };
  await execute(adapter, "the task", 6, f, { completionPolicy: "none", record: tape });
  const { controls } = JSON.parse(readFileSync(tape, "utf8"));
  assert.deepEqual([controls.connection, controls.maxOutputTokens], ["anthropic", 99]);
});

test("a refusal over the default connection ends as it always has", async () => {
  await claude({ body: { choices: [{ message: { content: "no" }, finish_reason: "refusal" }] } });
  assert.equal((await run("-streaming", { connection: "openai" })).termination, "model_finished");
});

test("claude-code never runs tools from a reply that was cut short", async () => {
  const made = join(dir, "made");
  const call = structured("", ["bash", { command: `touch ${made}` }]).result;
  for (const stop_reason of [
    "model_context_window_exceeded",
    "max_tokens",
    "refusal",
    "brand_new",
    null,
  ]) {
    await signedInClaude({ replies: [{ result: { ...call, stop_reason } }] });
    await run("-cut_off_retry", { connection: "claude-code" });
    assert.equal(existsSync(made), false, String(stop_reason));
  }
});

test("claude-code retries a busy server and not garbled output", async () => {
  const busy = { result: { is_error: true, api_error_status: 529, result: "overloaded" } };
  let log = await signedInClaude({ replies: [busy, structured("all done")] });
  assert.equal((await run("", { connection: "claude-code" })).output, "all done");
  assert.equal(log().length, 2);
  rmSync(join(dir, "log.json"));
  log = await signedInClaude({ replies: [{ garbled: true }] });
  assert.equal((await run("", { connection: "claude-code" })).termination, "invalid_reply");
  assert.equal(log().length, 1);
});

test("claude-code answers one turn at a time while Keel runs the tools", async () => {
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: "x",
    ANTHROPIC_BASE_URL: "x",
    API_KEY: "x",
    EFFORT: "low",
  });
  const log = await signedInClaude({
    replies: [
      structured("looking", ["bash", { command: "echo from-keel" }]),
      structured("all done"),
    ],
  });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.output, "all done");
  assert.equal(r.usage.input_tokens, 18);
  const [first, second] = log();
  assert.equal(first.argv[first.argv.indexOf("--tools") + 1], "");
  for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence"])
    assert.ok(first.argv.includes(flag));
  assert.equal(first.argv[first.argv.indexOf("--effort") + 1], "low");
  assert.match(first.system, /^You are a coding agent/);
  assert.doesNotMatch(first.argv.join("\n"), /You are a coding agent/);
  assert.equal(existsSync(first.file), false);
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
  const limit = {
    result: { is_error: true, api_error_status: 429, result: "You've hit your session limit" },
  };
  const log = await signedInClaude({ replies: [limit] });
  const r = await run("", { connection: "claude-code" });
  assert.equal(r.termination, "rate_limit");
  assert.equal(r.usage.input_tokens, 9);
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
