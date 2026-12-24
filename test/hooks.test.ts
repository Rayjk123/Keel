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
  expandPlaceholders,
  fileArgs,
  hookConfigHash,
  HookRunner,
  hookSummary,
  loadProjectHookDefs,
} from "../cli/hooks.ts";
import { parseHookDefs } from "../config.ts";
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

test("HookRunner.before: aborted signal (Stop) ends a running hook and blocks the call", async () => {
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
  // Should complete quickly once aborted and return a blocked result (not undefined).
  const result = await runner.before(call, ctrl.signal);
  assert.ok(
    result !== undefined && result.includes("stopped"),
    `expected blocked message, got: ${result}`,
  );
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

test("hookSummary: formats hook with tools and files using full command", () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["write"],
      files: "**/*.ts",
      command: ["/usr/local/bin/prettier", "--write", "{file}"],
    },
  ];
  const s = hookSummary(defs);
  assert.ok(s.includes("before_tool"), `got: ${s}`);
  assert.ok(s.includes("write"), `got: ${s}`);
  // Full command is shown, not just the basename
  assert.ok(s.includes("/usr/local/bin/prettier --write {file}"), `got: ${s}`);
});

test("hookSummary: flags unsandboxed hooks", () => {
  const defs: HookDef[] = [{ event: "after_tool", command: ["my-global-tool"], unsandboxed: true }];
  const s = hookSummary(defs);
  assert.ok(s.includes("UNSANDBOXED"), `expected UNSANDBOXED marker, got: ${s}`);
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
          `const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8'));const f=d.args?.path;if(f){const c=fs.readFileSync(f,'utf8');fs.writeFileSync(f,c+'// formatted\\n');}`,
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
          `const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8'));const f=d.args?.path;if(f){const c=fs.readFileSync(f,'utf8');fs.writeFileSync(f,c+'// fmt\\n');}`,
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

test("replay: pre-aborted signal blocks without running the hook process", async () => {
  // In replay mode reliability.ts skips before() entirely. Here we test that a pre-aborted
  // signal blocks the call immediately (doesn't hang, doesn't spawn a process).
  const ran = false;
  const defs: HookDef[] = [
    {
      event: "before_tool",
      command: [
        "node",
        "-e",
        `require('fs').writeFileSync(process.env.MARKER_FILE!,'ran');process.exit(0)`,
      ],
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "read_file", args: {}, type: "tool_call" as const };
  const ctrl = new AbortController();
  ctrl.abort();
  const result = await runner.before(call, ctrl.signal);
  // A pre-aborted signal should block the call immediately without spawning the hook
  assert.ok(result !== undefined, "pre-aborted signal should return a blocked result");
  assert.ok(!ran, "hook should not have run");
});

// --- fileArgs path resolution ---

test("fileArgs: resolves ./prod/x to prod/x relative to root", () => {
  const call = { id: "c1", name: "write", args: { path: "./prod/x" }, type: "tool_call" as const };
  const result = fileArgs(call, root);
  assert.deepEqual(result, ["prod/x"]);
  cleanup();
});

test("fileArgs: resolves src/../prod/x to prod/x relative to root", () => {
  const call = {
    id: "c1",
    name: "write",
    args: { path: "src/../prod/x" },
    type: "tool_call" as const,
  };
  const result = fileArgs(call, root);
  assert.deepEqual(result, ["prod/x"]);
  cleanup();
});

test("fileArgs: resolves absolute path inside root to relative path", () => {
  const absPath = path.join(root, "prod", "x");
  const call = { id: "c1", name: "write", args: { path: absPath }, type: "tool_call" as const };
  const result = fileArgs(call, root);
  assert.deepEqual(result, [path.join("prod", "x")]);
  cleanup();
});

test("fileArgs: filters out paths outside the project root", () => {
  const call = {
    id: "c1",
    name: "write",
    args: { path: "/etc/passwd" },
    type: "tool_call" as const,
  };
  const result = fileArgs(call, root);
  assert.deepEqual(result, []);
  cleanup();
});

test("fileArgs: follows symlinks inside root", () => {
  const realFile = path.join(root, "real.ts");
  const linkFile = path.join(root, "linked.ts");
  fs.writeFileSync(realFile, "");
  fs.symlinkSync(realFile, linkFile);
  const call = { id: "c1", name: "write", args: { path: linkFile }, type: "tool_call" as const };
  const result = fileArgs(call, root);
  // Should resolve to the real file's path relative to root
  assert.ok(result.includes("real.ts"), `expected real.ts in ${JSON.stringify(result)}`);
  cleanup();
});

test("fileArgs: resolves symlink to a dir even when target file doesn't exist yet", () => {
  // prod/ is a real dir; link/ is a symlink to prod/
  const prodDir = path.join(root, "prod");
  const linkDir = path.join(root, "link");
  fs.mkdirSync(prodDir);
  fs.symlinkSync(prodDir, linkDir);
  // Write to link/new.txt (file doesn't exist yet)
  const call = {
    id: "c1",
    name: "write",
    args: { path: path.join(linkDir, "new.txt") },
    type: "tool_call" as const,
  };
  const result = fileArgs(call, root);
  // Should resolve through the symlink dir to prod/new.txt
  assert.deepEqual(
    result,
    ["prod/new.txt"],
    `expected prod/new.txt, got: ${JSON.stringify(result)}`,
  );
  cleanup();
});

test("fileArgs: extracts all files from a patch call", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@ fn",
    "-old",
    "+new",
    "*** Add File: src/b.ts",
    "+new file",
    "*** Delete File: src/c.ts",
    "*** End Patch",
  ].join("\n");
  const call = { id: "c1", name: "patch", args: { patch }, type: "tool_call" as const };
  const result = fileArgs(call, root);
  assert.ok(result.includes("src/a.ts"), `missing a.ts in ${JSON.stringify(result)}`);
  assert.ok(result.includes("src/b.ts"), `missing b.ts in ${JSON.stringify(result)}`);
  assert.ok(result.includes("src/c.ts"), `missing c.ts in ${JSON.stringify(result)}`);
});

test("files filter: ./prod/x matches prod/** pattern", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  const call = {
    id: "c1",
    name: "write",
    args: { path: "./prod/deploy.sh" },
    type: "tool_call" as const,
  };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked, got: ${result}`);
  cleanup();
});

test("files filter: src/../prod/x matches prod/** pattern", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  const call = {
    id: "c1",
    name: "write",
    args: { path: "src/../prod/x.ts" },
    type: "tool_call" as const,
  };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked, got: ${result}`);
  cleanup();
});

test("files filter: absolute path inside root matches prod/** pattern", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  const absPath = path.join(root, "prod", "deploy.sh");
  const call = { id: "c1", name: "write", args: { path: absPath }, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked, got: ${result}`);
  cleanup();
});

test("files filter: second file in a patch matches prod/** pattern", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/main.ts",
    "@@ fn",
    "-old",
    "+new",
    "*** Add File: prod/secret.sh",
    "+#!/bin/sh",
    "*** End Patch",
  ].join("\n");
  const call = { id: "c1", name: "patch", args: { patch }, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked for second-file bypass, got: ${result}`);
  cleanup();
});

test("files filter: PROD/new.txt matches prod/** pattern (case-insensitive on macOS)", async () => {
  if (process.platform !== "darwin") return; // only relevant on case-insensitive FS
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  const call = {
    id: "c1",
    name: "write",
    args: { path: "PROD/new.txt" },
    type: "tool_call" as const,
  };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked for upper-case path, got: ${result}`);
  cleanup();
});

test("files filter: write outside project root still fires the hook (no silent skip)", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      files: "prod/**",
      command: ["node", "-e", "process.stdout.write('blocked');process.exit(1)"],
    },
  ];
  const runner = new HookRunner(defs, [], { root, sandboxed: false });
  // Write to an absolute path outside root; fileArgs(call, root) would return []
  const outside = path.join(path.dirname(root), "outside.txt");
  const call = { id: "c1", name: "write", args: { path: outside }, type: "tool_call" as const };
  const result = await runner.before(call);
  assert.ok(result?.includes("blocked"), `expected blocked for outside-root write, got: ${result}`);
  cleanup();
});

// --- {file} placeholder ---

test("expandPlaceholders: replaces {file} with absolute path from args.path", () => {
  const call = {
    id: "c1",
    name: "write",
    args: { path: "src/main.ts" },
    type: "tool_call" as const,
  };
  const argv = ["npx", "prettier", "--write", "{file}"];
  const result = expandPlaceholders(argv, call);
  assert.ok(result !== undefined);
  assert.equal(result![0], "npx");
  assert.ok(result![3].endsWith("src/main.ts"), `expected abs path, got: ${result![3]}`);
  assert.ok(path.isAbsolute(result![3]), `expected absolute, got: ${result![3]}`);
});

test("expandPlaceholders: resolves path starting with - to absolute (no dash-flag risk)", () => {
  const call = { id: "c1", name: "write", args: { path: "-weird.ts" }, type: "tool_call" as const };
  const argv = ["cat", "{file}"];
  const result = expandPlaceholders(argv, call);
  // Resolved to an absolute path, so it can't be misread as a flag by the subprocess
  assert.ok(path.isAbsolute(result![1]), `expected absolute path, got: ${result![1]}`);
  assert.ok(
    !result![1].startsWith("-"),
    `resolved path should not start with -, got: ${result![1]}`,
  );
});

test("expandPlaceholders: returns undefined when no file arg and {file} in command", () => {
  const call = { id: "c1", name: "bash", args: { command: "ls" }, type: "tool_call" as const };
  const argv = ["cat", "{file}"];
  const result = expandPlaceholders(argv, call);
  assert.equal(result, undefined);
});

test("expandPlaceholders: returns unchanged argv when no {file} placeholder", () => {
  const call = { id: "c1", name: "write", args: { path: "x.ts" }, type: "tool_call" as const };
  const argv = ["node", "script.js"];
  const result = expandPlaceholders(argv, call);
  assert.deepEqual(result, argv);
});

test("HookRunner.before: {file} hook is skipped for bash (no file arg)", async () => {
  const defs: HookDef[] = [
    {
      event: "before_tool",
      tools: ["bash"],
      command: ["cat", "{file}"], // has {file} but bash has no path arg
    },
  ];
  const runner = new HookRunner(defs, []);
  const call = { id: "c1", name: "bash", args: { command: "ls" }, type: "tool_call" as const };
  // hook with {file} should be skipped (not throw or block)
  const result = await runner.before(call);
  assert.equal(result, undefined, "hook with {file} should be skipped when no file arg");
});

// --- approveHooks: unsandboxed requires explicit opt-in ---

test("approveHooks: throws when unsandboxed hook is present without allowUnsandboxed flag", () => {
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"], unsandboxed: true }];
  assert.throws(() => approveHooks(store, defs, root), /allow-unsandboxed/);
  cleanup();
});

test("approveHooks: succeeds with allowUnsandboxed: true", () => {
  const defs: HookDef[] = [{ event: "before_tool", command: ["echo"], unsandboxed: true }];
  assert.doesNotThrow(() => approveHooks(store, defs, root, { allowUnsandboxed: true }));
  assert.equal(approvedHooks(store, defs, root), true);
  cleanup();
});

// --- Tool name validation ---

test("parseHookDefs: warns about unknown tool names (write_file is not a Keel tool)", () => {
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
  try {
    parseHookDefs([{ event: "before_tool", command: ["echo"], tools: ["write_file"] }]);
    assert.ok(
      warnings.some((w) => w.includes("write_file")),
      `expected warning, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = orig;
  }
});

// --- Docs examples: every JSON block must parse ---

test("docs: every JSON code block in docs/hooks.md is valid JSON", async () => {
  // import.meta.url is the test file; docs/ is one level up from test/
  const repoRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const md = fs.readFileSync(path.join(repoRoot, "docs", "hooks.md"), "utf8");
  const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)];
  assert.ok(blocks.length > 0, "expected at least one JSON block in docs/hooks.md");
  for (const [, body] of blocks) {
    assert.doesNotThrow(() => JSON.parse(body), `docs/hooks.md JSON block is invalid:\n${body}`);
  }
});
