import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { suite, guard, check, type Suite } from "../eval/suite.ts";
import { reconcile } from "../eval/review.ts";
import { compare, validate } from "../eval/pairs.ts";
import { design } from "../eval/design.ts";

const config = (): Suite =>
  JSON.parse(readFileSync(new URL("../eval/suite.json", import.meta.url), "utf8"));
test("suite preflight rejects unsafe files, unlimited cases and grader typos", () => {
  const spec = config();
  const [read, edit] = spec.cases;
  for (const bad of [
    { ...read, files: { "../note": "text" } },
    { ...read, files: { A: "text", a: "other" } },
    { ...read, script: ["DONE"], limits: { ...read.limits, milliseconds: 0 } },
    { ...read, limits: { ...read.limits, tools: 21 } },
    { ...read, expect: { ...read.expect, anwser: "typo" } },
    { ...edit, expect: { ...edit.expect, files: edit.files } },
    { ...edit, script: [{ tool: "bash", args: { command: "true" } }, "DONE"] },
    { ...read, script: undefined },
    { ...read, id: "../task" },
  ])
    assert.throws(() => suite({ ...spec, cases: [bad] }, true));
  assert.throws(() => suite({ ...spec, cases: [read, read] }, true), /duplicate/);
  assert.throws(() => suite({ ...spec, version: 2 }, false));
  assert.equal(suite({ ...spec, cases: [{ ...read, script: undefined }] }, false).size, 1);
});
test("model may only read fixtures and edit declared E3 targets", () => {
  const [read, edit] = config().cases;
  guard(edit, "edit", { path: "range.js" });
  for (const [tool, path] of [
    ["bash", "range.js"],
    ["read", "../range.js"],
    ["edit", "other"],
    ["write", "range.js"],
  ])
    assert.throws(() => guard(edit, tool, { path }));
  assert.throws(() => guard(read, "edit", { path: "report.txt" }));
});
test("grading requires actual ordered observations, original collateral files and exact edited bytes", () => {
  const t = config().cases[1];
  t.files["other.txt"] = "keep";
  const actual = { ...t.files, ...t.expect.files };
  const events = t.expect.calls.map((c, i) => ({
    ...c,
    error: false,
    step: i + 1,
    visible: c.contains ?? "ok",
  }));
  assert.deepEqual(check(t, events, actual), []);
  for (const bad of [
    [],
    [events[0], { ...events[1], step: 1 }],
    [events[0], { ...events[1], error: true }],
    [{ ...events[0], visible: "" }, events[1]],
    events.slice().reverse(),
  ])
    assert.ok(check(t, bad, actual).length);
  assert.deepEqual(check(t, events, t.files), ["workspace", "changed: range.js"]);
  assert.deepEqual(check(t, events, { ...actual, "other.txt": "clobber" }), [
    "workspace",
    "changed: other.txt",
  ]);
  assert.deepEqual(check(t, events, { ...actual, extra: "" }), ["workspace", "unexpected: extra"]);
});
test("paired comparisons distinguish regressions from infrastructure loss and reject duplicates", () => {
  const plan = design({
    tasks: ["lookup"],
    models: ["scripted"],
    repetitions: 1,
    base: {},
    seed: 1,
    sweep: { completionPolicy: ["none", "summary"] },
  });
  const rows = [0, 1].map((n) => ({
    task: "lookup",
    model: "scripted",
    levels: [n],
    round: 1,
    run: String(n),
    classification: "none",
    passed: true,
    termination: "model_finished",
    failed: [] as string[],
    requests: 1,
    tools: 1,
    input: 20,
    output: 2,
    ms: 1,
    missing: 0,
    draft: null,
  }));
  const bad = {
    ...rows[1],
    classification: "grade",
    passed: false,
    failed: ["answer"],
    missing: 1,
  };
  const changed = [bad, rows[0]];
  assert.equal(compare(changed, plan)[0].outcome, "regression");
  assert.equal(compare(changed, plan)[0].tokens, null);
  assert.equal(compare(rows, plan, changed)[1].outcome, "improvement");
  assert.equal(
    compare([rows[0], { ...bad, classification: "provider", termination: "rate_limit" }], plan)[0]
      .outcome,
    "unavailable",
  );
  assert.throws(() => validate([rows[0], { ...rows[1], run: "0" }], plan));
  assert.throws(() => validate([rows[0], { ...bad, passed: true }], plan));
});
test("review queue requires exactly one advisory grade per run", () => {
  const items = [{ task: "edit", run: "a", rubric: "Minimal?" }];
  const grade = { run: "a", pass: true, reason: "One edit" };
  assert.equal(reconcile(items, [grade]).passed, 1);
  for (const bad of [[], [grade, grade], [{ ...grade, run: "b" }], [{ ...grade, reason: "" }]])
    assert.throws(() => reconcile(items, bad));
});
test("one-file suites run end to end and compare only compatible complete baselines", () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-suite-test-"));
  const spec = config();
  const file = join(dir, "cases.json");
  const run = (out: string, ...args: string[]) =>
    spawnSync(process.execPath, ["eval/lab.ts", file, join(dir, out), ...args], {
      encoding: "utf8",
    });
  try {
    writeFileSync(file, JSON.stringify(spec));
    const first = run("base");
    assert.equal(first.status, 0, first.stderr);
    const args = ["--baseline", join(dir, "base")];
    assert.equal(run("after", ...args).status, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, "after/comparison.json"), "utf8")).length, 4);
    assert.notEqual(run("base").status, 0);
    assert.match(run("live", "--model", "fake").stderr, /--live explicitly/);
    spec.cases[0].expect.answer = "wrong";
    writeFileSync(file, JSON.stringify(spec));
    assert.match(run("changed", ...args).stderr, /Incompatible/);
    assert.ok(!existsSync(join(dir, "changed")));
    writeFileSync(file, JSON.stringify({ ...spec, sweep: {} }));
    assert.equal(run("negative").status, 1);
    assert.match(readFileSync(join(dir, "negative/report.md"), "utf8"), /grade · answer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
