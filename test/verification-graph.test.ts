import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute, parseArgs } from "../agent.ts";
import { configure, profile, type Options } from "../config.ts";
import { design } from "../eval/design.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { textAdapter } from "../text-mode.ts";
import { changedFiles, revisionOf, snapshot } from "../features/workspace.ts";
import { command as launch } from "../subprocess.ts";
import {
  advance,
  finish,
  glob,
  initial,
  parseGraph,
  repair,
  type Result,
} from "../features/verification-graph.ts";

const cwd = process.cwd(),
  env = { ...process.env },
  fetch = globalThis.fetch,
  examples = new URL("../examples/verification/", import.meta.url);
type Wire = {
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
};
type Json = Record<string, any>;
const requests: Wire[] = [];
let root: string;
const call = (name: string, args: unknown = {}) => ({
  function: { name, arguments: JSON.stringify(args) },
});
const put = (path: string, content: string) =>
  call("bash", { command: `printf %s '${content}' > ${path}` });
function serve(...script: unknown[]) {
  requests.length = 0;
  globalThis.fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const next = script.shift() ?? "done";
    const message =
      typeof next === "string"
        ? { content: next }
        : { tool_calls: Array.isArray(next) ? next : [next] };
    return Response.json({
      choices: [{ message, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 1 },
    });
  };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keel-graph-"));
  process.chdir(root);
  Object.assign(process.env, {
    TRACE: "off",
    MODEL: "fake",
    CONTEXT_WINDOW: "32000",
    RETRY_DELAY_MS: "0",
  });
  delete process.env.USAGE_FILE;
  delete process.env.TRACE_DIR;
  serve();
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
  globalThis.fetch = fetch;
  process.env = { ...env };
});
const js = (code: string) => [process.execPath, "-e", 'const fs=require("fs");' + code];
// Runs are counted outside the workspace, so counting never changes the files being checked.
const count = (name: string) => `fs.appendFileSync(${JSON.stringify(root + "-" + name)},"x");`;
const counted = (name: string) => {
  const file = root + "-" + name;
  const n = existsSync(file) ? readFileSync(file, "utf8").length : 0;
  rmSync(file, { force: true });
  return n;
};
const needs = (file: string, text: string, more = "") =>
  js(
    more +
      `const v=fs.existsSync("${file}")?fs.readFileSync("${file}","utf8"):"";if(v!=="${text}"){console.log("WANT ${text} in ${file}");process.exit(1)}`,
  );
const command = (argv: string[], on: Json, extra: Json = {}) => ({
  type: "command",
  argv,
  on,
  ...extra,
});
const loop = (tests: Json, extra: Json = {}): Json => ({
  version: 1,
  entry: "tests",
  nodes: { tests, repair: { type: "repair", on: { changed: "tests" } }, done: { type: "success" } },
  ...extra,
});
const basic = (argv: string[], node: Json = {}, extra: Json = {}) =>
  loop(command(argv, { pass: "done", fail: "repair" }, node), extra);
const run = (graph: Json | undefined, opts: Options = {}, control = "harness", steps = 20) =>
  execute(nativeAdapter("fake"), "task", steps, parseFeatures("verification_graph"), {
    completionPolicy: "none",
    verificationGraph: graph && parseGraph(graph),
    coding: { verification_graph: { control: control as "harness" } },
    ...opts,
  });
const last = (n: number) => requests[n].messages.at(-1)!.content;
const result = (outcome: string, revision = "a", extra: Partial<Result> = {}): Result => ({
  outcome,
  revision,
  after: revision,
  changed: [],
  exit: 0,
  ms: 1,
  output: "",
  ...extra,
});

test("the examples are valid and express different graphs", () => {
  const files = readdirSync(examples).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 5);
  for (const f of files) parseGraph(JSON.parse(readFileSync(new URL(f, examples), "utf8")));
});
test("broken, unbounded and bypassing graphs are rejected before anything runs", () => {
  const ok = basic(["true"]);
  parseGraph(ok);
  const bad = (change: (g: Json) => void, why: RegExp) => {
    const g = structuredClone(ok);
    change(g);
    assert.throws(() => parseGraph(g), why);
  };
  bad((g) => (g.version = 2), /version/);
  bad((g) => (g.extra = 1), /unknown setting extra/);
  bad((g) => (g.entry = "nope"), /entry/);
  bad((g) => (g.entry = "toString"), /entry/);
  bad((g) => (g.nodes.tests.on.fail = "nope"), /unknown node/);
  bad((g) => (g.nodes.tests.on.fail = "constructor"), /unknown node/);
  bad((g) => delete g.nodes.tests.on.fail, /needs an edge for fail/);
  bad((g) => (g.nodes.tests.on.flaky = "done"), /unknown setting flaky/);
  bad((g) => (g.nodes.tests.exits = { 5: "empty" }), /needs an edge for empty/);
  bad((g) => (g.nodes.tests.exits = { 999: "pass" }), /exit codes/);
  bad((g) => (g.nodes.tests.argv = "npm test"), /argv/);
  bad((g) => (g.nodes.tests.cwd = "../other"), /inside the workspace/);
  bad((g) => (g.nodes.tests.retry = { on: ["pass"], max: 1 }), /other than pass/);
  bad((g) => (g.nodes.tests.retry = { on: ["fail"], max: 99 }), /1 to 5/);
  bad((g) => (g.limits = { transitions: 1e9 }), /1 to 1000/);
  bad((g) => (g.limits = { seconds: Infinity }), /1 to 86400/);
  bad((g) => (g.nodes.spare = { type: "failure" }), /cannot be reached/);
  bad((g) => (g.nodes.done = { type: "failure" }), /no path reaches/);
  bad((g) => (g.nodes.tests.on.fail = "done"), /straight to success|cannot be reached/);
  bad((g) => (g.nodes.repair.on.changed = "done"), /without running a check/);
  bad((g) => (g.nodes.tests.advisory = true), /without running a check/);
  bad((g) => (g.required = ["repair"]), /not a command/);
  bad((g) => (g.nodes.tests.private = true), /must not lead to a repair/);
  bad((g) => {
    g.nodes.lint = command(["true"], { pass: "done", fail: "repair" });
    g.nodes.pick = {
      type: "branch",
      when: { changed: ["docs/**"] },
      on: { matched: "lint", unmatched: "tests" },
    };
    g.entry = "pick";
    g.required = ["tests"];
  }, /without required check tests/);
  assert.throws(
    () =>
      parseGraph(JSON.parse('{"version":1,"entry":"a","nodes":{"__proto__":{"type":"success"}}}')),
    /name/,
  );
});
test("the same recorded results always take the same path", () => {
  const g = parseGraph(
    basic(["true"], { retry: { on: ["timeout"], max: 1 } }, { limits: { repairs: 1 } }),
  );
  const play = () => {
    let s = advance(g, initial(g), "timeout", result("timeout"));
    assert.equal(s.node, "tests");
    s = repair(g, advance(g, s, "fail", result("fail")), "a");
    assert.equal(s.waiting, "a");
    s = advance(g, advance(g, s, "changed"), "pass", result("pass", "b"));
    return finish(g, s, "b");
  };
  assert.deepEqual(play(), play());
  assert.deepEqual(play().end, { result: "passed", reason: "reached done" });
  assert.equal(play().retries, 1);
  let s = repair(g, advance(g, initial(g), "fail", result("fail")), "a");
  s = advance(g, advance(g, s, "changed"), "fail", result("fail", "b"));
  assert.match(repair(g, s, "b").end!.reason, /still failed after 1 repairs/);
  assert.throws(() => advance(g, repair(g, s, "b"), "changed"), /already ended/);
});
test("a check that edits files is not retried as if nothing changed", () => {
  const g = parseGraph(basic(["true"], { retry: { on: ["fail"], max: 3 } }));
  assert.equal(advance(g, initial(g), "fail", result("fail", "a", { after: "b" })).node, "repair");
});
test("globs cross folders only with two stars and include dotfiles", () => {
  for (const [f, p, yes] of [
    ["src/a.ts", "src/**", true],
    ["src/.x/a.ts", "src/**", true],
    [".github/ci.yml", "**/*.yml", true],
    ["a.md", "**/*.md", true],
    ["a/b.md", "*.md", false],
    ["axmd", "a.md", false],
    ["a(1).md", "a(?).md", true],
  ] as const)
    assert.equal(glob(f, p), yes, f + " " + p);
});

test("a failure goes back to the model, and the repaired files are checked again", async () => {
  serve("first try", put("x", "ok"), "second try");
  const r = await run(basic(needs("x", "ok", count("n"))));
  assert.equal(r.termination, "model_finished");
  assert.equal(r.output, "second try");
  assert.match(last(1), /tests: fail, exit 1\nWANT ok in x/);
  assert.equal(counted("n"), 2);
  assert.equal(r.graph!.first, "failed");
  assert.equal(r.graph!.result, "passed");
  assert.equal(r.graph!.repairs, 1);
  assert.deepEqual(r.graph!.path, ["tests:fail", "repair:changed", "tests:pass"]);
  assert.equal(r.verification, "unverified");
});
test("submitting again without a change stops without rerunning the check", async () => {
  serve("one", "two");
  const r = await run(basic(needs("x", "ok", count("n"))));
  assert.equal(r.termination, "verification_failed");
  assert.equal(r.classification, "verification");
  assert.match(r.output, /without changing any files/);
  assert.equal(counted("n"), 1);
});
test("repairs stop at the limit and zero repairs means stop at the first failure", async () => {
  serve("a", put("x", "1"), "b", put("x", "2"), "c");
  const r = await run(basic(needs("x", "ok"), {}, { limits: { repairs: 2 } }));
  assert.equal(r.termination, "verification_failed");
  assert.match(r.output, /after 2 repairs/);
  serve("a");
  const none = await run(basic(needs("x", "ok"), {}, { limits: { repairs: 0 } }));
  assert.equal(none.termination, "verification_failed");
  assert.equal(requests.length, 1);
});
test("timeouts, missing programs and crashed shells are not reported as failing code", async () => {
  const slow = await run(
    loop(
      command(
        js("setTimeout(()=>{},60000)"),
        { pass: "done", fail: "repair", timeout: "slow" },
        { seconds: 1 },
      ),
      {
        nodes: {
          tests: command(
            js("setTimeout(()=>{},60000)"),
            { pass: "done", fail: "repair", timeout: "slow" },
            { seconds: 1 },
          ),
          slow: { type: "failure", message: "too slow" },
          repair: { type: "repair", on: { changed: "tests" } },
          done: { type: "success" },
        },
      },
    ),
  );
  assert.match(slow.output, /too slow/);
  for (const argv of [["no-such-program-here"], ["sh", "-c", "no-such-program-here"]]) {
    const r = await run(basic(argv));
    assert.equal(r.termination, "verification_error");
  }
});
test("a retry is recorded as flaky and does not cost a repair", async () => {
  const flaky = js(
    count("n") +
      `if(fs.readFileSync(${JSON.stringify(root + "-n")},"utf8").length<2)process.exit(1)`,
  );
  const r = await run(basic(flaky, { retry: { on: ["fail"], max: 1 } }));
  assert.equal(r.termination, "model_finished");
  assert.deepEqual(r.graph!.flaky, ["tests"]);
  assert.equal(r.graph!.repairs, 0);
  assert.equal(r.graph!.retries, 1);
  assert.equal(counted("n"), 2);
});
test("the time limit covers all checks together", async () => {
  const wait = js("setTimeout(()=>{},700)");
  const g = basic(wait, {}, { limits: { seconds: 1 } });
  g.nodes.tests.on.pass = "again";
  g.nodes.again = command(wait, { pass: "done", fail: "repair" });
  const r = await run(g);
  assert.equal(r.termination, "verification_limit");
  assert.equal(r.classification, "budget");
});
test("every failure can be collected before one repair, and earlier passes go stale", async () => {
  const g = (required: string[]) => ({
    version: 1,
    entry: "lint",
    required,
    nodes: {
      lint: command(needs("a", "1"), { pass: "tests", fail: "tests" }),
      tests: command(needs("b", "1"), { pass: "any", fail: "any" }),
      any: {
        type: "branch",
        when: { failed: ["lint", "tests"] },
        on: { matched: "repair", unmatched: "done" },
      },
      repair: { type: "repair", on: { changed: "lint" } },
      done: { type: "success" },
    },
  });
  serve("x", [put("a", "1"), put("b", "1")], "y");
  const r = await run(g(["lint", "tests"]));
  assert.equal(r.termination, "model_finished");
  assert.match(last(1), /lint: fail[\s\S]*tests: fail/);
});
test("success is refused when a check swallowed a failure or the files moved after it", async () => {
  const swallow = basic(["false"]);
  swallow.nodes.tests.on.fail = "extra";
  swallow.nodes.extra = command(["true"], { pass: "done", fail: "repair" });
  const r = await run(swallow);
  assert.equal(r.termination, "verification_failed");
  assert.match(r.output, /tests last ended with fail/);
  const moved = basic(["true"], {}, { required: ["tests"] });
  moved.nodes.tests.on.pass = "format";
  moved.nodes.format = command(js('fs.writeFileSync("x","new")'), { pass: "done", fail: "repair" });
  assert.match((await run(moved)).output, /files changed after tests started/);
});
test("branches follow the files this run changed, in Git and outside it", async () => {
  const g = {
    version: 1,
    entry: "ui",
    nodes: {
      ui: {
        type: "branch",
        when: { changed: ["web/**"] },
        on: { matched: "browser", unmatched: "unit" },
      },
      browser: command(["true"], { pass: "unit", fail: "stop" }),
      unit: command(["true"], { pass: "done", fail: "stop" }),
      stop: { type: "failure" },
      done: { type: "success" },
    },
  };
  mkdirSync("web");
  writeFileSync("web/old.css", "already here");
  for (const git of [false, true]) {
    if (git) execFileSync("git", ["init", "-q"]);
    serve(put("other" + git, "1"), "done");
    assert.deepEqual((await run(g)).graph!.path, ["ui:unmatched", "unit:pass"]);
    serve(put("web/new.css", "1" + git), "done");
    assert.deepEqual((await run(g)).graph!.path, ["ui:matched", "browser:pass", "unit:pass"]);
  }
});
test("JSON checks name their own result, share state and cannot call a failure a pass", async () => {
  const script = (v: object, code = 0) =>
    js(`console.log(JSON.stringify(${JSON.stringify(v)}));process.exit(${code})`);
  const g = (argv: string[]) => {
    const x = basic(argv, { result: "json", outcomes: ["docs"] });
    x.nodes.tests.on.docs = "docs";
    x.nodes.docs = {
      type: "repair",
      message: "Only the docs are missing.",
      on: { changed: "tests" },
    };
    return x;
  };
  serve("a", "b");
  await run(g(script({ outcome: "docs", feedback: "write README" })));
  assert.match(last(1), /Only the docs are missing\.[\s\S]*tests: docs, exit 0\nwrite README/);
  for (const bad of [
    script({ outcome: "pass" }, 1),
    script({ outcome: "other" }),
    script({ pass: true }),
    js('console.log("hi")'),
  ])
    assert.equal((await run(g(bad))).termination, "verification_error");
  const shared = basic(script({ state: { risk: "high" } }), { result: "json" });
  shared.nodes.tests.on.pass = "risky";
  shared.nodes.risky = {
    type: "branch",
    when: { state: { risk: "high" } },
    on: { matched: "deep", unmatched: "done" },
  };
  shared.nodes.deep = command(
    js(
      'const s=JSON.parse(fs.readFileSync(0,"utf8"));process.exit(s.state.risk==="high"&&s.answer==="done"&&s.task==="task"?0:1)',
    ),
    { pass: "done", fail: "repair" },
  );
  assert.deepEqual((await run(shared)).graph!.path, ["tests:pass", "risky:matched", "deep:pass"]);
});
test("a private check never reaches the model, its trace or its recording", async () => {
  const g = basic(needs("x", "ok"));
  g.nodes.tests.on.pass = "hidden_gate";
  g.nodes.hidden_gate = command(
    js('console.log("ANSWER-42");process.exit(1)'),
    { pass: "done", fail: "stop" },
    { private: true },
  );
  g.nodes.stop = { type: "failure", message: "rejected" };
  process.env.TRACE = "full";
  const outside = root + "-trace";
  process.env.TRACE_DIR = outside;
  serve("a", put("x", "ok"), call("verification_graph"), "b");
  const r = await run(g, { record: "tape" }, "hybrid");
  assert.equal(r.termination, "verification_failed");
  assert.doesNotMatch(JSON.stringify(requests), /ANSWER-42|hidden_gate/);
  assert.match(last(3), /^PASS\ntests: pass\nChecks run: 1$/);
  assert.doesNotMatch(readFileSync("tape", "utf8"), /ANSWER-42"/);
  const events = readFileSync(join(outside, readdirSync(outside)[0], "events.jsonl"), "utf8");
  assert.match(events, /verification_graph.node/);
  assert.doesNotMatch(events, /ANSWER-42/);
  rmSync(outside, { recursive: true });
});
test("the model can run the checks itself, which accepts nothing", async () => {
  serve(call("verification_graph"), "giving up");
  const r = await run(basic(needs("x", "ok")), {}, "model");
  assert.ok(requests[0].tools!.some((t) => t.function.name === "verification_graph"));
  assert.match(last(1), /^FAIL\ntests: fail\ntests: fail, exit 1\nWANT ok/);
  assert.equal(r.termination, "model_finished");
  assert.equal(r.graph!.submissions, 0);
});
test("observe sends exactly what an ordinary run sends and records what would have happened", async () => {
  serve("answer");
  await execute(nativeAdapter("fake"), "task", 5, parseFeatures(""), { completionPolicy: "none" });
  const plain = structuredClone(requests);
  serve("answer");
  const r = await run(basic(["false"]), { limits: { tools: 1 } }, "observe");
  assert.deepEqual(requests, plain);
  assert.equal(r.termination, "model_finished");
  assert.equal(r.graph!.first, "failed");
  serve("answer");
  const broken = await run(basic(["no-such-program-here"]), {}, "observe");
  assert.equal(broken.termination, "model_finished");
  assert.equal(broken.graph!.first, "error");
});
test("replay takes the recorded path without running a check, and refuses a different graph", async () => {
  const g = basic(needs("x", "ok", count("n")));
  serve("a", put("x", "ok"), "b");
  const live = await run(g, { record: "tape" });
  assert.equal(counted("n"), 2);
  rmSync("x");
  globalThis.fetch = async () => assert.fail("replay made a request");
  const again = await run(undefined, { replay: "tape" });
  assert.equal(again.termination, "model_finished");
  assert.deepEqual(again.graph, live.graph);
  assert.equal(counted("n"), 0);
  assert.equal(existsSync("x"), false);
  await assert.rejects(run(basic(["true"]), { replay: "tape" }), /graph changed/);
});
test("a checkpoint keeps the repair count and the original files", async () => {
  const g = basic(needs("web", "ok"), {}, { limits: { repairs: 1 } });
  serve("a", put("web", "no"));
  const first = await run(g, { checkpoint: "saved" }, "harness", 2);
  assert.equal(first.termination, "step_limit");
  serve("b");
  const r = await run(g, { resume: "saved" }, "harness", 5);
  assert.equal(r.termination, "verification_failed");
  assert.match(r.output, /after 1 repairs/);
  await assert.rejects(run(basic(["true"]), { resume: "saved" }), /checkpoint/);
});
test("checks count as tool calls, stop on cancel, and leave the separate verifier in charge", async () => {
  serve("a", put("x", "ok"), "b");
  assert.equal(
    (await run(basic(needs("x", "ok")), { limits: { tools: 2 } })).termination,
    "tool_limit",
  );
  serve("a");
  assert.equal(
    (await run(basic(["true"]), { verify: ["false"] })).termination,
    "verification_failed",
  );
  serve("a");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  const began = performance.now();
  const r = await run(basic(js("setTimeout(()=>{},60000)")), { signal: stop.signal });
  assert.equal(r.termination, "cancelled");
  assert.ok(performance.now() - began < 10000);
});
test("Keel's own traces, recording and usage file do not count as changes", async () => {
  process.env.TRACE = "full";
  process.env.USAGE_FILE = "usage.json";
  serve("a", "b");
  const r = await run(basic(needs("x", "ok")), { record: "tape" });
  assert.match(r.output, /without changing any files/);
});
test("text mode repairs through the same graph", async () => {
  const done = "```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && echo ok\n```";
  const { DONE } = await import("../prompts.ts");
  const submit = done.replace("COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT", DONE);
  serve(submit, "```bash\nprintf ok > x\n```", submit);
  const r = await execute(
    textAdapter("fake"),
    "task",
    9,
    parseFeatures("verification_graph,-native_tools"),
    {
      verificationGraph: parseGraph(basic(needs("x", "ok"))),
    },
  );
  assert.equal(r.termination, "model_finished");
  assert.equal(r.graph!.repairs, 1);
});
test("the profile, --graph and FEATURES agree on what runs", () => {
  writeFileSync("checks.json", JSON.stringify(basic(["true"])));
  writeFileSync(
    "p.json",
    JSON.stringify({
      features: { verification_graph: { control: "hybrid" } },
      verificationGraph: "checks.json",
    }),
  );
  const c = configure(["--config", "p.json", "task"], {});
  assert.equal(c.options.verificationGraph!.entry, "tests");
  assert.equal(c.options.coding!.verification_graph!.control, "hybrid");
  const cli = configure(["--graph", "checks.json", "task"], {});
  assert.equal(parseArgs(cli.rest, cli.features).features.verification_graph, true);
  const off = configure(["--graph", "checks.json", "task"], { FEATURES: "-verification_graph" });
  assert.equal(parseArgs(off.rest, off.features).features.verification_graph, false);
  assert.throws(
    () => configure(["--graph", "missing.json", "task"], {}),
    /cannot read .*missing.json/,
  );
  assert.throws(() => profile({ verificationGraph: { version: 1 } }), /verification graph/);
});
test("the feature needs a graph and does not mix with test_feedback", async () => {
  await assert.rejects(run(undefined), /requires a verificationGraph/);
  await assert.rejects(
    execute(nativeAdapter("fake"), "task", 5, parseFeatures("verification_graph,test_feedback"), {
      testCommand: ["true"],
      verificationGraph: parseGraph(basic(["true"])),
    }),
    /not both/,
  );
});
test("experiments that promise no commands refuse a graph", () => {
  const spec = JSON.parse(readFileSync(new URL("../eval/lab.json", import.meta.url), "utf8"));
  assert.throws(
    () => design({ ...spec, sweep: { "features.verification_graph": [false, true] } }),
    /no command/,
  );
});
test("snapshots see edits, modes, dotfiles and folders Git ignores", async () => {
  execFileSync("git", ["init", "-q"]);
  writeFileSync(".gitignore", "ignored/\n");
  mkdirSync("ignored");
  writeFileSync("ignored/a", "1");
  writeFileSync(".env.example", "1");
  mkdirSync("node_modules");
  writeFileSync("node_modules/x", "1");
  const take = () => snapshot(() => false, new Map());
  const a = await take();
  assert.deepEqual([...a.keys()], [".env.example", ".gitignore"]);
  appendFileSync(".env.example", "2");
  execFileSync("chmod", ["+x", ".gitignore"]);
  const b = await take();
  assert.deepEqual(changedFiles(a, b), [".env.example", ".gitignore"]);
  assert.notEqual(revisionOf(a), revisionOf(b));
  process.chdir("ignored");
  assert.deepEqual([...(await take()).keys()], ["a"]);
  process.chdir(root);
});
test("snapshots read nested repositories and survive files they cannot open", async () => {
  execFileSync("git", ["init", "-q"]);
  mkdirSync("sub");
  execFileSync("git", ["init", "-q", "sub"]);
  writeFileSync("sub/a", "1");
  writeFileSync("locked", "1", { mode: 0o000 });
  const take = () => snapshot(() => false, new Map());
  const a = await take();
  assert.deepEqual([...a.keys()], ["locked", "sub/a"]);
  writeFileSync("sub/a", "2");
  assert.deepEqual(changedFiles(a, await take()), ["sub/a"]);
});
test("snapshots survive a folder they cannot open and a merge in progress", async () => {
  const take = () => snapshot(() => false, new Map());
  mkdirSync("shut", { mode: 0o000 });
  writeFileSync("a", "1");
  assert.ok((await take()).has("a"));
  execFileSync("chmod", ["700", "shut"]);
  execFileSync("git", ["init", "-q"]);
  const blob = execFileSync("git", ["hash-object", "-w", "a"], { encoding: "utf8" }).trim();
  const input = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\ta\n`).join("");
  execFileSync("git", ["update-index", "--index-info"], { input });
  assert.match(execFileSync("git", ["status", "--short"], { encoding: "utf8" }), /^UU a/);
  assert.deepEqual([...(await take()).keys()], ["a"]);
});

// Found by a hostile review. Each of these once let a check be skipped, leak, hang or misjudge good work.
const script = (v: object) => js(`console.log(JSON.stringify(${JSON.stringify(v)}))`);
test("the model's own run never says PASS over a failure or when it checked nothing", async () => {
  const g = basic(["false"]);
  g.nodes.tests.on.fail = "more";
  g.nodes.more = command(["true"], { pass: "gate", fail: "repair" });
  g.nodes.gate = command(["true"], { pass: "done", fail: "stop" }, { private: true });
  g.nodes.stop = { type: "failure" };
  serve(call("verification_graph"), "x");
  await run(g, {}, "model");
  assert.match(last(1), /^FAIL\ntests: fail\nmore: pass/);
  g.entry = "gate";
  delete g.nodes.tests;
  delete g.nodes.more;
  delete g.nodes.repair;
  serve(call("verification_graph"), "x");
  await run(g, {}, "model");
  assert.match(last(1), /^INCOMPLETE: no check you can run was reached\nChecks run: 0$/);
});
test("a process that escapes its group cannot hold a check open past its time", async () => {
  const child = "setTimeout(()=>{},8000)";
  const code = `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(child)}],{detached:true,stdio:"inherit"}).unref()`;
  const began = performance.now();
  const r = await launch([process.execPath, "-e", code], 700);
  assert.equal(r.error?.code, "ETIMEDOUT");
  assert.ok(performance.now() - began < 5000);
});
test("a profile that names a graph runs it, and finds it beside the profile, not in the project", () => {
  mkdirSync("mine");
  mkdirSync("project");
  writeFileSync("mine/g.json", JSON.stringify(basic(["true"])));
  writeFileSync("project/g.json", JSON.stringify(basic(["untrusted"])));
  writeFileSync("mine/p.json", JSON.stringify({ verificationGraph: "g.json" }));
  process.chdir("project");
  const c = configure(["--config", "../mine/p.json", "task"], {});
  assert.deepEqual((c.options.verificationGraph!.nodes.tests as Json).argv, ["true"]);
  assert.equal(parseArgs(c.rest, c.features).features.verification_graph, true);
  const own = configure(["--config", "../mine/p.json", "--graph", "g.json", "task"], {});
  assert.deepEqual((own.options.verificationGraph!.nodes.tests as Json).argv, ["untrusted"]);
  process.chdir(root);
});
test("shared state does not outlive a repair or a run that failed to set it", () => {
  const g = parseGraph(basic(["true"], { result: "json", retry: { on: ["fail"], max: 1 } }));
  let s = advance(g, initial(g), "fail", result("fail", "a", { state: { risk: "low" } }));
  assert.deepEqual(s.data, { risk: "low" });
  s = advance(g, s, "fail", result("fail"));
  assert.deepEqual(s.data, {});
  s = advance(g, initial(g), "fail", result("fail", "a", { after: "b", state: { risk: "low" } }));
  assert.deepEqual(advance(g, repair(g, s, "b"), "unchanged").data, { risk: "low" });
  assert.deepEqual(advance(g, repair(g, s, "b"), "changed").data, {});
});
test("patterns match either name in braces, and ones that could never match are refused", () => {
  assert.throws(() => parseGraph(basic(["true"], {}, { ignore: ["web/** "] })), /space at one end/);
  assert.ok(glob("web/a/b.ts", "web/**/*.{ts,tsx}"));
  assert.ok(glob("web/b.tsx", "web/**/*.{ts,tsx}"));
  assert.ok(!glob("web/b.css", "web/**/*.{ts,tsx}"));
  assert.ok(glob("a,b.ts", "a,b.ts"));
  assert.ok(glob("app/[slug]/x", "app/?slug?/x"));
  for (const p of [
    "./src/**",
    "/src/**",
    "src/",
    "../x",
    "src/../x",
    "!src/**",
    "[ab].ts",
    "*.{ts",
    "*.{a,{b,c}}",
    "a\\b",
  ])
    assert.throws(() => parseGraph(basic(["true"], {}, { ignore: [p] })), /ignore/, p);
});
test("traces from before a resume and files named through a link are still Keel's own", async () => {
  Object.assign(process.env, { TRACE: "metrics" });
  const link = root + "-link";
  symlinkSync(root, link);
  const g = basic(needs("x", "ok"));
  serve("a", call("bash", { command: "true" }));
  assert.equal(
    (await run(g, { checkpoint: join(link, "saved") }, "harness", 2)).termination,
    "step_limit",
  );
  serve("b");
  const r = await run(g, { resume: join(link, "saved") }, "harness", 5);
  assert.match(r.output, /without changing any files/);
  rmSync(link);
});
test("a private check cannot pass anything on through shared state", async () => {
  const g = basic(["true"]);
  g.nodes.tests.on.pass = "gate";
  g.nodes.gate = command(
    script({ state: { score: 3 } }),
    { pass: "done", fail: "stop" },
    { private: true, result: "json" },
  );
  g.nodes.stop = { type: "failure" };
  assert.equal((await run(g)).termination, "verification_error");
});
test("checks the model runs count as tool calls and share one time allowance, live and on replay", async () => {
  const g = basic(["true"]);
  g.nodes.tests.on.pass = "two";
  g.nodes.two = command(["true"], { pass: "done", fail: "repair" });
  serve(call("verification_graph"), call("bash", { command: "true" }), "x");
  const opts = { limits: { tools: 3 } };
  assert.equal((await run(g, { ...opts, record: "tape" }, "model")).termination, "tool_limit");
  assert.equal(
    (await run(undefined, { ...opts, replay: "tape" }, "model")).termination,
    "tool_limit",
  );
  serve(call("verification_graph"), "x");
  await run(g, { limits: { tools: 2 } }, "model");
  assert.match(last(1), /^FAIL[\s\S]*no tool calls left[\s\S]*Checks run: 1$/);
  const slow = basic(js("setTimeout(()=>{},700)"), {}, { limits: { seconds: 1 } });
  serve(call("verification_graph"), call("verification_graph"), call("verification_graph"), "x");
  await run(slow, {}, "model");
  assert.match(last(1), /^PASS/);
  assert.match(last(3), /^FAIL\nthe checks you ran used their 1 seconds\nChecks run: 0$/);
});
test("a tracked folder replaced by a file, and ignored files in a nested repository, are read correctly", async () => {
  const take = () => snapshot(() => false, new Map());
  execFileSync("git", ["init", "-q"]);
  mkdirSync("lib");
  writeFileSync("lib/a", "1");
  execFileSync("git", ["add", "."]);
  rmSync("lib", { recursive: true });
  writeFileSync("lib", "now a file");
  assert.deepEqual([...(await take()).keys()], ["lib"]);
  mkdirSync("sub/dist", { recursive: true });
  execFileSync("git", ["init", "-q", "sub"]);
  writeFileSync("sub/.gitignore", "dist/\n");
  const before = await take();
  writeFileSync("sub/dist/stamp", "1");
  assert.deepEqual(changedFiles(before, await take()), []);
});
test("a workspace Keel cannot read never ends an observed run, and the recording replays", async () => {
  mkdirSync(".git");
  serve("answer");
  const r = await run(basic(["true"]), { record: root + "-tape" }, "observe");
  assert.equal(r.termination, "model_finished");
  assert.equal(r.graph!.first, "error");
  const again = await run(undefined, { replay: root + "-tape" }, "observe");
  assert.equal(again.termination, "model_finished");
  assert.deepEqual(again.graph, r.graph);
  rmSync(root + "-tape");
  serve("answer");
  assert.equal((await run(basic(["true"]))).termination, "verification_error");
});
test("a check cannot run in a folder that leads outside the workspace", async () => {
  mkdirSync(root + "-other");
  symlinkSync(root + "-other", "api");
  const r = await run(basic(["true"], { cwd: "api" }));
  assert.equal(r.termination, "verification_error");
  rmSync(root + "-other", { recursive: true });
});
test("npm run graph checks the folder you are in, and stopping it stops the check", async () => {
  const keel = new URL("..", import.meta.url).pathname;
  writeFileSync("c.json", JSON.stringify(basic(needs("marker", "here"))));
  writeFileSync("marker", "here");
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("npm_") || k === "INIT_CWD") delete env[k];
  const out = execFileSync(
    "npm",
    ["--prefix", keel, "run", "-s", "graph", "--", "c.json", "--run"],
    { encoding: "utf8", env },
  );
  assert.match(out, /PASS: reached done/);
  const pid = root + "-pid";
  writeFileSync(
    "c.json",
    JSON.stringify(
      basic(
        js(`fs.writeFileSync(${JSON.stringify(pid)},String(process.pid));setTimeout(()=>{},60000)`),
      ),
    ),
  );
  const child = spawn(process.execPath, [join(keel, "scripts/graph.ts"), "c.json", "--run"], {
    stdio: "ignore",
    env,
  });
  while (!existsSync(pid) || !readFileSync(pid, "utf8"))
    await new Promise((r) => setTimeout(r, 50));
  child.kill("SIGINT");
  await new Promise((r) => child.on("close", r));
  assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0));
  rmSync(pid);
});
test("a check the repair made unnecessary does not block success, but a skipped required one does", () => {
  const web = JSON.parse(readFileSync(new URL("web-app.json", examples), "utf8"));
  const walk = (g: ReturnType<typeof parseGraph>) => {
    let s = advance(g, advance(g, initial(g), "unmatched"), "matched");
    s = repair(g, advance(g, s, "fail", result("fail")), "a");
    for (const x of ["changed", "unmatched", "unmatched"]) s = advance(g, s, x);
    return finish(g, advance(g, advance(g, s, "pass", result("pass", "b")), "unmatched"), "b").end!;
  };
  assert.equal(walk(parseGraph(web)).result, "passed");
  // A failure the changed files say nothing about still blocks.
  const g = parseGraph({
    version: 1,
    entry: "tests",
    nodes: {
      tests: command(["true"], { pass: "done", fail: "repair" }),
      repair: { type: "repair", on: { changed: "pick" } },
      pick: {
        type: "branch",
        when: { changed: ["docs/**"] },
        on: { matched: "lint", unmatched: "types" },
      },
      lint: command(["true"], { pass: "done", fail: "repair" }),
      types: command(["true"], { pass: "done", fail: "repair" }),
      done: { type: "success" },
    },
  });
  let s = repair(g, advance(g, initial(g), "fail", result("fail")), "a");
  for (const x of ["changed", "matched"]) s = advance(g, s, x);
  assert.match(
    finish(g, advance(g, s, "pass", result("pass", "b")), "b").end!.reason,
    /tests last ended with fail/,
  );
});
test("a check whose folder or program path became a file takes its error edge", async () => {
  writeFileSync("api", "a file");
  for (const node of [basic(["true"], { cwd: "api" }), basic(["api/check"])]) {
    serve("a");
    assert.equal((await run(node)).termination, "verification_error");
    serve("a");
    assert.equal((await run(node, {}, "observe")).termination, "model_finished");
  }
});
test("reading the workspace can be interrupted", async () => {
  for (let i = 0; i < 40; i++) writeFileSync("big" + i, Buffer.alloc(8 << 20, i));
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 60);
  await assert.rejects(
    snapshot(() => false, new Map(), stop.signal),
    /abort/i,
  );
});
test("a second repair without a check in between still says what failed", async () => {
  const g = basic(needs("x", "ok"));
  g.nodes.repair.on.unchanged = "nudge";
  g.nodes.nudge = { type: "repair", message: "Change a file.", on: { changed: "tests" } };
  serve("a", "b", put("x", "ok"), "c");
  const r = await run(g);
  assert.equal(r.termination, "model_finished");
  assert.match(last(2), /Change a file\.[\s\S]*WANT ok in x/);
});
test("a resumed run without a first reading does not treat every file as changed", async () => {
  writeFileSync("old", "1");
  mkdirSync(".git");
  const g = basic(["true"]);
  serve(put("x", "1"));
  assert.equal((await run(g, { checkpoint: "saved" }, "observe", 1)).termination, "step_limit");
  rmSync(".git", { recursive: true });
  serve("a");
  const r = await run(g, { resume: "saved" }, "observe", 5);
  assert.equal(r.graph!.result, "error");
  assert.deepEqual(r.graph!.path, []);
});
test("running out of tool calls before the first check leaves a checkpoint that resumes", async () => {
  const g = basic(needs("x", "ok"));
  serve(put("x", "ok"), "a");
  assert.equal(
    (await run(g, { checkpoint: "saved", limits: { tools: 1 } })).termination,
    "tool_limit",
  );
  serve("a");
  assert.equal(
    (await run(g, { resume: "saved", limits: { tools: 5 } })).termination,
    "model_finished",
  );
});
test("a metrics trace leaves out reasons, which can hold paths and raw errors", async () => {
  mkdirSync(".git");
  for (const mode of ["metrics", "full"]) {
    Object.assign(process.env, { TRACE: mode, TRACE_DIR: join(root, mode) });
    serve("a");
    assert.match((await run(basic(["true"]), {}, "observe")).graph!.reason!, /could not read/);
    const text = readdirSync(mode, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => readFileSync(join(f.parentPath, f.name), "utf8"))
      .join("");
    assert.equal(/could not read the workspace/.test(text), mode === "full");
  }
});
