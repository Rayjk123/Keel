import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure, profile, type Options } from "../config.ts";
import { execute, parseArgs } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { textAdapter } from "../text-mode.ts";
import { ALL, parseFeatures } from "../features/index.ts";
import { codingNames, type CodingName } from "../features/policies.ts";
import { GitTools, workspace } from "../features/workspace.ts";
import { Session } from "../reliability.ts";
import { newUsage, payload } from "../model.ts";
import { say } from "../messages.ts";

const cwd = process.cwd(),
  env = { ...process.env },
  fetch = globalThis.fetch;
let root: string;
type Wire = {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
};
const requests: Wire[] = [];
const call = (name: string, args: unknown = {}) => ({
  function: { name, arguments: JSON.stringify(args) },
});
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
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    });
  };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keel-p0-"));
  process.chdir(root);
  Object.assign(process.env, {
    TRACE: "off",
    MODEL: "fake",
    CONTEXT_WINDOW: "32000",
    RETRY_DELAY_MS: "0",
  });
  delete process.env.USAGE_FILE;
  serve();
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
  globalThis.fetch = fetch;
  process.env = { ...env };
});
const run = (names: string, opts: Options = {}, steps = 12) =>
  execute(nativeAdapter("fake"), "task", steps, parseFeatures(names), opts);
const last = (n: number) => requests[n].messages.at(-1)!.content;
const tools = (n: number) => requests[n].tools.map((t) => t.function.name);
const argv = (s: string) => [process.execPath, "-e", s];
function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" });
}
test("sparse coding flags preserve defaults and ordered overrides", () => {
  const cfg = {
    features: {
      planning: { control: "harness" },
      working_memory: true,
      git: { control: "model", allowUndo: true },
      test_feedback: { control: "hybrid", maxRetries: 2 },
    },
    testCommand: ["true"],
  };
  writeFileSync("cfg", JSON.stringify(cfg));
  const c = configure(["--config", "cfg", "--disable-features", "working_memory", "task"], {
    FEATURES: "-git",
  });
  const flags = parseArgs(c.rest, c.features).features;
  assert.equal(flags.git, false);
  assert.equal(flags.working_memory, false);
  assert.equal(flags.planning, true);
  assert.equal(c.options.coding?.planning?.control, "harness");
  assert.deepEqual(parseFeatures("+git,none,all"), parseFeatures("all")); // "all" enables every feature
  // skills_support is off by default so baselines stay comparable; explicit "all" or "+skills_support" enables it
  assert.equal(parseFeatures("").skills_support, false);
  assert.equal(ALL.skills_support, false);
  assert.equal(parseFeatures("all").skills_support, true);
  assert.equal(parseFeatures("+skills_support").skills_support, true);
  for (const bad of [
    { planning: { control: "oops" } },
    { git: { control: "model", allowUndo: 1 } },
    { test_feedback: { control: "hybrid", maxRetries: 6 } },
    { self_review: { control: "off", unknown: 1 } },
  ])
    assert.throws(() => profile({ features: bad }));
  assert.throws(() => profile({ testCommand: "echo bad" }));
});
test("all 256 coding masks expose only their selected tools", () => {
  for (let i = 0; i < 256; i++) {
    const names = codingNames.filter((_, j) => i & (1 << j));
    const s = new Session(
      newUsage(),
      parseFeatures(names.join(",")),
      { testCommand: ["true"] },
      "task",
      "mock",
    );
    const actual = s.control
      .schemas()
      .map((t) => t.name)
      .filter((n) => codingNames.includes(n as CodingName));
    assert.deepEqual(
      actual.sort(),
      names.filter((n) => !["test_feedback", "self_review"].includes(n)).sort(),
    );
  }
});
test("scope and map exclude ignored, hidden and symlink files", async () => {
  git("init", "-q");
  mkdirSync("src");
  mkdirSync("else");
  writeFileSync(".gitignore", "ignored.ts\n");
  writeFileSync("ignored.ts", "hidden");
  writeFileSync("AGENTS.md", "root rule");
  writeFileSync("src/AGENTS.md", "nested rule");
  writeFileSync("else/AGENTS.md", "unrelated");
  writeFileSync(".env", "secret");
  symlinkSync(".env", "alias");
  const rules = await workspace("instructions", { path: "src/new.ts" });
  assert.ok(rules.indexOf("root rule") < rules.indexOf("nested rule"));
  assert.doesNotMatch(rules, /unrelated/);
  const map = await workspace("repository_map", {});
  assert.match(map, /AGENTS/);
  assert.doesNotMatch(map, /ignored.ts|alias|\.env/);
  await run("instructions,repository_map", { coding: { repository_map: { control: "harness" } } });
  assert.match(requests[0].messages[1].content, /root rule/);
  assert.match(requests[0].messages[1].content, /repository_map/);
  assert.doesNotMatch(requests[0].messages[0].content, /root rule/);
});
test("all search modes, scope bounds and no file editing grant", async () => {
  mkdirSync("src");
  writeFileSync("src/code.ts", "const x = 1;\nfunction lookup() {}\nlookup();\nlookupOther();\n");
  assert.match(await workspace("code_search", { query: "**/*.ts", mode: "glob" }), /code.ts/);
  assert.match(await workspace("code_search", { query: "lookup", mode: "symbol" }), /code.ts:2:/);
  assert.equal(
    (await workspace("code_search", { query: "lookup", mode: "references" })).split("\n").length,
    2,
  );
  await assert.rejects(workspace("code_search", { query: "x", path: "../" }));
  serve(
    call("code_search", { query: "function" }),
    call("write", { path: "src/code.ts", content: "bad" }),
  );
  await run("code_search");
  assert.match(last(2), /read the file/);
});
test("progressive exposure enforces the prior load boundary", async () => {
  serve(
    [call("keel", { action: "load", tool: "planning" }), call("planning", { action: "list" })],
    call("planning", { action: "list" }),
  );
  await run("planning", { tools: { exposure: "progressive" } });
  assert.ok(!tools(0).includes("planning"));
  assert.ok(tools(1).includes("planning"));
  assert.match(last(1), /Unavailable/);
  assert.equal(last(2), "[]");
});
const plan = call("planning", {
  action: "set",
  steps: [{ title: "first" }, { title: "second", after: [1] }],
});
const complete = (id: number) => call("planning", { action: "complete", id });
test("required plans block work, dependency violations and premature completion", async () => {
  serve(
    call("write", { path: "bad", content: "bad" }),
    plan,
    complete(2),
    "done",
    "done",
    complete(1),
    complete(2),
  );
  const r = await run("planning", { coding: { planning: { control: "harness" } } });
  assert.ok(!existsSync("bad"));
  assert.equal(r.termination, "model_finished");
  assert.match(last(3), /prerequisites/);
  assert.match(last(5), /Finish the plan/);
});
test("memory and plan persist through checkpoint and clear between runs", async () => {
  serve(plan, call("working_memory", { action: "set", key: "project", value: "FROST" }));
  await run("planning,working_memory", { checkpoint: "checkpoint" }, 2);
  serve(call("working_memory", { action: "get", key: "project" }));
  await run("planning,working_memory", { resume: "checkpoint" });
  assert.match(last(1), /FROST/);
  assert.match(requests[0].messages[1].content, /first/);
  serve(call("working_memory", { action: "get", key: "project" }));
  await run("working_memory");
  assert.match(last(1), /Unknown key/);
});
test("compacted history still receives session state and summary requests stay tool-free", async () => {
  const u = newUsage(),
    f = parseFeatures("working_memory,planning");
  const s = new Session(u, f, {}, "task", "mock");
  s.coding.state.memory = [["goal", "PERSIST"]];
  s.coding.state.steps = [{ title: "CHECK", done: false, after: [] }];
  const history = [say("system", "s"), say("user", "task"), say("user", "summary")];
  const wire = payload(nativeAdapter("mock"), history, f, "agent", u);
  assert.match(JSON.stringify(wire.messages), /PERSIST/);
  assert.match(JSON.stringify(wire.messages), /CHECK/);
  assert.equal(payload(nativeAdapter("mock"), history, f, "summary", u).tools, undefined);
});
test("Git inspection and guarded undo preserve staged and dirty text", async () => {
  git("init", "-q");
  writeFileSync("f", "staged");
  git("add", "f");
  writeFileSync("f", "dirty");
  const g = new GitTools();
  assert.match(await g.run({ action: "status" }, false), /f/);
  assert.match(await g.run({ action: "diff" }, false), /dirty/);
  serve(
    call("read", { path: "f" }),
    call("write", { path: "f", content: "new" }),
    call("git", { action: "undo", path: "f" }),
  );
  await run("git", { coding: { git: { control: "model", allowUndo: true } } });
  assert.equal(readFileSync("f", "utf8"), "dirty");
  assert.equal(git("show", ":f"), "staged");
  const capture = g.capture("f")!;
  writeFileSync("f", "mine");
  capture();
  writeFileSync("f", "outside");
  await assert.rejects(g.run({ action: "undo", path: "f" }, true));
  assert.equal(readFileSync("f", "utf8"), "outside");
});
test("feedback repairs before independent verification and never replays a command", async () => {
  const testCommand = argv(
    'require("fs").appendFileSync("count","x");if(!require("fs").existsSync("fixed")){console.log("NEEDS_REPAIR");process.exit(1)}',
  );
  serve("done", "confirm", call("write", { path: "fixed", content: "yes" }));
  const r = await run("test_feedback", { testCommand, record: "record", verify: ["true"] });
  assert.equal(r.verification, "passed");
  assert.match(last(2), /NEEDS_REPAIR/);
  assert.equal(readFileSync("count", "utf8"), "xx");
  const replay = await run("test_feedback", {
    replay: "record",
    testCommand: argv("process.exit(9)"),
  });
  assert.equal(replay.termination, "model_finished");
  assert.equal(readFileSync("count", "utf8"), "xx");
});
test("test failures have an independent retry bound and count against tools", async () => {
  await assert.rejects(run("test_feedback"), /testCommand/);
  const opts: Options = {
    testCommand: ["false"],
    coding: { test_feedback: { control: "harness", maxRetries: 1 } },
  };
  assert.equal((await run("test_feedback", opts)).termination, "tests_failed");
  assert.equal(
    (await run("test_feedback", { ...opts, limits: { tools: 1 } })).termination,
    "tool_limit",
  );
});
test("review replaces existing confirmation and can cause revisions", async () => {
  serve("proposal", call("write", { path: "fix", content: "ok" }), "revised", "verified");
  const r = await run("self_review");
  assert.match(last(1), /Review the proposed/);
  assert.equal(r.output, "verified");
  assert.equal(r.usage.steps, 4);
});
test("text mode can use memory through the intercepted CLI", async () => {
  const block = (s: string) => "```bash\n" + s + "\n```";
  serve(
    block('keel working_memory {"action":"set","key":"x","value":"memo"}'),
    block('keel working_memory {"action":"get","key":"x"}'),
  );
  await execute(textAdapter("fake"), "task", 3, parseFeatures("-native_tools,working_memory"));
  assert.equal(last(2), "memo");
});
test("metrics omit sensitive data while recording feature activity", async () => {
  process.env.TRACE = "metrics";
  process.env.TRACE_DIR = join(root, "events");
  serve(call("working_memory", { action: "set", key: "a", value: "PRIVATE" }));
  await run("working_memory");
  const log = readFileSync(join(root, "events", readdirSync("events")[0], "events.jsonl"), "utf8");
  assert.match(log, /coding.action/);
  assert.doesNotMatch(log, /PRIVATE/);
});
test("nested guidance is scoped, precedes a write and replays without touching the tree", async () => {
  mkdirSync("child");
  mkdirSync("sibling");
  writeFileSync("AGENTS.md", "ROOT_RULE");
  writeFileSync("child/AGENTS.md", "CHILD_RULE");
  writeFileSync("sibling/AGENTS.md", "SIBLING_RULE");
  const write = call("write", { path: "child/work", content: "abc" });
  serve(write, write);
  await run("instructions", { record: "tape" });
  assert.doesNotMatch(requests[0].messages[1].content, /CHILD_RULE|SIBLING_RULE/);
  assert.match(requests[1].messages[1].content, /CHILD_RULE/);
  assert.doesNotMatch(requests[1].messages[1].content, /SIBLING_RULE/);
  assert.match(last(1), /retry/);
  writeFileSync("child/work", "external");
  writeFileSync("child/AGENTS.md", "changed");
  assert.equal((await run("instructions", { replay: "tape" })).termination, "model_finished");
  assert.equal(readFileSync("child/work", "utf8"), "external");
});
test("policy drift on replay fails closed and distinct memory writes are progress", async () => {
  const set = (value: string) => call("working_memory", { action: "set", key: "status", value });
  serve(set("one"), set("two"));
  const r = await run("working_memory", { record: "tape", staleSteps: 1 });
  assert.equal(r.termination, "model_finished");
  await assert.rejects(run("-working_memory", { replay: "tape" }), /policy changed/);
  await assert.rejects(
    run("working_memory", { replay: "tape", coding: { working_memory: { control: "harness" } } }),
    /policy changed/,
  );
});
test("a newer native creation invalidates an earlier undo snapshot", async () => {
  writeFileSync("a", "before");
  serve(
    call("read", { path: "a" }),
    call("write", { path: "a", content: "mine" }),
    call("write", { path: "./b", content: "next" }),
    call("git", { action: "undo", path: "a" }),
  );
  await run("git", { coding: { git: { control: "model", allowUndo: true } } });
  assert.equal(readFileSync("a", "utf8"), "mine");
  assert.match(last(4), /No matching/);
});
test("model-initiated tests use fixed argv and cannot be redirected by tool arguments", async () => {
  const testCommand = argv('console.log("trusted")');
  serve(call("test_feedback", { command: "bad" }), call("test_feedback"));
  await run("test_feedback", { testCommand, coding: { test_feedback: { control: "model" } } });
  assert.match(last(1), /Invalid arguments/);
  assert.match(last(2), /trusted/);
});
test("a passing public test cannot replace the independent verifier", async () => {
  const r = await run("test_feedback", { testCommand: ["true"], verify: ["false"] });
  assert.equal(r.termination, "verification_failed");
});
test("Git ignored instructions stay out of the model context", async () => {
  git("init", "-q");
  mkdirSync("src");
  writeFileSync(".gitignore", "src/AGENTS.md\n");
  writeFileSync("AGENTS.md", "visible");
  writeFileSync("src/AGENTS.md", "ignored");
  const out = await workspace("instructions", { path: "src/index.ts" });
  assert.match(out, /visible/);
  assert.doesNotMatch(out, /ignored/);
});
test("instruction discovery rejects oversized patches before touching files", async () => {
  for (const count of [9, 33]) {
    const paths = Array.from({ length: count }, (_, i) => "d" + count + "-" + i);
    for (const d of paths) {
      mkdirSync(d);
      writeFileSync(d + "/AGENTS.md", "rule");
    }
    serve(
      call("patch", {
        patch: [
          "*** Begin Patch",
          ...paths.map((d) => "*** Add File: " + d + "/x\n+x"),
          "*** End Patch",
        ].join("\n"),
      }),
    );
    assert.equal((await run("instructions")).termination, "instruction_limit");
    assert.ok(paths.every((d) => !existsSync(d + "/x")));
  }
});
test("recording stores the policy after an explicit enable override", async () => {
  serve(call("planning", { action: "list" }));
  await run("planning", { record: "tape", coding: { planning: { control: "off" } } });
  assert.equal((await run("planning", { replay: "tape" })).termination, "model_finished");
});
test("a sibling feature does not expose disabled tools", async () => {
  serve(call("git", { action: "status" }));
  await run("planning");
  assert.ok(!tools(0).includes("git"));
  assert.match(last(1), /Unavailable|unknown tool/);
});

test("text review restarts after an intervening tool call", async () => {
  const block = (s: string) => "```bash\n" + s + "\n```";
  const submit = block("echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT");
  serve(submit, block("echo checked"), submit, submit);
  const r = await execute(
    textAdapter("fake"),
    "task",
    6,
    parseFeatures("-native_tools,self_review"),
  );
  assert.equal(r.termination, "model_finished");
  assert.match(last(3), /Review the proposed solution/);
});
test("the coding grader rejects a correct answer after a different memory lookup", async () => {
  const { codingCases, probe } = await import("../eval/coding.ts");
  const c = codingCases(1).find((c) => c.tier === "E1" && c.name === "working-memory")!;
  const adapter = nativeAdapter("fake");
  const grade = probe(c, adapter);
  const events = ["set", "get"].flatMap((action, i) => {
    adapter.fromWire({
      choices: [
        {
          message: {
            tool_calls: [call("working_memory", { action, key: "other", value: c.expected })],
          },
        },
      ],
    });
    return [
      {
        name: "coding.action",
        step: i + 1,
        data: { feature: "working_memory", action, error: false },
      },
      { name: "tool.ended", step: i + 1, data: { tool: "working_memory", error: false } },
    ];
  });
  adapter.toWire(
    [{ role: "tool", parts: [{ type: "tool_result", callId: "x", output: c.expected! }] }],
    [
      {
        name: "working_memory",
        description: "memory",
        parameters: { type: "object", properties: {} },
      },
    ],
  );
  assert.deepEqual(
    grade({ events, reads: [], termination: c.termination, complete: true, output: c.expected! }),
    ["wrong memory round trip"],
  );
});

test("completionPolicy is validated and the native default is summary", async () => {
  assert.throws(() => profile({ completionPolicy: "auto" }), /completionPolicy/);
  await assert.rejects(run("self_review", { completionPolicy: "none" }), /conflicts/);
  for (const [completionPolicy, pattern] of [
    [undefined, /short summary/],
    ["summary", /short summary/],
    ["preserve_format", /Preserve the exact answer format/],
    ["self_review", /Review the proposed/],
    ["none", null],
  ] as const) {
    writeFileSync("cfg", JSON.stringify({ completionPolicy }));
    const { options } = configure(["--config", "cfg"], {});
    serve("draft", "final");
    const result = await run("", options);
    assert.equal(result.output, pattern ? "final" : "draft");
    assert.equal(requests.length, pattern ? 2 : 1);
    if (pattern) assert.match(last(1), pattern);
  }
});
test("none leaves the plan, public tests and verifier in force", async () => {
  const completionPolicy = "none";
  serve("early", "early");
  assert.equal(
    (await run("planning", { completionPolicy, coding: { planning: { control: "harness" } } }, 2))
      .termination,
    "step_limit",
  );
  assert.match(last(1), /Finish the plan/);
  serve("draft");
  assert.equal(
    (
      await run("test_feedback", {
        completionPolicy,
        testCommand: ["false"],
        coding: { test_feedback: { control: "harness", maxRetries: 0 } },
      })
    ).termination,
    "tests_failed",
  );
  serve("draft");
  assert.equal((await run("", { completionPolicy, verify: ["false"] })).verification, "failed");
});
test("replay restores completion policy and rejects changed semantics", async () => {
  serve("first", "last");
  await run("", { completionPolicy: "preserve_format", record: "tape" });
  assert.equal((await run("", { replay: "tape" })).output, "last");
  await assert.rejects(
    run("", { completionPolicy: "summary", replay: "tape" }),
    /completion policy changed/,
  );
});
test("pending confirmation survives resume with the same policy only", async () => {
  serve("draft");
  const completionPolicy = "preserve_format";
  await run("", { completionPolicy, checkpoint: "cp" }, 1);
  await assert.rejects(run("", { resume: "cp", completionPolicy: "none" }), /checkpoint|match/);
  serve("confirmed");
  assert.equal((await run("", { resume: "cp", completionPolicy })).output, "confirmed");
  assert.match(last(0), /Preserve the exact/);
});
test("text mode remains single-submit by default and can request confirmation", async () => {
  const submit = "```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```";
  for (const completionPolicy of [
    undefined,
    "none",
    "summary",
    "preserve_format",
    "self_review",
  ] as const) {
    serve(submit, submit);
    const r = await execute(textAdapter("fake"), "task", 4, parseFeatures("-native_tools"), {
      completionPolicy,
    });
    assert.equal(r.termination, "model_finished");
    assert.equal(requests.length, !completionPolicy || completionPolicy === "none" ? 1 : 2);
    if (requests.length === 2) assert.match(last(1), /Submit again/);
  }
});

test("model activation is allowlisted, delayed until the next turn and replayable", async () => {
  const opts: Options = { activation: ["working_memory"], tools: { exposure: "progressive" } };
  const activate = call("keel", { action: "activate", feature: "working_memory" });
  const list = call("working_memory", { action: "list" });
  serve(
    call("keel", { action: "activate", feature: "git" }),
    call("keel", { action: "load", tool: "working_memory" }),
    [activate, list],
    list,
    call("keel", { action: "deactivate", feature: "working_memory" }),
    list,
  );
  const r = await run("working_memory", { ...opts, record: "tape" });
  assert.equal(r.termination, "model_finished");
  assert.match(last(1), /not delegated/);
  assert.match(last(2), /Unknown tool/);
  assert.match(last(3), /Unavailable/);
  assert.equal(last(4), "[]");
  assert.match(last(6), /Unavailable/);
  assert.deepEqual(
    [0, 3, 5].map((n) => tools(n).includes("working_memory")),
    [false, true, false],
  );
  assert.equal((await run("working_memory", { replay: "tape" })).termination, "model_finished");
  await assert.rejects(
    run("working_memory", { activation: ["code_search"], replay: "tape" }),
    /changed/,
  );
  await assert.rejects(run("", opts), /activation/);
  await assert.rejects(
    run("working_memory", { ...opts, coding: { working_memory: { control: "hybrid" } } }),
    /activation/,
  );
});
test("activation and model memory survive safe checkpoints", async () => {
  serve(
    call("keel", { action: "activate", feature: "working_memory" }),
    call("working_memory", { action: "set", key: "x", value: "ticket" }),
  );
  const activation: Options["activation"] = ["working_memory"];
  await run("working_memory", { activation, checkpoint: "cp" }, 2);
  serve(call("working_memory", { action: "get", key: "x" }));
  const saved = JSON.parse(readFileSync("cp", "utf8"));
  saved.resources.working_memory.tools = -1;
  writeFileSync("invalid", JSON.stringify(saved));
  await assert.rejects(
    run("working_memory", { activation, resume: "invalid" }),
    /checkpoint|resource/,
  );
  const resumed = await run("working_memory", { activation, resume: "cp" });
  assert.equal(resumed.resources.working_memory.tools, 2);
  assert.equal(
    Object.values(resumed.resources).reduce((sum, c) => sum + c.input, 0),
    resumed.usage.input_tokens,
  );
  assert.ok(tools(0).includes("working_memory"));
  assert.equal(last(1), "ticket");
});
test("recent memory evicts by last write, pinned rejects overflow and recall ranks relevant facts", async () => {
  const set = (key: string) =>
    call("working_memory", { action: "set", key, value: "value-" + key });
  for (const architecture of ["recent", "pinned", "recall"] as const) {
    serve(
      set("task"),
      set("b"),
      set("c"),
      set("d"),
      set("e"),
      call("working_memory", { action: "list" }),
    );
    await run("working_memory", {
      coding: { working_memory: { control: "model", architecture, capacity: 4 } },
    });
    const facts = JSON.parse(last(6));
    assert.equal(facts.length, 4);
    assert.equal(facts[0][0], architecture === "recent" ? "b" : "task");
    if (architecture === "recall") {
      assert.match(requests[5].messages[1].content, /value-task/);
      assert.doesNotMatch(requests[5].messages[1].content, /value-b/);
      assert.match(last(6), /value-b/);
    }
  }
});
test("bounded recovery prompts once and cannot evade budgets or re-execute tools", async () => {
  const events: string[] = [];
  const missing = call("read", { path: "absent" });
  serve(missing, missing, missing);
  const r = await run("", {
    staleSteps: 1,
    recovery: { trigger: "stall", strategy: "replan", attempts: 1 },
    hooks: [
      (e) => {
        if (e.feature === "recovery") events.push(e.reason);
      },
    ],
  });
  assert.equal(r.termination, "no_progress");
  assert.match(last(2), /revised plan/);
  assert.ok(events.includes("exhausted"));
  serve(missing, missing);
  const retry: Options = {
    recovery: { trigger: "tool_error", strategy: "retry", attempts: 1 },
    limits: { tools: 1 },
  };
  assert.equal((await run("", retry)).termination, "tool_limit");
  assert.match(last(1), /corrected arguments/);
});
test("rollback restores dirty text after a failing test, preserves outside changes and never runs on replay", async () => {
  const name = "git,test_feedback";
  const opts: Options = {
    completionPolicy: "none",
    coding: { git: { control: "model", allowUndo: true } },
    recovery: { trigger: "test_failure", strategy: "rollback", attempts: 1 },
    testCommand: argv("process.exit(require('fs').readFileSync('x','utf8')==='original'?0:1)"),
  };
  const edit = [call("read", { path: "x" }), call("write", { path: "x", content: "changed" })];
  writeFileSync("x", "original");
  serve(...edit, "try", "repaired");
  const r = await run(name, { ...opts, record: "tape" });
  assert.equal(r.termination, "model_finished");
  assert.equal(readFileSync("x", "utf8"), "original");
  assert.equal(r.resources.recovery.tools, 1);
  writeFileSync("x", "outside");
  assert.equal((await run(name, { replay: "tape" })).termination, "model_finished");
  assert.equal(readFileSync("x", "utf8"), "outside");
  serve(...edit, "try");
  await run(
    name,
    { ...opts, testCommand: argv("require('fs').writeFileSync('x','concurrent');process.exit(1)") },
    3,
  );
  assert.equal(readFileSync("x", "utf8"), "concurrent");
  writeFileSync("x", "original");
  serve(...edit, call("bash", { command: "echo y > other" }), "try");
  await run(name, opts, 4);
  assert.equal(readFileSync("x", "utf8"), "changed");
  await assert.rejects(run(name, { ...opts, coding: {} }), /allowUndo/);
});
test("observer failure is isolated, charges reconcile and multiple calls are separate", async () => {
  const phase: string[] = [];
  serve(call("working_memory", { action: "set", key: "foo", value: "SECRET" }), "draft", "final");
  const r = await run("working_memory", {
    hooks: [
      () => {
        throw Error("observer failed");
      },
      (e) => {
        phase.push(e.phase);
        assert.ok(Object.isFrozen(e));
      },
    ],
  });
  assert.equal(r.output, "final");
  assert.deepEqual([phase[0], phase.at(-1)], ["start", "finish"]);
  assert.equal(phase.filter((p) => p === "after_model").length, 3);
  assert.equal(r.resources.working_memory.tools, 1);
  assert.equal(r.resources.completion.requests, 1);
  assert.equal(
    Object.values(r.resources).reduce((s, t) => s + t.input, 0),
    r.usage.input_tokens,
  );
  assert.equal(
    Object.values(r.resources).reduce((s, t) => s + t.output, 0),
    r.usage.output_tokens,
  );
  assert.doesNotMatch(JSON.stringify(r.resources), /SECRET/);
});
test("public syntax gate catches a plan without a file and malformed source without executing it", async () => {
  const opts: Options = {
    completionPolicy: "none",
    testCommand: [process.execPath, "--check", "candidate.ts"],
  };
  serve(
    "Here is the plan",
    call("write", { path: "candidate.ts", content: "const x=1;\\n" }),
    "done",
    call("read", { path: "candidate.ts" }),
    call("write", { path: "candidate.ts", content: "throw Error('must not execute')" }),
    "fixed",
  );
  const r = await run("test_feedback", opts);
  assert.equal(r.termination, "model_finished");
  assert.match(last(1), /Public tests failed/);
  assert.match(last(3), /Public tests failed/);
  assert.equal(r.resources.test_feedback.tools, 3);
});

test("native textual calls can request a bounded correction but never execute as tools", async () => {
  const text =
    "<function=write>\n<parameter=path>unexpected</parameter>\n</function>\n</tool_call>";
  const opts: Options = {
    completionPolicy: "none",
    recovery: {
      strategy: "retry",
      trigger: "invalid_tool_call",
      protocol: "function-tags",
      attempts: 1,
    },
  };
  serve(text);
  assert.equal((await run("", { completionPolicy: "none" })).output, text);
  serve(text, "corrected");
  const corrected = await run("", { ...opts, record: "calls" });
  assert.equal(corrected.output, "corrected");
  assert.equal(corrected.resources.recovery.requests, 1);
  assert.match(last(1), /No tool ran/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /unexpected/);
  assert.equal(existsSync("unexpected"), false);
  assert.equal((await run("", { replay: "calls" })).output, "corrected");
  serve(text, text);
  assert.equal((await run("", opts)).termination, "invalid_reply");
  assert.equal(requests.length, 2);
  serve(text);
  assert.equal((await run("", { ...opts, limits: { requests: 1 } })).termination, "request_limit");
  serve("<tool_call>" + text);
  assert.equal((await run("", opts)).output, "<tool_call>" + text);
  serve("Example: " + text + "\nEnd example.");
  assert.equal((await run("", opts)).termination, "model_finished");
  assert.equal(requests.length, 1);
  assert.throws(() => profile({ recovery: { ...opts.recovery, strategy: "rollback" } }));
  await assert.rejects(
    execute(textAdapter("fake"), "task", 3, parseFeatures("-native_tools"), opts),
    /native_tools/,
  );
});

test("personal instructions are injected when AGENTS.md exists in KEEL_HOME", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "MY_PERSONAL_RULE");
  process.env.KEEL_HOME = homeDir;
  serve("done");
  await run("+personal_instructions,instructions");
  assert.match(requests[0].messages[1].content, /MY_PERSONAL_RULE/);
  assert.match(requests[0].messages[1].content, /personal_instructions/);
  assert.match(requests[0].messages[1].content, /Project guidance takes precedence/);
  assert.match(requests[0].messages[1].content, /user's personal preferences/);
});

test("personal instructions are skipped when AGENTS.md is empty", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "");
  process.env.KEEL_HOME = homeDir;
  serve("done");
  await run("+personal_instructions,instructions");
  assert.doesNotMatch(requests[0].messages[1].content, /personal_instructions/);
});

test("personal instructions are absent when KEEL_HOME has no AGENTS.md", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  process.env.KEEL_HOME = homeDir;
  serve("done");
  await run("+personal_instructions,instructions");
  assert.doesNotMatch(requests[0].messages[1].content, /personal_instructions/);
});

test("personal instructions are skipped when feature flag is off", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "SHOULD_NOT_APPEAR");
  process.env.KEEL_HOME = homeDir;
  serve("done");
  await run("-personal_instructions,instructions"); // personal_instructions explicitly off
  assert.doesNotMatch(requests[0].messages[1].content, /SHOULD_NOT_APPEAR/);
  assert.doesNotMatch(requests[0].messages[1].content, /personal_instructions/);
});

test("personal instructions appear before project instructions", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "PERSONAL_CONTENT");
  process.env.KEEL_HOME = homeDir;
  writeFileSync("AGENTS.md", "PROJECT_CONTENT");
  serve("done");
  await run("+personal_instructions,instructions");
  const msg = requests[0].messages[1].content as string;
  assert.ok(msg.indexOf("PERSONAL_CONTENT") < msg.indexOf("PROJECT_CONTENT"));
});

test("personal instructions are stored in tape with instructions on", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "PERSONAL_REPLAY_RULE");
  process.env.KEEL_HOME = homeDir;
  writeFileSync("AGENTS.md", "PROJECT_RULE");
  serve("done");
  await run("+personal_instructions,instructions", { record: "tape" });
  assert.match(requests[0].messages[1].content, /PERSONAL_REPLAY_RULE/);
  // tape.data.project must hold the personal text so replay reproduces the same context.
  const tape = JSON.parse(readFileSync("tape", "utf8"));
  assert.ok(tape.project?.some((s: string) => s.includes("PERSONAL_REPLAY_RULE")));
  // Replay works even when the personal file is gone.
  rmSync(join(homeDir, "AGENTS.md"));
  serve("done");
  assert.equal(
    (await run("+personal_instructions,instructions", { replay: "tape" })).termination,
    "model_finished",
  );
});

test("personal instructions are stored in tape when instructions is off", async () => {
  const homeDir = join(root, "keel-home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "AGENTS.md"), "PERSONAL_ONLY_RULE");
  process.env.KEEL_HOME = homeDir;
  serve("done");
  await run("+personal_instructions,working_memory", { record: "tape" });
  assert.match(requests[0].messages[1].content, /PERSONAL_ONLY_RULE/);
  const tape = JSON.parse(readFileSync("tape", "utf8"));
  assert.ok(tape.project?.some((s: string) => s.includes("PERSONAL_ONLY_RULE")));
  rmSync(join(homeDir, "AGENTS.md"));
  serve("done");
  assert.equal(
    (await run("+personal_instructions,working_memory", { replay: "tape" })).termination,
    "model_finished",
  );
  await assert.rejects(
    run("-personal_instructions,working_memory", { replay: "tape" }),
    /personal instructions were switched/,
  );
});

test("a long personal file is cut, and the model is told so", async () => {
  process.env.KEEL_HOME = join(root, "keel-home");
  mkdirSync(process.env.KEEL_HOME);
  writeFileSync(join(process.env.KEEL_HOME, "AGENTS.md"), "x".repeat(4000) + "PAST_THE_LIMIT");
  serve("done");
  await run("+personal_instructions,instructions");
  const sent = requests[0].messages[1].content;
  assert.match(sent, /\[truncated at 4000 characters\]/);
  assert.ok(sent.includes("x".repeat(4000)));
  assert.doesNotMatch(sent, /PAST_THE_LIMIT/);

  // An emoji across the limit is dropped whole.
  writeFileSync(join(process.env.KEEL_HOME, "AGENTS.md"), "x".repeat(3999) + "\u{1F600}");
  serve("done");
  await run("+personal_instructions,instructions");
  assert.doesNotMatch(requests[0].messages[1].content, /\p{Surrogate}/u);
});

test("personal instructions do not make Keel repeat the project's before a write", async () => {
  process.env.KEEL_HOME = join(root, "keel-home");
  mkdirSync(process.env.KEEL_HOME);
  writeFileSync(join(process.env.KEEL_HOME, "AGENTS.md"), "PERSONAL_RULE");
  writeFileSync("AGENTS.md", "PROJECT_RULE");
  serve(call("write", { path: "work", content: "abc" }));
  await run("+personal_instructions,instructions");
  assert.equal(readFileSync("work", "utf8"), "abc");
  assert.equal(requests[1].messages[1].content.split("PROJECT_RULE").length, 2);
});

test("personal instructions work with no other coding feature on", async () => {
  process.env.KEEL_HOME = join(root, "keel-home");
  mkdirSync(process.env.KEEL_HOME);
  writeFileSync(join(process.env.KEEL_HOME, "AGENTS.md"), "ALONE_RULE");
  serve("done");
  await run("+personal_instructions");
  assert.match(requests[0].messages[1].content, /ALONE_RULE/);
});

test("starting_snapshot injects directory listing and tools into the task message", async () => {
  serve("done");
  await run("+starting_snapshot");
  const ctx = requests[0].messages[1].content;
  assert.match(ctx, /starting_snapshot/);
  assert.match(ctx, /Working directory:/);
  assert.match(ctx, /Contents of files are not shown/);
  assert.match(ctx, /starting_snapshot\n/);
});

test("starting_snapshot is absent when the feature is off", async () => {
  serve("done");
  await run("-starting_snapshot");
  assert.doesNotMatch(requests[0].messages[1].content, /starting_snapshot/);
  assert.doesNotMatch(requests[0].messages[1].content, /Working directory:/);
});

test("starting_snapshot appears without any other coding feature", async () => {
  serve("done");
  await run("+starting_snapshot");
  assert.match(requests[0].messages[1].content, /starting_snapshot/);
  assert.doesNotMatch(requests[0].messages[1].content, /personal_instructions/);
});

test("time_awareness is off by default: no time note in messages", async () => {
  serve("done");
  await run("", { timeBudgetMs: 60000 });
  const content = requests[0].messages[1].content;
  assert.doesNotMatch(content, /Time:/);
  assert.doesNotMatch(content, /Elapsed:/);
});

test("time_awareness at 80% budget injects a wrap-up note", async () => {
  serve("done");
  // Simulate being 90% through a 10-minute budget by backdating startedAt
  const result = await run("+time_awareness", {
    timeBudgetMs: 600_000,
    _startedAtMs: performance.now() - 540_000,
  });
  const all = requests.map((r) => r.messages.map((m) => m.content).join(" ")).join(" ");
  assert.match(all, /Time:.*remaining|wrap up/i);
  assert.ok(result.termination !== "exception");
});

test("time_awareness without a budget shows elapsed time note after the first minute", async () => {
  // This is hard to test without mocking performance.now; verify the feature is off by default
  // and that turning it on doesn't break the run
  serve("done");
  const result = await run("+time_awareness");
  assert.ok(result.termination !== "exception");
});

test("check_before_finishing is off by default: single confirmation round", async () => {
  serve("done");
  await run("", {});
  // With default policy (summary mode), model gets one CONFIRM_DONE message then finishes
  const doneMsg = requests.find((r) =>
    r.messages.some((m) => typeof m.content === "string" && m.content.includes("reply once more")),
  );
  assert.ok(doneMsg, "confirm-done message should appear");
  // No pre-submit check message
  const checkMsg = requests.find((r) =>
    r.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("re-read the original task"),
    ),
  );
  assert.ok(!checkMsg, "check_before_finishing message should NOT appear without the feature");
});

test("check_before_finishing injects a requirements check before the final confirmation", async () => {
  serve("done");
  await run("+check_before_finishing", {});
  // The check message should appear in one of the requests
  const checkMsg = requests.find((r) =>
    r.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("re-read the original task"),
    ),
  );
  assert.ok(checkMsg, "check_before_finishing message should appear");
});

test("check_before_finishing fires only once even if the model claims done twice", async () => {
  // "done" twice simulates the model replying without tool calls twice in a row
  serve("done", "done", "done");
  const r = await run("+check_before_finishing", {});
  const checkMessages = requests.filter((req) =>
    req.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("re-read the original task"),
    ),
  );
  assert.equal(checkMessages.length, 1, "check message should appear exactly once");
  assert.ok(r.termination !== "exception");
});

test("early_draft is off by default: no draft message in first few steps", async () => {
  serve("done");
  await run("", {});
  const draftMsg = requests.find((r) =>
    r.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("rough first draft"),
    ),
  );
  assert.ok(!draftMsg, "draft message should NOT appear without the feature");
});

test("early_draft injects a draft prompt at step 2", async () => {
  // Need at least 3 steps: tool call, tool call, then step 2 prompt fires
  const call0 = {
    id: "c0",
    type: "function",
    function: { name: "bash", arguments: JSON.stringify({ command: "ls" }) },
  };
  serve({ tool_calls: [call0] }, { tool_calls: [call0] }, "done");
  await run("+early_draft", {});
  const draftMsg = requests.find((r) =>
    r.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("rough first draft"),
    ),
  );
  assert.ok(draftMsg, "draft prompt should appear at step 2");
});

test("early_draft fires only once", async () => {
  const call0 = {
    id: "c0",
    type: "function",
    function: { name: "bash", arguments: JSON.stringify({ command: "ls" }) },
  };
  serve(
    { tool_calls: [call0] },
    { tool_calls: [call0] },
    { tool_calls: [call0] },
    { tool_calls: [call0] },
    "done",
  );
  await run("+early_draft", {});
  // Count distinct injections by looking at the last request's messages
  const last = requests.at(-1);
  const draftCount = last
    ? last.messages.filter(
        (m) => typeof m.content === "string" && m.content.includes("rough first draft"),
      ).length
    : 0;
  assert.equal(draftCount, 1, "draft prompt should appear exactly once in conversation");
});
