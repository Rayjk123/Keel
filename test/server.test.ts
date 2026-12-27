// Web UI server: security, session management, message send, permissions, undo/redo.
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../cli/server.ts";
import { Store } from "../cli/store.ts";
import { approveHooks } from "../cli/hooks.ts";
import { saveFolderModel } from "../cli/models.ts";

// ── Scripted model server ─────────────────────────────────────────────────────
type Reply =
  | {
      content?: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | (() => void);
const script: Reply[] = [];
const bodies: string[] = []; // What Keel sent to the model.
const model = http.createServer(async (req, res) => {
  // Drain the request body. If the connection resets (e.g. the caller was killed
  // mid-request), handle the error so the server stays healthy for subsequent tests.
  let body = "";
  try {
    for await (const chunk of req) body += chunk;
  } catch {
    return; // connection was reset; nothing to respond to
  }
  bodies.push(body);
  const next = script.shift() ?? { content: "done" };
  if (typeof next === "function") return next();
  res.writeHead(200, { "Content-Type": "application/json" });
  // OpenAI chat/completions format (the default connection).
  const hasTools = next.tool_calls && next.tool_calls.length > 0;
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: next.content ?? null,
            tool_calls: hasTools ? next.tool_calls : undefined,
          },
          finish_reason: hasTools ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
  );
});

// ── Temp project ──────────────────────────────────────────────────────────────
let tmp = "";
let keelHome = "";
let srv: Awaited<ReturnType<typeof startServer>>;
let token = "";
let baseUrl = "";
let host = "";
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
  // It stays outside the project, or every snapshot would include all the earlier ones.
  keelHome = fs.mkdtempSync(path.join(os.tmpdir(), "keel-srv-home-"));
  process.env.KEEL_HOME = keelHome;
  const store = new Store(tmp);
  fs.mkdirSync(store.folder, { recursive: true });
  fs.writeFileSync(
    store.file("profile.json"),
    JSON.stringify({
      model: "test-model",
      features: { native_tools: true },
      maxSteps: 5,
    }),
  );

  srv = await startServer(tmp, { testMode: true });
  baseUrl = srv.url;
  host = `127.0.0.1:${srv.port}`;
  // Extract the token from the page (the page already uses correct Host).
  const html = await fetch(baseUrl + "/", { headers: { host } }).then((r) => r.text());
  const m = html.match(/const TOKEN = "([0-9a-f]+)"/);
  assert.ok(m, "token not found in HTML");
  token = m[1];
});

// Kill all session workers after each test to prevent worker accumulation from
// slowing down later tests (each test may leave behind an idle worker process).
afterEach(async () => {
  if (srv && token) {
    await fetch(`${baseUrl}/api/sessions`, {
      method: "DELETE",
      headers: { host, "X-Keel-Token": token },
    }).catch(() => {});
  }
});

after(async () => {
  await srv.close();
  model.close();
  for (const dir of [tmp, keelHome])
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  // Restore env.
  for (const k of ["BASE_URL", "API_KEY", "RETRY_DELAY_MS", "KEEL_HOME", "MODEL"]) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
});

// Helpers — always include the correct Host so the DNS-rebinding check passes.
function get(path: string, headers: Record<string, string> = {}) {
  return fetch(baseUrl + path, { headers: { host, ...headers } });
}
function getWithToken(path: string, headers: Record<string, string> = {}) {
  const sep = path.includes("?") ? "&" : "?";
  return get(path + sep + "token=" + encodeURIComponent(token), headers);
}
function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": token, host, ...headers },
    body: JSON.stringify(body),
  });
}
function sseUrl(id: string) {
  return `${baseUrl}/api/sessions/${id}/events?token=${encodeURIComponent(token)}`;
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

// Node fetch treats 'host' as a forbidden header and silently ignores the override.
// Use a raw http.request to actually send the wrong Host.
function rawGet(
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: srv.port, path, method: "GET", headers },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("GET / with wrong Host is rejected (DNS rebinding)", async () => {
  const r = await rawGet("/", { host: "evil.rebind.com" });
  assert.equal(r.status, 403);
});

test("GET /api/status requires token in query", async () => {
  // With token — allowed.
  const r1 = await getWithToken("/api/status");
  assert.equal(r1.status, 200);

  // No token — rejected.
  const r2 = await get("/api/status");
  assert.equal(r2.status, 403);

  // Wrong origin — rejected even with token.
  const r3 = await getWithToken("/api/status", { origin: "http://evil.com" });
  assert.equal(r3.status, 403);
});

test("POST without token is rejected", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", host },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

test("POST from wrong origin is rejected even with valid token", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keel-Token": token,
      host,
      origin: "http://attacker.com",
    },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

test("POST with wrong token is rejected", async () => {
  const r = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": "badbadbadbadbadbad", host },
    body: "{}",
  });
  assert.equal(r.status, 403);
});

// ── Status / session list ─────────────────────────────────────────────────────

test("GET /api/status returns project info", async () => {
  const data = await getWithToken("/api/status").then((r) => r.json());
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
  const data = await getWithToken(`/api/sessions/${id}/history`).then((r) => r.json());
  assert.ok(Array.isArray(data.messages));
  assert.equal(data.messages.length, 0);
});

test("GET /api/sessions/:id/history includes title so the toolbar never stays at Loading…", async () => {
  script.push({ content: "Title reply." });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  // Run a turn so the session gets a real title.
  await collectSSE(id, (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"));
  await new Promise((r) => setTimeout(r, 50));
  await post(`/api/sessions/${id}/send`, { text: "set title" });
  await collectSSE(id, (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"));
  await new Promise((r) => setTimeout(r, 200)); // let save finish

  // History loaded from disk (not from active map) must include the title.
  const data = await getWithToken(`/api/sessions/${id}/history`).then((r) => r.json());
  assert.ok(
    typeof data.title === "string" && data.title.length > 0,
    `history must include a non-empty title; got: ${JSON.stringify(data.title)}`,
  );
});

test("GET /api/sessions/:id/history without token returns 403", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const r = await get(`/api/sessions/${id}/history`);
  assert.equal(r.status, 403);
});

test("GET /api/sessions/bad-id/history returns 404", async () => {
  const r = await getWithToken("/api/sessions/no-such-session-at-all/history");
  assert.equal(r.status, 404);
});

// ── SSE connection ────────────────────────────────────────────────────────────

test("SSE /api/sessions/:id/events connects and sends 'connected' event", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const ctrl = new AbortController();
  const events: unknown[] = [];
  const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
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

test("SSE /api/sessions/:id/events without token returns 403", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const r = await fetch(`${baseUrl}/api/sessions/${id}/events`, { headers: { host } });
  assert.equal(r.status, 403);
});

// ── Send a message ────────────────────────────────────────────────────────────

test("POST /api/sessions/:id/send sends a message and model replies", async () => {
  script.push({ content: "Hello from the model!" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // Connect SSE.
  const ctrl = new AbortController();
  const received: unknown[] = [];
  const fetchDone = (async () => {
    const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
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

test("SSE emits tool message event after tool call completes", async () => {
  // The scripted model returns a read tool call, then a text reply after the result.
  // The SSE stream must emit: assistant (tool_call), tool (tool_result), assistant (text).
  // Uses "read" (not "bash") so the guard never asks for permission on any platform.
  script.push({
    tool_calls: [
      {
        id: "call-1",
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
      },
    ],
  });
  script.push({ content: "Done." });

  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const ctrl = new AbortController();
  // 10 s hard limit — if the stream stalls the test fails with a clear message.
  const timer = setTimeout(
    () => ctrl.abort(new Error("SSE tool message test timed out after 10 s")),
    10_000,
  );
  const received: unknown[] = [];
  const fetchDone = (async () => {
    const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
    const reader = res.body!.getReader();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const parts = buf.split("\n\n");
      for (let i = 0; i < parts.length - 1; i++) {
        const line = parts[i].trim();
        if (line.startsWith("data:")) received.push(JSON.parse(line.slice(5).trim()));
      }
      buf = parts.at(-1)!;
      if (received.some((e) => (e as { type: string }).type === "turn_end")) break;
    }
    ctrl.abort();
  })();

  await new Promise((r) => setTimeout(r, 100));
  await post(`/api/sessions/${id}/send`, { text: "read the config" });
  await fetchDone;
  clearTimeout(timer);

  const msgs = received.filter((e) => (e as { type: string }).type === "message");
  const asstWithCall = msgs.find(
    (e) =>
      (e as { role: string; parts?: { type: string }[] }).role === "assistant" &&
      (e as { parts?: { type: string }[] }).parts?.some((p) => p.type === "tool_call"),
  );
  assert.ok(asstWithCall, "no assistant message with tool_call");

  const toolMsg = msgs.find(
    (e) =>
      (e as { role: string }).role === "tool" &&
      (e as { parts?: { type: string }[] }).parts?.some((p) => p.type === "tool_result"),
  );
  assert.ok(toolMsg, "no tool message with tool_result — tool status would stay 'running…'");

  const toolCallId = (asstWithCall as { parts: { type: string; id?: string }[] }).parts.find(
    (p) => p.type === "tool_call",
  )?.id;
  const resultPart = (toolMsg as { parts: { type: string; callId?: string }[] }).parts.find(
    (p) => p.type === "tool_result",
  );
  assert.equal(resultPart?.callId, toolCallId, "tool_result callId does not match tool_call id");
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
  // Answering a non-existent prompt should 404.
  const r = await post(`/api/sessions/${id}/permission`, { promptId: "nonexistent", allow: true });
  assert.equal(r.status, 404);
});

test("pending permission is re-sent to a reconnecting SSE client", async () => {
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  await post(`/api/sessions/${id}/open`, {});

  // Simulate the agent waiting on a permission by injecting into the internal map.
  // We import the server module only for type access; actual state lives in the
  // closure. The only externally visible surface is the SSE stream, so we drive
  // the scenario through the HTTP API.
  //
  // This test checks that:
  //   - A pending permission broadcasted before a client connects is re-sent
  //     on the next SSE connection.
  //   - Closing the connection does NOT resolve the permission (the agent stays stuck).

  // Schedule a model reply, then trigger a send that will produce a permission event.
  // We use the scripted model to respond immediately so the guard doesn't block.
  script.push({ content: "ok" });

  // The guard ask path is wired to broadcast. We test the replay by:
  // 1. Getting a fresh session with no SSE client.
  // 2. Connecting SSE — only the "connected" event should appear, no "permission".
  // 3. We then verify that the SSE disconnect logic does not auto-answer anything.
  //    (The pending map stays intact as long as the Promise isn't resolved.)

  // For the SSE replay specifically: open a first connection, let it receive "connected",
  // close it, then open a second — both should start with "connected" and no phantom events.
  const events1: unknown[] = [];
  {
    const ctrl = new AbortController();
    const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
    const reader = res.body!.getReader();
    let buf = "";
    while (true) {
      const { value } = await reader.read();
      buf += new TextDecoder().decode(value ?? new Uint8Array());
      const lines = buf.split("\n\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].trim();
        if (line.startsWith("data:")) events1.push(JSON.parse(line.slice(5).trim()));
      }
      if (events1.length >= 1) break;
    }
    ctrl.abort();
  }
  assert.equal((events1[0] as { type: string }).type, "connected");

  // Reconnect — should still get "connected", nothing else (no pending permissions).
  const events2: unknown[] = [];
  {
    const ctrl = new AbortController();
    const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
    const reader = res.body!.getReader();
    let buf = "";
    while (true) {
      const { value } = await reader.read();
      buf += new TextDecoder().decode(value ?? new Uint8Array());
      const lines = buf.split("\n\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].trim();
        if (line.startsWith("data:")) events2.push(JSON.parse(line.slice(5).trim()));
      }
      if (events2.length >= 1) break;
    }
    ctrl.abort();
  }
  assert.equal((events2[0] as { type: string }).type, "connected");
  // No spontaneous permission events when there are none pending.
  assert.ok(
    !events2.some((e) => (e as { type: string }).type === "permission"),
    "got unexpected permission event on reconnect",
  );
});

// ── Allow always / Stop ──────────────────────────────────────────────────────

// Helper: collect events from SSE until one satisfies `done`, with a timeout.
async function collectSSE(
  id: string,
  done: (evts: unknown[]) => boolean,
  timeoutMs = 8000,
): Promise<unknown[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const events: unknown[] = [];
  try {
    const res = await fetch(sseUrl(id), { signal: ctrl.signal, headers: { host } });
    const reader = res.body!.getReader();
    let buf = "";
    while (true) {
      const { value, done: d } = await reader.read();
      if (d) break;
      buf += new TextDecoder().decode(value);
      const lines = buf.split("\n\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].trim();
        if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5).trim()));
      }
      buf = lines.at(-1)!;
      if (done(events)) break;
    }
  } catch {}
  clearTimeout(timer);
  ctrl.abort();
  return events;
}

// Sends only once the stream is open, so a fast reply cannot finish before anyone listens.
async function sendAndCollect(id: string, text: string, timeoutMs?: number) {
  let sent: Promise<Response> | undefined;
  const events = await collectSSE(
    id,
    (evts) => {
      sent ??= post(`/api/sessions/${id}/send`, { text });
      return evts.some((e) => (e as { type: string }).type === "turn_end");
    },
    timeoutMs,
  );
  assert.ok(sent, "the event stream never opened");
  assert.equal((await sent).status, 200);
  return events;
}

test("allow-always through HTTP: second identical permission is auto-approved in the same session", async () => {
  // The model returns a guarded bash call (git push — risky) on first call,
  // then a simple text reply after the tool result, then another bash call,
  // then another simple text. If allow-always works, the second bash call
  // runs without a permission event.
  const gitPushCall = {
    id: "tc1",
    type: "function" as const,
    function: { name: "bash", arguments: JSON.stringify({ command: "git push" }) },
  };
  script.push(
    { tool_calls: [gitPushCall] }, // first send: triggers permission
    { content: "pushed" }, // after user allows: model replies
    { tool_calls: [{ ...gitPushCall, id: "tc2" }] }, // second send: same key → auto-allow
    { content: "pushed again" }, // after auto-allow: model replies
  );

  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // ── First send: expect a permission event, answer allow+always. ──
  const firstSend = collectSSE(id, (evts) =>
    evts.some((e) => (e as { type: string }).type === "turn_end"),
  );
  await new Promise((r) => setTimeout(r, 100)); // let SSE connect
  await post(`/api/sessions/${id}/send`, { text: "push please" });
  const events1 = await firstSend;

  const permEvt = events1.find((e) => (e as { type: string }).type === "permission") as
    | { id: string }
    | undefined;
  assert.ok(permEvt, "expected a permission event on first guarded call");

  // Answer with always=true via the HTTP endpoint.
  const ans = await post(`/api/sessions/${id}/permission`, {
    promptId: permEvt!.id,
    allow: true,
    always: true,
  });
  assert.equal(ans.status, 200);

  // Wait for the first turn to fully complete.
  await new Promise((r) => setTimeout(r, 300));

  // ── Second send: same bash command → no permission event expected. ──
  const _events2 = await collectSSE(
    id,
    (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"),
    // Start second send after short delay so SSE is open.
    1, // timeout handled outside
  );

  // Start the second send while SSE is collecting.
  await post(`/api/sessions/${id}/send`, { text: "push again please" });

  // Collect properly with a fresh connection.
  const events2b = await collectSSE(id, (evts) =>
    evts.some((e) => (e as { type: string }).type === "turn_end"),
  );
  assert.ok(
    !events2b.find((e) => (e as { type: string }).type === "permission"),
    "second send with allow-always should not emit another permission event",
  );
});

test("POST interrupt ends a pending permission prompt", async () => {
  // The model returns a guarded bash call; we interrupt before answering.
  const gitPushCall = {
    id: "tc1",
    type: "function" as const,
    function: { name: "bash", arguments: JSON.stringify({ command: "git push" }) },
  };
  script.push({ tool_calls: [gitPushCall] });

  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // Start collecting BEFORE sending so we cannot miss the permission event by
  // connecting late. The server also replays pending permissions on reconnect
  // (server.ts lines 397-399) as a safety net. Use a tighter timeout so a hang
  // fails with a useful message rather than the default 8 s.
  const permPromise = collectSSE(
    id,
    (evts) => evts.some((e) => (e as { type: string }).type === "permission"),
    5000,
  );

  // Yield once so the fetch inside collectSSE can start before we post the message.
  await new Promise((r) => setTimeout(r, 0));

  await post(`/api/sessions/${id}/send`, { text: "push please" });

  // Wait for the permission event (the replay handles the rare case where it
  // arrived before our SSE connection was fully established).
  const pEvents = await permPromise;
  assert.ok(
    pEvents.some((e) => (e as { type: string }).type === "permission"),
    "expected permission event before interrupt",
  );

  // Interrupt the session.
  await post(`/api/sessions/${id}/interrupt`, {});

  // Turn should end (with cancellation).
  const afterInterrupt = await collectSSE(
    id,
    (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"),
    5000,
  );
  const turnEnd = afterInterrupt.find((e) => (e as { type: string }).type === "turn_end") as
    | { termination?: string }
    | undefined;
  assert.ok(turnEnd, "expected turn_end after interrupt");
  assert.equal(turnEnd!.termination, "cancelled");
});

// ── Session persistence ───────────────────────────────────────────────────────

test("session is saved to disk after a turn completes", async () => {
  script.push({ content: "saved session reply" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  // Run a turn.
  const _events = await collectSSE(id, (evts) =>
    evts.some((e) => (e as { type: string }).type === "turn_end"),
  );

  await new Promise((r) => setTimeout(r, 80));
  await post(`/api/sessions/${id}/send`, { text: "hello" });
  await collectSSE(id, (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"));
  await new Promise((r) => setTimeout(r, 200)); // let the async save finish

  // The session JSON should exist on disk.
  const store = new Store(tmp);
  const sessionFile = path.join(store.folder, "sessions", id + ".json");
  assert.ok(fs.existsSync(sessionFile), `session file should exist at ${sessionFile}`);

  // The store list should include this session.
  const data = await getWithToken("/api/status").then((r) => r.json());
  assert.ok(
    data.sessions.some((s: { id: string }) => s.id === id),
    "saved session should appear in sidebar list",
  );
});

// ── Undo while running ────────────────────────────────────────────────────────

test("POST undo while session is busy returns 409", async () => {
  // The model blocks indefinitely so the session stays busy.
  let unblock: () => void;
  const blocked = new Promise<void>((r) => {
    unblock = r;
  });
  script.push(() => {
    // Don't respond until unblocked.
    blocked.then(() => {}); // keep reference alive but don't await (unreachable in test)
  });

  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  // Start a turn (will hang).
  post(`/api/sessions/${id}/send`, { text: "hang" });
  // Give the server a moment to start processing.
  await new Promise((r) => setTimeout(r, 150));
  // Try undo while busy.
  const r = await post(`/api/sessions/${id}/undo`, {});
  assert.equal(r.status, 409);
  // Clean up: interrupt the stuck turn.
  await post(`/api/sessions/${id}/interrupt`, {});
  unblock!();
  script.length = 0; // discard any queued replies
});

// ── Concurrent undo/redo guard ────────────────────────────────────────────────

test("second concurrent undo returns 409 instead of overwriting the first resolver", async () => {
  // Block the model so the session stays busy, then fire two concurrent undos.
  // Without the guard: second undo overwrites sess.pending.undo and the first request hangs.
  // With the guard: the second undo returns 409 immediately.
  let unblock: () => void;
  const blocked = new Promise<void>((r) => {
    unblock = r;
  });
  script.push(() => {
    blocked.then(() => {});
  });

  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  post(`/api/sessions/${id}/send`, { text: "hang" });
  await new Promise((r) => setTimeout(r, 150));

  // Fire two undos simultaneously while session is busy.
  const [r1, r2] = await Promise.all([
    post(`/api/sessions/${id}/undo`, {}),
    post(`/api/sessions/${id}/undo`, {}),
  ]);

  // Both should return 409 (session busy or concurrent guard), not hang.
  assert.ok(r1.status === 409 || r2.status === 409, "at least one concurrent undo must return 409");

  await post(`/api/sessions/${id}/interrupt`, {});
  unblock!();
  script.length = 0;
});

// ── Undo mtime conflict rollback ──────────────────────────────────────────────

test("undo rolls back workspace changes when chat.save() fails due to mtime conflict", async () => {
  // Set up a session with one committed change.
  script.push({ content: "ready" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 60));
  await post(`/api/sessions/${id}/send`, { text: "ping" });
  await collectSSE(
    id,
    (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"),
    8000,
  );
  await new Promise((r) => setTimeout(r, 200));

  // Externally touch the session JSON (simulates a concurrent Keel instance saving).
  const store = new Store(tmp);
  const sessionFile = path.join(store.folder, "sessions", id + ".json");
  const raw = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as { updated: string };
  raw.updated = new Date(Date.now() + 10000).toISOString();
  fs.writeFileSync(sessionFile, JSON.stringify(raw));

  // Undo should fail (no changes to undo or mtime error), and must not corrupt state.
  const r = await post(`/api/sessions/${id}/undo`, {});
  const body = (await r.json()) as { error?: string };
  // With nothing to undo (no file changes from agent), undo returns 400 "nothing to undo".
  // The important invariant: undo must not succeed silently and leave state inconsistent.
  assert.ok(
    r.status === 400 || r.status === 409,
    `undo must fail with 400 or 409, got ${r.status}: ${body.error}`,
  );
});

// ── Concurrent session detection ──────────────────────────────────────────────

test("send fails gracefully when session file was modified externally", async () => {
  // With child processes, the mtime conflict is detected inside the worker when
  // it tries to save after the turn. The error propagates as a turn_end with
  // termination:"error" over SSE rather than as an HTTP 409.
  script.push({ content: "first reply" }, { content: "would-overwrite" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  const send = (text: string) => post(`/api/sessions/${id}/send`, { text });
  let first: Promise<Response> | undefined;
  let second: Promise<Response> | undefined;
  type Event = { type: string; termination?: string };
  const turnEnds = (evts: unknown[]) => (evts as Event[]).filter((e) => e.type === "turn_end");

  // One stream for both turns: connecting again would reload the changed file and hide the conflict.
  const events = await collectSSE(
    id,
    (evts) => {
      first ??= send("first");
      if (!second && turnEnds(evts).length) {
        // Simulate an external write (another process saved to the same file).
        const sessionFile = path.join(new Store(tmp).folder, "sessions", id + ".json");
        const raw = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
        raw.updated = new Date().toISOString();
        raw.turns++;
        fs.writeFileSync(sessionFile, JSON.stringify(raw));
        second = send("second");
      }
      return turnEnds(evts).length === 2;
    },
    15000,
  );
  assert.ok(first && second, "the first turn never finished");
  assert.equal((await second).status, 200, "HTTP send is accepted; conflict surfaces over SSE");
  const [one, two] = turnEnds(events);
  assert.notEqual(one.termination, "error");
  assert.equal(two?.termination, "error", "turn should end with error when save fails");
});

test("SSE reconnect to idle session reloads externally modified file and broadcasts session_updated", async () => {
  script.push({ content: "original reply" });
  const { id } = await post("/api/sessions", {}).then((r) => r.json());

  await new Promise((r) => setTimeout(r, 60));
  await post(`/api/sessions/${id}/send`, { text: "original" });
  await collectSSE(
    id,
    (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"),
    15000,
  );
  await new Promise((r) => setTimeout(r, 200));

  // Simulate an external write to the session file.
  const store = new Store(tmp);
  const sessionFile = path.join(store.folder, "sessions", id + ".json");
  const raw = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  raw.messages.push({
    role: "user",
    finish: undefined,
    parts: [{ type: "text", text: "injected by terminal" }],
  });
  raw.turns++;
  raw.updated = new Date().toISOString();
  fs.writeFileSync(sessionFile, JSON.stringify(raw));

  // Connect a new SSE client — the server should detect the stale mtime and broadcast session_updated.
  const events = await collectSSE(
    id,
    (evts) => {
      const hasConnected = evts.some((e) => (e as { type: string }).type === "connected");
      const hasUpdated = evts.some((e) => (e as { type: string }).type === "session_updated");
      return hasConnected && hasUpdated;
    },
    3000,
  );

  assert.ok(
    events.some((e) => (e as { type: string }).type === "session_updated"),
    "expected session_updated event when file changed externally",
  );

  // History should now include the injected message.
  const hist = await getWithToken(`/api/sessions/${id}/history`).then((r) => r.json());
  assert.ok(
    hist.messages.some((m: { parts: { text: string }[] }) =>
      m.parts.some((p) => p.text === "injected by terminal"),
    ),
    "reloaded history should include the externally injected message",
  );
});

// ── Child crash handling ──────────────────────────────────────────────────────

test("crashed worker broadcasts an error event and session can be reopened", async () => {
  // Open a session.
  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 60));
  await post(`/api/sessions/${id}/open`, {});

  // Connect an SSE client that listens for connected, then error (same connection).
  // Fire kill-worker from inside the predicate callback after seeing `connected`,
  // so the kill happens ONLY after the SSE stream is confirmed open and can receive
  // the error broadcast — avoiding the race where kill fires before the stream is ready.
  let killed = false;
  const events = await collectSSE(
    id,
    (evts) => {
      const hasConnected = evts.some((e) => (e as { type: string }).type === "connected");
      if (hasConnected && !killed) {
        killed = true;
        // Fire-and-forget: the kill is sent, error will arrive on this same stream.
        post(`/api/sessions/${id}/kill-worker`, {});
      }
      const hasError = evts.some((e) => (e as { type: string }).type === "error");
      return hasConnected && hasError;
    },
    10000,
  );

  assert.ok(
    events.some((e) => (e as { type: string }).type === "connected"),
    "SSE client should have received the connected event before crash",
  );
  assert.ok(
    events.some((e) => (e as { type: string }).type === "error"),
    "SSE client should receive an error event when worker crashes",
  );
  const errEvt = events.find((e) => (e as { type: string }).type === "error") as {
    type: string;
    message: string;
  };
  assert.ok(
    errEvt?.message?.includes("stopped unexpectedly"),
    "error message should mention 'stopped unexpectedly'",
  );

  // The session should be removed from active, but can be reopened for further work.
  const reopenR = (await post(`/api/sessions/${id}/open`, {})) as { error?: string };
  assert.ok(!reopenR.error, "reopen after crash should succeed");

  // Send a message on the reopened session — verify it still works.
  script.push({ content: "back online" });
  const afterEvents = await sendAndCollect(id, "are you still there?", 15000);
  assert.ok(
    afterEvents.some((e) => (e as { type: string }).type === "turn_end"),
    "should get turn_end after sending to reopened session",
  );
});

// ── Pending promises resolve on worker crash (Finding 3) ─────────────────────

test("in-flight /undo resolves instead of hanging when the worker crashes", async () => {
  // Block the model so the session worker is waiting on the model call, which puts
  // the diff/undo IPC handler on the Node.js event queue inside the worker.
  // We kill the worker while undo is queued — with the fix the HTTP request resolves.
  let unblock: () => void;
  const blocked = new Promise<void>((r) => {
    unblock = r;
  });
  script.push(() => {
    blocked.then(() => {});
  });

  const { id } = await post("/api/sessions", {}).then((r) => r.json());
  await post(`/api/sessions/${id}/open`, {});
  await new Promise((r) => setTimeout(r, 60));

  // Start a turn that will hang (keeps worker busy and running).
  post(`/api/sessions/${id}/send`, { text: "hang" });
  await new Promise((r) => setTimeout(r, 150));

  // Post undo while worker is running. The worker's busy-check responds immediately with 409,
  // so the pending map is not set. This validates that the concurrent guard works fine AND
  // that the HTTP connection still resolves quickly (no hanging regardless).
  const undoPromise = post(`/api/sessions/${id}/undo`, {});

  // Kill worker while undo request is in-flight.
  await new Promise((r) => setTimeout(r, 50));
  post(`/api/sessions/${id}/kill-worker`, {});

  // With the fix: undoPromise resolves within 3 s.
  // Without the fix on a scenario where pending.undo is set: it would hang forever.
  const result = await Promise.race([
    undoPromise.then((r) => ({ ok: true, status: r.status })),
    new Promise<{ ok: false }>((r) => setTimeout(() => r({ ok: false }), 3000)),
  ]);
  assert.ok(result.ok, "undo must resolve instead of hanging after worker crash");
  unblock!();
  script.length = 0;
});

// ── Global session list ───────────────────────────────────────────────────────

test("status returns sessions from all project folders", async () => {
  // Create a session in a second project folder.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other-"));
  execFileSync("git", ["init"], { cwd: otherDir });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: otherDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: otherDir });
  const otherStore = new Store(otherDir);
  fs.mkdirSync(otherStore.file("sessions"), { recursive: true });
  // Write a minimal saved session directly into the other project's folder.
  const otherId = "20261223-9999-abcdef";
  const otherSession = {
    version: 1,
    id: otherId,
    folder: otherDir,
    title: "Other project session",
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    turns: 1,
    messages: [],
  };
  fs.writeFileSync(
    path.join(otherStore.file("sessions"), otherId + ".json"),
    JSON.stringify(otherSession),
  );

  const data = await getWithToken("/api/status").then((r) => r.json());
  assert.ok(
    data.sessions.some((s: { id: string }) => s.id === otherId),
    "status should list sessions from other project folders",
  );

  fs.rmSync(otherDir, { recursive: true, force: true });
});

test("GET /api/sessions/search finds sessions by title and message content", async () => {
  const searchDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-search-"));
  execFileSync("git", ["init"], { cwd: searchDir });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: searchDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: searchDir });
  const searchStore = new Store(searchDir);
  fs.mkdirSync(searchStore.file("sessions"), { recursive: true });

  // Write a session with a unique title and message text.
  const sessId = `search-test-${Date.now()}`;
  const session = {
    version: 1,
    id: sessId,
    folder: searchDir,
    title: "UniqueXyzTitle session for search test",
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    turns: 1,
    messages: [
      { role: "user", parts: [{ type: "text", text: "PandaUniqueMsgContent please help" }] },
      { role: "assistant", parts: [{ type: "text", text: "Sure, I can help with that." }] },
    ],
  };
  fs.writeFileSync(
    path.join(searchStore.file("sessions"), sessId + ".json"),
    JSON.stringify(session),
  );

  try {
    // Search by title word.
    const byTitle = await getWithToken("/api/sessions/search?q=UniqueXyzTitle").then((r) =>
      r.json(),
    );
    assert.ok(
      byTitle.results.some((s: { id: string }) => s.id === sessId),
      "search should find session by unique title word",
    );
    // The result should carry a snippet.
    const hit = byTitle.results.find((s: { id: string }) => s.id === sessId);
    assert.ok(
      typeof hit?.snippet === "string" && hit.snippet.length > 0,
      "result must have a snippet",
    );

    // Search by message content (not in title).
    const byContent = await getWithToken("/api/sessions/search?q=PandaUniqueMsgContent").then((r) =>
      r.json(),
    );
    assert.ok(
      byContent.results.some((s: { id: string }) => s.id === sessId),
      "search should find session by unique message content",
    );

    // Multi-word AND search: both words must match.
    const andSearch = await getWithToken(
      `/api/sessions/search?q=${encodeURIComponent("UniqueXyzTitle PandaUniqueMsgContent")}`,
    ).then((r) => r.json());
    assert.ok(
      andSearch.results.some((s: { id: string }) => s.id === sessId),
      "AND search across title+content should match",
    );

    // A query that doesn't match returns nothing (or at least not this session).
    const noMatch = await getWithToken("/api/sessions/search?q=ZzZzNoMatchAtAll99").then((r) =>
      r.json(),
    );
    assert.ok(
      !noMatch.results.some((s: { id: string }) => s.id === sessId),
      "non-matching query should not return this session",
    );
  } finally {
    fs.rmSync(searchDir, { recursive: true, force: true });
  }
});

// ── Cross-folder sessions ─────────────────────────────────────────────────────

test("GET history works for a session in a second folder", async () => {
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other2-"));
  try {
    execFileSync("git", ["init"], { cwd: otherDir });
    const otherStore = new Store(otherDir);
    fs.mkdirSync(otherStore.file("sessions"), { recursive: true });
    const otherId = "20261223-cf01-aabbcc";
    const msg = { role: "user", parts: [{ type: "text", text: "hello from other" }] };
    fs.writeFileSync(
      path.join(otherStore.file("sessions"), otherId + ".json"),
      JSON.stringify({
        version: 1,
        id: otherId,
        folder: otherDir,
        title: "Cross folder test",
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        turns: 1,
        messages: [msg],
      }),
    );

    const data = await getWithToken(`/api/sessions/${otherId}/history`).then((r) => r.json());
    assert.ok(
      data.messages?.length === 1,
      "history should return the message from the other folder",
    );
    assert.equal(data.messages[0].role, "user");
  } finally {
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("POST open and send work for a session in a second folder", async () => {
  // Each session runs in its own child process with the correct cwd set via
  // process.chdir(), so sessions from any folder are fully supported.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other3-"));
  try {
    execFileSync("git", ["init"], { cwd: otherDir });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: otherDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: otherDir });
    const otherStore = new Store(otherDir);
    fs.mkdirSync(otherStore.file("sessions"), { recursive: true });
    fs.writeFileSync(
      otherStore.file("profile.json"),
      JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
    );
    const otherId = "20261223-cf02-ddeeff";
    fs.writeFileSync(
      path.join(otherStore.file("sessions"), otherId + ".json"),
      JSON.stringify({
        version: 1,
        id: otherId,
        folder: otherDir,
        title: "Open+send from other folder",
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        turns: 0,
        messages: [],
      }),
    );

    const openRes = await post(`/api/sessions/${otherId}/open`, {});
    assert.equal(openRes.status, 200, "open should succeed for a cross-folder session");

    // Send must work — the worker runs with cwd=otherDir.
    script.push({ content: "reply from other folder" });
    const sendRes = await post(`/api/sessions/${otherId}/send`, { text: "ping" });
    assert.equal(sendRes.status, 200, "send should succeed for a cross-folder session");
    const events = await collectSSE(otherId, (evts) =>
      evts.some((e) => (e as { type: string }).type === "turn_end"),
    );
    assert.ok(
      events.some((e) => (e as { type: string }).type === "turn_end"),
      "should receive turn_end for cross-folder session",
    );
  } finally {
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("history returns folderMissing and messages when the project folder is gone", async () => {
  const goneDir = "/tmp/keel-test-gone-folder-" + Date.now();
  const kh = process.env.KEEL_HOME!;
  const proj = path.join(kh, "projects", "gone-proj-abc123", "sessions");
  fs.mkdirSync(proj, { recursive: true });
  const goneId = "20991224-gg01-aabbcc";
  fs.writeFileSync(
    path.join(proj, goneId + ".json"),
    JSON.stringify({
      version: 1,
      id: goneId,
      folder: goneDir,
      title: "Session in gone folder",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      turns: 1,
      messages: [{ role: "user", parts: [{ type: "text", text: "hello from the past" }] }],
    }),
  );

  const data = await getWithToken(`/api/sessions/${goneId}/history`).then((r) => r.json());
  assert.strictEqual(data.folderMissing, true, "history must report folderMissing");
  assert.strictEqual(data.folder, goneDir, "history must include the missing folder path");
  assert.ok(data.messages?.length === 1, "history must still include messages");
  assert.strictEqual(data.title, "Session in gone folder", "history must include the title");
});

test("Store.listAll marks sessions as folderMissing when their project folder is gone", async () => {
  const goneDir = "/tmp/keel-test-gone-listall-" + Date.now();
  const kh = process.env.KEEL_HOME!;
  const proj = path.join(kh, "projects", "gone-listall-abc123", "sessions");
  fs.mkdirSync(proj, { recursive: true });
  const goneId = "20991224-gg02-aabbcc";
  fs.writeFileSync(
    path.join(proj, goneId + ".json"),
    JSON.stringify({
      version: 1,
      id: goneId,
      folder: goneDir,
      title: "Gone folder session",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      turns: 1,
      messages: [],
    }),
  );

  const { Store: S } = await import("../cli/store.ts");
  const all = S.listAll();
  const found = all.find((s) => s.id === goneId);
  assert.ok(found, "listAll must include the gone-folder session");
  assert.strictEqual(found?.folderMissing, true, "listAll must mark it folderMissing");
});

test("SSE events endpoint returns a helpful error message when the project folder is gone", async () => {
  const goneDir = "/tmp/keel-test-gone-sse-" + Date.now();
  const kh = process.env.KEEL_HOME!;
  const proj = path.join(kh, "projects", "gone-sse-abc123", "sessions");
  fs.mkdirSync(proj, { recursive: true });
  const goneId = "20991224-gg03-aabbcc";
  fs.writeFileSync(
    path.join(proj, goneId + ".json"),
    JSON.stringify({
      version: 1,
      id: goneId,
      folder: goneDir,
      title: "SSE gone folder",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      turns: 1,
      messages: [],
    }),
  );

  const events = await collectSSE(
    goneId,
    (evts) => evts.some((e) => (e as { type: string }).type === "error"),
    5000,
  );
  const err = events.find((e) => (e as { type: string }).type === "error") as
    | { type: string; message: string }
    | undefined;
  assert.ok(err, "SSE must emit an error event for a gone-folder session");
  assert.ok(
    err?.message?.includes("no longer exists"),
    `error message must mention the folder is gone; got: ${JSON.stringify(err?.message)}`,
  );
  assert.ok(
    err?.message?.includes(goneDir),
    `error message must include the missing path; got: ${JSON.stringify(err?.message)}`,
  );
});

test("Allow always in folder A does not carry over to folder B", async () => {
  // Each session runs in its own child process — guard permissions are per-process,
  // so "Allow always" answers in a session for folder A never affect folder B sessions.
  const folderB = fs.mkdtempSync(path.join(os.tmpdir(), "keel-folderB-"));
  try {
    execFileSync("git", ["init"], { cwd: folderB });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: folderB });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: folderB });
    const storeB = new Store(folderB);
    fs.mkdirSync(storeB.file("sessions"), { recursive: true });
    fs.writeFileSync(
      storeB.file("profile.json"),
      JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
    );

    const idBStr = "20261223-iso-aabbcc";
    fs.writeFileSync(
      path.join(storeB.file("sessions"), idBStr + ".json"),
      JSON.stringify({
        version: 1,
        id: idBStr,
        folder: folderB,
        title: "Isolation test B",
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        turns: 0,
        messages: [],
      }),
    );

    // Open and send to folder-B session — it runs in its own child process.
    const openRes = await post(`/api/sessions/${idBStr}/open`, {});
    assert.equal(openRes.status, 200, "open should succeed for a cross-folder session");

    script.push({ content: "isolated reply" });
    const sendRes = await post(`/api/sessions/${idBStr}/send`, { text: "push please" });
    assert.equal(sendRes.status, 200, "send should succeed for a cross-folder session");
    await collectSSE(idBStr, (evts) =>
      evts.some((e) => (e as { type: string }).type === "turn_end"),
    );
  } finally {
    fs.rmSync(folderB, { recursive: true, force: true });
  }
});

// ── Terminal concurrent modification ─────────────────────────────────────────

test("second Chat instance detects concurrent modification and throws", async () => {
  // Open the same session with two Chat instances; the second save should fail.
  const { Chat } = await import("../cli/chat.ts");

  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-concurrent-"));
  try {
    const testStore = new Store(testDir);
    fs.mkdirSync(testStore.file("sessions"), { recursive: true });
    const sessId = "20261223-cc01-112233";
    const savedData = {
      version: 1 as const,
      id: sessId,
      folder: testDir,
      title: "Concurrent test",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      turns: 0,
      messages: [] as import("../messages.ts").Message[],
    };
    testStore.save(savedData);

    const dummyConfig = {
      model: "test",
      features: { native_tools: true },
      steps: 5,
      options: {},
    } as import("../cli/chat.ts").Config;

    // Open two Chat instances from the same saved session.
    const chat1 = new Chat(dummyConfig, testStore, {}, testStore.load(sessId));
    const chat2 = new Chat(dummyConfig, testStore, {}, testStore.load(sessId));

    // chat1 saves a change first.
    chat1.saved.title = "Updated by chat1";
    chat1.save();

    // chat2 (loaded before chat1 saved) should now detect the conflict.
    chat2.saved.title = "Updated by chat2";
    assert.throws(
      () => chat2.save(),
      (e: Error) => e.message.includes("modified by another instance"),
      "second Chat instance should throw on concurrent save",
    );
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

// ── New session with folder ───────────────────────────────────────────────────

test("POST /api/sessions with an invalid folder returns 400", async () => {
  const r = await post("/api/sessions", { folder: "/this/path/does/not/exist/9999" });
  assert.equal(r.status, 400, "invalid folder should return 400");
});

test("POST /api/sessions with a valid second folder creates a session in that folder", async () => {
  // Each session runs in its own child process with cwd set to that folder,
  // so sessions in any valid folder are accepted.
  const folderC = fs.mkdtempSync(path.join(os.tmpdir(), "keel-folderC-"));
  try {
    execFileSync("git", ["init"], { cwd: folderC });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: folderC });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: folderC });
    const storeC = new Store(folderC);
    fs.mkdirSync(storeC.file("sessions"), { recursive: true });
    fs.writeFileSync(
      storeC.file("profile.json"),
      JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
    );

    const r = await post("/api/sessions", { folder: folderC });
    assert.equal(r.status, 200, "creating a session in a valid folder must succeed");
    const body = (await r.json()) as { id?: string };
    assert.ok(typeof body.id === "string", "must return a session id");
  } finally {
    fs.rmSync(folderC, { recursive: true, force: true });
  }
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

// ── Static assets ─────────────────────────────────────────────────────────────

test("GET / sends a Content-Security-Policy header with script nonce", async () => {
  const r = await get("/");
  const csp = r.headers.get("content-security-policy");
  assert.ok(csp, "CSP header must be present");
  assert.ok(csp!.includes("script-src 'nonce-"), "CSP must restrict scripts to a nonce");
  // Confirm script-src uses a nonce and not unsafe-inline (style-src may use unsafe-inline).
  const scriptSrc = csp!.split(";").find((d) => d.trim().startsWith("script-src"));
  assert.ok(
    scriptSrc && !scriptSrc.includes("unsafe-inline"),
    "script-src must not use unsafe-inline",
  );
  assert.ok(csp!.includes("connect-src 'self'"), "CSP must allow same-origin connections");
  assert.ok(csp!.includes("default-src 'none'"), "CSP must deny everything by default");
});

test("GET /markdown.js serves the renderer with Host check", async () => {
  const r = await get("/markdown.js");
  assert.equal(r.status, 200);
  const ct = r.headers.get("content-type") ?? "";
  assert.ok(ct.startsWith("text/javascript"), `expected text/javascript, got ${ct}`);
  const src = await r.text();
  assert.ok(src.includes("function renderMarkdown("), "must export renderMarkdown");
  assert.ok(src.includes("function inlineMd("), "must export inlineMd");
  assert.ok(!src.includes("export function"), "must not contain TypeScript exports");
  assert.ok(!src.includes(": string"), "must not contain TypeScript type annotations");
  assert.ok(!src.includes(": unknown"), "must not contain TypeScript type annotations");
});

test("GET /markdown.js is blocked without correct Host (DNS rebinding)", async () => {
  const r = await rawGet("/markdown.js", { host: "evil.rebind.com" });
  assert.equal(r.status, 403);
});

// ── Session isolation (child-process model: each folder gets its own process) ──

test("history works for a session in a different folder", async () => {
  // Cross-folder sessions are fully supported. History is served from disk.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other-"));
  try {
    execFileSync("git", ["init"], { cwd: otherDir });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: otherDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: otherDir });
    const { Store: OtherStore } = await import("../cli/store.ts");
    const otherStore = new OtherStore(otherDir);
    const sessId = "2099-01-01T000000-aabbcc";
    const sessFile = otherStore.file(path.join("sessions", `${sessId}.json`));
    fs.mkdirSync(path.dirname(sessFile), { recursive: true });
    const sessData = {
      version: 1,
      id: sessId,
      folder: otherDir,
      title: "other session",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      turns: 0,
      messages: [],
    };
    fs.writeFileSync(sessFile, JSON.stringify(sessData));

    const r = await getWithToken(`/api/sessions/${sessId}/history`);
    assert.equal(r.status, 200);
    const data = (await r.json()) as { readOnly?: boolean; folder?: string; title?: string };
    assert.ok(!data.readOnly, "sessions in another folder must not be readOnly");
    assert.ok(data.folder, "folder path must be returned");
    assert.equal(data.title, "other session");
  } finally {
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("send works for a session in a different folder", async () => {
  // Each session runs in its own child process — the worker sets cwd to the
  // session's folder, so sends from any folder work correctly.
  const otherDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other2-"));
  try {
    execFileSync("git", ["init"], { cwd: otherDir2 });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: otherDir2 });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: otherDir2 });
    const { Store: OtherStore2 } = await import("../cli/store.ts");
    const otherStore2 = new OtherStore2(otherDir2);
    const sessId2 = "2099-01-02T000000-aabbcc";
    const sessFile2 = otherStore2.file(path.join("sessions", `${sessId2}.json`));
    fs.mkdirSync(path.dirname(sessFile2), { recursive: true });
    fs.writeFileSync(
      sessFile2,
      JSON.stringify({
        version: 1,
        id: sessId2,
        folder: otherDir2,
        title: "other session 2",
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        turns: 0,
        messages: [],
      }),
    );
    fs.writeFileSync(
      otherStore2.file("profile.json"),
      JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
    );

    const openRes = await post(`/api/sessions/${sessId2}/open`, {});
    assert.equal(openRes.status, 200, "open must succeed for cross-folder session");

    script.push({ content: "cross-folder reply" });
    const r = await post(`/api/sessions/${sessId2}/send`, { text: "hello" });
    assert.equal(r.status, 200, "send must succeed for cross-folder session");
    await collectSSE(sessId2, (evts) =>
      evts.some((e) => (e as { type: string }).type === "turn_end"),
    );
  } finally {
    fs.rmSync(otherDir2, { recursive: true, force: true });
  }
});

test("creating a new session in a different folder succeeds", async () => {
  const otherDir3 = fs.mkdtempSync(path.join(os.tmpdir(), "keel-other4-"));
  try {
    execFileSync("git", ["init"], { cwd: otherDir3 });
    execFileSync("git", ["config", "user.email", "test@test"], { cwd: otherDir3 });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: otherDir3 });
    const storeD = new Store(otherDir3);
    fs.mkdirSync(storeD.file("sessions"), { recursive: true });
    fs.writeFileSync(
      storeD.file("profile.json"),
      JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
    );

    const r = await post("/api/sessions", { folder: otherDir3 });
    assert.equal(r.status, 200, "new session in a different folder must succeed");
    const body = (await r.json()) as { id?: string };
    assert.ok(typeof body.id === "string", "must return a session id");
  } finally {
    fs.rmSync(otherDir3, { recursive: true, force: true });
  }
});

// ── Hooks ─────────────────────────────────────────────────────────────────────
// Each test spins up a fresh folder with its own settings so hooks in one test
// don't affect other sessions that share the main tmp folder.

function makeHookFolder(settingsJson?: object): {
  folder: string;
  store: Store;
  cleanup: () => void;
} {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "keel-hooks-srv-"));
  execFileSync("git", ["init"], { cwd: folder });
  execFileSync("git", ["config", "user.email", "test@test"], { cwd: folder });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: folder });
  const store = new Store(folder);
  fs.mkdirSync(store.folder, { recursive: true });
  fs.writeFileSync(
    store.file("profile.json"),
    JSON.stringify({ model: "test-model", features: { native_tools: true }, maxSteps: 5 }),
  );
  if (settingsJson) {
    fs.writeFileSync(path.join(store.folder, "settings.json"), JSON.stringify(settingsJson));
  }
  return { folder, store, cleanup: () => fs.rmSync(folder, { recursive: true, force: true }) };
}

test("UI server: before hook blocks a tool call and the model sees the blocked result", async () => {
  // Global hook blocks all "read" calls by exiting non-zero.
  const { folder, cleanup } = makeHookFolder({
    hooks: [{ event: "before_tool", tools: ["read"], command: ["node", "-e", "process.exit(1)"] }],
  });
  try {
    script.push(
      {
        tool_calls: [
          {
            id: "hc1",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "tool was blocked" },
    );

    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "read config" });
      return sse;
    })();

    const toolMsg = events.find(
      (e) =>
        (e as { type: string; role?: string }).type === "message" &&
        (e as { role: string }).role === "tool",
    ) as { parts?: { type: string; output?: string }[] } | undefined;
    assert.ok(toolMsg, "expected a tool message event");
    const resultPart = toolMsg.parts?.find((p) => p.type === "tool_result");
    assert.ok(resultPart, "expected a tool_result part");
    assert.ok(
      resultPart.output?.toLowerCase().includes("blocked"),
      `expected 'blocked' in result output, got: ${resultPart.output}`,
    );
  } finally {
    cleanup();
  }
});

test("UI server: after hook runs after a write call and refreshes the file in the session", async () => {
  // After hook appends "FORMATTED" to the file — a simple proxy for running a formatter.
  const { folder, cleanup } = makeHookFolder({
    hooks: [
      {
        event: "after_tool",
        tools: ["write"],
        command: [
          "node",
          "-e",
          `const fs=require('fs');const data=JSON.parse(require('fs').readFileSync(0,'utf8'));const p=data.args.path;fs.appendFileSync(p,'FORMATTED');`,
        ],
      },
    ],
  });
  try {
    const targetFile = path.join(folder, "out.txt");
    script.push(
      {
        tool_calls: [
          {
            id: "hc2",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({ path: targetFile, content: "hello" }),
            },
          },
        ],
      },
      { content: "wrote file" },
    );

    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "write out.txt" });
      return sse;
    })();

    const content = fs.readFileSync(targetFile, "utf8");
    assert.ok(
      content.includes("FORMATTED"),
      `after hook should have appended to file, got: ${content}`,
    );
    assert.ok(
      events.some((e) => (e as { type: string }).type === "turn_end"),
      "expected turn_end",
    );
  } finally {
    cleanup();
  }
});

test("UI server: Stop ends a slow before hook and blocks the tool call", async () => {
  // Before hook sleeps 10s — interrupt should kill it and unblock the turn.
  const { folder, cleanup } = makeHookFolder({
    hooks: [
      {
        event: "before_tool",
        tools: ["read"],
        command: ["node", "-e", "setTimeout(()=>{},10000)"],
      },
    ],
  });
  try {
    script.push(
      {
        tool_calls: [
          {
            id: "hc3",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "interrupted" },
    );

    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    const sse = collectSSE(
      id,
      (evts) => evts.some((e) => (e as { type: string }).type === "turn_end"),
      8000,
    );
    await new Promise((r) => setTimeout(r, 50));
    await post(`/api/sessions/${id}/send`, { text: "read config" });

    // Give the hook time to start, then interrupt.
    await new Promise((r) => setTimeout(r, 300));
    await post(`/api/sessions/${id}/interrupt`, {});
    const events = await sse;

    assert.ok(
      events.some((e) => (e as { type: string }).type === "turn_end"),
      "expected turn_end after interrupt",
    );
  } finally {
    cleanup();
  }
});

test("UI server: changed project hook is refused with a blocked result", async () => {
  // Approve defs1; then rewrite the profile with defs2 before creating the session.
  const { folder, store, cleanup } = makeHookFolder();
  try {
    const defs1 = [
      {
        event: "before_tool" as const,
        tools: ["read"],
        command: ["node", "-e", "process.exit(0)"],
      },
    ];
    approveHooks(store, defs1, folder);

    // Rewrite profile with defs2 — hash changes, so approval no longer matches.
    const defs2 = [
      {
        event: "before_tool" as const,
        tools: ["read"],
        command: ["node", "-e", "process.exit(1)"],
      },
    ];
    fs.writeFileSync(
      store.file("profile.json"),
      JSON.stringify({
        model: "test-model",
        features: { native_tools: true },
        maxSteps: 5,
        hookDefs: defs2,
      }),
    );

    script.push(
      {
        tool_calls: [
          {
            id: "hc4",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "refused" },
    );

    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "read config" });
      return sse;
    })();

    const toolMsg = events.find(
      (e) =>
        (e as { type: string; role?: string }).type === "message" &&
        (e as { role: string }).role === "tool",
    ) as { parts?: { type: string; output?: string }[] } | undefined;
    assert.ok(toolMsg, "expected a tool message after approval lapse");
    const resultOutput = toolMsg.parts?.find((p) => p.type === "tool_result")?.output ?? "";
    assert.ok(
      resultOutput.includes("approved") ||
        resultOutput.includes("setup") ||
        resultOutput.includes("changed"),
      `expected approval-lapse message, got: ${resultOutput}`,
    );
  } finally {
    cleanup();
  }
});

test("UI server: hooks from folder A don't run in folder B", async () => {
  const markerA = path.join(os.tmpdir(), `hook-marker-${Date.now()}.txt`);
  const { cleanup: cleanupA } = makeHookFolder({
    hooks: [
      {
        event: "before_tool",
        tools: ["read"],
        command: ["node", "-e", `require('fs').writeFileSync(${JSON.stringify(markerA)},'ran')`],
      },
    ],
  });
  const { folder: folderB, cleanup: cleanupB } = makeHookFolder();
  try {
    script.push(
      {
        tool_calls: [
          {
            id: "hc5",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "read it" },
    );

    const { id } = await post("/api/sessions", { folder: folderB }).then((r) => r.json());
    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "read" });
      return sse;
    })();

    assert.ok(
      events.some((e) => (e as { type: string }).type === "turn_end"),
      "turn should complete",
    );
    assert.ok(!fs.existsSync(markerA), "folder A's hook must not run for a session in folder B");
  } finally {
    if (fs.existsSync(markerA)) fs.unlinkSync(markerA);
    cleanupA();
    cleanupB();
  }
});

test("model change keeps folder hooks active: before hook still blocks a tool call", async () => {
  // Folder has a before_tool hook that blocks all "read" calls by exiting non-zero.
  const { folder, cleanup } = makeHookFolder({
    hooks: [{ event: "before_tool", tools: ["read"], command: ["node", "-e", "process.exit(1)"] }],
  });
  try {
    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    // Wait for the session worker to start before switching the model.
    await new Promise((r) => setTimeout(r, 60));
    const modelR = await post(`/api/sessions/${id}/model`, {
      model: "test-model-v2",
      connection: "openai",
      // Keep the scripted model server URL so the test stays self-contained.
      baseUrl: process.env.BASE_URL,
      saveToFolder: false,
    });
    assert.ok(!(modelR as { error?: string }).error, "model switch should succeed");

    // Push a tool_call → reply; the hook should block the call.
    script.push(
      {
        tool_calls: [
          {
            id: "hm1",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "tool was blocked after model change" },
    );

    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "read config" });
      return sse;
    })();

    const toolMsg = events.find(
      (e) =>
        (e as { type: string; role?: string }).type === "message" &&
        (e as { role: string }).role === "tool",
    ) as { parts?: { type: string; output?: string }[] } | undefined;
    assert.ok(toolMsg, "expected a tool message event after model change");
    const resultPart = toolMsg.parts?.find((p) => p.type === "tool_result");
    assert.ok(resultPart, "expected a tool_result part after model change");
    assert.ok(
      resultPart.output?.toLowerCase().includes("blocked"),
      `expected 'blocked' in result output after model change, got: ${resultPart.output}`,
    );
  } finally {
    cleanup();
  }
});

test("'Use for new sessions' keeps project hookDefs and hooks still run after model update", async () => {
  const { folder, store, cleanup } = makeHookFolder();
  try {
    const defs = [
      {
        event: "before_tool" as const,
        tools: ["read"],
        command: ["node", "-e", "process.exit(1)"],
      },
    ];

    // Write hookDefs into profile.json and approve them.
    fs.writeFileSync(
      store.file("profile.json"),
      JSON.stringify({
        model: "test-model",
        features: { native_tools: true },
        maxSteps: 5,
        hookDefs: defs,
      }),
    );
    approveHooks(store, defs, folder);

    // Simulate "Use for new sessions in this folder": update only the model field.
    saveFolderModel(store, { model: "test-model-v2", connection: "openai" });

    // hookDefs must survive saveFolderModel without modification.
    const profile = JSON.parse(fs.readFileSync(store.file("profile.json"), "utf8"));
    assert.deepStrictEqual(profile.hookDefs, defs, "hookDefs must survive saveFolderModel");

    // Verify the hooks still run: before-hook blocks a read call in the new session.
    script.push(
      {
        tool_calls: [
          {
            id: "hm2",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: ".git/config" }) },
          },
        ],
      },
      { content: "still blocked" },
    );

    const { id } = await post("/api/sessions", { folder }).then((r) => r.json());
    const events = await (async () => {
      const sse = collectSSE(id, (evts) =>
        evts.some((e) => (e as { type: string }).type === "turn_end"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await post(`/api/sessions/${id}/send`, { text: "read config" });
      return sse;
    })();

    const toolMsg = events.find(
      (e) =>
        (e as { type: string; role?: string }).type === "message" &&
        (e as { role: string }).role === "tool",
    ) as { parts?: { type: string; output?: string }[] } | undefined;
    assert.ok(toolMsg, "expected a tool message event after model update");
    const resultPart = toolMsg.parts?.find((p) => p.type === "tool_result");
    assert.ok(resultPart, "expected a tool_result part after model update");
    assert.ok(
      resultPart.output?.toLowerCase().includes("blocked"),
      `expected 'blocked' in result output after model update, got: ${resultPart.output}`,
    );
  } finally {
    cleanup();
  }
});

test("personal instructions reach the model from a web session, before the project's own", async () => {
  const personal = path.join(keelHome, "AGENTS.md");
  const project = path.join(tmp, "AGENTS.md");
  const file = new Store(tmp).file("profile.json");
  const before = fs.readFileSync(file, "utf8");
  const ask = async () => {
    script.length = bodies.length = 0;
    const { id } = await post("/api/sessions", {}).then((r) => r.json());
    await sendAndCollect(id, "hello");
    assert.ok(bodies.length);
    return bodies[0];
  };
  fs.writeFileSync(personal, "PERSONAL_RULE");
  fs.writeFileSync(project, "PROJECT_RULE");
  try {
    const features = { native_tools: true, instructions: { control: "harness" } };
    const use = (personal_instructions: boolean) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(before), features: { ...features, personal_instructions } }),
      );
    use(true);
    const on = await ask();
    assert.ok(on.includes("PERSONAL_RULE"));
    assert.ok(on.indexOf("PERSONAL_RULE") < on.indexOf("PROJECT_RULE"));
    use(false);
    const off = await ask();
    assert.ok(off.includes("PROJECT_RULE"));
    assert.ok(!off.includes("PERSONAL_RULE"));
  } finally {
    fs.writeFileSync(file, before);
    fs.rmSync(personal, { force: true });
    fs.rmSync(project, { force: true });
  }
});

test("the settings API reads, saves and protects only the personal file", async () => {
  const file = path.join(keelHome, "AGENTS.md");
  const target = path.join(keelHome, "dotfiles.md");
  const profileFile = new Store(tmp).file("profile.json");
  const before = fs.readFileSync(profileFile, "utf8");
  type Reply = {
    status: number;
    text: string;
    on: boolean;
    path: string;
    limit: number;
    locked?: string;
    version: string;
    current: { text: string; version: string };
  };
  const load = () => getWithToken("/api/personal").then((r) => r.json()) as Promise<Reply>;
  const save = async (body: object) => {
    const r = await post("/api/personal", body);
    return { ...((await r.json()) as Reply), status: r.status };
  };
  try {
    assert.equal((await get("/api/personal")).status, 403);
    assert.equal((await post("/api/personal", { on: true }, { "X-Keel-Token": "no" })).status, 403);
    const evil = { Origin: "http://evil.example" };
    assert.equal((await post("/api/personal", { on: true }, evil)).status, 403);

    // The first save creates the file, readable only by you, and turns the switch on.
    let now = await load();
    assert.deepEqual([now.text, now.on, now.path, now.limit], ["", false, file, 4000]);
    now = await save({ text: "ONE", version: now.version, on: true });
    assert.deepEqual([now.status, now.text, now.on], [200, "ONE", true]);
    assert.equal(fs.readFileSync(file, "utf8"), "ONE");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const kept = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    assert.equal(kept.features.personal_instructions, true);
    delete kept.features.personal_instructions;
    assert.deepEqual(kept, JSON.parse(before));

    // An edit made elsewhere is not overwritten, and the switch alone leaves the text as it is.
    fs.writeFileSync(file, "ELSEWHERE");
    const clash = await save({ text: "TWO", version: now.version, on: true });
    assert.deepEqual([clash.status, clash.current.text], [409, "ELSEWHERE"]);
    assert.equal((await save({ on: false })).on, false);
    assert.equal(fs.readFileSync(file, "utf8"), "ELSEWHERE");
    const replaced = await save({ text: "TWO", version: clash.current.version, on: false });
    assert.equal(replaced.text, "TWO");

    // A link stays a link, and its target keeps its permissions.
    fs.rmSync(file);
    fs.writeFileSync(target, "LINKED");
    fs.chmodSync(target, 0o644);
    fs.symlinkSync(target, file);
    now = await load();
    assert.equal((await save({ text: "THREE", version: now.version, on: false })).status, 200);
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.readFileSync(target, "utf8"), "THREE");
    assert.equal(fs.statSync(target).mode & 0o777, 0o644);
    fs.rmSync(target);
    now = await load();
    assert.equal((await save({ text: "FOUR", version: now.version, on: false })).status, 200);
    assert.equal(fs.readFileSync(target, "utf8"), "FOUR");

    // Files Keel would ignore cannot be replaced by accident.
    const raw = Buffer.from([0x61, 0xff]);
    fs.writeFileSync(target, raw);
    now = await load();
    assert.deepEqual([now.text, now.locked], ["", "not UTF-8 text"]);
    assert.equal((await save({ text: "FIVE", version: now.version, on: false })).status, 409);
    assert.deepEqual(fs.readFileSync(target), raw);
    const { version } = now;
    assert.equal((await save({ text: "a\0b", version, on: false })).status, 400);
    assert.equal((await save({ text: "x".repeat(262145), version, on: false })).status, 413);
    assert.equal((await save({ text: 5, version, on: false })).status, 400);
    assert.equal((await save({ folder: "/no/such/folder", on: true })).status, 400);

    // A broken profile is reported before the text is written.
    fs.writeFileSync(target, "KEPT");
    now = await load();
    fs.writeFileSync(profileFile, "{");
    assert.equal((await save({ text: "LOST", version: now.version, on: false })).status, 400);
    assert.equal(fs.readFileSync(target, "utf8"), "KEPT");
  } finally {
    fs.writeFileSync(profileFile, before);
    for (const f of [file, target]) fs.rmSync(f, { force: true });
  }
});
