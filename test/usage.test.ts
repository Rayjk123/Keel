// Tests for token usage recording, aggregation, and the /api/usage endpoint.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Chat } from "../cli/chat.ts";
import { loadConfig } from "../cli/config.ts";
import { setUp } from "../cli/setup.ts";
import { startServer } from "../cli/server.ts";
import { appendUsage, readUsageBuckets, readSessionStats, Store } from "../cli/store.ts";

// Helper to create a Chat pointing at a temporary home with the given model port.
function makeChatEnv(tmpDir: string, mPort: number) {
  const keelHome = path.join(tmpDir, "home");
  const projDir = path.join(tmpDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  process.env.KEEL_HOME = keelHome;
  process.env.BASE_URL = `http://127.0.0.1:${mPort}/v1`;
  process.env.API_KEY = "test";
  process.env.MODEL = "test-model";
  const store = new Store(projDir);
  setUp(store);
  const profileFile = store.file("profile.json");
  const p = JSON.parse(fs.readFileSync(profileFile, "utf8")) as object;
  fs.writeFileSync(
    profileFile,
    JSON.stringify({ ...p, model: "test-model", connection: "openai" }),
  );
  const config = loadConfig(store);
  return { store, config, keelHome };
}

// ── Shared setup ──────────────────────────────────────────────────────────────

// Scripted model server — returns a minimal chat-completions response.
const model = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
  );
});
let modelPort = 0;
let globalKeelHome = "";
let globalTmp = "";
let srv: Awaited<ReturnType<typeof startServer>>;
let token = "";

before(async () => {
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  modelPort = (model.address() as { port: number }).port;
  globalTmp = fs.mkdtempSync(path.join(os.tmpdir(), "keel-usage-test-"));
  globalKeelHome = path.join(globalTmp, "home");

  process.env.BASE_URL = `http://127.0.0.1:${modelPort}/v1`;
  process.env.API_KEY = "test";
  process.env.KEEL_HOME = globalKeelHome;

  // Start the server and extract its CSRF token from the HTML.
  const proj = path.join(globalTmp, "proj");
  fs.mkdirSync(proj, { recursive: true });
  srv = await startServer(proj, { testMode: true });
  const html = await fetch(srv.url + "/").then((r) => r.text());
  const m = html.match(/const TOKEN = "([0-9a-f]+)"/);
  assert.ok(m, "CSRF token not found in page HTML");
  token = m[1];
});

after(async () => {
  await srv.close();
  await new Promise<void>((r) => model.close(() => r()));
  fs.rmSync(globalTmp, { recursive: true, force: true });
  for (const k of ["BASE_URL", "API_KEY", "KEEL_HOME"]) delete process.env[k];
});

// Helper: GET /path with token in query string.
function getWithToken(urlPath: string): Promise<Response> {
  const sep = urlPath.includes("?") ? "&" : "?";
  return fetch(srv.url + urlPath + sep + "token=" + encodeURIComponent(token));
}

// ── appendUsage / readUsageBuckets unit tests ─────────────────────────────────

function withHome<T>(fn: (home: string) => T): T {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "keel-usage-unit-"));
  const prev = process.env.KEEL_HOME;
  process.env.KEEL_HOME = home;
  try {
    return fn(home);
  } finally {
    process.env.KEEL_HOME = prev ?? globalKeelHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("appendUsage creates usage.jsonl and readUsageBuckets returns a bucket", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T14:30:00Z",
      input: 500,
      output: 80,
      cacheRead: 200,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].key, "2026-12-27");
    assert.equal(buckets[0].input, 500);
    assert.equal(buckets[0].output, 80);
    assert.equal(buckets[0].cacheRead, 200);
  });
});

test("readUsageBuckets returns empty array when file is missing", () => {
  withHome(() => {
    const buckets = readUsageBuckets("UTC", "daily");
    assert.deepEqual(buckets, []);
  });
});

test("readUsageBuckets skips malformed lines without crashing", () => {
  withHome((home) => {
    const file = path.join(home, "usage.jsonl");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      file,
      [
        "not json at all",
        '{"at":"bad-date","input":10,"output":5,"cacheRead":0,"cacheWrite":0}',
        '{"input":10,"output":5,"cacheRead":0,"cacheWrite":0}', // missing at
        '{"at":"2026-12-27T10:00:00Z","input":100,"output":20,"cacheRead":0,"cacheWrite":0}',
      ].join("\n") + "\n",
    );
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input, 100);
  });
});

test("readUsageBuckets aggregates multiple records into one daily bucket", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 300,
      output: 50,
      cacheRead: 100,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-12-27T22:00:00Z",
      input: 400,
      output: 70,
      cacheRead: 150,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input, 700);
    assert.equal(buckets[0].output, 120);
    assert.equal(buckets[0].cacheRead, 250);
  });
});

test("readUsageBuckets produces two daily buckets for two days", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-26T23:00:00Z",
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-12-27T01:00:00Z",
      input: 200,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 2);
    // Sorted newest first.
    assert.equal(buckets[0].key, "2026-12-27");
    assert.equal(buckets[1].key, "2026-12-26");
  });
});

test("readUsageBuckets respects time zone — same UTC hour maps to different local days", () => {
  withHome(() => {
    // 2026-12-27T03:00:00Z is Dec 26 in America/New_York (UTC-5) but Dec 27 in UTC.
    appendUsage({
      at: "2026-12-27T03:00:00Z",
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const utcBuckets = readUsageBuckets("UTC", "daily");
    assert.equal(utcBuckets[0].key, "2026-12-27");
    const nyBuckets = readUsageBuckets("America/New_York", "daily");
    assert.equal(nyBuckets[0].key, "2026-12-26");
  });
});

test("readUsageBuckets hourly — DST fall-back hour is not merged (two UTC keys)", () => {
  withHome(() => {
    // US Eastern fall-back 2026-11-01: clocks go back at 2 AM → 1 AM repeats.
    // 06:00 UTC = 01:00 EDT (summer, before fall-back).
    // 07:00 UTC = 01:00 EST (after fall-back — same local display but different UTC key).
    appendUsage({
      at: "2026-11-01T06:30:00Z",
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-11-01T07:30:00Z",
      input: 200,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("America/New_York", "hourly");
    // Two different UTC hours → two separate buckets, not merged.
    assert.equal(buckets.length, 2);
    assert.equal(buckets[0].key, "2026-11-01T07");
    assert.equal(buckets[1].key, "2026-11-01T06");
  });
});

test("appendUsage records null for unknown token counts", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T10:00:00Z",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input, null);
    assert.equal(buckets[0].output, null);
  });
});

test("readUsageBuckets sums known counts and tracks partial when one record is unknown", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 300,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
    });
    // Second record with unknown counts, marked partial.
    appendUsage({
      at: "2026-12-27T12:00:00Z",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    // Known counts are summed; null is treated as 0 in the sum (addKnown).
    assert.equal(buckets[0].input, 300);
    assert.equal(buckets[0].output, 50);
    // partial count tracks the number of records that did not fully report.
    assert.equal(buckets[0].partial, 1);
  });
});

test("readUsageBuckets shows null only when ALL records in a bucket are null", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T10:00:00Z",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
    });
    appendUsage({
      at: "2026-12-27T14:00:00Z",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input, null);
    assert.equal(buckets[0].output, null);
    assert.equal(buckets[0].partial, 2);
  });
});

test("readUsageBuckets partial aggregation: 5K + null + 7K = 12K, partial=1", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 5000,
      output: 400,
      cacheRead: 2000,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-12-27T12:00:00Z",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
    });
    appendUsage({
      at: "2026-12-27T18:00:00Z",
      input: 7000,
      output: 600,
      cacheRead: 3000,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input, 12000);
    assert.equal(buckets[0].output, 1000);
    assert.equal(buckets[0].cacheRead, 5000);
    assert.equal(buckets[0].partial, 1);
  });
});

test("readUsageBuckets reviewer-only partial: reviewer tokens stored, partial flagged", () => {
  withHome(() => {
    // Reviewer ran (50 input tokens) but main provider didn't report — recorded as partial.
    appendUsage({
      at: "2026-12-27T10:00:00Z",
      input: 50,
      output: 10,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
    });
    const buckets = readUsageBuckets("UTC", "daily");
    assert.equal(buckets.length, 1);
    // Reviewer tokens are shown (not null).
    assert.equal(buckets[0].input, 50);
    assert.equal(buckets[0].output, 10);
    // But the row is flagged as partial (main model's contribution unknown).
    assert.equal(buckets[0].partial, 1);
  });
});

test("readUsageBuckets hourly sorts newest first", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-12-27T10:00:00Z",
      input: 200,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
    });
    appendUsage({
      at: "2026-12-27T09:00:00Z",
      input: 150,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const buckets = readUsageBuckets("UTC", "hourly");
    assert.equal(buckets.length, 3);
    assert.equal(buckets[0].key, "2026-12-27T10");
    assert.equal(buckets[1].key, "2026-12-27T09");
    assert.equal(buckets[2].key, "2026-12-27T08");
  });
});

// ── /api/usage endpoint tests ─────────────────────────────────────────────────

test("/api/usage — rejects request without token", async () => {
  const r = await fetch(srv.url + "/api/usage?period=daily&tz=UTC");
  assert.equal(r.status, 403);
});

test("/api/usage — returns empty buckets when no usage file exists", async () => {
  // The global keelHome starts empty — no usage.jsonl.
  const r = await getWithToken("/api/usage?period=daily&tz=UTC");
  assert.equal(r.status, 200);
  const data = (await r.json()) as { buckets: unknown[] };
  assert.ok(Array.isArray(data.buckets));
});

test("/api/usage — returns aggregated daily buckets", async () => {
  appendUsage({ at: "2026-12-27T08:00:00Z", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 });
  appendUsage({ at: "2026-12-26T22:00:00Z", input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });

  const r = await getWithToken("/api/usage?period=daily&tz=UTC");
  assert.equal(r.status, 200);
  const data = (await r.json()) as { buckets: Array<{ key: string; input: number }> };
  assert.ok(Array.isArray(data.buckets));
  const dec27 = data.buckets.find((b) => b.key === "2026-12-27");
  const dec26 = data.buckets.find((b) => b.key === "2026-12-26");
  assert.ok(dec27, "missing 2026-12-27 bucket");
  assert.ok(dec26, "missing 2026-12-26 bucket");
  assert.equal(dec27!.input, 300);
  assert.equal(dec26!.input, 100);
});

test("/api/usage — period=hourly returns hourly buckets", async () => {
  const r = await getWithToken("/api/usage?period=hourly&tz=UTC");
  assert.equal(r.status, 200);
  const data = (await r.json()) as { buckets: Array<{ key: string }> };
  assert.ok(Array.isArray(data.buckets));
  const h08 = data.buckets.find((b) => b.key === "2026-12-27T08");
  const h22 = data.buckets.find((b) => b.key === "2026-12-26T22");
  assert.ok(h08, "missing 2026-12-27T08 bucket");
  assert.ok(h22, "missing 2026-12-26T22 bucket");
});

// ── Chat integration: token recording via chat.send() ─────────────────────────

test("chat.send() records input and output tokens in usage.jsonl", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-usage-chat-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    const keelHome = path.join(tmpDir, "home");
    const projDir = path.join(tmpDir, "proj");
    fs.mkdirSync(projDir, { recursive: true });

    process.env.KEEL_HOME = keelHome;
    process.env.BASE_URL = `http://127.0.0.1:${modelPort}/v1`;
    process.env.API_KEY = "test";
    process.env.MODEL = "test-model";

    const store = new Store(projDir);
    setUp(store);
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(
      profileFile,
      JSON.stringify({ ...p, model: "test-model", connection: "openai" }),
    );

    const config = loadConfig(store);
    const chat = new Chat(config, store);
    await chat.send("hello");

    // The model server returns prompt_tokens: 100, completion_tokens: 20.
    // Reviewer tokens would be added on top if turn.graph?.reviews is set.
    const usageFile = path.join(keelHome, "usage.jsonl");
    assert.ok(fs.existsSync(usageFile), "usage.jsonl should be created after chat.send()");
    const lines = fs.readFileSync(usageFile, "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "one record per turn");
    const rec = JSON.parse(lines[0]) as { input: number; output: number; model: string };
    assert.equal(rec.input, 100);
    assert.equal(rec.output, 20);
    assert.equal(rec.model, "test-model");
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── readSessionStats unit tests ───────────────────────────────────────────────

test("readSessionStats returns empty stats when no usage file", () => {
  withHome(() => {
    const stats = readSessionStats("sess-abc");
    assert.equal(stats.input, null);
    assert.equal(stats.output, null);
    assert.equal(stats.requests, 0);
    assert.equal(stats.durationMs, 0);
    assert.equal(stats.partial, 0);
    assert.deepEqual(stats.byModel, []);
  });
});

test("readSessionStats ignores records from other sessions", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 500,
      output: 80,
      cacheRead: 100,
      cacheWrite: 0,
      sessionId: "sess-other",
      steps: 3,
      durationMs: 1200,
    });
    const stats = readSessionStats("sess-mine");
    assert.equal(stats.input, null);
    assert.equal(stats.requests, 0);
  });
});

test("readSessionStats sums tokens, requests, and duration for a session", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 1000,
      output: 100,
      cacheRead: 400,
      cacheWrite: 0,
      model: "claude-sonnet",
      sessionId: "sess-123",
      steps: 2,
      durationMs: 3000,
    });
    appendUsage({
      at: "2026-12-27T12:00:00Z",
      input: 500,
      output: 50,
      cacheRead: 200,
      cacheWrite: 0,
      model: "claude-sonnet",
      sessionId: "sess-123",
      steps: 1,
      durationMs: 1500,
    });
    const stats = readSessionStats("sess-123");
    assert.equal(stats.input, 1500);
    assert.equal(stats.output, 150);
    assert.equal(stats.cacheRead, 600);
    assert.equal(stats.requests, 3);
    assert.equal(stats.durationMs, 4500);
    assert.equal(stats.partial, 0);
    assert.equal(stats.byModel.length, 1);
    assert.equal(stats.byModel[0].model, "claude-sonnet");
    assert.equal(stats.byModel[0].input, 1500);
    assert.equal(stats.byModel[0].requests, 3);
  });
});

test("readSessionStats tracks per-model breakdown when model switches mid-session", () => {
  withHome(() => {
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 800,
      output: 60,
      cacheRead: 0,
      cacheWrite: 0,
      model: "claude-sonnet",
      sessionId: "sess-switch",
      steps: 2,
      durationMs: 2000,
    });
    appendUsage({
      at: "2026-12-27T10:00:00Z",
      input: 400,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      model: "claude-opus",
      sessionId: "sess-switch",
      steps: 1,
      durationMs: 1000,
    });
    const stats = readSessionStats("sess-switch");
    assert.equal(stats.input, 1200);
    assert.equal(stats.requests, 3);
    assert.equal(stats.byModel.length, 2);
    const sonnet = stats.byModel.find((m) => m.model === "claude-sonnet");
    const opus = stats.byModel.find((m) => m.model === "claude-opus");
    assert.ok(sonnet);
    assert.ok(opus);
    assert.equal(sonnet!.input, 800);
    assert.equal(sonnet!.requests, 2);
    assert.equal(opus!.input, 400);
    assert.equal(opus!.requests, 1);
  });
});

test("readSessionStats handles partial turns and old records without sessionId", () => {
  withHome(() => {
    // Old record with no sessionId — should not be included.
    appendUsage({
      at: "2026-12-27T07:00:00Z",
      input: 9999,
      output: 9999,
      cacheRead: 0,
      cacheWrite: 0,
    });
    // Partial turn for our session.
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 50,
      output: 5,
      cacheRead: null,
      cacheWrite: null,
      model: "claude-sonnet",
      sessionId: "sess-partial",
      steps: 0,
      durationMs: 800,
      partial: true,
    });
    // Normal turn.
    appendUsage({
      at: "2026-12-27T09:00:00Z",
      input: 600,
      output: 70,
      cacheRead: 300,
      cacheWrite: 0,
      model: "claude-sonnet",
      sessionId: "sess-partial",
      steps: 2,
      durationMs: 2200,
    });
    const stats = readSessionStats("sess-partial");
    assert.equal(stats.input, 650);
    assert.equal(stats.partial, 1);
    assert.equal(stats.requests, 2);
    assert.equal(stats.durationMs, 3000);
  });
});

test("/api/sessions/:id/usage — returns session stats", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-sess-usage-"));
  const prevKeelHome = process.env.KEEL_HOME;
  try {
    const keelHome = path.join(tmpDir, "home");
    process.env.KEEL_HOME = keelHome;
    // Write a record for a known session id.
    appendUsage({
      at: "2026-12-27T08:00:00Z",
      input: 700,
      output: 90,
      cacheRead: 300,
      cacheWrite: 0,
      model: "claude-sonnet",
      sessionId: "sess-endpoint-test",
      steps: 2,
      durationMs: 3000,
    });
    const r = await getWithToken("/api/sessions/sess-endpoint-test/usage");
    assert.equal(r.status, 200);
    const data = (await r.json()) as {
      input: number;
      output: number;
      requests: number;
      durationMs: number;
    };
    assert.equal(data.input, 700);
    assert.equal(data.output, 90);
    assert.equal(data.requests, 2);
    assert.equal(data.durationMs, 3000);
  } finally {
    if (prevKeelHome === undefined) delete process.env.KEEL_HOME;
    else process.env.KEEL_HOME = prevKeelHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("chat.addPausedMs reduces recorded durationMs — permission wait time is excluded", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-pause-test-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    // Model server that takes ~40 ms to reply, giving room to inject addPausedMs.
    const slowModel = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      }, 40);
    });
    const slowPort = await new Promise<number>((r) =>
      slowModel.listen(0, "127.0.0.1", () => r((slowModel.address() as { port: number }).port)),
    );
    try {
      const { store, config } = makeChatEnv(tmpDir, slowPort);
      const chat = new Chat(config, store);

      // After 10 ms (while fetch is in-flight), inject a 5-second permission pause.
      const injectHandle = setTimeout(() => chat.addPausedMs(5_000), 10);
      await chat.send("hello");
      clearTimeout(injectHandle);

      const stats = readSessionStats(chat.saved.id);
      // durationMs = max(0, ~40ms wall - 5000ms pause) ≈ 0, far below 5000.
      assert.ok(stats.durationMs >= 0, "durationMs must not be negative");
      assert.ok(
        stats.durationMs < 5_000,
        `durationMs (${stats.durationMs}) should not include the 5 s permission wait`,
      );
    } finally {
      await new Promise<void>((r) => slowModel.close(() => r()));
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/api/sessions/:id/usage — untrackedTurns equals turns on disk with no usage records", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-older-turns-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    const { store, config, keelHome } = makeChatEnv(tmpDir, modelPort);
    // Create a session with 2 turns on disk but write no usage records for it.
    const chat = new Chat(config, store);
    chat.saved.turns = 2;
    chat.save();
    const sessionId = chat.saved.id;

    const proj2 = path.join(tmpDir, "proj2");
    fs.mkdirSync(proj2, { recursive: true });
    const prevGlobalHome = process.env.KEEL_HOME;
    process.env.KEEL_HOME = keelHome;
    const srv2 = await startServer(proj2, { testMode: true });
    const html2 = await fetch(srv2.url + "/").then((r) => r.text());
    const m2 = html2.match(/const TOKEN = "([0-9a-f]+)"/);
    assert.ok(m2, "token not found");
    const tok2 = m2![1];
    try {
      const r = await fetch(`${srv2.url}/api/sessions/${sessionId}/usage?token=${tok2}`);
      assert.equal(r.status, 200);
      const data = (await r.json()) as { untrackedTurns: number; requests: number };
      assert.equal(data.requests, 0);
      assert.equal(data.untrackedTurns, 2);
    } finally {
      await srv2.close();
      process.env.KEEL_HOME = prevGlobalHome ?? globalKeelHome;
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/api/sessions/:id/usage — all-partial session has untrackedTurns 0", async () => {
  // A session where every turn was stopped/failed writes partial records.
  // These ARE tracked turns, so untrackedTurns must be 0.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-all-partial-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    const { store, config, keelHome } = makeChatEnv(tmpDir, modelPort);
    const chat = new Chat(config, store);
    chat.saved.turns = 2;
    chat.save();
    const sessionId = chat.saved.id;
    // Write 2 partial records for this session.
    for (let i = 0; i < 2; i++) {
      appendUsage({
        at: new Date().toISOString(),
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        partial: true,
        sessionId,
      });
    }

    const proj2 = path.join(tmpDir, "proj2");
    fs.mkdirSync(proj2, { recursive: true });
    const prevGlobalHome = process.env.KEEL_HOME;
    process.env.KEEL_HOME = keelHome;
    const srv2 = await startServer(proj2, { testMode: true });
    const html2 = await fetch(srv2.url + "/").then((r) => r.text());
    const m2 = html2.match(/const TOKEN = "([0-9a-f]+)"/);
    assert.ok(m2, "token not found");
    const tok2 = m2![1];
    try {
      const r = await fetch(`${srv2.url}/api/sessions/${sessionId}/usage?token=${tok2}`);
      assert.equal(r.status, 200);
      const data = (await r.json()) as {
        untrackedTurns: number;
        records: number;
        requests: number;
        partial: number;
      };
      assert.equal(data.records, 2);
      assert.equal(data.requests, 0);
      assert.equal(data.partial, 2);
      assert.equal(data.untrackedTurns, 0);
    } finally {
      await srv2.close();
      process.env.KEEL_HOME = prevGlobalHome ?? globalKeelHome;
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/api/sessions/:id/usage — mixed session shows untrackedTurns for pre-tracking turns", async () => {
  // Session with 5 turns on disk but only 2 usage records — 3 predate tracking.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-mixed-turns-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    const { store, config, keelHome } = makeChatEnv(tmpDir, modelPort);
    const chat = new Chat(config, store);
    chat.saved.turns = 5;
    chat.save();
    const sessionId = chat.saved.id;
    // Write 2 complete records for this session, each with 12 steps (3 turns have no
    // record). Using steps=12 proves untrackedTurns is based on records (2), not
    // sum-of-steps (24).
    for (let i = 0; i < 2; i++) {
      appendUsage({
        at: new Date().toISOString(),
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        sessionId,
        steps: 12,
        durationMs: 500,
      });
    }

    const proj2 = path.join(tmpDir, "proj2");
    fs.mkdirSync(proj2, { recursive: true });
    const prevGlobalHome = process.env.KEEL_HOME;
    process.env.KEEL_HOME = keelHome;
    const srv2 = await startServer(proj2, { testMode: true });
    const html2 = await fetch(srv2.url + "/").then((r) => r.text());
    const m2 = html2.match(/const TOKEN = "([0-9a-f]+)"/);
    assert.ok(m2, "token not found");
    const tok2 = m2![1];
    try {
      const r = await fetch(`${srv2.url}/api/sessions/${sessionId}/usage?token=${tok2}`);
      assert.equal(r.status, 200);
      const data = (await r.json()) as {
        untrackedTurns: number;
        records: number;
        requests: number;
      };
      assert.equal(data.records, 2);
      assert.equal(data.requests, 24); // 2 messages × 12 steps each
      assert.equal(data.untrackedTurns, 3); // based on records (2), not requests (24)
    } finally {
      await srv2.close();
      process.env.KEEL_HOME = prevGlobalHome ?? globalKeelHome;
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/api/sessions/:id/usage — partial record with steps>0 counts as 1 record not steps+1", async () => {
  // A partial turn where the main model ran (steps=5) but reported no counts.
  // It must contribute 1 to records, not 6 (5+1).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-partial-steps-"));
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ["KEEL_HOME", "BASE_URL", "API_KEY", "MODEL"]) prevEnv[k] = process.env[k];
  try {
    const { store, config, keelHome } = makeChatEnv(tmpDir, modelPort);
    const chat = new Chat(config, store);
    chat.saved.turns = 1;
    chat.save();
    const sessionId = chat.saved.id;
    appendUsage({
      at: new Date().toISOString(),
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
      steps: 5, // main model ran 5 times but reported no counts
      sessionId,
    });

    const proj2 = path.join(tmpDir, "proj2");
    fs.mkdirSync(proj2, { recursive: true });
    const prevGlobalHome = process.env.KEEL_HOME;
    process.env.KEEL_HOME = keelHome;
    const srv2 = await startServer(proj2, { testMode: true });
    const html2 = await fetch(srv2.url + "/").then((r) => r.text());
    const m2 = html2.match(/const TOKEN = "([0-9a-f]+)"/);
    assert.ok(m2, "token not found");
    const tok2 = m2![1];
    try {
      const r = await fetch(`${srv2.url}/api/sessions/${sessionId}/usage?token=${tok2}`);
      assert.equal(r.status, 200);
      const data = (await r.json()) as {
        untrackedTurns: number;
        records: number;
        requests: number;
        partial: number;
      };
      assert.equal(data.records, 1);
      assert.equal(data.requests, 5);
      assert.equal(data.partial, 1);
      assert.equal(data.untrackedTurns, 0); // 1 record for 1 saved turn — none missed
    } finally {
      await srv2.close();
      process.env.KEEL_HOME = prevGlobalHome ?? globalKeelHome;
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readSessionStats — records counts one per JSONL line, not sum of steps", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-records-unit-"));
  const prevKeelHome = process.env.KEEL_HOME;
  try {
    process.env.KEEL_HOME = tmpDir;
    const sessionId = "unit-records-test";
    // 3 messages: first has steps=10, second is partial with steps=4, third has steps=1.
    appendUsage({
      at: new Date().toISOString(),
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      sessionId,
      steps: 10,
    });
    appendUsage({
      at: new Date().toISOString(),
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      partial: true,
      steps: 4,
      sessionId,
    });
    appendUsage({
      at: new Date().toISOString(),
      input: 80,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
      sessionId,
      steps: 1,
    });
    const stats = readSessionStats(sessionId);
    assert.equal(stats.records, 3); // one per message
    assert.equal(stats.requests, 15); // sum of steps: 10+4+1
    assert.equal(stats.partial, 1);
  } finally {
    process.env.KEEL_HOME = prevKeelHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
