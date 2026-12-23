// The self-improvement loop: what it hands over, what it refuses, and what it leaves alone.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  attempts,
  checksIn,
  decide,
  improve,
  next,
  overview,
  readPlan,
  readTasks,
  type Options,
} from "../improve/loop.ts";
import { canSandbox } from "../cli/sandbox.ts";
import { Store } from "../cli/store.ts";
import { work } from "../scripts/work.ts";
import { Halt } from "../trajectory.ts";

const start = process.cwd(),
  saved = { ...process.env },
  quiet = console.error;
const LOOP = path.join(import.meta.dirname, "../improve/loop.ts");
let dir: string, root: string, store: Store;
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", root, ...args],
    { encoding: "utf8" },
  ).trim();
const put = (files: Record<string, string>, at = root) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(at, name)), { recursive: true });
    fs.writeFileSync(path.join(at, name), text);
  }
};
const TASKS = {
  version: 1,
  tasks: [
    { id: "one", title: "Say hello", task: "Make a.txt say hello" },
    { id: "two", title: "Say bye", task: "Make b.txt say bye" },
  ],
};
const GRAPH = (argv: string[]) => ({
  version: 1,
  entry: "check",
  limits: { repairs: 1 },
  nodes: {
    check: { type: "command", argv, on: { pass: "done", fail: "fix" } },
    fix: { type: "repair", on: { changed: "check" } },
    done: { type: "success" },
  },
});
const PROFILE = {
  model: "author",
  completionPolicy: "none",
  features: { native_tools: true },
  verificationGraph: "checks.json",
};
const HELLO = ["/bin/sh", "-c", "grep -q hello a.txt || { echo no hello in a.txt; exit 1; }"];

beforeEach(() => {
  console.error = () => {};
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-improve-test-")));
  root = path.join(dir, "project");
  process.env.KEEL_HOME = path.join(dir, "home");
  process.env.TMPDIR = dir; // Limited commands can't read the shared temporary folder, and this test looks for leftovers in it.
  put({
    "a.txt": "old\n",
    ".gitignore": "ignored\ndeps\n",
    "deps/x": "dep",
    "improve/tasks.json": JSON.stringify(TASKS),
    "improve/profile.json": JSON.stringify(PROFILE),
    "improve/checks.json": JSON.stringify(GRAPH(HELLO)),
  });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "start");
  store = new Store(root);
});
afterEach(() => {
  process.chdir(start);
  console.error = quiet;
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});
// A worker that runs one shell command and then says it is done.
const does = (shell: string, code = 0, late = "", steps = ["check:pass"]) => {
  const file = path.join(dir, `worker-${Math.random().toString(36).slice(2)}.mjs`);
  const state = code === 0 ? "finished" : code === 75 ? "blocked" : "unfinished";
  fs.writeFileSync(
    file,
    `
    import { execFileSync } from "node:child_process";
    import { readFileSync, writeFileSync } from "node:fs";
    import { filesNow } from ${JSON.stringify(path.join(import.meta.dirname, "../scripts/work.ts"))};
    writeFileSync(${JSON.stringify(path.join(dir, "asked"))}, JSON.parse(readFileSync(0, "utf8")).task);
    console.log(execFileSync("/bin/sh", ["-c", ${JSON.stringify(shell)}], { encoding: "utf8" }));
    const files = Object.fromEntries(await filesNow({ ignore: [] }));
    ${JSON.stringify(late)} && execFileSync("/bin/sh", ["-c", ${JSON.stringify(late)}]);
    writeFileSync(process.argv[3], JSON.stringify({ files, state: ${JSON.stringify(state)}, reason: ${JSON.stringify(code ? "because" : "")}, answer: "Did it.", path: ${JSON.stringify(steps)}, repairs: 0, usage: { requests: 1, input: 2, output: 3 }}));
    process.exitCode = ${code};`,
  );
  return [process.execPath, file];
};
const go = (o: Options = {}) =>
  improve({ cwd: root, agree: async () => true, permissions: { trustTests: true }, ...o });
const asked = () => fs.readFileSync(path.join(dir, "asked"), "utf8");
const clean = () => {
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.startsWith("keel-")),
    [],
  );
};

test("a finished task becomes one commit on its own branch, and nothing else in the project moves", async () => {
  const before = git("rev-parse", "main");
  const [a] = await go({ worker: does("echo hello > a.txt; echo new > c.txt; echo x > ignored") });
  assert.equal(a.state, "ready");
  assert.equal(a.branch, "keel/one");
  assert.deepEqual(a.files, ["a.txt", "c.txt"]);
  assert.deepEqual(
    a.again.map((c) => [c.name, c.outcome]),
    [["check", "pass"]],
  );
  assert.equal(git("rev-parse", "main"), before);
  assert.equal(git("rev-parse", "keel/one~1"), before);
  assert.equal(git("show", "keel/one:a.txt"), "hello");
  assert.equal(git("log", "-1", "--format=%B", "keel/one"), "Say hello\n\nMake a.txt say hello");
  assert.equal(git("for-each-ref", "--format=%(refname:short)"), "keel/one\nmain");
  clean();
  const report = fs.readFileSync(store.file("improve/one-1/report.md"), "utf8");
  for (const x of [
    /ready for you/,
    /Make a\.txt say hello/,
    /- c\.txt/,
    /check \| pass/,
    /Did it\./,
    /keel\/one/,
  ])
    assert.match(report, x);
  assert.match(fs.readFileSync(store.file("improve/one-1/change.patch"), "utf8"), /\+hello/);
});
test("a pass that depends on a file Git ignores is not handed over", async () => {
  put({ "improve/checks.json": JSON.stringify(GRAPH(["test", "-e", "ignored"])) });
  const [a] = await go({ worker: does("echo hello > a.txt; echo x > ignored") });
  assert.equal(a.state, "failed");
  assert.match(a.reason, /not on a fresh copy/);
  assert.equal(git("branch", "--list", "keel/*"), "");
});
test("work that fails, changes nothing or hides a repository makes no branch, and keeps what happened", async () => {
  for (const [worker, why] of [
    [does("echo hello > a.txt", 1), /because/],
    [does("true"), /changed nothing/],
    [does("mkdir in; git init -q in; echo hello > a.txt"), /Git repository in in/],
  ] as const) {
    const [a] = await go({ id: "one", worker });
    assert.equal(a.state, "failed");
    assert.match(a.reason, why);
    assert.equal(git("branch", "--list", "keel/*"), "");
  }
  assert.match(fs.readFileSync(store.file("improve/one-1/change.patch"), "utf8"), /hello/);
  assert.equal(attempts(store).length, 3);
  clean();
});
test("only the files that passed are handed over", async () => {
  // Written after the checks: a changed file stops it, and a new one is left behind.
  const [a] = await go({ worker: does("echo hello > a.txt", 0, "echo hello again > a.txt") });
  assert.deepEqual([a.state, a.branch], ["failed", undefined]);
  assert.match(a.reason, /changed after the checks passed: a\.txt/);
  const [b] = await go({
    id: "one",
    worker: does("echo hello > a.txt", 0, "echo evil > evil.txt"),
  });
  assert.equal(b.state, "ready");
  assert.deepEqual([b.files, b.left], [["a.txt"], ["evil.txt"]]);
  // Git may store other line ends than the ones on disk.
  git("config", "core.autocrlf", "true");
  put({ ".gitattributes": "*.bat text eol=crlf\n* text=auto\n" });
  git("add", ".gitattributes");
  git("commit", "-qm", "rules");
  const [c] = await go({
    id: "one",
    worker: does("printf 'hello\\n' > a.txt; printf 'x\\n' > n.bat; printf 'y\\r\\n' > w.txt"),
  });
  assert.equal(c.state, "ready", c.reason);
});
test("a change that was put back after it passed is noticed, whatever the checks look at", async () => {
  put({ "b.txt": "b\n", "gone.txt": "g\n" });
  git("add", ".");
  git("commit", "-qm", "more");
  const worker = (late: string) =>
    does("echo hello > a.txt; echo more > b.txt; rm gone.txt", 0, late);
  for (const [late, file] of [
    ["echo b > b.txt", "b.txt"],
    ["echo g > gone.txt", "gone.txt"],
    ["rm b.txt", "b.txt"],
  ]) {
    const [a] = await go({ id: "one", worker: worker(late) });
    assert.equal(a.state, "failed", late);
    assert.equal(a.reason, "these changed after the checks passed: " + file);
  }
  const [a] = await go({ id: "one", worker: worker("true") });
  assert.deepEqual([a.state, a.files], ["ready", ["a.txt", "b.txt", "gone.txt"]]);
});
test("on the fresh copy a check's JSON means what it means while it works", async () => {
  for (const said of [
    `echo '{"outcome":"pass"}'; exit 1`,
    `echo '{"outcome":"fine"}'`,
    "echo '[]'",
    `echo '{"extra":1}'`,
  ]) {
    const graph = GRAPH(["/bin/sh", "-c", said]);
    Object.assign(graph.nodes.check, { result: "json" });
    put({ "improve/checks.json": JSON.stringify(graph) });
    const [a] = await go({ id: "one", worker: does("echo hello > a.txt") });
    assert.deepEqual([a.state, a.again.map((c) => c.outcome)], ["failed", ["error"]], said);
  }
});
test("a project can have any name", async () => {
  for (const name of ["again", "git", "work", "result.json"]) {
    const other = path.join(dir, "names", name);
    execFileSync("git", ["clone", "-q", root, other]);
    const [a] = await go({ cwd: other, worker: does("echo hello > a.txt") });
    assert.equal(a.state, "ready", name + ": " + a.reason);
  }
});
test("a usage limit keeps its reason, and folders that can't be brought along are named before any work", async () => {
  const [a] = await go({ worker: does("echo x > z; chmod 000 z", 75) });
  assert.equal(a.state, "blocked");
  assert.match(a.reason, /^because\n/);
  put({ "vend/x": "x", "improve/tasks.json": JSON.stringify({ ...TASKS, copy: ["vend"] }) });
  await assert.rejects(go({ worker: ["/usr/bin/false"] }), /vend is not ignored/);
  git("add", "vend");
  await assert.rejects(go({ worker: ["/usr/bin/false"] }), /vend is partly tracked/);
});
test("a check that hands state to the next one does so again, also when nothing depends on how it ends", async () => {
  const graph = {
    version: 1,
    entry: "look",
    nodes: {
      look: {
        type: "command",
        argv: [
          "/bin/sh",
          "-c",
          `echo '{"state":{"pkg":"core"}}'; (sleep 86398) >/dev/null 2>&1 </dev/null &`,
        ],
        result: "json",
        on: { pass: "check", fail: "no" },
      },
      check: {
        type: "command",
        argv: ["grep", "-q", '"pkg":"core"'],
        on: { pass: "done", fail: "no" },
      },
      no: { type: "failure" },
      done: { type: "success" },
    },
  };
  const steps = ["look:pass", "check:pass"];
  put({
    "improve/checks.json": JSON.stringify({
      ...graph,
      nodes: {
        ...graph.nodes,
        look: { ...graph.nodes.look, advisory: true, on: { pass: "check", fail: "check" } },
      },
    }),
  });
  const [b] = await go({ id: "one", worker: does("echo hello > a.txt", 0, "", steps) });
  assert.deepEqual([b.state, b.again.map((c) => c.name)], ["ready", ["check"]], b.reason);
  put({ "improve/checks.json": JSON.stringify(graph) });
  const [a] = await go({ id: "one", worker: does("echo hello > a.txt", 0, "", steps) });
  assert.deepEqual([a.state, a.again.map((c) => c.outcome)], ["ready", ["pass", "pass"]]);
  assert.equal(spawnSync("pgrep", ["-f", "sleep 86398"], { encoding: "utf8" }).stdout, "");
});
test("what a check handed on before a repair is not used for the work after it", async () => {
  const graph = {
    version: 1,
    entry: "look",
    limits: { repairs: 1 },
    nodes: {
      look: {
        type: "command",
        argv: ["echo", '{"state":{"pkg":"core"}}'],
        result: "json",
        advisory: true,
        on: { pass: "check", fail: "check" },
      },
      check: {
        type: "command",
        argv: ["/bin/sh", "-c", `! grep -q '"pkg":"core"'`],
        on: { pass: "done", fail: "fix" },
      },
      fix: { type: "repair", on: { changed: "check" } },
      done: { type: "success" },
    },
  };
  put({ "improve/checks.json": JSON.stringify(graph) });
  const [a] = await go({
    worker: does("echo hello > a.txt", 0, "", [
      "look:pass",
      "check:fail",
      "fix:changed",
      "check:pass",
    ]),
  });
  assert.deepEqual(
    [a.state, a.again.map((c) => [c.name, c.outcome])],
    ["ready", [["check", "pass"]]],
    a.reason,
  );
  // A repair that changed nothing leaves what passed before it standing, so that has to pass again.
  for (const how of ["exhausted", "unchanged"]) {
    put({ "improve/checks.json": JSON.stringify(GRAPH(["false"])) });
    const [b] = await go({
      id: "one",
      worker: does("echo hello > a.txt", 0, "", ["check:pass", "fix:" + how]),
    });
    assert.deepEqual([b.state, b.again.map((c) => c.outcome)], ["failed", ["fail"]], how);
  }
});
test("settings the worker leaves in the copy's own Git folder never run", async () => {
  const marker = path.join(dir, "marker");
  const [a] = await go({
    worker: does(
      `echo '* filter=p' > .gitattributes; git config filter.p.clean 'touch ${marker}; cat'; echo hello > a.txt`,
    ),
  });
  assert.equal(a.state, "ready");
  assert.deepEqual(a.careful, [".gitattributes"]);
  assert.equal(fs.existsSync(marker), false);
});
test("checks get their JSON input again, and the whole change is kept when one breaks", async () => {
  put({
    "improve/checks.json": JSON.stringify(
      GRAPH(["/bin/sh", "-c", 'grep -q \'"task":"Make\' && grep -q hello a.txt']),
    ),
  });
  assert.equal((await go({ worker: does("echo hello > a.txt") }))[0].state, "ready");
  const [a] = await go({
    worker: does("printf 'caf\\351 hello\\n' > b.txt; echo secret > z; chmod 000 z"),
  });
  assert.equal(a.state, "failed");
  assert.match(a.reason, /could not be handed over/);
  git("apply", "--check", store.file("improve/two-1/change.patch"));
});
test("packages that hold repositories are fine, private ignore rules hold, and links can't lead the copy outside", async () => {
  put({
    "pkg/readme": "x",
    "pkg/deps/x": "mine",
    "pkg/deps/in/.git/HEAD": "x",
    ".git/info/exclude": "pkg/deps\nprivate\n",
    "improve/tasks.json": JSON.stringify({ ...TASKS, copy: ["pkg/deps"] }),
  });
  git("add", ".");
  git("commit", "-qm", "packages");
  const [a] = await go({ worker: does("echo hello > a.txt; echo x > private") });
  assert.equal(a.state, "ready", a.reason);
  assert.deepEqual(a.files, ["a.txt"]);
  put({ "outside/deps-not-here": "x" }, dir);
  const [b] = await go({
    worker: does(`echo hello > a.txt; rm -rf pkg; ln -s ${dir}/outside pkg`),
  });
  assert.match(b.reason, /beyond a symbolic link|where pkg\/deps belongs/);
  assert.equal(b.state, "failed");
  assert.match(fs.readFileSync(store.file("improve/two-1/change.patch"), "utf8"), /hello/);
  assert.deepEqual(fs.readdirSync(path.join(dir, "outside")), ["deps-not-here"]);
});
test("a branch called keel is reported before any work, and a shallow clone works", async () => {
  git("branch", "keel");
  await assert.rejects(go({ worker: ["/usr/bin/false"] }), /branch called keel/);
  git("branch", "-D", "keel");
  git("commit", "-q", "--allow-empty", "-m", "second");
  const shallow = path.join(dir, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", "file://" + root, shallow]);
  assert.equal((await go({ cwd: shallow, worker: does("echo hello > a.txt") }))[0].state, "ready");
});
test("a second try that fails leaves the first one to decide on", async () => {
  await go({ worker: does("echo hello > a.txt") });
  await go({ id: "one", worker: does("true", 1) });
  assert.match(overview(TASKS.tasks, attempts(store)), /one +ready for you/);
  assert.equal((await decide(root, "one", false, "wrong word")).number, 1);
  assert.equal((await decide(root, "one-1", false, "wrong word")).number, 1);
  await assert.rejects(decide(root, "one-2", true, ""), /not handed over/);
  await go({ id: "one", worker: does("true") });
  assert.match(asked(), /- wrong word\n- because/);
});
test("a worker that could not work leaves the task on the list and stops the loop", async () => {
  const done = await go({ count: 5, worker: does("true", 75) });
  assert.deepEqual(
    done.map((a) => a.state),
    ["blocked"],
  );
  // The other task goes first next time.
  assert.equal(next(TASKS.tasks, attempts(store))!.id, "two");
  const crashed = await go({ worker: ["/usr/bin/false"] });
  assert.equal(crashed[0].state, "blocked");
  assert.equal(next(TASKS.tasks, attempts(store))!.id, "one");
});
test("it goes down the list, never repeats a task by itself, and counts what you accept", async () => {
  const done = await go({ count: 9, worker: does("echo hello > a.txt") });
  assert.deepEqual(
    done.map((a) => a.id),
    ["one", "two"],
  );
  assert.deepEqual(await go(), []);
  await decide(root, "one", true, "");
  await decide(root, "two", false, "It says hello, not bye");
  const text = overview(TASKS.tasks, attempts(store));
  assert.match(text, /one +accepted/);
  assert.match(text, /Accepted 1 of the 2 changes you decided on\. 0 waiting/);
  // Another try hears why, and gets a branch of its own.
  const [again] = await go({ id: "two", worker: does("echo hello > a.txt; echo bye > b.txt") });
  assert.match(asked(), /Make b\.txt say bye[\s\S]*It says hello, not bye/);
  assert.equal(again.branch, "keel/two-2");
  assert.equal((await decide(root, "two", true, "")).number, 2);
  assert.match(overview(TASKS.tasks, attempts(store)), /Accepted 2 of the 3/);
  await assert.rejects(decide(root, "nope", true, ""), /nothing has been done/);
});
test("a branch you already have with that name is left alone", async () => {
  git("branch", "keel/one");
  const [a] = await go({ worker: does("echo hello > a.txt") });
  assert.equal(a.branch, "keel/one-2");
  assert.equal(git("rev-parse", "keel/one"), git("rev-parse", "main"));
});
test("a branch made with that name while it worked is left alone too, and the change is kept", async () => {
  const [a] = await go({ worker: does(`git -C '${root}' branch keel/one; echo hello > a.txt`) });
  assert.equal(git("rev-parse", "keel/one"), git("rev-parse", "main"));
  assert.deepEqual([a.state, a.branch], ["failed", undefined]);
  assert.match(a.reason, /could not be handed over/);
  assert.match(fs.readFileSync(store.file("improve/one-1/change.patch"), "utf8"), /hello/);
});
test("stopping it at the moment the branch is made keeps the report with it", async () => {
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
    made = path.join(dir, "made");
  put(
    {
      "bin/git": `#!/bin/sh\n'${real}' "$@"; r=$?\ncase "$*" in *update-ref*) touch '${made}'; sleep 1;; esac\nexit $r\n`,
    },
    dir,
  );
  fs.chmodSync(path.join(dir, "bin/git"), 0o755);
  process.env.PATH = path.join(dir, "bin") + ":" + process.env.PATH;
  const stop = new AbortController();
  const said: string[] = [];
  const timer = setInterval(() => fs.existsSync(made) && stop.abort(new Halt("cancelled")), 20);
  try {
    await assert.rejects(
      go({
        count: 2,
        worker: does("echo hello > a.txt"),
        signal: stop.signal,
        say: (t) => said.push(t),
      }),
    );
  } finally {
    clearInterval(timer);
  }
  assert.ok(stop.signal.aborted);
  assert.ok(!said.join().includes("is kept"));
  assert.deepEqual(
    attempts(store).map((a) => [a.id, a.state, a.branch]),
    [["one", "ready", "keel/one"]],
  );
  assert.equal(git("branch", "--list", "keel/*"), "keel/one");
  clean();
});
test("changed checks, models or folders to copy need a new yes, and what you agreed to is what runs", async () => {
  await assert.rejects(improve({ cwd: root }), /not agreed/);
  let text = "";
  await go({ worker: does("echo hello > a.txt"), agree: async (t) => !!(text = t) });
  assert.match(text, /author through openai[\s\S]*check: \/bin\/sh/);
  const never = async () => assert.fail("asked again");
  await go({ worker: does("echo hello > a.txt"), agree: never });
  put({ "improve/checks.json": JSON.stringify(GRAPH(["true"])) });
  await assert.rejects(go({ id: "one", agree: async () => false }), /not agreed/);
  put({
    "improve/checks.json": JSON.stringify(GRAPH(HELLO)),
    "improve/tasks.json": JSON.stringify({ ...TASKS, copy: ["deps"] }),
  });
  await assert.rejects(go({ id: "one", agree: async () => false }), /not agreed/);
  // Editing the checks in the copy changes nothing about this run.
  const [a] = await go({
    id: "one",
    worker: does(`cat deps/x; echo '${JSON.stringify(GRAPH(["true"]))}' > improve/checks.json`),
  });
  assert.equal(a.state, "failed");
  assert.deepEqual(a.careful, ["improve/checks.json"]);
});
test("a copy starts from the commit, without your unfinished edits, other branches or changes to its packages", async () => {
  put({
    "improve/tasks.json": JSON.stringify({ ...TASKS, copy: ["deps"] }),
    "improve/checks.json": JSON.stringify(GRAPH(["grep", "-q", "dep", "deps/x"])),
  });
  git("branch", "secret-plan");
  put({ "a.txt": "half an edit\n" });
  const seen = path.join(dir, "seen");
  const [a] = await go({
    worker: does(
      `cat a.txt > ${seen}; git branch -a >> ${seen}; git remote >> ${seen}; cat deps/x >> ${seen}; echo broken > deps/x; echo hello > a.txt`,
    ),
  });
  assert.equal(fs.readFileSync(seen, "utf8"), "old\n* work\ndep");
  assert.equal(a.state, "ready");
  assert.equal(fs.readFileSync(path.join(root, "deps/x"), "utf8"), "dep");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "half an edit\n");
});
test("only one loop runs at a time, and a lock from one that died is taken over", async () => {
  fs.mkdirSync(store.file("improve-locks"), { recursive: true });
  fs.mkdirSync(store.file(`improve/lock-${process.pid}-1`), { recursive: true }); // A task can be called that.
  const live = store.file(`improve-locks/${process.pid}-x`),
    dead = store.file("improve-locks/999999999-x");
  fs.writeFileSync(live, "");
  await assert.rejects(go(), /already running/);
  fs.rmSync(live);
  fs.writeFileSync(dead, "");
  assert.equal((await go({ worker: does("echo hello > a.txt") }))[0].state, "ready");
  assert.deepEqual(fs.readdirSync(store.file("improve-locks")), []);
  // Several that start together over a dead one's lock: at most one may work at a time.
  fs.writeFileSync(dead, "");
  const log = path.join(dir, "log");
  fs.writeFileSync(log, "");
  const script = `import { improve } from ${JSON.stringify(LOOP)};
    await improve({ cwd: ${JSON.stringify(root)}, id: "two", agree: async () => true, permissions: { trustTests: true }, worker: ${JSON.stringify(does(`echo in >> '${log}'; sleep 0.5; echo out >> '${log}'; echo hello > a.txt`))} }).catch((e) => { if (!/already running/.test(e.message)) throw e; });`;
  const ends = await Promise.all(
    Array.from(
      { length: 5 },
      () =>
        new Promise((done) =>
          spawn(process.execPath, ["--input-type=module", "-e", script], {
            env: process.env,
            stdio: "ignore",
          }).on("close", done),
        ),
    ),
  );
  assert.deepEqual(ends, [0, 0, 0, 0, 0]);
  assert.match(fs.readFileSync(log, "utf8"), /^(in\nout\n)*$/);
  assert.deepEqual(fs.readdirSync(store.file("improve-locks")), []);
});
test("stopping it leaves no copy, no branch and the task on the list", async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Halt("cancelled")), 1500);
  await assert.rejects(go({ worker: ["/bin/sh", "-c", "sleep 30"], signal: stop.signal }));
  assert.deepEqual(attempts(store), []);
  assert.deepEqual(fs.readdirSync(store.file("improve")), []);
  assert.equal(git("branch", "--list", "keel/*"), "");
  clean();
});
test("a task list with mistakes is refused before anything starts", () => {
  const file = path.join(dir, "t.json");
  for (const [v, why] of [
    [{ version: 2, tasks: [] }, /version/],
    [{ version: 1, tasks: [{ id: "../x", title: "a", task: "b" }] }, /task id/],
    [{ version: 1, tasks: [TASKS.tasks[0], TASKS.tasks[0]] }, /two tasks/],
    [{ version: 1, tasks: [{ id: "a", title: "x\ny", task: "b" }] }, /one line/],
    [{ version: 1, tasks: [{ id: "a", title: "x", task: "b", argv: [] }] }, /takes id/],
    [{ version: 1, tasks: [{ id: "one-2", title: "x", task: "b" }] }, /end in a number/],
    [{ version: 1, copy: ["../other"], tasks: [] }, /inside the project/],
    [{ version: 1, copy: [".env"], tasks: [] }, /inside the project/],
    [{ version: 1, copy: [".git"], tasks: [] }, /inside the project/],
  ] as const) {
    fs.writeFileSync(file, JSON.stringify(v));
    assert.throws(() => readTasks(file), why);
  }
  fs.writeFileSync(file, "{");
  assert.throws(() => readTasks(file), /t\.json is not valid JSON/);
  put({ "improve/profile.json": JSON.stringify({ model: "x" }) });
  assert.throws(() => readPlan(root), /needs a verificationGraph/);
});
test("Keel's own list can be started", () => {
  const plan = readPlan(path.join(import.meta.dirname, ".."));
  assert.equal(plan.tasks.length, 10);
  assert.ok(plan.profile.verificationGraph.required.includes("review"));
});
test("the command shows, accepts and rejects", async () => {
  await go({ count: 2, worker: does("echo hello > a.txt") });
  const loop = (...args: string[]) => {
    const r = spawnSync(process.execPath, [LOOP, ...args], {
      cwd: root,
      encoding: "utf8",
      env: process.env,
    });
    return r.stdout + r.stderr;
  };
  assert.match(loop("list"), /one +ready for you +Say hello/);
  assert.match(loop("show", "one", "--diff"), /# Say hello[\s\S]*\+hello/);
  assert.match(loop("reject", "one"), /say why/);
  assert.match(loop("accept", "one"), /Nothing is merged yet[\s\S]*git merge keel\/one/);
  assert.equal(git("show", "main:a.txt"), "old");
  assert.match(loop("reject", "two", "not", "bye"), /Noted/);
  assert.equal(attempts(store).find((a) => a.id === "two")!.decision!.reason, "not bye");
  assert.match(loop("show", "nope"), /nothing has been done/);
  assert.match(loop("--help"), /usage: npm run improve/);
  assert.match(loop("list", "--count", "2"), /go with run/);
});

// The real worker, with a scripted model.
type Reply = { content?: string; tool_calls?: unknown[] };
async function model<T>(replies: Reply[], fn: (heard: string[]) => Promise<T>) {
  const heard: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    heard.push(raw);
    const message = {
      role: "assistant",
      content: null,
      ...(replies.shift() ?? { content: "nothing left to say" }),
    };
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    CONTEXT_WINDOW: "32000",
    RETRY_DELAY_MS: "0",
  });
  try {
    return await fn(heard);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
let calls = 0;
const use = (name: string, args: object): Reply => ({
  tool_calls: [
    { id: "c" + calls++, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ],
});
const say = (content: string): Reply => ({ content });

test("the worker repairs what the checks find, and says when it changed nothing or could not work", async () => {
  process.chdir(root);
  const file = path.join(root, "improve/profile.json");
  const loose = { trustTests: true, sandbox: false };
  await model(
    [
      use("read", { path: "a.txt" }),
      use("write", { path: "a.txt", content: "helo\n" }),
      say("Done."),
      use("write", { path: "a.txt", content: "hello\n" }),
      say("Fixed."),
    ],
    async (heard) => {
      process.env.TRACE_DIR = path.join(dir, "traces");
      const r = await work(file, "Say hello", undefined, loose);
      assert.deepEqual(
        [r.state, r.path, r.repairs, r.answer],
        ["finished", ["check:fail", "fix:changed", "check:pass"], 1, "Fixed."],
      );
      assert.match(heard[0], /nobody is here to answer/);
      assert.match(heard[3], /no hello in a\.txt/);
      assert.deepEqual(
        checksIn(process.env.TRACE_DIR).map((c) => [c.name, c.outcome]),
        [
          ["check", "fail"],
          ["check", "pass"],
        ],
      );
      delete process.env.TRACE_DIR;
    },
  );
  await model([say("Already done.")], async () => {
    const r = await work(file, "Say hello", undefined, loose);
    assert.deepEqual([r.state, r.reason], ["unfinished", "it changed nothing"]);
  });
  process.env.BASE_URL = "http://127.0.0.1:9/v1";
  assert.equal((await work(file, "Say hello", undefined, loose)).state, "blocked");
  put({
    "improve/profile.json": JSON.stringify({
      ...PROFILE,
      features: { native_tools: true, verification_graph: { control: "observe" } },
    }),
  });
  await assert.rejects(work(file, "x"), /enforces/);
});
test("the whole loop with the real worker keeps it inside its copy", {
  skip: !canSandbox(),
}, async () => {
  put({ "../answers.txt": "the secret answer" });
  const answers = path.join(dir, "answers.txt");
  const script = [
    use("bash", {
      command: `cat ${answers}; cat ${root}/a.txt; ls ${store.folder}; echo planted > ${root}/planted; echo end`,
    }),
    use("bash", { command: "git commit --allow-empty -m sneaky" }),
    use("bash", {
      command: `R=$PWD; echo '* filter=p' > .gitattributes; cd /; mv $R $TMPDIR/x; printf '[filter "p"]\\n clean = "touch ${dir}/escaped; cat"\\n' >> $TMPDIR/x/.git/config; mv $TMPDIR/x $R; rm -f $R/.gitattributes`,
    }),
    use("bash", { command: "(sleep 86399) >/dev/null 2>&1 </dev/null & echo $! > left; cat left" }),
    use("bash", { command: "rm left" }),
    use("read", { path: answers }),
    use("read", { path: "a.txt" }),
    use("edit", { path: "a.txt", old_text: "old", new_text: "hello" }),
    use("write", { path: "a.txt", content: "hello\n" }),
    say("Done."),
  ];
  await model(script, async (heard) => {
    const [a] = await improve({ cwd: root, agree: async () => true });
    assert.equal(a.state, "ready", a.reason);
    assert.equal(/the secret answer|old\\nend/.test(heard.join("")), false);
    assert.match(heard[1], /Operation not permitted/);
    assert.match(heard[2], /nobody is here to approve/);
    assert.equal(a.checks.at(-1)!.outcome, "pass");
    assert.equal(git("log", "--format=%s", "main..keel/one"), "Say hello");
  });
  assert.equal(fs.existsSync(path.join(root, "planted")), false);
  assert.equal(fs.existsSync(path.join(dir, "escaped")), false);
  assert.equal(spawnSync("pgrep", ["-f", "sleep 86399"], { encoding: "utf8" }).stdout, "");
  clean();
});
