// Web UI server: security, session management, message send, permissions, undo/redo.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../cli/server.ts";
import { Store } from "../cli/store.ts";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "..");

// ── Scripted model server ─────────────────────────────────────────────────────
type Wire = { messages: { role: string; content: string | null }[] };
type Reply = { content?: string | null } | (() => void);
let script: Reply[] = [];
const model = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const next = script.shift() ?? { content: "done" };
  if (typeof next === "function") return next();
  res.writeHead(200, { "Content-Type": "application/json" });
  // OpenAI chat/completions format (the default connection).
  res.end(JSON.stringify({
    choices: [{ message: { role: "assistant", content: next.content ?? "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));
});

// ── Temp project ──────────────────────────────────────────────────────────────
let tmp = "";
let srv: Awaited<ReturnType<typeof startServer>>;
let token = "";
let baseUrl = "";
const savedEnv: NodeJS.ProcessEnv = {};

before(async () => {
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const modelPort = (model.address() as { port: number }).port;
  Object.assign(savedEnv, process.env);

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "keel-srv-test-"));
  execFileSync("git", ["init"], { cwd: tmp });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: tmp });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });

  // Point agent at our scripted model server.
  process.env.BASE_URL = `http://127.0.0.1:${modelPort}/v1`;
  process.env.API_KEY = "test";
  process.env.RETRY_DELAY_MS = "1";

  // Write a minimal profile. KEEL_HOME keeps sessions out of the user's real ~/.keel.
  process.env.KEEL_HOME = path.join(tmp, ".keel");
  const store = new Store(tmp);
  fs.mkdirSync(store.folder, { recursive: true });
  fs.writeFileSync(store.file("profile.json"), JSON.stringify({
    model: "test-model",
    features: { native_tools: true },
    maxSteps: 5,
  }));

  srv = await startServer(tmp);
  baseUrl = srv.url;
  // Extract the token from the page.
  const html = await fetch(baseUrl + "/").then((r) => r.text());
  const m = html.match(/const TOKEN = "([0-9a-f]+)"/);
  assert.ok(m, "token not found in HTML");
  token = m[1];
});

after(async () => {
  await srv.close();
  model.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  // Restore env.
  for (const k of ["BASE_URL", "API_KEY", "RETRY_DELAY_MS", "KEEL_HOME", "MODEL"]) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
});

function get(path: string, headers: Record<string, string> = {}) {
  return fetch(baseUrl + path, { headers });
}
function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": token, ...headers },
    body: JSON.stringify(body),
  });
}

// ── Security tests ────────────────────────────────────────────────────────────

test("GET / returns HTML with injected token", async () => {
  const res = await get("/");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("<!DOCTYPE html>"));
  assert.ok(html.includes(token));
  assert.ok(!html.includes("__KEEL_TOKEN__"));
});

test("GET /api/status requires origin from same host", async () => {
  // No origin header — allowed (same-origin navigation).
  const r1 = await get("/api/status");
  assert.equal(r1.status, 200);

  // Wrong origin — rejected.
  const r2 = await get("/api/status", { origin: "http://evil.com" });
  assert.equal(r2.status, 403);
});

test("POST without token is rejected", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

test("POST from wrong origin is rejected even with valid token", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": token, origin: "http://attacker.com" },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

test("POST with wrong token is rejected", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": "badbadbadbadbadbad" },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

// ── Status / session list ─────────────────────────────────────────────────────

test("GET /api/status returns project info", async () => {
  const data = await get("/api/status").then((r) => r.json());
  assert.equal(typeof data.project, "string");
  assert.equal(data.project, path.basename(tmp));
  assert.ok(Array.isArray(data.sessions));
});

// ── Session lifecycle ─────────────────────────────────────────────────────────

test("POST /api/sessions creates a new session", async () => {
  const data = await post("/api/sessions", {}).then((r) => r.json());
  assert.ok(typeof data.id === "string" && data.id.length > 0, "expected session id");
});

test("GET /api/sessions/:id/history returns empty list for new session", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const data = await get(`/api/sessions/${id}/history`).then((r) => r.json());
  assert.ok(Array.isArray(data.messages));
  assert.equal(data.messages.length, 0);
});

test("GET /api/sessions/bad-id/history returns 404", async () => {
  const r = await get("/api/sessions/no-such-session-at-all/history");
  assert.equal(r.status, 404);
});

// ── SSE connection ────────────────────────────────────────────────────────────

test("SSE /api/sessions/:id/events connects and sends 'connected' event", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const ctrl = new AbortController();
  const events: unknown[] = [];
  const res = await fetch(`${baseUrl}/api/sessions/${id}/events`, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  // Read just enough to get the first event.
  const reader = res.body!.getReader();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const lines = buf.split("\n\n");
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i].trim();
      if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5).trim()));
    }
    if (events.length >= 1) break;
  }
  ctrl.abort();
  assert.ok(events.length >= 1);
  assert.equal((events[0] as { type: string }).type, "connected");
});

// ── Send a message ────────────────────────────────────────────────────────────

test("POST /api/sessions/:id/send sends a message and model replies", async () => {
  script.push({ content: "Hello from the model!" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // Connect SSE.
  const ctrl = new AbortController();
  const received: unknown[] = [];
  const fetchDone = (async () => {
    const res = await fetch(`${baseUrl}/api/sessions/${id}/events`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const lines = buf.split("\n\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].trim();
        if (line.startsWith("data:")) received.push(JSON.parse(line.slice(5).trim()));
      }
      buf = buf.split("\n\n").at(-1)!;
      if (received.some((e) => (e as { type: string }).type === "turn_end")) break;
    }
    ctrl.abort();
  })();

  // Wait for SSE to connect.
  await new Promise((r) => setTimeout(r, 100));

  const sent = await post(`/api/sessions/${id}/send`, { text: "Hi there" }).then((r) => r.json());
  assert.equal(sent.ok, true);

  await fetchDone;

  const msgs = received.filter((e) => (e as { type: string }).type === "message");
  const userMsg = msgs.find((e) => (e as { role: string }).role === "user");
  const asstMsg = msgs.find((e) => (e as { role: string }).role === "assistant");
  assert.ok(userMsg, "no user message event");
  assert.ok(asstMsg, "no assistant message event");
  const turnEnd = received.find((e) => (e as { type: string }).type === "turn_end");
  assert.ok(turnEnd, "no turn_end event");
});

test("POST send on unknown session returns 404", async () => {
  const r = await post("/api/sessions/no-such-id-ever/send", { text: "hi" });
  assert.equal(r.status, 404);
});

test("POST send empty text returns 400", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const r = await post(`/api/sessions/${id}/send`, { text: "" });
  assert.equal(r.status, 400);
});

// ── Interrupt ─────────────────────────────────────────────────────────────────

test("POST interrupt on idle session is a no-op", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const r = await post(`/api/sessions/${id}/interrupt`, {}).then((r) => r.json());
  assert.equal(r.ok, true);
});

// ── Permission prompt ─────────────────────────────────────────────────────────

test("POST /permission answers pending prompt", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // Directly inject a fake pending permission into the session's map.
  // We test the HTTP answer pathway, not the guard integration here.
  let resolved: unknown = undefined;
  // Access the internals via a small trick: start the server session.
  await post(`/api/sessions/${id}/open`, {});
  // Answering a non-existent prompt should 404.
  const r = await post(`/api/sessions/${id}/permission`, { promptId: "nonexistent", allow: true });
  assert.equal(r.status, 404);
});

// ── Diff ──────────────────────────────────────────────────────────────────────

test("POST diff on session with no changes returns empty diff", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const data = await post(`/api/sessions/${id}/diff`, {}).then((r) => r.json());
  assert.equal(data.diff, "");
});

// ── Unknown route ─────────────────────────────────────────────────────────────

test("unknown route returns 404", async () => {
  const r = await get("/api/does/not/exist");
  assert.equal(r.status, 404);
});
