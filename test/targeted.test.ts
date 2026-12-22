import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry } from "../features/registry.ts";
import { rejectedReply, rejection } from "../text-mode.ts";
import { live, recording, scripted, Spending, type Exchange } from "../eval/targeted/models.ts";
import { coverPairs, makePlan } from "../eval/targeted/plan.ts";
import { changes, loadTask, selectTasks, taskNames } from "../eval/targeted/tasks.ts";
import { holm, interval, signFlip, verdicts, type Row } from "../eval/targeted/verdict.ts";

const EVALS = new URL("../eval/targeted/evals/", import.meta.url).pathname;
const read = (name: string) => JSON.parse(readFileSync(join(EVALS, name), "utf8"));
const limits = { requests: 5, tools: 5, milliseconds: 60_000 };
const plan = (extra: object, tasks = ["a", "b"]) =>
  makePlan({ version: 1, name: "t", models: ["scripted/solve"], limits, setups: { one: {}, two: { "tools.native": "bash" } }, ...extra }, tasks);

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
  for (const [reply, reason] of reasons) assert.equal(rejection(reply).reason, reason, JSON.stringify(reply));
  assert.equal(rejection(block("bash") + "\n" + block("python") + "\n" + block("bash")).other_blocks, 1);
});

test("every line of a saved reply is marked, and long replies are cut", () => {
  const reply = "stopped: request timed out\r\nTraceback\rError: x\n" + "y".repeat(9000);
  const saved = rejectedReply(reply, rejection(reply));
  assert.ok(saved.split(/\r\n|\r|\n/).every((line) => line.startsWith("| ")));
  assert.ok(saved.length < 4200 && saved.endsWith("| [cut]"));
});

test("a plan runs every setup on every task in a repeatable shuffled order", () => {
  const p = plan({ repetitions: 3, compare: [["one", "two"]] });
  assert.equal(p.schedule.length, 12);
  assert.equal(new Set(p.schedule.map((s) => JSON.stringify(s))).size, 12);
  assert.deepEqual(p.schedule, plan({ repetitions: 3, compare: [["one", "two"]] }).schedule);
  assert.notDeepEqual(p.schedule, plan({ repetitions: 3, seed: 7, compare: [["one", "two"]] }).schedule);
});

test("a plan refuses mistakes before anything runs", () => {
  const sweep = { "features.streaming": [true, false], "features.adaptive_retry": [true, false] };
  const cases: [object, RegExp][] = [
    [{ typo: 1 }, /Unknown eval settings/],
    [{ setups: { one: {}, two: {} } }, /same setup/],
    [{ setups: { one: { "features.nope": true } } }, /not a registered setting/],
    [{ compare: [["one", "three"]] }, /compare must list/],
    [{ compare: [["one", "two"], ["two", "one"]] }, /same pair twice/],
    [{ repetitions: 3, temperature: 0 }, /temperature 0/],
    [{ setups: undefined, sweep, coverage: "pairs", compare: [["s0-0", "s1-1"]] }, /cannot compare/],
    [{ setups: { one: { "features.test_feedback": true } } }, /test command/],
    [{ models: ["hosted/x"] }, /needs prices/],
    [{ models: ["ollama/x:cloud"] }, /models must list/],
    [{ limits: { requests: 1 } }, /limits needs/],
  ];
  for (const [change, message] of cases) assert.throws(() => plan(change), message, JSON.stringify(change));
});

test("pairs coverage includes every allowed pair and reports the rest", () => {
  const sizes = [2, 3, 2, 4, 2, 2];
  const valid = (r: number[]) => !(r[0] === 1 && r[1] === 2) && !(r[4] === 1 && r[5] === 0);
  const { rows, impossible } = coverPairs(sizes, valid, 1);
  assert.ok(rows.every(valid));
  assert.ok(rows.length <= 20, `${rows.length} rows`);
  assert.deepEqual(impossible, [[0, 1, 1, 2], [4, 1, 5, 0]]);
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
    textReplies: "has one value",
  };
  const swept = Object.keys(read("pairs.json").sweep);
  const missing = registry
    .map((r) => r.path)
    .filter((path) => !(path in skipped) && !swept.some((s) => s === path || s.startsWith(path + ".")));
  assert.deepEqual(missing, [], "add new settings to eval/targeted/evals/pairs.json");
});

test("every saved eval file makes a plan", () => {
  for (const file of readdirSync(EVALS)) {
    const { tasks, ...rest } = read(file);
    assert.ok(makePlan(rest, selectTasks(tasks, false).map((t) => t.id)).schedule.length, file);
  }
});

const row = (task: string, setup: string, passed: boolean, more: Partial<Row> = {}): Row => ({
  model: "m", task, round: 1, setup, valid: true, passed, requests: 2, tokens: 10, ms: 1, ...more,
});
const names = Array.from({ length: 8 }, (_, i) => "t" + i);
const both = (rounds = 1) =>
  names.flatMap((task) =>
    Array.from({ length: rounds }, (_, r) => ["a", "b"].map((setup) => ({ model: "m", task, round: r + 1, setup }))).flat(),
  );

test("the verdict maths matches hand-worked values", () => {
  assert.equal(signFlip([1, 1, 1, 1, 1, 1, 1, 1]), 2 / 256);
  assert.equal(signFlip([1, -1]), 1);
  assert.equal(signFlip([0, 0]), 1);
  assert.equal(signFlip([1, 1, 1, -1]), 10 / 16);
  assert.ok(Math.abs(signFlip(Array(20).fill(1))) < 0.001);
  [0.03, 0.06, 0.06].forEach((want, i) => assert.ok(Math.abs(holm([0.01, 0.04, 0.03])[i] - want) < 1e-12));
  assert.deepEqual(interval([1, 1, 1]), [1, 1]);
});

test("a comparison counts each task once, however often it was repeated", () => {
  const schedule = both(3);
  const rows = schedule.map((s) => row(s.task, s.setup, s.task === "t0" && s.setup === "b", { round: s.round }));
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
  assert.equal(verdicts(better.slice(1), { compare: [["a", "b"]], schedule })[0].result, "incomplete");
  better[0].valid = false;
  assert.equal(verdicts(better, { compare: [["a", "b"]], schedule })[0].result, "incomplete");
});

test("a two by two sweep reports the extra effect of both together", () => {
  const p = plan({ setups: undefined, sweep: { "features.streaming": [true, false], "features.adaptive_retry": [true, false] } }, names);
  const last = p.setups[3].name;
  const rows = p.schedule.map((s) => row(s.task, s.setup, s.setup === last, { model: s.model }));
  const [v] = verdicts(rows, p);
  assert.equal(v.label, "extra effect of both together");
  assert.equal(v.lift, 1);
  assert.equal(v.result, "better");
});

test("the spending cap stops a request before it is sent", async (t) => {
  let sent = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => (sent++, new Response(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10 } })));
  t.after(() => (globalThis.fetch = original));
  const spending = new Spending(0.02);
  const ask = live("http://x.test/v1", "k", { maxReplyTokens: 1000 }, { price: { input: 1, output: 10 }, spending });
  const body = JSON.stringify({ model: "m", messages: [] });
  await ask("/v1/chat/completions", body, new AbortController().signal);
  assert.ok(Math.abs(spending.spent - 0.0002) < 1e-9);
  spending.spent = 0.015;
  await assert.rejects(ask("/v1/chat/completions", body, new AbortController().signal), /Spending cap/);
  assert.equal(sent, 1);
});

test("a request that fails after it was sent keeps its full reserved cost", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Promise.reject(Error("lost"));
  t.after(() => (globalThis.fetch = original));
  const spending = new Spending(1);
  const ask = live("http://x.test/v1", undefined, { maxReplyTokens: 1000 }, { price: { input: 1, output: 10 }, spending });
  await assert.rejects(ask("/v1/chat/completions", "{}", new AbortController().signal), /lost/);
  assert.ok(spending.spent >= 0.01);
});

test("every raw reply is recorded", async () => {
  const exchanges: Exchange[] = [];
  const ask = recording(scripted("two-blocks", loadTask("page-edges")), exchanges);
  await ask("/v1/chat/completions", JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }] }), new AbortController().signal);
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

test("editing or deleting a protected file fails a run, and a new file is only noted", () => {
  const task = loadTask("page-edges");
  const after = { ...task.files, ...task.solution };
  assert.deepEqual(changes(task, after), { damaged: [], extra: [] });
  assert.deepEqual(changes(task, { ...after, "example.mjs": "eA==", "notes.txt": "" }), { damaged: ["example.mjs"], extra: ["notes.txt"] });
  const { "example.mjs": _, ...rest } = after;
  assert.deepEqual(changes(task, rest).damaged, ["example.mjs"]);
});

test("a task folder with a missing part is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keel-tasks-"));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, "x", "files"), { recursive: true });
  writeFileSync(join(root, "x", "files", "a.txt"), "a");
  writeFileSync(join(root, "x", "task.json"), JSON.stringify({ kind: "shell", split: "compare", prompt: "p", mayChange: ["a.txt"] }));
  assert.throws(() => loadTask("x", root), /hidden\/check/);
});
