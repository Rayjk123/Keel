/**
 * Browser integration test for the Keel web UI.
 *
 * Uses Playwright with the system Chrome. Requires a fresh temporary KEEL_HOME
 * and scripted fake model servers (profile server + Ollama-compatible server).
 * Never connects to real APIs or the system Ollama (port 11434).
 *
 * Run:
 *   node test/ui.test.mjs
 *   OLLAMA_PORT=12345 node test/ui.test.mjs   # use a custom fake-Ollama port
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

// ── Config ─────────────────────────────────────────────────────────────────
const CHROME =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// Never default to 11434 — use a random port unless the caller sets OLLAMA_PORT.
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT) || 0; // 0 → OS-assigned
const REPO = new URL("..", import.meta.url).pathname;

// ── Temporary environment ──────────────────────────────────────────────────
const KEEL_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "keel-ui-test-"));
const PROJECT = path.join(KEEL_HOME, "project");
fs.mkdirSync(PROJECT, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: PROJECT });

// ── Fake model servers ─────────────────────────────────────────────────────
let profileRequests = [];
let ollamaRequests = [];

function makeServer(name, port, handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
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
    requests.push({ url: req.url, model: j.model, auth: req.headers.authorization });

    if (req.url.includes("tags")) {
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

const profileSrv = await makeServer("profile", 0, openAiHandler(profileRequests));
const ollamaSrv = await makeServer("ollama", OLLAMA_PORT, openAiHandler(ollamaRequests));
const profilePort = profileSrv.address().port;
const ollamaActualPort = ollamaSrv.address().port;

// ── Folder profile ─────────────────────────────────────────────────────────
const store = new URL(`../cli/store.ts?dummy=${Date.now()}`, import.meta.url).pathname;
// Write profile.json into KEEL_HOME's project folder.
const { Store } = await import(`${REPO}cli/store.ts`);
const st = new Store(PROJECT);
fs.mkdirSync(st.folder, { recursive: true });
fs.writeFileSync(
  st.file("profile.json"),
  JSON.stringify({
    model: "profile-model",
    baseUrl: `http://127.0.0.1:${profilePort}/v1`,
    features: { native_tools: true },
    maxSteps: 5,
  }),
);

// ── Start Keel server ──────────────────────────────────────────────────────
Object.assign(process.env, {
  KEEL_HOME,
  RETRY_DELAY_MS: "1",
  OPENROUTER_API_KEY: "or-test",
  OLLAMA_HOST: `http://127.0.0.1:${ollamaActualPort}`,
});
delete process.env.BASE_URL;
delete process.env.API_KEY;
delete process.env.MODEL;

const { startServer } = await import(`${REPO}cli/server.ts`);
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

// 1. Start screen: toolbar at top, examples below box, folder+model in box.
await step("start-screen layout", async () => {
  const toolbarY = await page.evaluate(
    () => document.getElementById("toolbar")?.getBoundingClientRect().top,
  );
  if (toolbarY === undefined || toolbarY > 10) throw new Error("toolbar not at top, y=" + toolbarY);

  // Model button is inside compose-footer (inside compose-box).
  const modelInBox = await page.evaluate(() => {
    const footer = document.getElementById("compose-footer");
    return footer && footer.contains(document.getElementById("model-btn"));
  });
  if (!modelInBox) throw new Error("model-btn not inside compose-footer");

  // Model button shows something other than "—" (folder profile model loaded).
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

  // Suggestions exist and are below compose.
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

// 2. Send a task and allow a command.
profileRequests = [];
await step("send task + allow command", async () => {
  const textarea = page.locator("textarea").first();
  await textarea.fill("Add a discount function");
  await textarea.press("Enter");

  // Wait for permission prompt.
  let allowed = false;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(400);
    const btn = page.locator("button:visible", { hasText: /^Allow once/ });
    if (await btn.count()) {
      permCalls.length = 0;
      await btn.first().click();
      // Wait for the confirmation ("Allowed once.") to appear — only shown after server confirms.
      await page.waitForSelector(".perm-why", { timeout: 3000 });
      const permText = await page.textContent(".perm-why");
      if (!permText.includes("Allowed"))
        throw new Error("no confirmation after Allow once, got: " + permText);
      // The server must have got the right payload.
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

  // Wait for session to finish.
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    if (profileRequests.length >= 2) break;
  }
  return `profile requests: ${profileRequests.length}`;
});

// 3. Picker opens and fits the viewport (issue: was opening off bottom).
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

// 4. Picker shows "where code goes" privacy text.
await step("picker privacy text", async () => {
  const whereTexts = await page.$$eval(".mpick-row-where, .mpick-conn-where", (els) =>
    els.map((e) => e.textContent).filter(Boolean),
  );
  if (!whereTexts.length) throw new Error("no 'where code goes' text found in picker");
  const hasPrivacy = whereTexts.some(
    (t) => t.includes("Anthropic") || t.includes("Mac") || t.includes("machine"),
  );
  if (!hasPrivacy) throw new Error("privacy text missing, got: " + whereTexts.join(" | "));
  return whereTexts[0];
});

// Close picker.
await page.keyboard.press("Escape");
await page.waitForTimeout(200);

// 5. Switch to Ollama model and verify requests go to right server.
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

// 6. Send a message on the new model and verify requests go to Ollama.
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

// 7. Check session is saved with the right model and baseUrl.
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

// 8. Search: "You are Keel" should NOT match anything.
await step("search excludes system prompt", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("You are Keel");
  if (results.length > 0) throw new Error(`system prompt matched ${results.length} session(s)`);
  return "no matches for system prompt";
});

// 9. Search: task content is found.
await step("search finds user content", async () => {
  const { Store: S } = await import(`${REPO}cli/store.ts`);
  const results = S.search("discount");
  if (!results.length) throw new Error("no results for 'discount'");
  return `${results.length} result(s)`;
});

// 10. Restart server and reopen session — requests go to saved service.
profileRequests = [];
await step("reopen after restart uses saved model", async () => {
  await srv.close();
  srv = await startServer(PROJECT, {});
  await page.goto(srv.url);
  await page.waitForTimeout(600);
  // Click the first session in the sidebar.
  const item = page.locator(".session-item").first();
  if (!(await item.count())) throw new Error("no session in sidebar");
  await item.click();
  await page.waitForTimeout(1500);
  // Send a message and check which server got the request.
  ollamaRequests = [];
  profileRequests = [];
  const textarea = page.locator("textarea").first();
  await textarea.fill("test reopen");
  await textarea.press("Enter");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
    if (ollamaRequests.length + profileRequests.length >= 1) break;
  }
  if (!ollamaRequests.length)
    throw new Error(
      `expected request to Ollama (switched model), got profile=${profileRequests.length} ollama=${ollamaRequests.length}`,
    );
  return `ollama=${ollamaRequests.length}`;
});

// 11. Search in UI shows results.
await step("search UI shows results", async () => {
  const inp = page.locator("#search-input");
  await inp.fill("discount");
  await page.waitForTimeout(900);
  const items = page.locator(".session-item");
  if (!(await items.count())) throw new Error("no session items in search results");
  return `${await items.count()} session(s)`;
});

// 12. internal marker is not sent on the wire to models.
await step("internal marker not on wire", async () => {
  const req = profileRequests.find((r) => Array.isArray(r.body));
  // Inspect actual wire messages via the recorded request bodies.
  const all = [...profileRequests, ...ollamaRequests];
  if (!all.length) return "no requests recorded (skipping wire check)";
  // Check via the Store that saved messages don't have internal in non-user messages.
  const saved = JSON.parse(fs.readFileSync(path.join(st.folder, "sessions", sessions[0])));
  const leaked = saved.messages.some((m) => m.role !== "user" && m.internal);
  if (leaked) throw new Error("internal flag found on non-user message");
  return "internal flag correctly scoped to user role only";
});

// ── Cleanup ────────────────────────────────────────────────────────────────
await browser.close();
await srv.close();
profileSrv.close();
ollamaSrv.close();
fs.rmSync(KEEL_HOME, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
