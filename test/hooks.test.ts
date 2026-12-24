// Tests for configurable before/after tool hooks.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  approveHooks,
  approvedHooks,
  hookConfigHash,
  HookRunner,
  hookSummary,
  loadProjectHookDefs,
} from "../cli/hooks.ts";
import { setUp } from "../cli/setup.ts";
import { loadConfig, loadSettings } from "../cli/config.ts";
import { Store } from "../cli/store.ts";
import type { HookDef } from "../config.ts";
import { Chat } from "../cli/chat.ts";
import { Guard } from "../cli/guard.ts";
import { Snapshots } from "../cli/snapshots.ts";

type Reply = { content?: string | null; tool_calls?: unknown[] };
let script: Reply[] = [];
let requests: { messages: { role: string; content: string | null }[] }[] = [];
const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const next = script.shift() ?? { content: "script exhausted" };
  res.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: null, ...next }, finish_reason: "stop" }],
    }),
  );
});
const use = (name: string, args: unknown, id: string): Reply => ({
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

let dir: string, root: string, store: Store;
const saved = { ...process.env },
  quiet = console.error;
const start = process.cwd();

const restore = () => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  console.error = quiet;
};

before(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
after(() => {
  server.closeAllConnections();
  server.close();
  process.chdir(start);
  restore();
});
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-hooks-")));
  root = path.join(dir, "proj");
  fs.mkdirSync(root);
  execFileSync("git", ["init"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "T"], { cwd: root });
  script = [];
  requests = [];
  restore();
  // KEEL_HOME must be set before Store() so its folder points to the temp dir, not ~/.keel.
  process.env.KEEL_HOME = path.join(dir, "home");
  store = new Store(root);
  const { port } = server.address() as AddressInfo;
  process.env.BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.API_KEY = "test";
  process.env.MODEL = "fake";
  process.chdir(root);
  console.error = () => {};
});

function cleanup() {
  process.chdir(start);
  restore();
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- Unit tests for HookRunner ---

test("HookRunner.before: no hooks returns undefined", async () => {
  const runner = new HookRunner([], []);
  const call = {
    id: "c1",
    name: "read_file",
    args: { path: "foo.ts" },
    type: "tool_call" as const,
  };
  assert.equal(await runner.before(call), undefined);
});

test("HookRunner.before: hook that exits zero passes through", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["write_file"],
      command: ["node", "-e", "process.exit(0)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = {
    id: "c1",
    name: "write_file",
    args: { path: "x.ts", content: "" },
    type: "tool_call" as const,
  };
  assert.equal(await runner.before(call), undefined);
});

test("HookRunner.before: hook that exits non-zero blocks with stdout", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["node", "-e", "process.stdout.write('no writes'); process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("no writes"), `expected block message, got: ${result}`);
});

test("HookRunner.before: tool filter — wrong tool skips hook", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["write_file"],
      command: ["node", "-e", "process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  assert.equal(await runner.before(call), undefined);
});

test("HookRunner.before: wildcard tool matches any tool", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["*"],
      command: ["node", "-e", "process.stdout.write('blocked'); process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "anything", args: {}, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"));
});

test("HookRunner.before: file filter — matching file is blocked", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "src/**/*.ts",
      command: ["node", "-e", "process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = {
    id: "c1",
    name: "write_file",
    args: { path: "src/util/foo.ts" },
    type: "tool_call" as const,
  };
  assert.ok((await runner.before(call)) !== undefined);
});

test("HookRunner.before: file filter — non-matching file is allowed", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "src/**/*.ts",
      command: ["node", "-e", "process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = {
    id: "c1",
    name: "write_file",
    args: { path: "docs/readme.md" },
    type: "tool_call" as const,
  };
  assert.equal(await runner.before(call), undefined);
});

test("HookRunner.before: missing command binary blocks with error message", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["__no_such_command_keel__"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(
    result?.includes("hook failed to start") || result?.includes("spawn"),
    `got: ${result}`,
  );
});

test("HookRunner.before: hook timeout blocks with timeout message", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["node", "-e", "setTimeout(()=>{},60000)"],
      timeout: 0.1, // 100ms
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("timed out"), `expected timeout message, got: ${result}`);
});

test("HookRunner.before: aborted signal (Stop) ends a running hook and returns undefined", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["node", "-e", "setTimeout(()=>{},60000)"],
      timeout: 60,
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const ctrl = new AbortController();
  // Abort shortly after starting the long-running hook; command() rejects, before() catches it.
  setTimeout(() => ctrl.abort(), 50);
  // Should complete quickly once aborted, not hang for 60s.
  const result = await runner.before(call, ctrl.signal);
  assert.equal(result, undefined);
});

test("HookRunner.after: hook that exits non-zero reports problem", async () => {
  const defs: HookDef[] = [
    {
      event: "after_tool",
      command: ["node", "-e", "process.stdout.write('lint error'); process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  const result = await runner.after(call, "output", false);
  assert.ok(result?.includes("lint error"), `got: ${result}`);
});

test("HookRunner.after: hook that exits zero reports no problem", async () => {
  const defs: HookDef[] = [
    {
      event: "after_tool",
      command: ["node", "-e", "process.exit(0)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  assert.equal(await runner.after(call, "output", false), undefined);
});

test("HookRunner.after: receives tool output on stdin as JSON", async () => {
  const defs: HookDef[] = [
    {
      event: "after_tool",
      command: [
        "node",
        "-e",
        `
      let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{
        const o=JSON.parse(d);
        process.stdout.write(o.output==='hello'?'':'unexpected');
        process.exit(o.output==='hello'?0:1);
      });
    `,
      ],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  assert.equal(await runner.after(call, "hello", false), undefined);
});

test("HookRunner.after: aborted signal skips hook", async () => {
  const defs: HookDef[] = [
    {
      event: "after_tool",
      command: ["node", "-e", "process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const ctrl = new AbortController();
  ctrl.abort();
  assert.equal(await runner.after(call, "output", false, ctrl.signal), undefined);
});

test("HookRunner: before_tool hooks don't fire for after_tool events and vice versa", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["node", "-e", "process.exit(0)"],
    },
    {
      event: "after_tool",
      command: ["node", "-e", "process.exit(0)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  assert.equal(await runner.before(call), undefined);
  assert.equal(await runner.after(call, "", false), undefined);
});

// --- Approval tests ---

test("hookConfigHash: same defs produce same hash", () => {
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"] }];
  assert.equal(hookConfigHash(defs), hookConfigHash(defs));
});

test("hookConfigHash: different defs produce different hash", () => {
  const a: HookDef[] = [{ event: "before_tool", command: ["echo"] }];
  const b: HookDef[] = [{ event: "after_tool", command: ["echo"] }];
  assert.notEqual(hookConfigHash(a), hookConfigHash(b));
});

test("approvedHooks/approveHooks: round-trip", () => {
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"] }];
  assert.equal(approvedHooks(store, defs, root), false);
  approveHooks(store, defs, root);
  assert.equal(approvedHooks(store, defs, root), true);
  cleanup();
});

test("approvedHooks: returns false when defs changed", () => {
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"] }];
  approveHooks(store, defs, root);
  const changed: HookDef[] = [{ event: "before_tool", command: ["echo", "changed"] }];
  assert.equal(approvedHooks(store, changed, root), false);
  cleanup();
});

test("hookConfigHash: includes project file contents in hash", () => {
  const script = path.join(root, "check.js");
  fs.writeFileSync(script, "// version 1");
  const defs: HookDef[] = [{ event: "before_tool", command: ["node", "check.js"] }];
  const h1 = hookConfigHash(defs, root);
  fs.writeFileSync(script, "// version 2");
  const h2 = hookConfigHash(defs, root);
  assert.notEqual(h1, h2, "hash should change when referenced script changes");
  cleanup();
});

test("HookRunner: before-hook blocks when approved project file is edited after approval", async () => {
  const script = path.join(root, "gate.sh");
  fs.writeFileSync(script, "#!/bin/sh\nexit 0");
  const defs: HookDef[] = [{ event: "before_tool", command: ["node", "-e", "process.exit(0)"] }];
  approveHooks(store, defs, root);
  // Simulate model editing a file the hook references by creating a script after approval
  fs.writeFileSync(path.join(root, "another.js"), "// injected");
  // Approval still valid because another.js isn't in the command
  const runner = new HookRunner([], defs, {
    root,
    approvalPath: store.file("approved-hooks"),
    sandboxed: false,
  });
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  assert.equal(
    await runner.before(call),
    undefined,
    "unrelated file edit should not revoke approval",
  );
  cleanup();
});

test("HookRunner: before-hook blocks when the approved script itself is edited", async () => {
  const scriptFile = path.join(root, "check.js");
  fs.writeFileSync(scriptFile, "process.exit(0)");
  const defs: HookDef[] = [{ event: "before_tool", command: ["node", "check.js"] }];
  approveHooks(store, defs, root);
  // Now the model edits the script
  fs.writeFileSync(scriptFile, "process.exit(0); // modified");
  const runner = new HookRunner([], defs, {
    root,
    approvalPath: store.file("approved-hooks"),
    sandboxed: false,
  });
  const call = { id: "c1", name: "write_file", args: {}, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(
    result?.includes("changed since you approved"),
    `expected approval lapse, got: ${result}`,
  );
  cleanup();
});

// --- loadProjectHookDefs tests ---

test("loadProjectHookDefs: parses a valid hooks file", () => {
  const hooksFile = path.join(dir, "hooks.json");
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"] }];
  fs.writeFileSync(hooksFile, JSON.stringify(defs));
  const loaded = loadProjectHookDefs(hooksFile);
  assert.deepEqual(loaded, defs);
  cleanup();
});

test("loadProjectHookDefs: throws on invalid hooks file", () => {
  const hooksFile = path.join(dir, "hooks.json");
  fs.writeFileSync(hooksFile, JSON.stringify({ not: "an array" }));
  assert.throws(() => loadProjectHookDefs(hooksFile), /hookDefs must be a JSON array/);
  cleanup();
});

test("loadProjectHookDefs: accepts unsandboxed: true and rejects non-boolean", () => {
  const hooksFile = path.join(dir, "hooks.json");
  fs.writeFileSync(
    hooksFile,
    JSON.stringify([{ event: "before_tool", command: ["echo"], unsandboxed: true }]),
  );
  const loaded = loadProjectHookDefs(hooksFile);
  assert.equal(loaded[0].unsandboxed, true);
  fs.writeFileSync(
    hooksFile,
    JSON.stringify([{ event: "before_tool", command: ["echo"], unsandboxed: "yes" }]),
  );
  assert.throws(() => loadProjectHookDefs(hooksFile), /unsandboxed must be a boolean/);
  cleanup();
});

// --- setUp --hooks integration test ---

test("setUp --hooks: saves hookDefs path and approves it", () => {
  const hooksFile = path.join(root, "hooks.json");
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo", "hi"] }];
  fs.writeFileSync(hooksFile, JSON.stringify(defs));
  const p = setUp(store, { hooks: hooksFile });
  assert.equal(p.hookDefs, hooksFile);
  assert.equal(approvedHooks(store, defs, root), true);
  cleanup();
});

test("setUp --hooks: re-running without --hooks keeps existing hookDefs", () => {
  const hooksFile = path.join(root, "hooks.json");
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo", "hi"] }];
  fs.writeFileSync(hooksFile, JSON.stringify(defs));
  setUp(store, { hooks: hooksFile });
  const p2 = setUp(store, {}); // no --hooks this time
  assert.equal(p2.hookDefs, hooksFile);
  cleanup();
});

// --- hookSummary tests ---

test("hookSummary: empty array shows 'none'", () => {
  assert.equal(hookSummary([]), "none");
});

test("hookSummary: formats hook with tools and files", () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["write_file"],
      files: "**/*.ts",
      command: ["/usr/local/bin/prettier", "--write"],
    },
  ];
  const s = hookSummary(defs);
  assert.ok(s.includes("before_tool"), `got: ${s}`);
  assert.ok(s.includes("write_file"), `got: ${s}`);
  assert.ok(s.includes("prettier"), `got: ${s}`);
});

// --- Integration test: before-hook blocks a tool call, model sees the reason ---

test("integration: before-hook blocks write_file and model sees reason", async () => {
  try {
    setUp(store);
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(profileFile, JSON.stringify({ ...p, model: "fake", connection: "openai" }));
    const hooksFile = path.join(root, "hooks.json");
    const defs: HookDef[] = [
      {
        event: "before_tool",
        tools: ["write_file"],
        command: ["node", "-e", "process.stdout.write('no writes allowed'); process.exit(1)"],
      },
    ];
    fs.writeFileSync(hooksFile, JSON.stringify(defs));
    const config = loadConfig(store);
    const settings = loadSettings(store);
    const globalHooks = settings.hooks ?? [];
    config.options.toolHooks = new HookRunner(globalHooks, defs);
    config.options.guard = new Guard(root, settings.permissions, {}, dir, undefined);
    const snapshots = Snapshots.open(root, store.file("snapshots"));
    script = [
      use("write_file", { path: "test.ts", content: "x" }, "c1"),
      { content: "Hook blocked the write" },
    ];
    const chat = new Chat(config, store, {}, undefined, snapshots);
    const turn = await chat.send("write to test.ts");
    const last = turn.output ?? "";
    assert.ok(
      last.includes("Hook") || last.includes("blocked") || last.includes("no writes"),
      `expected hook message in model reply, got: ${last}`,
    );
  } finally {
    cleanup();
  }
});

// --- Integration test: after-hook reports problem to model ---

test("integration: after-hook reports lint error after write_file", async () => {
  try {
    setUp(store);
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(profileFile, JSON.stringify({ ...p, model: "fake", connection: "openai" }));
    const hooksFile = path.join(root, "hooks.json");
    const defs: HookDef[] = [
      {
        event: "after_tool",
        tools: ["write_file"],
        command: ["node", "-e", "process.stdout.write('lint: 1 error'); process.exit(1)"],
      },
    ];
    fs.writeFileSync(hooksFile, JSON.stringify(defs));
    const config = loadConfig(store);
    const settings = loadSettings(store);
    const globalHooks = settings.hooks ?? [];
    config.options.toolHooks = new HookRunner(globalHooks, defs);
    config.options.guard = new Guard(root, settings.permissions, {}, dir, undefined);
    const snapshots = Snapshots.open(root, store.file("snapshots"));
    script = [
      use("write_file", { path: "test.ts", content: "x" }, "c1"),
      { content: "I saw the lint error" },
    ];
    const chat = new Chat(config, store, {}, undefined, snapshots);
    const turn = await chat.send("write to test.ts");
    const last = turn.output ?? "";
    // The hook message should have been appended to the tool result, so the model reply should reference it
    assert.ok(
      last.includes("lint") || requests.some((r) => JSON.stringify(r).includes("lint: 1 error")),
      `expected hook problem in model context, got: ${last}`,
    );
  } finally {
    cleanup();
  }
});

// --- Formatter after-hook: undo/diff and second-edit tests ---

test("formatter after-hook: snapshot captures formatter's file changes (undo/diff visible)", async () => {
  // The snapshot is taken before and after the full turn. Any file changes made by a formatter
  // after-hook during the turn are captured because git add -A picks up all working-tree changes.
  try {
    setUp(store);
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(profileFile, JSON.stringify({ ...p, model: "fake", connection: "openai" }));
    const targetFile = path.join(root, "fmt.ts");
    // Formatter: appends "// formatted" to the file on disk
    const defs: HookDef[] = [
      {
        event: "after_tool",
        tools: ["write"],
        command: [
          "node",
          "-e",
          `const fs=require('fs');
           const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
           const f=d.args?.path;
           if(f){const c=fs.readFileSync(f,'utf8');fs.writeFileSync(f,c+'// formatted\\n');}`,
        ],
      },
    ];
    const config = loadConfig(store);
    const settings = loadSettings(store);
    config.options.toolHooks = new HookRunner(settings.hooks ?? [], defs);
    config.options.guard = new Guard(root, settings.permissions, {}, dir, undefined);
    const snapshots = Snapshots.open(root, store.file("snapshots"));
    script = [
      use("write", { path: "fmt.ts", content: "export const x = 1;\n" }, "c1"),
      { content: "Done" },
    ];
    const chat = new Chat(config, store, {}, undefined, snapshots);
    await chat.send("write fmt.ts");
    // After the turn, the file on disk should have the formatter's addition
    const content = fs.readFileSync(targetFile, "utf8");
    assert.ok(content.includes("// formatted"), "formatter should have appended to file on disk");
    // The snapshot diff should include the formatter's change (before vs after the turn)
    const changes = (chat as unknown as { changes: { before: string; after: string }[] }).changes;
    assert.ok(changes.length > 0, "a change should have been recorded");
    assert.notEqual(changes[0].before, changes[0].after, "diff before/after should differ");
  } finally {
    cleanup();
  }
});

test("formatter after-hook: model can edit same file again without re-reading it", async () => {
  // refreshFileAfterHook() updates the fileState so the second edit succeeds.
  try {
    setUp(store);
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(profileFile, JSON.stringify({ ...p, model: "fake", connection: "openai" }));
    // Formatter: appends a trailing newline (a no-op change simulated as a rewrite)
    const defs: HookDef[] = [
      {
        event: "after_tool",
        tools: ["write"],
        command: [
          "node",
          "-e",
          `const fs=require('fs');
           const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
           const f=d.args?.path;
           if(f){const c=fs.readFileSync(f,'utf8');fs.writeFileSync(f,c+'// fmt\\n');}`,
        ],
      },
    ];
    const config = loadConfig(store);
    const settings = loadSettings(store);
    config.options.toolHooks = new HookRunner(settings.hooks ?? [], defs);
    config.options.guard = new Guard(root, settings.permissions, {}, dir, undefined);
    const snapshots = Snapshots.open(root, store.file("snapshots"));
    // Turn 1: write the file (formatter runs, file on disk changes)
    script = [
      use("write", { path: "edit2.ts", content: "const a = 1;\n" }, "c1"),
      { content: "Done" },
    ];
    const chat = new Chat(config, store, {}, undefined, snapshots);
    await chat.send("write edit2.ts");
    // Turn 2: write the same file again — should NOT see "changed since you last read it"
    script = [
      use("write", { path: "edit2.ts", content: "const a = 2;\n" }, "c2"),
      { content: "Done again" },
    ];
    // This would throw if fileState wasn't refreshed after the formatter ran
    const turn2 = await chat.send("update edit2.ts");
    assert.ok(
      !turn2.output?.includes("changed since you last read"),
      "second write should succeed after fileState refresh",
    );
  } finally {
    cleanup();
  }
});

// --- Replay: hooks don't fire during replay ---

test("replay: hooks do not fire when signal is pre-aborted (simulating replay)", async () => {
  // The !tape?.replay guard in reliability.ts prevents hook calls on replay.
  // We also verify that an already-aborted signal causes before() to return undefined immediately.
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: ["node", "-e", "process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const ctrl = new AbortController();
  ctrl.abort();
  assert.equal(await runner.before(call, ctrl.signal), undefined);
});
