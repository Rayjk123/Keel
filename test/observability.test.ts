import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { textAdapter } from "../text-mode.ts";
import { MemorySink, Recorder, redact, type Event } from "../observability.ts";

const root = mkdtempSync(join(tmpdir(), "keel-recording-"));
const oldEnv = { ...process.env };
const original = globalThis.fetch;
function setup(mode = "metrics") {
  const directory = mkdtempSync(join(root, "suite-"));
  Object.assign(process.env, {
    TRACE: mode,
    TRACE_DIR: directory,
    MODEL: "mock",
    RETRY_DELAY_MS: "1",
    BASE_URL: "http://localhost:8000/v1",
  });
  return directory;
}
afterEach(() => {
  globalThis.fetch = original;
  process.env = { ...oldEnv };
});

after(() => rmSync(root, { recursive: true, force: true }));

const reply = (content: string, finish_reason = "stop") =>
  Response.json({
    choices: [{ message: { content, reasoning: "PRIVATE_THOUGHT" }, finish_reason }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  });
function read(dir: string) {
  const [id] = readdirSync(dir),
    file = (name: string) => readFileSync(join(dir, id, name), "utf8");
  const events: Event[] = file("events.jsonl")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  return {
    events,
    summary: JSON.parse(file("summary.json")),
    manifest: JSON.parse(file("manifest.json")),
  };
}

test("metrics matches off on the wire, isolates content and reconciles request usage", async () => {
  const payloads: string[] = [];
  globalThis.fetch = async (_, opts) => {
    payloads.push(String(opts?.body));
    return reply("PRIVATE_ANSWER");
  };
  const off = setup("off");
  await agent(nativeAdapter("mock"), "PRIVATE_TASK");
  assert.deepEqual(readdirSync(off), []);
  const dir = setup();
  await agent(nativeAdapter("mock"), "PRIVATE_TASK");
  assert.deepEqual(payloads.slice(0, 2), payloads.slice(2));
  const recording = read(dir);
  assert.doesNotMatch(JSON.stringify(recording), /PRIVATE_/);
  const { events, summary } = recording;
  assert.match(recording.manifest.source_sha256, /^[0-9a-f]{64}$/);
  assert.equal(summary.recording.complete, true);
  assert.equal(summary.verification, "unverified");
  assert.equal(
    summary.usage.input_tokens,
    events.reduce((n, e) => n + Number(e.data.input_tokens ?? 0), 0),
  );
  assert.ok(events.every((e, i) => e.sequence === i + 1 && e.trace_id === events[0].trace_id));
});

test("full trace redacts common credentials, omits reasoning and records retry, cutoff, tool and submission", async () => {
  const dir = setup("full");
  const script = [
    new Response("busy", { status: 429 }),
    reply("partial", "length"),
    reply("Here's the result.\n```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```"),
  ];
  globalThis.fetch = async () => script.shift()!;
  await agent(textAdapter("mock"), "api_key=abc123");
  const recording = read(dir);
  assert.doesNotMatch(JSON.stringify(recording), /abc123|PRIVATE_THOUGHT/);
  assert.equal(recording.summary.usage.steps, 2);
  for (const name of ["model", "retry", "tool"]) {
    const starts = recording.events.filter((e) => e.name === name + ".started");
    assert.ok(starts.length);
    for (const s of starts)
      assert.ok(
        recording.events.some((e) => e.span_id === s.span_id && e.name === name + ".ended"),
      );
  }
  assert.ok(recording.events.some((e) => e.name === "cutoff.detected" && e.data.retry));
  assert.equal(redact("Bearer myprivatekey"), "[redacted]");
});

test("concurrent runs use unique files and report the step limit", async () => {
  const dir = setup();
  await Promise.all(Array.from({ length: 50 }, () => agent(nativeAdapter("mock"), "test", 0)));
  assert.equal(readdirSync(dir).length, 50);
  for (const id of readdirSync(dir)) {
    const summary = JSON.parse(readFileSync(join(dir, id, "summary.json"), "utf8"));
    assert.equal(summary.termination, "step_limit");
    assert.ok(summary.recording.complete);
  }
});

test("a stopped model is distinct from an unverified completion", async () => {
  const dir = setup();
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  await agent(nativeAdapter("mock"), "test");
  assert.equal(read(dir).summary.termination, "model_error");
});

test("W3C correlation, bounded buffering and failed writes", async () => {
  const sink = new MemorySink(),
    r = new Recorder(sink, false, "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01");
  r.event("run.started");
  r.event("oversized", { text: "x".repeat(300000) });
  const stats = await r.close();
  assert.equal(stats.dropped, 1);
  assert.equal(sink.events[0].parent_span_id, "b".repeat(16));
  assert.equal(sink.events[0].trace_id, "a".repeat(32));
  const failed = new Recorder({
    async write() {
      throw Error("disk full");
    },
    async close() {},
  });
  failed.event("run.started");
  assert.equal((await failed.close()).complete, false);
});
