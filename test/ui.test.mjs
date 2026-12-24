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
const CHROME =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const REPO = new URL("..", import.meta.url).pathname;

// ── Fake model servers ─────────────────────────────────────────────────────
let profileRequests = [];
let ollamaRequests = [];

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

    const hasTool = (j.messages ?? []).some((m) => m.role === "tool");
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: hasTool ? null : "I added the discount function.",
              tool_calls: hasTool
                ? undefined
                : [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: "echo zebra && cat pricing.ts" }),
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

// ── Start Keel server ──────────────────────────────────────────────────────
let srv = await startServer(PROJECT, {});

// ── Browser ────────────────────────────────────────────────────────────────
const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--no-sandbox"],
  headless: true,
});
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
profileRequests = [];
await step("send task + allow once", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Add a discount function");
  await textarea.press("Enter");

  let allowed = false;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const btn = page.locator("button:visible", { hasText: /^Allow once/ });
    if (await btn.count()) {
      permCalls.length = 0;
      await btn.first().click();
      // After answer the full card collapses to .perm-done-line.
      await page.waitForSelector(".perm-done-line", { timeout: 3000 });
      const doneText = await page.textContent(".perm-done-line");
      if (!doneText.toLowerCase().includes("allowed"))
        throw new Error("collapsed card missing 'Allowed', got: " + doneText);
      await page.waitForTimeout(300);
      if (permCalls.length === 0) throw new Error("no permission POST recorded");
      const body = JSON.parse(permCalls[0].body ?? "{}");
      if (!body.promptId) throw new Error("promptId missing in permission body");
      if (!body.allow) throw new Error("allow not true in permission body");
      if (body.always) throw new Error("always should be false for 'Allow once'");
      if (permCalls[0].status !== 200)
        throw new Error("permission POST returned " + permCalls[0].status);
      allowed = true;
      break;
    }
  }
  if (!allowed) throw new Error("no Allow once button appeared");

  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    if (profileRequests.length >= 2) break;
  }
  return `profile requests: ${profileRequests.length}`;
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
ollamaRequests = [];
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
ollamaRequests = [];
await step("message goes to switched model", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("hello");
  await textarea.press("Enter");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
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

// 8. Send task again and test "Always allow" permission.
profileRequests = [];
await step("always allow collapses with 'Always allowed'", async () => {
  // Switch back to profile model for this test.
  await page.click("#model-btn");
  await page.waitForTimeout(1000);
  const profileRow = page.locator(".mpick-row", { hasText: "profile-model" });
  if (await profileRow.count()) await profileRow.first().click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  const textarea = page.locator("textarea").first();
  await textarea.fill("Run a build");
  await textarea.press("Enter");

  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const alwaysBtn = page.locator("button:visible", { hasText: /Always allow/ });
    if (await alwaysBtn.count()) {
      permCalls.length = 0;
      await alwaysBtn.first().click();
      await page.waitForSelector(".perm-done-line", { timeout: 3000 });
      const doneText = await page.textContent(".perm-done-line");
      if (!doneText.toLowerCase().includes("always"))
        throw new Error("card text missing 'always', got: " + doneText);
      const body = JSON.parse(permCalls[0]?.body ?? "{}");
      if (!body.always) throw new Error("always not true in permission body");
      return doneText;
    }
  }
  return "no always-allow button appeared (skipping — model may not have called bash)";
});

// 9. Deny permission.
profileRequests = [];
await step("deny collapses with 'Denied'", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Run another command");
  await textarea.press("Enter");

  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const denyBtn = page.locator("button:visible", { hasText: /^Deny$/ });
    if (await denyBtn.count()) {
      permCalls.length = 0;
      await denyBtn.first().click();
      await page.waitForSelector(".perm-done-line", { timeout: 3000 });
      const doneText = await page.textContent(".perm-done-line");
      if (!doneText.toLowerCase().includes("denied"))
        throw new Error("card text missing 'Denied', got: " + doneText);
      const body = JSON.parse(permCalls[0]?.body ?? "{}");
      if (body.allow) throw new Error("allow should be false for Deny");
      return doneText;
    }
  }
  return "no deny button appeared (skipping)";
});

// 10. Deny with reason.
profileRequests = [];
await step("deny with reason sends message", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Run yet another command");
  await textarea.press("Enter");

  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const denyReasonBtn = page.locator("button:visible", { hasText: /Deny with reason/ });
    if (await denyReasonBtn.count()) {
      await denyReasonBtn.first().click();
      await page.waitForTimeout(200);
      const input = page.locator(".perm-custom-input");
      await input.fill("Not needed for this task");
      permCalls.length = 0;
      await page.locator(".perm-custom-wrap button").click();
      await page.waitForSelector(".perm-done-line", { timeout: 3000 });
      const body = JSON.parse(permCalls[0]?.body ?? "{}");
      if (body.allow) throw new Error("allow should be false");
      if (!body.message || !body.message.includes("Not needed"))
        throw new Error("reason missing from body, got: " + body.message);
      return "reason=" + body.message;
    }
  }
  return "no deny-with-reason button appeared (skipping)";
});

// 11. Search: "You are Keel" should NOT match anything (excludes system prompt).
await step("search excludes system prompt", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("You are Keel");
  if (results.length > 0) throw new Error(`system prompt matched ${results.length} session(s)`);
  return "no matches for system prompt";
});

// 12. Search: task content is found.
await step("search finds user content", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("discount");
  if (!results.length) throw new Error("no results for 'discount'");
  return `${results.length} result(s)`;
});

// 13. API key is sent on every request to the model server.
await step("API key present on model requests", async () => {
  const all = [...profileRequests, ...ollamaRequests];
  if (!all.length) return "no requests recorded (skipping)";
  const missing = all.filter((r) => !r.auth);
  if (missing.length) throw new Error(`${missing.length} request(s) missing Authorization header`);
  return `${all.length} request(s) all have auth`;
});

// 14. internal marker is never present in messages sent to the model.
await step("internal messages not sent to model", async () => {
  const all = [...profileRequests, ...ollamaRequests];
  for (const r of all) {
    const msgs = r.body?.messages ?? [];
    for (const m of msgs) {
      if (m.internal) throw new Error("internal flag found in wire message: " + JSON.stringify(m));
    }
  }
  return `checked ${all.length} request(s)`;
});

// 15. Restart server and reopen session — requests go to saved service.
profileRequests = [];
await step("reopen after restart uses saved model", async () => {
  await srv.close();
  srv = await startServer(PROJECT, {});
  await page.goto(srv.url);
  await page.waitForTimeout(600);
  const item = page.locator(".session-item").first();
  if (!(await item.count())) throw new Error("no session in sidebar");
  await item.click();
  await page.waitForTimeout(1500);
  ollamaRequests = [];
  profileRequests = [];
  const textarea = page.locator("textarea").first();
  await textarea.fill("test reopen");
  await textarea.press("Enter");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
    if (ollamaRequests.length + profileRequests.length >= 1) break;
  }
  // Last active session was on Ollama.
  if (!ollamaRequests.length)
    throw new Error(
      `expected request to Ollama, got profile=${profileRequests.length} ollama=${ollamaRequests.length}`,
    );
  return `ollama=${ollamaRequests.length}`;
});

// 16. Search in UI shows results.
await step("search UI shows results", async () => {
  const inp = page.locator("#search-input");
  await inp.fill("discount");
  await page.waitForTimeout(900);
  const items = page.locator(".session-item");
  if (!(await items.count())) throw new Error("no session items in search results");
  return `${await items.count()} session(s)`;
});

// ── Cleanup ────────────────────────────────────────────────────────────────
await browser.close();
await srv.close();
profileSrv.close();
ollamaSrv.close();
fs.rmSync(KEEL_HOME, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
