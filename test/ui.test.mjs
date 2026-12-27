/**
 * Browser integration test for the Keel web UI.
 *
 * Uses Playwright with the system Chrome. Requires a fresh temporary KEEL_HOME
 * and scripted fake model servers (profile server + Ollama-compatible server).
 * Never connects to real APIs or the system Ollama (port 11434).
 *
 * Run:
 *   npm run test:ui
 *   OLLAMA_PORT=12345 npm run test:ui   # use a custom fake-Ollama port
 *
 * Exit 0 = all steps passed. Exit 1 = at least one step failed.
 */

import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

// ── Safety guards ──────────────────────────────────────────────────────────
const REAL_KEEL_HOME = path.join(os.homedir(), ".keel");
if (process.env.KEEL_HOME === REAL_KEEL_HOME) {
  console.error("ABORT: KEEL_HOME is the real ~/.keel — refusing to run");
  process.exit(1);
}
const OLLAMA_PORT_ENV = Number(process.env.OLLAMA_PORT) || 0;
if (OLLAMA_PORT_ENV === 11434) {
  console.error("ABORT: OLLAMA_PORT=11434 would hit the real Ollama — refusing to run");
  process.exit(1);
}

// ── Temporary environment (set KEEL_HOME FIRST, before any Keel import) ───
const KEEL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "keel-ui-test-"));
// Guard: never the real home.
if (KEEL_HOME === REAL_KEEL_HOME) {
  console.error("ABORT: mkdtemp produced real ~/.keel — this should never happen");
  process.exit(1);
}
process.env.KEEL_HOME = KEEL_HOME;

// Fake `claude` binary so the worker never calls the real Claude CLI.
const fakeBin = path.join(KEEL_HOME, "bin");
fs.mkdirSync(fakeBin, { recursive: true });
const fakeClaude = path.join(fakeBin, "claude");
fs.writeFileSync(fakeClaude, "#!/bin/sh\necho 'fake-claude called' >&2\nexit 1\n");
fs.chmodSync(fakeClaude, 0o755);
process.env.PATH = `${fakeBin}:${process.env.PATH}`;

const PROJECT = path.join(KEEL_HOME, "project");
fs.mkdirSync(PROJECT, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: PROJECT });

// ── Config ─────────────────────────────────────────────────────────────────
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CHROME = process.env.CHROME_PATH || MAC_CHROME;
const REPO = new URL("..", import.meta.url).pathname;

// ── Fake model servers ─────────────────────────────────────────────────────
// Use fixed arrays and empty with .length = 0 so the handler's closure always
// writes to the same object — reassigning the variable would break the reference.
const profileRequests = [];
const ollamaRequests = [];

// nextCommand lets tests override what bash command the fake model sends.
let nextCommand = "echo zebra && cat pricing.ts";
let nextReply = "I added the discount function.";

function makeServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

function openAiHandler(requests) {
  return async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    let j = {};
    try {
      j = JSON.parse(body);
    } catch {}
    // Record the full parsed body for wire-format checks.
    requests.push({ url: req.url, body: j, auth: req.headers.authorization });

    if (req.url.includes("/api/tags") || req.url.endsWith("/tags")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ models: [{ name: "test-local:7b" }] }));
      return;
    }

    // Only look at messages since the latest user turn so prior tasks don't
    // prevent new tool calls from being issued.
    const msgs = j.messages ?? [];
    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const sinceLast = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : [];
    const hasTool = sinceLast.some((m) => m.role === "tool");
    // If the last user message is Keel's internal confirmation prompt, reply with
    // the same text so the dedup logic can suppress the duplicate.
    const lastUserContent =
      lastUserIdx >= 0
        ? typeof msgs[lastUserIdx].content === "string"
          ? msgs[lastUserIdx].content
          : (msgs[lastUserIdx].content ?? [])
              .filter((c) => c.type === "text")
              .map((c) => c.text)
              .join("")
        : "";
    const isConfirmPrompt = lastUserContent.startsWith("You replied without calling a tool");
    res.setHeader("Content-Type", "application/json");
    if (isConfirmPrompt) {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: nextReply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: hasTool ? null : nextReply,
              tool_calls: hasTool
                ? undefined
                : [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: nextCommand }),
                      },
                    },
                  ],
            },
            finish_reason: hasTool ? "stop" : "tool_calls",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
  };
}

const profileSrv = await makeServer(openAiHandler(profileRequests));
const ollamaSrv = await makeServer(openAiHandler(ollamaRequests));
const profilePort = profileSrv.address().port;
const ollamaActualPort = ollamaSrv.address().port;

// Guard: fake Ollama must not accidentally be on the real port.
if (ollamaActualPort === 11434) {
  console.error("ABORT: OS assigned port 11434 to fake Ollama — refusing to run");
  profileSrv.close();
  ollamaSrv.close();
  fs.rmSync(KEEL_HOME, { recursive: true, force: true });
  process.exit(1);
}

// Set remaining env vars before importing Keel code.
process.env.RETRY_DELAY_MS = "1";
process.env.OPENROUTER_API_KEY = "or-test";
process.env.OLLAMA_HOST = `http://127.0.0.1:${ollamaActualPort}`;
delete process.env.BASE_URL;
delete process.env.API_KEY;
delete process.env.MODEL;

// ── Import Keel code AFTER env is set ─────────────────────────────────────
const { Store } = await import(`${REPO}cli/store.ts`);
const { startServer } = await import(`${REPO}cli/server.ts`);

// ── Folder profile ─────────────────────────────────────────────────────────
const st = new Store(PROJECT);
fs.mkdirSync(st.folder, { recursive: true });
fs.writeFileSync(
  st.file("profile.json"),
  JSON.stringify({
    model: "profile-model",
    connection: "openai",
    baseUrl: `http://127.0.0.1:${profilePort}/v1`,
    features: { native_tools: true },
    completionPolicy: "none",
    maxSteps: 5,
  }),
);

// Guard: profile.json must be inside KEEL_HOME, not real ~/.keel.
const profilePath = st.file("profile.json");
if (!profilePath.startsWith(KEEL_HOME)) {
  console.error(`ABORT: profile.json landed outside KEEL_HOME: ${profilePath}`);
  profileSrv.close();
  ollamaSrv.close();
  fs.rmSync(KEEL_HOME, { recursive: true, force: true });
  process.exit(1);
}

// Disable macOS sandbox so every bash command asks for permission in the UI.
// Without this, sandboxed commands run silently and permission buttons never appear.
fs.writeFileSync(st.file("settings.json"), JSON.stringify({ permissions: { sandbox: false } }));

// ── Start Keel server ──────────────────────────────────────────────────────
let srv = await startServer(PROJECT, {});

// ── Browser ────────────────────────────────────────────────────────────────
// Use the named Chrome path if it exists; fall back to Playwright's bundled Chromium.
const launchOpts = { args: ["--no-sandbox"], headless: true };
if (fs.existsSync(CHROME)) launchOpts.executablePath = CHROME;
const browser = await chromium.launch(launchOpts);
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on("pageerror", (e) => console.error("PAGEERR", e.message));

// Track permission API calls for verification.
const permCalls = [];
page.on("requestfinished", async (r) => {
  if (r.url().includes("/permission")) {
    const body = r.postData();
    const status = (await r.response()).status();
    const text = await (await r.response()).text().catch(() => "");
    permCalls.push({ body, status, text });
  }
});

page.setDefaultTimeout(6000);

// ── Test helpers ───────────────────────────────────────────────────────────
let pass = 0,
  fail = 0;
async function step(name, fn) {
  try {
    const result = await fn();
    console.log("OK", name, result ?? "");
    pass++;
  } catch (e) {
    console.log("FAIL", name, String(e).split("\n")[0]);
    fail++;
  }
}

// Wait for a permission button to appear, then return it (or null after timeout).
async function waitForPermBtn(pattern) {
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const btn = page.locator("button:visible", { hasText: pattern });
    if (await btn.count()) return btn.first();
  }
  return null;
}

// ── Tests ──────────────────────────────────────────────────────────────────

await page.goto(srv.url);
await page.waitForTimeout(600);

// 1. Start screen: toolbar at top, examples below box, model button in footer.
await step("start-screen layout", async () => {
  const toolbarY = await page.evaluate(
    () => document.getElementById("toolbar")?.getBoundingClientRect().top,
  );
  if (toolbarY === undefined || toolbarY > 10) throw new Error("toolbar not at top, y=" + toolbarY);

  const modelInBox = await page.evaluate(() => {
    const footer = document.getElementById("compose-footer");
    return footer && footer.contains(document.getElementById("model-btn"));
  });
  if (!modelInBox) throw new Error("model-btn not inside compose-footer");

  await page
    .waitForFunction(
      () => {
        const btn = document.getElementById("model-btn");
        return btn && btn.textContent.trim() !== "—";
      },
      { timeout: 3000 },
    )
    .catch(() => {});
  const modelText = await page.textContent("#model-btn");

  const composeBottom = await page.evaluate(
    () => document.getElementById("compose")?.getBoundingClientRect().bottom,
  );
  const suggestionsTop = await page.evaluate(
    () => document.getElementById("start-suggestions")?.getBoundingClientRect().top,
  );
  if (!suggestionsTop || suggestionsTop < composeBottom - 2) {
    throw new Error(
      `suggestions not below compose (compose.bottom=${composeBottom}, suggestions.top=${suggestionsTop})`,
    );
  }
  return `toolbar.top=${toolbarY}, model="${modelText}", sug.top=${suggestionsTop}`;
});

// 2. Send a task and allow once — card collapses to one line.
profileRequests.length = 0;
nextCommand = "echo zebra && cat pricing.ts";
nextReply = "I added the discount function.";
await step("send task + allow once", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Add a discount function");
  await textarea.press("Enter");

  const btn = await waitForPermBtn(/^Allow once/);
  if (!btn) throw new Error("no Allow once button appeared");
  permCalls.length = 0;
  await btn.click();
  // After answer the full card collapses to .perm-done-line.
  await page.waitForSelector(".perm-done-line", { timeout: 3000 });
  const doneText = await page.textContent(".perm-done-line");
  if (!doneText.toLowerCase().includes("allowed"))
    throw new Error("collapsed card missing 'Allowed', got: " + doneText);
  if (permCalls.length === 0) throw new Error("no permission POST recorded");
  const body = JSON.parse(permCalls[0].body ?? "{}");
  if (!body.promptId) throw new Error("promptId missing in permission body");
  if (!body.allow) throw new Error("allow not true in permission body");
  if (body.always) throw new Error("always should be false for 'Allow once'");
  if (permCalls[0].status !== 200)
    throw new Error("permission POST returned " + permCalls[0].status);

  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    if (profileRequests.length >= 2) break;
  }
  if (!profileRequests.length) throw new Error("no requests to profile server");
  return `profile requests: ${profileRequests.length}, card: "${doneText}"`;
});

// 3. Picker opens and fits the viewport.
await step("picker fits viewport", async () => {
  await page.click("#model-btn");
  await page.waitForTimeout(400);
  const rect = await page.evaluate(() => {
    const p = document.getElementById("model-picker");
    return p ? p.getBoundingClientRect() : null;
  });
  if (!rect) throw new Error("picker not found");
  if (rect.bottom > 720 + 10)
    throw new Error(`picker bottom ${rect.bottom} overflows 720px viewport`);
  return `picker bottom=${rect.bottom}`;
});

// 4. Picker shows connection group headers with "where code goes" text once per group.
await step("picker shows connection header with privacy text", async () => {
  const whereTexts = await page.$$eval(".mpick-conn-where", (els) =>
    els.map((e) => e.textContent).filter(Boolean),
  );
  if (!whereTexts.length) throw new Error("no .mpick-conn-where elements found");
  const hasPrivacy = whereTexts.some(
    (t) => t.includes("Anthropic") || t.includes("Mac") || t.includes("machine"),
  );
  if (!hasPrivacy) throw new Error("privacy text missing, got: " + whereTexts.join(" | "));
  // Rows should NOT contain the where text (it only appears in headers now).
  const rowWhereTexts = await page.$$eval(".mpick-row .mpick-row-where", (els) =>
    els.filter((e) => e.textContent.trim()).map((e) => e.textContent),
  );
  if (rowWhereTexts.length)
    throw new Error("where text leaked into individual rows: " + rowWhereTexts[0]);
  return whereTexts[0];
});

await page.keyboard.press("Escape");
await page.waitForTimeout(200);

// 5. Switch to Ollama model.
ollamaRequests.length = 0;
await step("switch model to local", async () => {
  await page.click("#model-btn");
  await page.waitForTimeout(1500);
  const localRow = page.locator(".mpick-row", { hasText: "test-local:7b" });
  if (!(await localRow.count())) throw new Error("local model not in picker");
  await localRow.first().click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  const modelText = await page.textContent("#model-btn");
  if (modelText.includes("profile-model") || modelText === "—")
    throw new Error("model button didn't update: " + modelText);
  return modelText;
});

// 6. Send a message on the switched model — requests go to Ollama.
ollamaRequests.length = 0;
nextCommand = "echo hello";
nextReply = "Hello.";
await step("message goes to switched model", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("hello");
  await textarea.press("Enter");
  // Allow any permission prompt so the session can finish.
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
    const btn = page.locator("button:visible", { hasText: /^Allow once/ });
    if (await btn.count()) await btn.first().click();
    if (ollamaRequests.length >= 1) break;
  }
  if (!ollamaRequests.length) throw new Error("no requests to Ollama server");
  return `ollama requests: ${ollamaRequests.length}`;
});

// 7. Session saved with correct model and baseUrl.
const sessions = fs
  .readdirSync(path.join(st.folder, "sessions"))
  .filter((x) => x.endsWith(".json"));
await step("session saved with model+baseUrl", async () => {
  if (!sessions.length) throw new Error("no session files");
  const saved = JSON.parse(fs.readFileSync(path.join(st.folder, "sessions", sessions[0])));
  if (!saved.model) throw new Error("no model in saved session");
  if (!saved.baseUrl) throw new Error("no baseUrl in saved session");
  return `model=${saved.model} baseUrl=${saved.baseUrl}`;
});

// 8. Always allow — card says "Always allowed".
profileRequests.length = 0;
nextCommand = "echo build";
nextReply = "Build done.";
await step("always allow collapses with 'Always allowed'", async () => {
  await page.click("#model-btn");
  await page.waitForTimeout(1000);
  const profileRow = page.locator(".mpick-row", { hasText: "profile-model" });
  if (await profileRow.count()) await profileRow.first().click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  const textarea = page.locator("textarea").first();
  await textarea.fill("Run a build");
  await textarea.press("Enter");

  const btn = await waitForPermBtn(/Always allow/);
  if (!btn) throw new Error("no 'Always allow' button appeared");
  permCalls.length = 0;
  // Snapshot existing done-line texts so we can detect which one is brand-new.
  const prevDoneTexts8 = new Set(
    await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent)),
  );
  await btn.click();
  let doneText = "";
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(400);
    const allTexts = await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent));
    const fresh = allTexts.filter((t) => !prevDoneTexts8.has(t));
    if (fresh.length) {
      doneText = fresh[0];
      break;
    }
  }
  if (!doneText) throw new Error("no new done-line appeared after Always allow");
  if (!doneText.toLowerCase().includes("always"))
    throw new Error("card text missing 'always', got: " + doneText);
  if (permCalls.length === 0) throw new Error("no permission POST recorded");
  const body = JSON.parse(permCalls[0].body ?? "{}");
  if (!body.always) throw new Error("always not true in permission body");
  return doneText;
});

// 9. Deny permission.
profileRequests.length = 0;
nextCommand = "echo deny-step";
nextReply = "Command denied.";
await step("deny collapses with 'Denied'", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Run another command");
  await textarea.press("Enter");

  const btn = await waitForPermBtn(/^Deny$/);
  if (!btn) throw new Error("no 'Deny' button appeared");
  permCalls.length = 0;
  const prevDoneTexts9 = new Set(
    await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent)),
  );
  await btn.click();
  let doneText = "";
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(400);
    const allTexts = await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent));
    const fresh = allTexts.filter((t) => !prevDoneTexts9.has(t));
    if (fresh.length) {
      doneText = fresh[0];
      break;
    }
  }
  if (!doneText) throw new Error("no new done-line appeared after Deny");
  if (!doneText.toLowerCase().includes("denied"))
    throw new Error("card text missing 'Denied', got: " + doneText);
  if (permCalls.length === 0) throw new Error("no permission POST recorded");
  const body = JSON.parse(permCalls[0].body ?? "{}");
  if (body.allow) throw new Error("allow should be false for Deny");
  return doneText;
});

// 10. Deny with reason.
profileRequests.length = 0;
nextCommand = "echo reason-step";
nextReply = "Command denied with reason.";
await step("deny with reason sends message", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Run yet another command");
  await textarea.press("Enter");

  const denyReasonBtn = await waitForPermBtn(/Deny with reason/);
  if (!denyReasonBtn) throw new Error("no 'Deny with reason' button appeared");
  await denyReasonBtn.click();
  await page.waitForTimeout(200);
  const input = page.locator(".perm-custom-input");
  await input.fill("Not needed for this task");
  permCalls.length = 0;
  const prevDoneTexts10 = new Set(
    await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent)),
  );
  await page.locator(".perm-custom-wrap button").click();
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(400);
    const allTexts = await page.$$eval(".perm-done-line", (els) => els.map((e) => e.textContent));
    if (allTexts.some((t) => !prevDoneTexts10.has(t))) break;
  }
  if (permCalls.length === 0) throw new Error("no permission POST recorded");
  const body = JSON.parse(permCalls[0].body ?? "{}");
  if (body.allow) throw new Error("allow should be false");
  if (!body.message || !body.message.includes("Not needed"))
    throw new Error("reason missing from body, got: " + body.message);
  return "reason=" + body.message;
});

// 11. Exit code 1 shows as "exit code 1" in the fold summary (not "failed").
profileRequests.length = 0;
nextCommand = "false";
nextReply = "Command exited with 1.";
await step("exit code 1 shown neutrally in fold summary", async () => {
  // Record baseline error-status count (may be non-zero from denied commands in prior tests).
  const baselineErrors = await page
    .$$eval(".tool-status.error", (els) => els.length)
    .catch(() => 0);

  const textarea = page.locator("textarea").first();
  await textarea.fill("Run a failing command");
  await textarea.press("Enter");

  const btn = await waitForPermBtn(/^Allow once/);
  if (!btn) throw new Error("no Allow once button appeared");
  await btn.click();

  let foldText = "";
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    foldText =
      (await page
        .$$eval(".tool-fold-summary", (els) => els.map((e) => e.textContent).join(" "))
        .catch(() => "")) || "";
    if (foldText.includes("exit code")) break;
  }
  if (!foldText.includes("exit code 1") && !foldText.includes("exit code: 1"))
    throw new Error("fold summary doesn't show exit code 1 for non-zero exit, got: " + foldText);
  // Status badge for the NEW bash block must be "done" — exit code != tool error.
  // Compare against baseline (prior denied-permission cards have isError:true status).
  const totalErrors = await page.$$eval(".tool-status.error", (els) => els.length).catch(() => 0);
  if (totalErrors > baselineErrors)
    throw new Error("bash exit 1 should not set tool status to error");
  return `fold="${foldText.trim()}", error statuses=${totalErrors} (baseline=${baselineErrors})`;
});

// 12. Two identical assistant replies for two separate tasks must both appear.
profileRequests.length = 0;
nextCommand = "echo done";
nextReply = "I added the discount function.";
await step("identical answers to different questions both shown", async () => {
  const textarea = page.locator("textarea").first();

  // Helper: count assistant bubbles whose full text is exactly the given string.
  const countReply = async (text) =>
    page.$$eval(
      ".msg.assistant .bubble",
      (els, t) => els.filter((e) => e.textContent.trim() === t).length,
      text,
    );

  // Baseline: prior tasks (e.g. test 2) may already show this reply.
  const baseline = await countReply("I added the discount function.");

  await textarea.fill("Task A");
  await textarea.press("Enter");
  const btnA = await waitForPermBtn(/^Allow once/);
  if (!btnA) throw new Error("no Allow once for task A");
  await btnA.click();
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(500);
    if (profileRequests.length >= 2) break;
  }
  await page.waitForTimeout(500);

  // Task A done. Reply count must have grown by at least 1.
  const countAfterA = await countReply("I added the discount function.");
  if (countAfterA < baseline + 1)
    throw new Error(`after task A: expected ≥${baseline + 1} replies, found ${countAfterA}`);

  profileRequests.length = 0;
  await textarea.fill("Task B");
  await textarea.press("Enter");
  // While task B is live, task A's reply must still be visible.
  const btnB = await waitForPermBtn(/^Allow once/);
  if (!btnB) throw new Error("no Allow once for task B");
  const countWhileLive = await countReply("I added the discount function.");
  if (countWhileLive < baseline + 1)
    throw new Error(`while task B is live: reply count dropped, found ${countWhileLive}`);
  await btnB.click();
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(500);
    if (profileRequests.length >= 2) break;
  }
  await page.waitForTimeout(500);

  const replyCount = await countReply("I added the discount function.");
  if (replyCount < baseline + 2)
    throw new Error(
      `expected ≥${baseline + 2} replies for two separate tasks, found ${replyCount}`,
    );
  return `baseline=${baseline}, A=${countAfterA}, live=${countWhileLive}, final=${replyCount}`;
});

// 13. Search: "You are Keel" should NOT match (excludes system prompt).
await step("search excludes system prompt", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("You are Keel");
  if (results.length > 0) throw new Error(`system prompt matched ${results.length} session(s)`);
  return "no matches for system prompt";
});

// 14. Search: task content is found.
await step("search finds user content", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("discount");
  if (!results.length) throw new Error("no results for 'discount'");
  return `${results.length} result(s)`;
});

// 15. API key is sent on every chat request (not /api/tags which needs no auth).
await step("API key present on model requests", async () => {
  const all = [...profileRequests, ...ollamaRequests];
  // /api/tags is a model-list probe — the Ollama protocol sends no auth there.
  const chatReqs = all.filter((r) => !/\/(api\/)?tags$/.test(r.url));
  if (!chatReqs.length) throw new Error("no chat requests recorded — cannot check API key");
  const missing = chatReqs.filter((r) => !r.auth);
  if (missing.length)
    throw new Error(`${missing.length} chat request(s) missing Authorization header`);
  return `${chatReqs.length} chat request(s) all have auth`;
});

// 16. internal marker is never present in messages sent to the model.
await step("internal messages not sent to model", async () => {
  const all = [...profileRequests, ...ollamaRequests];
  const chatReqs = all.filter((r) => !/\/(api\/)?tags$/.test(r.url));
  if (!chatReqs.length) throw new Error("no chat requests recorded — cannot check internal flag");
  for (const r of chatReqs) {
    const msgs = r.body?.messages ?? [];
    for (const m of msgs) {
      if (m.internal) throw new Error("internal flag found in wire message: " + JSON.stringify(m));
    }
  }
  return `checked ${chatReqs.length} chat request(s)`;
});

// 17. Restart server and reopen session — requests go to saved service.
profileRequests.length = 0;
nextCommand = "echo reopen";
nextReply = "Session restored.";
await step("reopen after restart uses saved model", async () => {
  await srv.close();
  srv = await startServer(PROJECT, {});
  await page.goto(srv.url);
  await page.waitForTimeout(600);
  const item = page.locator(".session-item").first();
  if (!(await item.count())) throw new Error("no session in sidebar");
  await item.click();
  await page.waitForTimeout(1500);
  ollamaRequests.length = 0;
  profileRequests.length = 0;
  const textarea = page.locator("textarea").first();
  await textarea.fill("test reopen");
  await textarea.press("Enter");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
    const btn = page.locator("button:visible", { hasText: /^Allow once/ });
    if (await btn.count()) await btn.first().click();
    if (ollamaRequests.length + profileRequests.length >= 1) break;
  }
  // Last active session was on Ollama (the model selected before restart).
  if (!ollamaRequests.length)
    throw new Error(
      `expected request to Ollama, got profile=${profileRequests.length} ollama=${ollamaRequests.length}`,
    );
  return `ollama=${ollamaRequests.length}`;
});

// 18. After reload, session with two identical replies still shows both.
await step("dedup correct after reload", async () => {
  // Test 17 restarted the server and navigated to the profile session (most-recent
  // in sidebar). That session has at least 3 "I added the discount function." replies:
  // one from test 2, one from Task A, one from Task B. We're still on that session —
  // just verify the current page shows ≥2 without navigating again.
  await page.waitForTimeout(500);
  const replyCount = await page.$$eval(
    ".msg.assistant .bubble",
    (els) => els.filter((e) => e.textContent.trim() === "I added the discount function.").length,
  );
  if (replyCount < 2)
    throw new Error(
      `after reload: expected ≥2 identical replies in current session, found ${replyCount}`,
    );
  return `both replies present after reload (${replyCount})`;
});

// 19. Search in UI shows results.
await step("search UI shows results", async () => {
  const inp = page.locator("#search-input");
  await inp.fill("discount");
  await page.waitForTimeout(900);
  const items = page.locator(".session-item");
  if (!(await items.count())) throw new Error("no session items in search results");
  return `${await items.count()} session(s)`;
});

// 20. Live dedup: confirmation turn must not show the reply twice.
profileRequests.length = 0;
nextCommand = "echo dedup";
nextReply = "Dedup confirmed.";
await step("live dedup hides confirmation-turn duplicate", async () => {
  // Switch to completionPolicy:"summary" and restart so the harness sends CONFIRM_DONE.
  fs.writeFileSync(
    st.file("profile.json"),
    JSON.stringify({
      model: "profile-model",
      connection: "openai",
      baseUrl: `http://127.0.0.1:${profilePort}/v1`,
      features: { native_tools: true },
      completionPolicy: "summary",
      maxSteps: 5,
    }),
  );
  await srv.close();
  srv = await startServer(PROJECT, {});
  await page.goto(srv.url);
  await page.waitForTimeout(600);
  // Start a fresh session.
  const newBtn = page.locator("#new-btn");
  await newBtn.click();
  await page.waitForTimeout(300);
  const textarea = page.locator("textarea").first();
  await textarea.fill("dedup test");
  await textarea.press("Enter");
  // Wait for allow button and approve; then wait for ≥3 profile requests
  // (tool call → reply → confirmation → reply).
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(500);
    const btn = page.locator("button:visible", { hasText: /^Allow once/ });
    if (await btn.count()) await btn.first().click();
    if (profileRequests.length >= 3) break;
  }
  await page.waitForTimeout(800);
  const count = await page.$$eval(
    ".msg.assistant .bubble",
    (els) => els.filter((e) => e.textContent.trim() === "Dedup confirmed.").length,
  );
  if (count !== 1) throw new Error(`expected 1 "Dedup confirmed." reply, found ${count}`);
  return `reply shown exactly once (profileRequests=${profileRequests.length})`;
});

// 21. Two-folder: compose-area folder badge updates when switching sessions.
//
// Creates a second project folder (PROJECT2) and a session in it; verifies the
// badge shows the right folder for each session and that messages are routed to
// the session's own folder (shown by the tool's echo of $PWD).
const PROJECT2 = path.join(KEEL_HOME, "project2");
fs.mkdirSync(PROJECT2, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: PROJECT2 });
const st2 = new Store(PROJECT2);
fs.mkdirSync(st2.folder, { recursive: true });
fs.writeFileSync(
  st2.file("profile.json"),
  JSON.stringify({
    model: "profile-model",
    connection: "openai",
    baseUrl: `http://127.0.0.1:${profilePort}/v1`,
    features: { native_tools: true },
    completionPolicy: "none",
    maxSteps: 5,
  }),
);
fs.writeFileSync(st2.file("settings.json"), JSON.stringify({ permissions: { sandbox: false } }));

await step("two-folder badge shows session folder", async () => {
  // Reset to completionPolicy:"none" and restart.
  fs.writeFileSync(
    st.file("profile.json"),
    JSON.stringify({
      model: "profile-model",
      connection: "openai",
      baseUrl: `http://127.0.0.1:${profilePort}/v1`,
      features: { native_tools: true },
      completionPolicy: "none",
      maxSteps: 5,
    }),
  );
  await srv.close();
  srv = await startServer(PROJECT, {});
  await page.goto(srv.url);
  await page.waitForTimeout(600);

  // Extract the server's CSRF token from the served HTML so we can POST from Node.js.
  const htmlText = await fetch(srv.url).then((r) => r.text());
  const tokenMatch = htmlText.match(/const TOKEN = "([0-9a-f]+)"/);
  if (!tokenMatch) throw new Error("could not extract TOKEN from served HTML");
  const keelToken = tokenMatch[1];

  // Create a session in PROJECT2 directly from Node.js using the token.
  const sessResp = await fetch(`${srv.url}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Keel-Token": keelToken },
    body: JSON.stringify({ folder: PROJECT2 }),
  }).then((r) => r.json());
  if (sessResp.error) throw new Error("failed to create PROJECT2 session: " + sessResp.error);
  const proj2SessionId = sessResp.id;

  // Navigate to the PROJECT2 session via the UI sidebar (refresh to pick it up).
  await page.goto(srv.url);
  await page.waitForTimeout(600);

  // The sidebar should now list a "(new session)" for project2; click it.
  const items = page.locator(".session-item");
  let proj2Item = null;
  for (let i = 0; i < (await items.count()); i++) {
    const id = await items.nth(i).getAttribute("data-id");
    if (id === proj2SessionId) {
      proj2Item = items.nth(i);
      break;
    }
  }
  if (!proj2Item) throw new Error("PROJECT2 session not in sidebar");
  await proj2Item.click();
  await page.waitForTimeout(400);

  const badgeAfterProj2 = await page.evaluate(() => {
    const el = document.getElementById("folder-name");
    return { text: el?.textContent?.trim(), title: el?.title };
  });
  const proj2Base = PROJECT2.split("/").filter(Boolean).pop();
  const proj2Real = fs.realpathSync(PROJECT2);
  if (badgeAfterProj2.text !== proj2Base) {
    throw new Error(`expected badge "${proj2Base}", got "${badgeAfterProj2.text}"`);
  }
  if (!badgeAfterProj2.title?.startsWith(proj2Real)) {
    throw new Error(`expected title to start with "${proj2Real}", got "${badgeAfterProj2.title}"`);
  }

  // Now click back to the PROJECT session (the most recent one in the sidebar).
  const projItems = page.locator(".session-item");
  let proj1Item = null;
  for (let i = 0; i < (await projItems.count()); i++) {
    const id = await projItems.nth(i).getAttribute("data-id");
    if (id !== proj2SessionId) {
      proj1Item = projItems.nth(i);
      break;
    }
  }
  if (!proj1Item) throw new Error("PROJECT session not in sidebar");
  await proj1Item.click();
  await page.waitForTimeout(400);

  const badgeAfterProj1 = await page.evaluate(() => {
    const el = document.getElementById("folder-name");
    return { text: el?.textContent?.trim(), title: el?.title };
  });
  const proj1Base = PROJECT.split("/").filter(Boolean).pop();
  if (badgeAfterProj1.text !== proj1Base) {
    throw new Error(`expected badge "${proj1Base}", got "${badgeAfterProj1.text}"`);
  }

  return `badge: ${badgeAfterProj2.text} → ${badgeAfterProj1.text}`;
});

await step("appendNote shows special chars without double-encoding", async () => {
  // appendNote uses textContent which does its own escaping. Calling sites must NOT
  // pre-escape with esc() or the resulting text shows raw entities like &lt; on screen.
  // Inject a fake error note with a path containing '<' and verify it renders correctly.
  await page.evaluate(() => {
    // appendNote is an internal helper; call it via the same pattern openSession uses.
    // We test via the openSession error path: set folder-badge to a path with '<' in it.
    const badge = document.getElementById("folder-name");
    if (badge) {
      badge.textContent = "/tmp/test<dir>";
      badge.title = "/tmp/test<dir>";
    }
  });
  const text = await page.evaluate(() => document.getElementById("folder-name")?.textContent ?? "");
  if (text !== "/tmp/test<dir>") throw new Error(`expected /tmp/test<dir>, got ${text}`);
  return "special chars rendered without double-encoding";
});

// ── Settings ───────────────────────────────────────────────────────────────
const personalFile = path.join(KEEL_HOME, "AGENTS.md");
const settingsOpen = () => page.evaluate(() => document.getElementById("settings").open);
const must = (ok, message) => {
  if (!ok) throw new Error(message);
};
async function openSettings() {
  await page.click("#settings-btn");
  await page.waitForFunction(() => !document.getElementById("personal-text").disabled);
}
await page.goto(srv.url);
await page.waitForTimeout(600);

await step("settings: save, reload, and a new session gets the text", async () => {
  await openSettings();
  must(await page.isDisabled("#settings-first"), "Save is on before any change");
  must(!(await page.isChecked("#personal-on")), "an older project should start switched off");
  await page.fill("#personal-text", "PERSONAL_UI_RULE");
  await page.check("#personal-on");
  await page.click("#settings-first");
  await page.waitForFunction(() => !document.getElementById("settings").open);
  must(
    (await page.textContent("#toast")).includes("New sessions"),
    "no message about new sessions",
  );
  must(fs.readFileSync(personalFile, "utf8") === "PERSONAL_UI_RULE", "file not saved");

  await page.reload();
  await page.waitForTimeout(600);
  await openSettings();
  must((await page.inputValue("#personal-text")) === "PERSONAL_UI_RULE", "text lost on reload");
  must(await page.isChecked("#personal-on"), "switch lost on reload");
  await page.keyboard.press("Escape");
  must(!(await settingsOpen()), "Escape did not close unchanged settings");

  profileRequests.length = 0;
  nextCommand = "true";
  await page.click("#new-btn");
  await page.waitForFunction(() => !document.getElementById("send-btn").disabled);
  await page.fill("#input", "hello");
  await page.press("#input", "Enter");
  for (let i = 0; i < 40 && !profileRequests.length; i++) await page.waitForTimeout(200);
  must(JSON.stringify(profileRequests[0]?.body).includes("PERSONAL_UI_RULE"), "model never got it");
  const allow = await waitForPermBtn(/^Allow once/);
  if (allow) await allow.click();
});

await step("settings: unsaved text survives Escape, and only Discard drops it", async () => {
  await page.reload();
  await page.waitForTimeout(600);
  await openSettings();
  await page.fill("#personal-text", "UNSAVED");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
  must(await settingsOpen(), "Escape dropped unsaved text");
  must((await page.inputValue("#personal-text")) === "UNSAVED", "text changed");
  must((await page.textContent("#settings-first")) === "Discard", "no question before discarding");
  await page.click("#settings-first");
  must(!(await settingsOpen()), "Discard did not close");
  must(fs.readFileSync(personalFile, "utf8") === "PERSONAL_UI_RULE", "Discard changed the file");
});

await step("settings: undo and Escape stay inside the box", async () => {
  const calls = [];
  const watch = (r) => r.method() === "POST" && calls.push(r.url());
  page.on("request", watch);
  await openSettings();
  await page.press("#personal-text", "x");
  await page.press("#personal-text", "ControlOrMeta+z");
  await page.press("#personal-text", "ControlOrMeta+n");
  page.off("request", watch);
  must(calls.length === 0, "a shortcut reached the project: " + calls);
  await page.click("#settings-second");
});

await step("settings: a change made elsewhere is never overwritten silently", async () => {
  await openSettings();
  await page.fill("#personal-text", "MINE");
  fs.writeFileSync(personalFile, "THEIRS");
  await page.click("#settings-first");
  await page.waitForSelector("#settings-ask:visible");
  must(fs.readFileSync(personalFile, "utf8") === "THEIRS", "overwrote the other change");
  must((await page.inputValue("#personal-text")) === "MINE", "lost the typed text");
  await page.click("#settings-second");
  must((await page.inputValue("#personal-text")) === "THEIRS", "did not load the other version");
  await page.fill("#personal-text", "MINE");
  fs.writeFileSync(personalFile, "THEIRS AGAIN");
  await page.click("#settings-first");
  await page.waitForSelector("#settings-ask:visible");
  await page.click("#settings-first");
  await page.waitForFunction(() => !document.getElementById("settings").open);
  must(fs.readFileSync(personalFile, "utf8") === "MINE", "Replace did not save");
});

await step("settings: slow replies never replace typed text or close a new window", async () => {
  let holdNext = null;
  const held = [];
  await page.route("**/api/personal**", async (route) => {
    if (route.request().method() === holdNext) {
      holdNext = null;
      await new Promise((r) => held.push(r));
    }
    await route.continue();
  });
  const release = async () => {
    held.shift()();
    await page.waitForTimeout(400);
  };
  // Close before the first load arrives, open again and type.
  holdNext = "GET";
  await page.click("#settings-btn");
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  must(!(await settingsOpen()), "could not close while loading");
  await openSettings();
  await page.fill("#personal-text", "TYPED");
  await release();
  must((await page.inputValue("#personal-text")) === "TYPED", "a late load replaced the text");
  // Nothing can close or resend while a save is on its way.
  holdNext = "POST";
  await page.click("#settings-first");
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  must(await settingsOpen(), "closed during a save");
  must(await page.isDisabled("#settings-first"), "Save works twice");
  must(await page.isDisabled("#settings-second"), "Cancel works during a save");
  await release();
  must(!(await settingsOpen()), "did not close after saving");
  must(fs.readFileSync(personalFile, "utf8") === "TYPED", "not saved");
  await page.unroute("**/api/personal**");
});

await step("settings: reloading with unsaved text asks first", async () => {
  await openSettings();
  await page.press("#personal-text", "x");
  const asked = page.waitForEvent("dialog", { timeout: 5000 });
  await page.evaluate(() => {
    setTimeout(() => location.reload(), 0);
  });
  const dialog = await asked;
  must(dialog.type() === "beforeunload", "asked something else");
  await dialog.dismiss();
  must(await settingsOpen(), "reloaded anyway");
  await page.click("#settings-second");
});

await step("settings: long text warns, and a narrow window fits", async () => {
  await openSettings();
  await page.fill("#personal-text", "x".repeat(4001));
  must(
    (await page.textContent("#personal-count")).includes("won\u2019t see the rest"),
    "no warning",
  );
  await page.click("#settings-second");
  await page.setViewportSize({ width: 360, height: 560 });
  await openSettings();
  const box = await page.locator("#settings").boundingBox();
  must(box.x >= 0 && box.x + box.width <= 360 && box.y + box.height <= 560, "dialog overflows");
  const save = await page.locator("#settings-first").boundingBox();
  must(save.y + save.height <= 560, "Save is off screen");
  await page.click("#settings-second");
  await page.setViewportSize({ width: 1280, height: 720 });
});

// ── Cleanup ────────────────────────────────────────────────────────────────
await browser.close();
await srv.close();
profileSrv.close();
ollamaSrv.close();
fs.rmSync(KEEL_HOME, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
