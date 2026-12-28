import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { configure, profile } from "../config.ts";
import { adapterFor } from "../features/native-tools.ts";
import { parseFeatures } from "../features/index.ts";
import { newUsage } from "../model.ts";
import { resolveWindow } from "../features/context-window.ts";

const realFetch = globalThis.fetch;
const env = { ...process.env };
let dir: string;
let sent: any[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keel-deepseek-"));
  sent = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  rmSync(dir, { recursive: true, force: true });
});

function script(...replies: object[]) {
  globalThis.fetch = async (_url: unknown, init: RequestInit = {}) => {
    if (
      typeof _url === "string" &&
      (_url as string).includes("/api/v1/models") &&
      !(_url as string).includes("/chat/")
    ) {
      return Response.json({
        data: [
          {
            id: sent.length === 0 ? "deepseek/deepseek-v4.1-flash-1214" : "x",
            context_length: 1048576,
          },
        ],
      });
    }
    sent.push(JSON.parse(String(init.body)));
    return Response.json({
      choices: [
        { message: replies[Math.min(sent.length, replies.length) - 1], finish_reason: "stop" },
      ],
    });
  };
}

const run = (options = {}) => {
  const f = parseFeatures("-streaming");
  return execute(adapterFor(f, "fake"), "task", 5, f, { completionPolicy: "none", ...options });
};

// --- Profile validation ---

test("provider field is accepted in a profile", () => {
  assert.doesNotThrow(() => profile({ provider: "fireworks" }));
});

test("provider must be a non-empty string", () => {
  assert.throws(() => profile({ provider: "" }), /invalid provider/);
  assert.throws(() => profile({ provider: 123 }), /invalid provider/);
});

test("unknown profile key is rejected", () => {
  assert.throws(() => profile({ unknownField: true }), /unknown profile setting/);
});

// --- configure() sets PROVIDER from profile ---

test("configure sets PROVIDER from profile effort and provider fields", () => {
  delete process.env.EFFORT;
  delete process.env.PROVIDER;
  const { options: _ } = configure([], process.env, {
    effort: "high",
    provider: "fireworks",
  });
  assert.equal(process.env.EFFORT, "high");
  assert.equal(process.env.PROVIDER, "fireworks");
});

test("configure does not override a pre-set PROVIDER", () => {
  process.env.PROVIDER = "baidu";
  configure([], process.env, { provider: "fireworks" });
  assert.equal(process.env.PROVIDER, "baidu");
});

// --- Connections: reasoning_effort is sent ---

test("reasoning_effort is included in the request body when EFFORT is set", async () => {
  script({ content: "done" });
  process.env.EFFORT = "low";
  await run();
  assert.ok(sent.length > 0);
  assert.equal(sent[0].reasoning_effort, "low");
});

test("reasoning_effort is omitted when EFFORT is not set", async () => {
  script({ content: "done" });
  delete process.env.EFFORT;
  await run();
  assert.ok(sent.length > 0);
  assert.ok(!("reasoning_effort" in sent[0]));
});

test("each reasoning effort level is sent verbatim", async () => {
  for (const level of ["low", "medium", "high", "max"]) {
    sent = [];
    script({ content: "done" });
    process.env.EFFORT = level;
    await run();
    assert.equal(sent[0].reasoning_effort, level);
  }
});

// --- Connections: provider routing is sent ---

test("provider routing is included in the request body when PROVIDER is set for OpenRouter", async () => {
  script({ content: "done" });
  process.env.PROVIDER = "fireworks";
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  await run();
  assert.ok(sent.length > 0);
  assert.deepEqual(sent[0].provider, { order: ["fireworks"] });
});

test("provider routing is omitted when PROVIDER is not set", async () => {
  script({ content: "done" });
  delete process.env.PROVIDER;
  await run();
  assert.ok(sent.length > 0);
  assert.ok(!("provider" in sent[0]));
});

test("provider routing is omitted for non-OpenRouter base URLs", async () => {
  script({ content: "done" });
  process.env.PROVIDER = "fireworks";
  process.env.BASE_URL = "http://localhost:11434/v1";
  await run();
  assert.ok(sent.length > 0);
  assert.ok(!("provider" in sent[0]));
});

// --- Context window: OpenRouter discovery ---

test("resolveWindow uses OpenRouter API when BASE_URL is openrouter.ai", async () => {
  const fetched: string[] = [];
  globalThis.fetch = async (url: unknown, init: RequestInit = {}) => {
    const u = String(url);
    if (u.includes("/api/v1/models") && !u.includes("/chat/")) {
      fetched.push(u);
      return Response.json({ data: [{ id: "or-model", context_length: 1048576 }] });
    }
    sent.push(JSON.parse(String(init.body)));
    return Response.json({
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    });
  };
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  process.env.MODEL = "or-model";
  process.env.API_KEY = "test-key";
  delete process.env.CONTEXT_WINDOW;
  const f = parseFeatures("-streaming,+context_management");
  const r = await execute(adapterFor(f, "or-model"), "task", 5, f, {
    completionPolicy: "none",
  });
  assert.equal(r.usage.context_window, 1048576);
  assert.equal(r.usage.window_source, "openrouter");
  assert.ok(fetched.length > 0);
  assert.ok(fetched[0].includes("/api/v1/models"));
  assert.equal(fetched.length, 1, "model list fetched more than once per run");
});

test("resolveWindow falls back to 128000 when OpenRouter API fails", async () => {
  globalThis.fetch = async (url: unknown, init: RequestInit = {}) => {
    const u = String(url);
    if (u.includes("/api/v1/models") && !u.includes("/chat/")) {
      return new Response("error", { status: 503 });
    }
    sent.push(JSON.parse(String(init.body)));
    return Response.json({
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    });
  };
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  process.env.API_KEY = "test-key";
  delete process.env.CONTEXT_WINDOW;
  const f = parseFeatures("-streaming,+context_management");
  const r = await execute(adapterFor(f, "or-model"), "task", 5, f, {
    completionPolicy: "none",
  });
  assert.equal(r.usage.context_window, 128000);
  assert.equal(r.usage.window_source, "openrouter-fallback");
});

test("explicit CONTEXT_WINDOW still wins over OpenRouter discovery", async () => {
  const fetched: string[] = [];
  globalThis.fetch = async (url: unknown, init: RequestInit = {}) => {
    const u = String(url);
    if (u.includes("/api/v1/models") && !u.includes("/chat/")) {
      fetched.push(u);
      return Response.json({ data: [{ id: "or-model", context_length: 1048576 }] });
    }
    sent.push(JSON.parse(String(init.body)));
    return Response.json({
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    });
  };
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  process.env.API_KEY = "test-key";
  process.env.CONTEXT_WINDOW = "32768";
  const f = parseFeatures("-streaming,+context_management");
  const r = await execute(adapterFor(f, "or-model"), "task", 5, f, {
    completionPolicy: "none",
  });
  assert.equal(r.usage.context_window, 32768);
  assert.equal(r.usage.window_source, "explicit");
  assert.equal(fetched.length, 0);
});

test("failed OpenRouter lookup is retried on later requests", async () => {
  let lookups = 0;
  globalThis.fetch = async (url: unknown) => {
    if (String(url).includes("/api/v1/models")) {
      lookups++;
      if (lookups === 1) return new Response("error", { status: 503 });
      return Response.json({ data: [{ id: "or-model", context_length: 1048576 }] });
    }
    return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  };
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  process.env.API_KEY = "test-key";
  delete process.env.CONTEXT_WINDOW;
  const usage = newUsage();
  await resolveWindow("or-model", usage);
  assert.equal(usage.window_source, "openrouter-fallback");
  assert.equal(usage.openrouter_lookup_failures, 1);
  await resolveWindow("or-model", usage);
  assert.equal(usage.window_source, "openrouter");
  assert.equal(usage.context_window, 1048576);
  assert.equal(lookups, 2);
});

test("OpenRouter lookup stops retrying after 3 failures", async () => {
  let lookups = 0;
  globalThis.fetch = async (url: unknown) => {
    if (String(url).includes("/api/v1/models")) {
      lookups++;
      return new Response("error", { status: 503 });
    }
    return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  };
  process.env.BASE_URL = "https://openrouter.ai/api/v1";
  process.env.API_KEY = "test-key";
  delete process.env.CONTEXT_WINDOW;
  const usage = newUsage();
  for (let i = 0; i < 5; i++) await resolveWindow("or-model", usage);
  assert.equal(usage.window_source, "openrouter-fallback");
  assert.equal(usage.context_window, 128000);
  assert.ok(lookups <= 3, `expected at most 3 lookups, got ${lookups}`);
});

// --- DeepSeek profile is valid ---

test("deepseek profile is a valid profile", () => {
  const raw = JSON.parse(
    readFileSync(new URL("../profiles/deepseek.json", import.meta.url), "utf8"),
  );
  assert.doesNotThrow(() => profile(raw));
  const p = profile(raw);
  assert.ok(typeof p.effort === "string" && p.effort.length > 0);
  assert.equal(p.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(p.model, "deepseek/deepseek-v4.1-flash-1214");
});
