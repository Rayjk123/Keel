import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sourceFiles } from "../eval/targeted/sandbox.ts";
import { redact } from "../observability.ts";
import { registry } from "../features/registry.ts";
import { rejectedReply, rejection } from "../text-mode.ts";
import { inBatches, lock, wellFormed } from "../eval/targeted/run.ts";
import {
  faultOf,
  live,
  recording,
  scripted,
  Spending,
  type Exchange,
} from "../eval/targeted/models.ts";
import { checkModes, withChecks, withoutChecks } from "../eval/targeted/checks.ts";
import { profile } from "../config.ts";
import type { Graph } from "../features/verification-graph.ts";
import { command } from "../subprocess.ts";
import { coverPairs, makePlan } from "../eval/targeted/plan.ts";
import { changes, loadTask, selectTasks, taskNames } from "../eval/targeted/tasks.ts";
import {
  holm,
  interval,
  signFlip,
  verdicts,
  type Row,
  noticeable,
} from "../eval/targeted/verdict.ts";

const EVALS = new URL("../eval/targeted/evals/", import.meta.url).pathname;
const read = (name: string) => JSON.parse(readFileSync(join(EVALS, name), "utf8"));
const limits = { requests: 5, tools: 5, milliseconds: 60_000 };
const plan = (extra: object, tasks = ["a", "b"]) =>
  makePlan(
    {
      version: 1,
      name: "t",
      models: ["scripted/solve"],
      limits,
      setups: { one: {}, two: { "tools.native": "bash" } },
      ...extra,
    },
    tasks,
  );

test("a rejected text reply records why", () => {
  const block = (tag: string) => "```" + tag + "\nls\n```";
  const reasons: [string, string][] = [
    ["", "empty"],
    ["  \n", "empty"],
    [block("bash") + "\n\n" + block("bash"), "several_blocks"],
    ["```bash\nls", "unfinished_block"],
    [block("sh"), "other_block"],
    [block(""), "other_block"],
    ['<tool_call>{"name":"bash"}</tool_call>', "tool_markup"],
    ['{"command": "ls"}', "tool_markup"],
    ["I will look at the files.", "no_block"],
  ];
  for (const [reply, reason] of reasons)
    assert.equal(rejection(reply).reason, reason, JSON.stringify(reply));
  assert.equal(
    rejection(block("bash") + "\n" + block("python") + "\n" + block("bash")).other_blocks,
    1,
  );
});

test("a tool call in place of a block is named as the reason", () => {
  assert.equal(rejection("", "strict", 1).reason, "tool_call");
});

test("a long unbroken reply is handled quickly, and control characters are not printed", () => {
  const long = "a".repeat(200_000);
  const started = performance.now();
  rejectedReply(long, rejection(long));
  redact(long);
  assert.ok(performance.now() - started < 1000);
  assert.doesNotMatch(rejectedReply("\x1b[2Jhi", rejection("hi")), /\x1b/);
  assert.equal(redact('my-api_key="x y" z'), "my-api_key=[redacted] z");
});

test("a failed job waits for the ones already started and begins no more", async () => {
  const done: number[] = [];
  await assert.rejects(
    inBatches([0, 1, 2, 3], 2, async (n) => {
      if (n === 0) throw Error("broke");
      await new Promise((r) => setTimeout(r, 20));
      done.push(n);
    }),
    /broke/,
  );
  assert.deepEqual(done, [1]);
});

test("a damaged result row is refused", () => {
  const good = {
    valid: true,
    passed: false,
    failed: ["hidden checks"],
    rejected: [],
    extra: [],
    termination: "x",
    classification: "y",
    requests: 1,
    tools: 1,
    commands: 1,
    tokens: null,
    spent: 0,
    ms: 1,
  };
  const check = (change: object) =>
    wellFormed({ ...good, ...change } as unknown as Parameters<typeof wellFormed>[0]);
  assert.ok(check({}));
  for (const change of [
    { passed: "false" },
    { passed: true },
    { requests: null },
    { failed: "x" },
    { valid: 1 },
  ])
    assert.ok(!check(change), JSON.stringify(change));
});

test("every line of a saved reply is marked, and long replies are cut", () => {
  const reply =
    "stopped: request timed out\r\nTraceback\rError: x\u2028TimeoutError\x85a\n" + "y".repeat(9000);
  const saved = rejectedReply(reply, rejection(reply));
  const lines = saved.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  assert.equal(lines.length, 8);
  assert.ok(lines.every((line) => line.startsWith("rejected reply | ")));
  assert.ok(saved.length < 4400 && saved.endsWith("| [cut]"));
  const secret = 'API_KEY="abc123" and sk-abcdefghijkl';
  assert.doesNotMatch(rejectedReply(secret, rejection(secret)), /abc/);
});

test("a plan runs every setup on every task in a repeatable shuffled order", () => {
  const p = plan({ repetitions: 3, compare: [["one", "two"]] });
  assert.equal(p.schedule.length, 12);
  assert.equal(new Set(p.schedule.map((s) => JSON.stringify(s))).size, 12);
  assert.deepEqual(p.schedule, plan({ repetitions: 3, compare: [["one", "two"]] }).schedule);
  assert.notDeepEqual(
    p.schedule,
    plan({ repetitions: 3, seed: 7, compare: [["one", "two"]] }).schedule,
  );
});

test("an explicit tool exposure and unset nested values are understood", () => {
  assert.equal(plan({ setups: { one: {}, two: { "tools.exposure": "all" } } }).setups.length, 2);
  assert.deepEqual(
    plan({
      setups: { one: { "recovery.protocol": null, "features.context_management.strategy": null } },
    }).setups[0].profile,
    {},
  );
  assert.equal(
    plan({
      setups: undefined,
      coverage: "pairs",
      sweep: { "features.loop_detection": [true, false] },
    }).setups.length,
    2,
  );
});

test("a plan refuses mistakes before anything runs", () => {
  const sweep = {
    "features.loop_detection": [true, false],
    "features.adaptive_retry": [true, false],
  };
  const cases: [object, RegExp][] = [
    [{ typo: 1 }, /Unknown eval settings/],
    [{ setups: { one: {}, two: {} } }, /same setup/],
    [{ setups: { one: {}, two: { "tools.native": "all" } } }, /same setup/],
    [{ setups: { one: {}, two: { systemPrompt: "shared" } } }, /same setup/],
    [
      {
        base: { completionPolicy: "none" },
        setups: { one: { completionPolicy: null }, two: { completionPolicy: "summary" } },
      },
      /same setup/,
    ],
    [{ setups: { one: {}, two: { "features.context_management": true } } }, /same setup/],
    [{ setups: { one: {}, two: { "features.planning": false } } }, /same setup/],
    [
      {
        base: { features: { self_review: true } },
        setups: { one: {}, two: { completionPolicy: "self_review" } },
      },
      /same setup/,
    ],
    [{ setups: { one: {}, two: { "features.checkpoints": false } } }, /same setup/],
    [
      {
        setups: {
          one: {},
          two: {
            "features.context_management.control": "harness",
            "features.context_management.threshold": 0.85,
          },
        },
      },
      /same setup/,
    ],
    [
      {
        setups: {
          one: { "features.working_memory": true },
          two: {
            "features.working_memory.control": "model",
            "features.working_memory.capacity": 12,
          },
        },
      },
      /same setup/,
    ],
    [{ base: { features: 17 } }, /./],
    [{ setups: { one: {}, two: { "features.streaming": false } } }, /cannot be compared/],
    [{ base: { features: { execution_budgets: false } } }, /execution_budgets on/],
    [
      {
        setups: undefined,
        sweep: { ...sweep, systemPrompt: ["shared", "typo"] },
        coverage: "pairs",
      },
      /No working setup has systemPrompt/,
    ],
    [{ setups: { one: { "features.nope": true } } }, /not a registered setting/],
    [{ compare: [["one", "three"]] }, /compare must list/],
    [
      {
        compare: [
          ["one", "two"],
          ["two", "one"],
        ],
      },
      /same pair twice/,
    ],
    [{ repetitions: 3, temperature: 0 }, /temperature 0/],
    [
      { setups: undefined, sweep, coverage: "pairs", compare: [["s0-0", "s1-1"]] },
      /cannot compare/,
    ],
    [{ setups: { one: { "features.test_feedback": true } } }, /test command/],
    [{ setups: { one: { "features.verification_graph": true } } }, /Use checks/],
    [{ setups: { one: { checks: "always" } } }, /checks must be/],
    [{ setups: { one: { checks: "stop" }, two: { checks: "stop" } } }, /same setup/],
    [{ models: ["hosted/x"] }, /needs prices/],
    [{ models: ["ollama/x:cloud"] }, /models must list/],
    [{ limits: { requests: 1 } }, /limits needs/],
  ];
  for (const [change, message] of cases)
    assert.throws(() => plan(change), message, JSON.stringify(change));
});

test("pairs coverage includes every allowed pair and reports the rest", () => {
  const sizes = [2, 3, 2, 4, 2, 2];
  const valid = (r: number[]) => !(r[0] === 1 && r[1] === 2) && !(r[4] === 1 && r[5] === 0);
  const { rows, impossible } = coverPairs(sizes, valid, 1);
  assert.ok(rows.every(valid));
  assert.ok(rows.length <= 20, `${rows.length} rows`);
  assert.deepEqual(impossible, [
    [0, 1, 1, 2],
    [4, 1, 5, 0],
  ]);
  for (let i = 0; i < sizes.length; i++)
    for (let j = i + 1; j < sizes.length; j++)
      for (let a = 0; a < sizes[i]; a++)
        for (let b = 0; b < sizes[j]; b++)
          assert.equal(
            rows.some((r) => r[i] === a && r[j] === b),
            !impossible.some((x) => x.join() === [i, a, j, b].join()),
          );
  assert.deepEqual(coverPairs([2, 2], () => true, 1).rows.length, 4);
});

test("the breakage sweep covers every registered setting", () => {
  const skipped = {
    "features.test_feedback": "needs a test command for each task",
    "features.verification_graph": "needs a graph for each task",
    textReplies: "has one value",
  };
  const swept = Object.keys(read("pairs.json").sweep);
  const missing = registry
    .map((r) => r.path)
    .filter(
      (path) => !(path in skipped) && !swept.some((s) => s === path || s.startsWith(path + ".")),
    );
  assert.deepEqual(missing, [], "add new settings to eval/targeted/evals/pairs.json");
});

test("pairs that only work after two other changes are still covered", () => {
  const { tasks: _, ...rest } = read("pairs.json");
  const p = makePlan(rest, ["a"]);
  assert.ok(
    p.setups.some((s) => s.profile.activation && s.profile.completionPolicy === "self_review"),
  );
  assert.deepEqual(p.impossible, [
    'activation=["planning"] with features.native_tools=false',
    'activation=["planning"] with features.planning=false',
    'completionPolicy="none" with features.native_tools=false',
    'completionPolicy="preserve_format" with features.native_tools=false',
    'completionPolicy="self_review" with features.native_tools=false',
    'completionPolicy="none" with features.self_review=true',
    'completionPolicy="summary" with features.self_review=true',
    'completionPolicy="preserve_format" with features.self_review=true',
    'completionPolicy="self_review" with features.self_review=false',
    "features.adaptive_retry=true with features.native_tools=false",
    "features.cancellation=true with features.native_tools=false",
    "features.change_of_approach=true with features.native_tools=false",
    "features.check_before_finishing=true with features.native_tools=false",
    "features.checkpoints=true with features.native_tools=false",
    "features.code_search=false with features.native_tools=false",
    "features.completion_verification=true with features.native_tools=false",
    'features.context_management.control="harness" with features.native_tools=false',
    'features.context_management.control="model" with features.native_tools=false',
    'features.context_management.control="hybrid" with features.native_tools=false',
    "features.cut_off_retry=true with features.native_tools=false",
    "features.early_draft=true with features.native_tools=false",
    "features.execution_budgets=true with features.native_tools=false",
    "features.git=false with features.native_tools=false",
    "features.image_view=true with features.native_tools=false",
    "features.instructions=false with features.native_tools=false",
    "features.interactive_bash=true with features.native_tools=false",
    "features.loop_detection=true with features.native_tools=false",
    "features.native_tools=false with features.personal_instructions=true",
    "features.native_tools=false with features.planning=false",
    "features.native_tools=false with features.progress_detection=true",
    "features.native_tools=false with features.reasoning_replay=true",
    "features.native_tools=false with features.repository_map=false",
    "features.native_tools=false with features.self_review=true",
    "features.native_tools=false with features.skills_support=true",
    "features.native_tools=false with features.starting_snapshot=true",
    "features.native_tools=false with features.streaming=true",
    "features.native_tools=false with features.time_awareness=true",
    "features.native_tools=false with features.working_memory=false",
    "features.native_tools=false with recovery=null",
    'features.native_tools=false with recovery={"strategy":"replan","attempts":1,"trigger":"tool_error"}',
    "features.native_tools=false with resourceFeedback=false",
    'features.native_tools=false with systemPrompt="default"',
    'features.native_tools=false with tools.exposure="progressive"',
    'features.native_tools=false with tools.native="bash"',
  ]);
  for (const activation of [
    ["planning", "code_search"],
    ["planning", "code_search", "repository_map"],
  ]) {
    const q = makePlan({ ...rest, sweep: { ...rest.sweep, activation: [null, activation] } }, [
      "a",
    ]);
    assert.ok(
      q.setups.some((s) => s.profile.activation && s.profile.completionPolicy === "self_review"),
    );
    assert.ok(!q.impossible.some((x) => x.startsWith("activation") && x.includes("self_review")));
  }
  const linked = plan({
    setups: undefined,
    coverage: "pairs",
    sweep: {
      "features.context_management.control": ["harness", "hybrid"],
      "features.context_management.strategy": ["truncate", "summarize"],
    },
  });
  assert.equal(linked.setups.length, 4);
});

test("every saved eval file makes a plan", () => {
  for (const file of readdirSync(EVALS)) {
    const { tasks, ...rest } = read(file);
    assert.ok(
      makePlan(
        rest,
        selectTasks(tasks, false).map((t) => t.id),
      ).schedule.length,
      file,
    );
  }
});

const row = (task: string, setup: string, passed: boolean, more: Partial<Row> = {}): Row => ({
  model: "m",
  task,
  round: 1,
  setup,
  valid: true,
  passed,
  requests: 2,
  tokens: 10,
  ms: 1,
  ...more,
});
const names = Array.from({ length: 8 }, (_, i) => "t" + i);
const both = (rounds = 1) =>
  names.flatMap((task) =>
    Array.from({ length: rounds }, (_, r) =>
      ["a", "b"].map((setup) => ({ model: "m", task, round: r + 1, setup })),
    ).flat(),
  );

test("the verdict maths matches hand-worked values", () => {
  assert.equal(signFlip([1, 1, 1, 1, 1, 1, 1, 1]), 2 / 256);
  assert.equal(signFlip([1, -1]), 1);
  assert.equal(signFlip([0, 0]), 1);
  assert.equal(signFlip([1, 1, 1, -1]), 10 / 16);
  assert.ok(Math.abs(signFlip(Array(20).fill(1))) < 0.001);
  [0.03, 0.06, 0.06].forEach((want, i) =>
    assert.ok(Math.abs(holm([0.01, 0.04, 0.03])[i] - want) < 1e-12),
  );
  assert.deepEqual(interval([1, 1, 1]), [1, 1]);
});

test("a comparison counts each task once, however often it was repeated", () => {
  const schedule = both(3);
  const rows = schedule.map((s) =>
    row(s.task, s.setup, s.task === "t0" && s.setup === "b", { round: s.round }),
  );
  const [v] = verdicts(rows, { compare: [["a", "b"]], schedule });
  assert.equal(v.tasks, 8);
  assert.equal(v.lift, 1 / 8);
  assert.equal(v.p, 1);
  assert.equal(v.result, "no clear difference");
  assert.equal(v.up, 1);
});

test("verdicts report better, worse and incomplete", () => {
  const schedule = both();
  const better = schedule.map((s) => row(s.task, s.setup, s.setup === "b"));
  assert.equal(verdicts(better, { compare: [["a", "b"]], schedule })[0].result, "better");
  assert.equal(verdicts(better, { compare: [["b", "a"]], schedule })[0].result, "worse");
  assert.equal(
    verdicts(better.slice(1), { compare: [["a", "b"]], schedule })[0].result,
    "incomplete",
  );
  const three = names.flatMap((task) =>
    ["a", "b", "c"].map((setup) => ({ model: "m", task, round: 1, setup })),
  );
  const compare: [string, string][] = [
    ["a", "b"],
    ["a", "c"],
  ];
  const rows = three.map((s) => row(s.task, s.setup, s.setup === "b" && s.task < "t6"));
  const whole = verdicts(rows, { compare, schedule: three });
  const part = verdicts(rows.slice(0, -1), { compare, schedule: three });
  assert.equal(whole[0].adjusted, 0.0625);
  assert.equal(part[0].adjusted, 0.0625);
  assert.equal(part[1].result, "incomplete");
  better[0].valid = false;
  assert.equal(verdicts(better, { compare: [["a", "b"]], schedule })[0].result, "incomplete");
});

test("two versions of Keel can share the same settings, but the same version twice is refused", () => {
  const versions = (before?: unknown, after?: unknown) =>
    plan(
      {
        setups: {
          before: before === undefined ? {} : { keel: before },
          after: after === undefined ? {} : { keel: after },
        },
        compare: [["before", "after"]],
      },
      names,
    );
  assert.deepEqual(
    versions("main").setups.map((s) => s.keel),
    ["main", undefined],
  );
  assert.throws(() => versions("main", "main"), /same setup/);
  for (const bad of ["--output=x", "", 3, "a b", "a:b"])
    assert.throws(() => versions(bad), /must be a Git commit/);
});

test("a verdict says how small a gain it could have noticed", () => {
  const few = noticeable(Array(8).fill(0.4), 3)!;
  assert.ok(few >= 0.4 && few <= 0.6);
  assert.ok(noticeable(Array(36).fill(0.4), 3)! < few);
  assert.equal(noticeable(Array(8).fill(1), 3), null);
  assert.equal(noticeable(Array(4).fill(0), 3), null);
});

test("a two by two sweep reports the extra effect of both together", () => {
  const p = plan(
    {
      setups: undefined,
      sweep: { "features.loop_detection": [true, false], "features.adaptive_retry": [true, false] },
    },
    names,
  );
  const last = p.setups[3].name;
  const rows = p.schedule.map((s) => row(s.task, s.setup, s.setup === last, { model: s.model }));
  const [v] = verdicts(rows, p);
  assert.equal(v.label, "extra effect of both together");
  assert.equal(v.lift, 1);
  assert.equal(v.result, "better");
});

test("the spending cap stops a request before it is sent", async (t) => {
  let sent = 0;
  let savedWhenSent = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => (
    sent++,
    (savedWhenSent = saved.length),
    new Response(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10 } }))
  );
  t.after(() => (globalThis.fetch = original));
  const saved: number[] = [];
  const spending = new Spending(0.05, 0, (usd) => saved.push(usd));
  const ask = live(
    "http://x.test/v1",
    "k",
    { maxReplyTokens: 1000 },
    { price: { input: 1, output: 10 }, spending },
  );
  const body = JSON.stringify({ model: "m", messages: [] });
  await ask("/v1/chat/completions", body, new AbortController().signal);
  assert.ok(Math.abs(spending.spent - 0.0002) < 1e-9);
  assert.equal(savedWhenSent, 1);
  assert.equal(saved.at(-1), spending.spent);
  spending.spent = 0.045;
  await assert.rejects(
    ask("/v1/chat/completions", body, new AbortController().signal),
    /Spending cap/,
  );
  assert.equal(sent, 1);
});

test("odd usage numbers keep the full reservation", () => {
  for (const bad of [null, "x", NaN, -5, 1.5, undefined]) {
    const spending = new Spending(10, 0);
    const settle = spending.reserve({ input: 1, output: 1 }, 1e6, 1e6);
    settle({ prompt_tokens: bad, completion_tokens: 1 });
    assert.ok(spending.spent > 2, String(bad));
  }
  let full = true;
  const broken = new Spending(1, 0, () => {
    if (full) throw Error("disk full");
  });
  assert.throws(() => broken.reserve({ input: 1, output: 1 }, 10, 10), /disk full/);
  assert.equal(broken.spent, 0);
  full = false;
  assert.throws(() => new Spending(1, undefined as never), /valid amount/);
  assert.throws(() => new Spending(1, NaN), /valid amount/);
  assert.throws(() => new Spending(1, null as never), /valid amount/);
});

test("model faults count, and provider faults do not", () => {
  assert.equal(faultOf(400, "This model's maximum context length is 8192 tokens"), "model");
  assert.equal(faultOf(500, "error parsing tool call: raw='{'"), "model");
  assert.equal(faultOf(400, "input is too long"), "model");
  assert.equal(faultOf(500, "context window service unavailable"), "provider");
  assert.equal(faultOf(503, "error parsing tool call service unavailable"), "provider");
  assert.equal(faultOf(429, "rate limit while parsing tool calls"), "provider");
  assert.equal(faultOf(200, '{"error":{"code":400,"message":"input is too long"}}'), "model");
  assert.equal(faultOf(429, "rate limit"), "provider");
  assert.equal(faultOf(200, "not json"), "provider");
});

test("two runs cannot share an output folder", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keel-lock-"));
  t.after(() => rmSync(root, { recursive: true }));
  const path = join(root, "running");
  const release = lock(path);
  assert.throws(() => lock(path), /already going/);
  release();
  writeFileSync(path, "99999999");
  assert.throws(() => lock(path), /crashed/);
});

test("a request that fails after it was sent keeps its full reserved cost", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Promise.reject(Error("lost"));
  t.after(() => (globalThis.fetch = original));
  const spending = new Spending(1, 0);
  const ask = live(
    "http://x.test/v1",
    undefined,
    { maxReplyTokens: 1000 },
    { price: { input: 1, output: 10 }, spending },
  );
  await assert.rejects(ask("/v1/chat/completions", "{}", new AbortController().signal), /lost/);
  assert.ok(spending.spent >= 0.01);
});

test("every raw reply is recorded", async () => {
  const exchanges: Exchange[] = [];
  const ask = recording(scripted("two-blocks", loadTask("page-edges")), exchanges);
  await ask(
    "/v1/chat/completions",
    JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }] }),
    new AbortController().signal,
  );
  assert.equal(exchanges.length, 1);
  assert.match(JSON.stringify(exchanges[0].reply), /pwd/);
});

test("tasks are well formed and held-back tasks need a switch", () => {
  const all = taskNames().map((id) => loadTask(id));
  assert.ok(all.some((t) => t.split === "held") && all.some((t) => t.split === "compare"));
  assert.throws(() => selectTasks("held", false), /--held/);
  const held = all.find((t) => t.split === "held")!;
  assert.throws(() => selectTasks([held.id], false), /--held/);
  assert.equal(selectTasks([held.id], true).length, 1);
  assert.ok(selectTasks("compare", false).every((t) => t.split === "compare"));
});

test("every task has visible checks that differ from its hidden ones", () => {
  const all = taskNames().map((id) => loadTask(id));
  assert.deepEqual(withoutChecks(all), []);
  for (const t of all) assert.notDeepEqual(t.checks, t.hidden);
});

test("each check mode makes a valid graph, and only one of them repairs", () => {
  const { checks } = loadTask("page-edges");
  for (const mode of checkModes) {
    const p = withChecks({}, checks, mode);
    profile(p);
    const graph = p.verificationGraph as { limits: { repairs: number }; nodes: object };
    assert.equal(graph.limits.repairs, mode === "repair" ? 3 : 0);
    assert.equal("repair" in graph.nodes, mode === "repair");
    assert.equal(
      (p.features!.verification_graph as { control: string }).control,
      mode === "observe" ? "observe" : "harness",
    );
  }
});

test("the visible checks run without leaving a file the model could read", async () => {
  const work = mkdtempSync(join(tmpdir(), "keel-checks-"));
  const file =
    'import sys\nprint(open("answer").read(), __file__, file=sys.stderr)\nsys.exit(open("answer").read() != "good")';
  const node = (
    withChecks({}, { "check.py": Buffer.from(file).toString("base64") }, "stop")
      .verificationGraph as Graph
  ).nodes.tests;
  assert.ok(node.type === "command");
  for (const [answer, status] of [
    ["good", 0],
    ["bad", 1],
  ] as const) {
    writeFileSync(join(work, "answer"), answer);
    const r = await command(node.argv!, 30_000, undefined, "", { env: process.env, cwd: work });
    assert.equal(r.status, status, r.stderr);
    assert.match(r.stderr, /checks\/check\.py/);
    assert.doesNotMatch(r.stderr, /keel-\w{6}/);
  }
  rmSync(work, { recursive: true });
});

test("editing or deleting a protected file fails a run, and a new file is only noted", () => {
  const task = loadTask("page-edges");
  const after = { ...task.files, ...task.solution };
  assert.deepEqual(changes(task, after), { damaged: [], extra: [] });
  assert.deepEqual(changes(task, { ...after, "example.mjs": "eA==", "notes.txt": "" }), {
    damaged: ["example.mjs"],
    extra: ["notes.txt"],
  });
  const { "example.mjs": _, ...rest } = after;
  assert.deepEqual(changes(task, rest).damaged, ["example.mjs"]);
});

test("a task folder with a missing part is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keel-tasks-"));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, "x", "files"), { recursive: true });
  writeFileSync(join(root, "x", "files", "a.txt"), "a");
  writeFileSync(
    join(root, "x", "task.json"),
    JSON.stringify({ kind: "shell", split: "compare", prompt: "p", mayChange: ["a.txt"] }),
  );
  assert.throws(() => loadTask("x", root), /hidden\/check/);
});

test("container source files do not import from cli/", () => {
  // The targeted-eval Docker container bundles only the files sourceFiles() lists.
  // Any import from cli/ would crash on startup. This test catches that at CI time.
  const CLI = /from\s+["'][^"']*\/cli\//;
  const violations: string[] = [];
  for (const rel of sourceFiles()) {
    const src = readFileSync(resolve(rel), "utf8");
    if (CLI.test(src)) violations.push(rel);
  }
  assert.deepEqual(
    violations,
    [],
    `These files import from cli/ but are bundled in the eval container: ${violations.join(", ")}`,
  );
});
