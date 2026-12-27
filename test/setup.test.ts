// Daily setup: finding a project's checks, its instructions, and running the checks only after a change.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Chat } from "../cli/chat.ts";
import { loadConfig, loadSettings } from "../cli/config.ts";
import { Guard, isSecretFile } from "../cli/guard.ts";
import { asArgv, findTests, setUp, summary } from "../cli/setup.ts";
import { Snapshots } from "../cli/snapshots.ts";
import { Store } from "../cli/store.ts";
import { configure, profile } from "../config.ts";
import { personalGuidance } from "../features/workspace.ts";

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
const start = process.cwd(),
  saved = { ...process.env },
  quiet = console.error;
const restore = () => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
};
before(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
beforeEach(() => {
  restore();
  console.error = () => {};
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-setup-")));
  root = path.join(dir, "project");
  fs.mkdirSync(root);
  process.env.KEEL_HOME = path.join(dir, "home");
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.chdir(root);
  store = new Store(root);
  script = [];
  requests = [];
});
after(() => {
  server.closeAllConnections();
  server.close();
  process.chdir(start);
  restore();
  console.error = quiet;
});
const put = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
};

test("finds the usual test command", () => {
  const cases: [Record<string, string>, string | undefined][] = [
    [{ "readme.md": "" }, undefined],
    [
      { "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' },
      undefined,
    ],
    [
      { "package.json": "not json", Makefile: "build:\n\ttrue\ntest: build\n\ttrue\n" },
      "make test",
    ],
    [{ "package.json": '{"scripts":{"test":"vitest"}}' }, "npm test"],
    [{ "package.json": '{"scripts":{"test":"vitest"}}', "pnpm-lock.yaml": "" }, "pnpm test"],
    [{ "Cargo.toml": "" }, "cargo test"],
    [{ "go.mod": "" }, "go test ./..."],
  ];
  for (const [files, expected] of cases) {
    fs.rmSync(root, { recursive: true });
    fs.mkdirSync(root);
    put(files);
    assert.equal(findTests(root)?.join(" "), expected);
  }
  fs.rmSync(root, { recursive: true });
  put({ "tests/test_a.py": "" });
  assert.match(findTests(root)!.join(" "), /^python3 -m (pytest -q|unittest discover -s tests)$/);
  if (findTests(root)!.includes("unittest")) {
    put({
      "app.py": "x = 1",
      "tests/test_a.py":
        "import unittest, app\nclass T(unittest.TestCase):\n  def test_a(self): self.assertEqual(app.x, 1)\n",
    });
    const [program, ...args] = findTests(root)!;
    execFileSync(program, args, { cwd: root, stdio: "ignore" });
  }
  assert.deepEqual(asArgv("npm run check"), ["npm", "run", "check"]);
  assert.deepEqual(asArgv("CI=1 npm test"), ["bash", "-c", "CI=1 npm test"]);
  assert.deepEqual(asArgv("npm test && npm run lint"), ["bash", "-c", "npm test && npm run lint"]);
});

test("looking for tests runs nothing from the project", () => {
  const trap = path.join(dir, "trap");
  put({
    "test_a.py": "",
    "pytest.py": `open(${JSON.stringify(trap)}, "w")`,
    "importlib.py": `open(${JSON.stringify(trap)}, "w")`,
  });
  findTests(root);
  put({ ".venv/bin/python": `#!/bin/sh\ntouch '${trap}'\n` });
  fs.chmodSync(".venv/bin/python", 0o755);
  assert.deepEqual(findTests(root)!.slice(0, 3), [".venv/bin/python", "-m", "unittest"]);
  put({ ".venv/lib/python3.12/site-packages/pytest/__init__.py": "" });
  assert.deepEqual(findTests(root), [".venv/bin/python", "-m", "pytest", "-q"]);
  assert.equal(fs.existsSync(trap), false);
});

test("without limits the checks need a yes, and a declined command starts none", async () => {
  put({ "a.txt": "bad\n", "check.sh": "echo ran >> ../runs" });
  setUp(store, { test: ["bash", "check.sh"] });
  const file = store.file("profile.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(file, "utf8")),
      model: "fake",
      connection: "openai",
    }),
  );
  const config = loadConfig(store);
  const asked: string[] = [];
  let allow = false;
  config.options.guard = new Guard(
    root,
    { sandbox: false },
    process.env,
    dir,
    async (q) => (asked.push(q.detail), { allow }),
  );
  const chat = new Chat(config, store, {});
  script = [use("bash", { command: "echo hi" }, "1"), { content: "ok" }];
  await chat.send("one");
  assert.deepEqual(asked, ["echo hi"]);
  script = [use("write", { path: "b.txt", content: "b" }, "2"), { content: "ok" }];
  const two = await chat.send("two");
  assert.deepEqual([two.termination, two.verification], ["model_finished", "error"]);
  assert.deepEqual(asked, ["echo hi", "bash check.sh"]);
  assert.equal(fs.existsSync("../runs"), false);
  allow = true;
  script = [use("write", { path: "c.txt", content: "c" }, "3"), { content: "ok" }];
  await chat.send("three");
  assert.equal(fs.existsSync("../runs"), true);
});

test("search and Git output leave secret files out", async () => {
  const { workspace, GitTools } = await import("../features/workspace.ts");
  put({ "credentials.json": "TOPSECRET=1\n", "a.txt": "TOPSECRET used here\n" });
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@x.invalid", ...a], {
      stdio: "ignore",
    });
  git("init", "-q"), git("add", "."), git("commit", "-qm", "x");
  const find = (secret?: typeof isSecretFile) =>
    workspace("code_search", { query: "TOPSECRET" }, undefined, {}, secret);
  assert.match(await find(), /credentials/);
  assert.doesNotMatch(await find(isSecretFile), /credentials/);
  assert.match(await find(isSecretFile), /a\.txt/);
  put({ "credentials.json": "TOPSECRET=2\n", "a.txt": "changed\n" });
  for (const action of ["diff", "staged"]) {
    assert.match(await new GitTools().run({ action }, false), /TOPSECRET=2/);
    const out = await new GitTools().run({ action }, false, undefined, isSecretFile);
    assert.doesNotMatch(out, /TOPSECRET=2/);
    assert.match(out, /a\.txt/);
    git("add", ".");
  }
});

test("setup keeps your edits, updates the checks, and explains itself", () => {
  let p = setUp(store);
  assert.equal(p.testCommand, undefined);
  assert.match(summary(store, p), /none found/);
  fs.writeFileSync(
    store.file("profile.json"),
    JSON.stringify({ ...p, effort: "high", features: { ...p.features, planning: true } }),
  );
  put({ "package.json": '{"scripts":{"test":"x"}}', "AGENTS.md": "Be kind" });
  p = setUp(store);
  assert.equal(p.effort, "high");
  assert.equal(p.features!.planning, true);
  assert.deepEqual(p.testCommand, ["npm", "test"]);
  assert.match(summary(store, p), /AGENTS\.md[\s\S]*npm test/);
  assert.equal(setUp(store, { test: ["make", "check"] }).testCommand!.join(" "), "make check");
  assert.equal(fs.readdirSync(root).length, 2);
});

test("bad settings are refused instead of ignored", () => {
  for (const bad of [
    { permission: {} },
    { permissions: { sandbx: false } },
    { permissions: { network: "yes" } },
    { permissions: { allow: "npm" } },
  ]) {
    fs.mkdirSync(store.folder, { recursive: true });
    fs.writeFileSync(store.file("settings.json"), JSON.stringify(bad));
    assert.throws(() => loadSettings(store), /setting|invalid/);
  }
  const p = (features: object) => () => profile({ features: features as never });
  assert.throws(p({ instructions: { control: "harness", files: ["../x"] } }));
  assert.throws(p({ test_feedback: { control: "model", afterChanges: true } }));
  assert.throws(p({ test_feedback: { control: "harness", seconds: 0 } }));
});

for (const git of [true, false])
  test(`checks run after a change and not after a question ${git ? "in" : "outside"} Git`, async () => {
    put({
      "a.txt": "bad\n",
      "CLAUDE.md": "RULE ONE",
      "check.sh": "echo ran >> ../runs; grep -q good a.txt",
    });
    if (git) execFileSync("git", ["init", "-q"]);
    setUp(store, { test: ["bash", "check.sh"] });
    const profileFile = store.file("profile.json");
    const p = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    fs.writeFileSync(profileFile, JSON.stringify({ ...p, model: "fake", connection: "openai" }));
    const scratch = path.join(dir, "scratch");
    fs.mkdirSync(scratch);
    const snapshots = Snapshots.open(root, store.file("snapshots"));
    assert.equal(!!snapshots, git);
    const chat = new Chat(loadConfig(store), store, {}, undefined, snapshots);
    const runs = () =>
      fs.existsSync("../runs") ? fs.readFileSync("../runs", "utf8").split("\n").length - 1 : 0;
    script = [use("read", { path: "a.txt" }, "1"), { content: "It is bad." }];
    await chat.send("What is it?");
    assert.equal(runs(), 0);
    assert.match(requests[0].messages[1].content!, /RULE ONE/);
    script = [
      use("edit", { path: "a.txt", old_string: "bad", new_string: "worse" }, "2"),
      { content: "Done." },
      use("edit", { path: "a.txt", old_string: "worse", new_string: "good" }, "3"),
      { content: "Fixed." },
    ];
    const turn = await chat.send("Make it good");
    assert.equal(turn.output, "Fixed.");
    assert.equal(turn.termination, "model_finished");
    assert.equal(runs(), 2);
    assert.match(requests.at(-2)!.messages.at(-1)!.content!, /tests failed/i);
  });

test("AGENTS.md wins over CLAUDE.md, and a link falls back to the real file", async () => {
  put({ "AGENTS.md": "A", "CLAUDE.md": "C", "sub/CLAUDE.md": "SUB" });
  const { guidance } = await import("../features/workspace.ts");
  const both = { files: ["AGENTS.md", "CLAUDE.md"] };
  const found = async (at: string, o = {}) =>
    (await guidance(at, undefined, o)).map((l) => JSON.parse(l).content);
  assert.deepEqual(await found("sub", both), ["A", "SUB"]);
  assert.deepEqual(await found("sub"), ["A"]);
  fs.rmSync("AGENTS.md");
  fs.symlinkSync("CLAUDE.md", "AGENTS.md");
  assert.deepEqual(await found("", both), ["C"]);
});

const graph = (file = "check.sh") =>
  JSON.stringify({
    version: 1,
    entry: "tests",
    required: ["tests"],
    limits: { repairs: 1 },
    nodes: {
      tests: { type: "command", argv: ["bash", file], on: { pass: "done", fail: "repair" } },
      repair: { type: "repair", on: { changed: "tests" } },
      done: { type: "success" },
    },
  });
test("setup uses a verification graph while its file exists", () => {
  put({ "package.json": '{"scripts":{"test":"x"}}', "checks.json": '{"not":"a graph"}' });
  assert.deepEqual(setUp(store).testCommand, ["npm", "test"]);
  put({ "checks.json": graph() });
  assert.equal(setUp(store).verificationGraph, undefined);
  let p = setUp(store, { graph: "checks.json" });
  assert.equal(p.testCommand, undefined);
  assert.equal(p.features!.test_feedback, undefined);
  assert.match(summary(store, p), /graph in checks\.json[\s\S]*tests: bash check\.sh/);
  assert.ok(loadConfig(store).options.verificationGraph);
  assert.equal(setUp(store).verificationGraph, path.join(root, "checks.json"));
  put({ "checks.json": graph("other.sh") });
  assert.throws(() => loadConfig(store), /changed since you agreed[\s\S]*--graph checks\.json/);
  setUp(store);
  assert.throws(() => loadConfig(store), /changed since/);
  fs.rmSync("checks.json");
  assert.throws(() => loadConfig(store), /keel setup/);
  p = setUp(store);
  assert.deepEqual(
    [p.verificationGraph, p.testCommand, p.features!.verification_graph],
    [undefined, ["npm", "test"], undefined],
  );
  assert.throws(() => setUp(store, { graph: "missing.json" }));
  put({ "checks.json": graph() });
  fs.rmSync(store.file("profile.json"));
  p = setUp(store);
  assert.equal(p.verificationGraph, undefined);
  assert.match(summary(store, p), /keel setup --graph checks\.json/);
});

test("a graph in a conversation skips questions, repairs, and remembers unchecked changes", async () => {
  put({
    "a.txt": "bad\n",
    "checks.json": graph(),
    "check.sh": 'echo "ran $MY_TOKEN" >> ../runs; grep -q good a.txt',
  });
  setUp(store, { graph: "checks.json" });
  const file = store.file("profile.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(file, "utf8")),
      model: "fake",
      connection: "openai",
    }),
  );
  const config = loadConfig(store);
  config.options.guard = new Guard(
    root,
    { write: [".."] },
    { ...process.env, MY_TOKEN: "leak" },
    path.join(dir, "home"),
    async () => ({ allow: true }),
  );
  const chat = new Chat(config, store, {});
  const runs = () =>
    (fs.existsSync("../runs") ? fs.readFileSync("../runs", "utf8") : "").split("\n").length - 1;
  const write = (content: string, id: string) =>
    use("bash", { command: `echo ${content} > a.txt` }, id);
  script = [{ content: "A file." }];
  await chat.send("What is this?");
  assert.equal(runs(), 0);
  script = [write("worse", "1"), { content: "Done." }, write("good", "2"), { content: "Fixed." }];
  let turn = await chat.send("Fix it");
  assert.deepEqual(
    [turn.termination, turn.output, turn.graph?.repairs, runs()],
    ["model_finished", "Fixed.", 1, 2],
  );
  assert.doesNotMatch(fs.readFileSync("../runs", "utf8"), /leak/);
  script = [write("bad", "3"), { content: "Done." }, { content: "Still done." }];
  turn = await chat.send("Change it");
  assert.match(turn.termination, /^verification_/);
  assert.ok(chat.conversation.unverified);
  const before = runs();
  script = [{ content: "Because it is bad." }];
  assert.equal((await chat.send("Why?")).termination, "model_finished");
  assert.equal(runs(), before);
  assert.ok(chat.conversation.unverified);
  assert.deepEqual(
    new Chat(config, store, {}, store.load(chat.saved.id)).conversation.unverified,
    chat.conversation.unverified,
  );
  script = [write("good", "4"), { content: "Good now." }];
  assert.equal((await chat.send("Fix it")).termination, "model_finished");
  assert.equal(chat.conversation.unverified, undefined);
  assert.equal(store.loadUnverified(chat.saved.id), undefined);
  assert.doesNotMatch(
    fs.readFileSync(path.join(store.folder, "sessions", chat.saved.id + ".json"), "utf8"),
    /baseline/,
  );
});

test("a graph that only watches can't stop a message", async () => {
  put({ "a.txt": "good\n", "checks.json": graph(), "check.sh": "grep -q good a.txt" });
  setUp(store, { graph: "checks.json" });
  const file = store.file("profile.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved.features.verification_graph = { ...saved.features.verification_graph, control: "observe" };
  fs.writeFileSync(file, JSON.stringify({ ...saved, model: "fake", connection: "openai" }));
  const chat = new Chat(loadConfig(store), store, {});
  script = [use("bash", { command: "echo good again > a.txt" }, "1"), { content: "Done." }];
  assert.equal((await chat.send("Change it")).termination, "model_finished");
  assert.equal(chat.conversation.unverified, undefined);
  // Git can no longer list the files.
  script = [use("bash", { command: "echo bad > .git/HEAD" }, "2"), { content: "Broken." }];
  const turn = await chat.send("Break it");
  assert.deepEqual([turn.termination, turn.output], ["model_finished", "Broken."]);
});

test("a file that is not valid JSON is named, with what the parser said", () => {
  put({ "bad.json": "{oops", "good.json": '{"model":"fake"}' });
  const named = (file: string) => (e: Error) =>
    e.message.includes(file + " is not valid JSON: ") &&
    /JSON at position 1|Expected property name/.test(e.message);
  const bad = path.join(root, "bad.json");
  assert.throws(() => configure(["--config", "bad.json"], {}), named("bad.json")); // agent.ts --config
  assert.throws(() => configure(["--graph", "bad.json"], {}), named(bad)); // agent.ts --graph
  assert.throws(() => loadConfig(store, "bad.json"), named("bad.json")); // keel --profile
  assert.throws(() => setUp(store, { graph: "bad.json" }), named(bad)); // keel setup --graph
  const graphScript = path.join(import.meta.dirname, "../scripts/graph.ts"); // npm run graph
  const run = spawnSync(process.execPath, [graphScript, "bad.json"], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.ok(named("bad.json")(Error(run.stderr)), run.stderr);
  for (const name of ["profile.json", "settings.json"]) {
    const file = store.file(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{oops");
  }
  assert.throws(() => loadSettings(store), named(store.file("settings.json")));
  assert.throws(() => setUp(store), named(store.file("profile.json")));
  assert.throws(() => loadConfig(store), named(store.file("profile.json")));
});

test("setup says what will happen to your personal file, and a run does the same", async () => {
  const file = path.join(process.env.KEEL_HOME!, "AGENTS.md");
  const p = setUp(store);
  const line = () => /^Personal: +(.*)$/m.exec(summary(store, p))![1];
  assert.equal(line(), "none found. Add an AGENTS.md at " + file);
  assert.equal(personalGuidance(), undefined);

  const full = 256 * 1024;
  const cases: [
    string,
    string | Buffer,
    string,
    { size: number; truncated: boolean } | undefined,
  ][] = [
    ["empty", "", " (ignored: empty)", undefined],
    ["normal", "RULE", "", { size: 4, truncated: false }],
    ["longest kept whole", "x".repeat(4000), "", { size: 4000, truncated: false }],
    [
      "one over",
      "x".repeat(4001),
      " (found, truncated to 4,000 characters)",
      { size: 4000, truncated: true },
    ],
    [
      "largest read",
      "x".repeat(full),
      " (found, truncated to 4,000 characters)",
      { size: 4000, truncated: true },
    ],
    ["too large", "x".repeat(full + 1), " (ignored: over 256 KB)", undefined],
    ["null byte", "a\0b", " (ignored: not UTF-8 text)", undefined],
    ["not UTF-8", Buffer.from([0x61, 0xff, 0xfe]), " (ignored: not UTF-8 text)", undefined],
  ];
  for (const [name, content, status, expected] of cases) {
    fs.writeFileSync(file, content);
    assert.equal(line(), file + status, name);
    const got = personalGuidance();
    assert.deepEqual(got && { size: got.content.length, truncated: got.truncated }, expected, name);
  }

  fs.writeFileSync(file, "RULE");
  p.features!.personal_instructions = false;
  assert.equal(line(), file + " (switched off for this project)");

  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(line(), file + " (ignored: not a regular file)");
  assert.equal(personalGuidance(), undefined);
});

test("a personal file can be a link, such as one into a dotfiles folder", async () => {
  const p = setUp(store);
  const file = path.join(process.env.KEEL_HOME!, "AGENTS.md");
  const target = path.join(dir, "dotfiles.md");
  fs.symlinkSync(target, file);
  assert.match(summary(store, p), /^Personal: +none found/m);
  assert.equal(personalGuidance(), undefined);
  fs.writeFileSync(target, "LINKED_RULE");
  assert.ok(summary(store, p).includes(`Personal:      ${file}\n`));
  assert.deepEqual(personalGuidance(), {
    file,
    content: "LINKED_RULE",
    truncated: false,
  });
});
