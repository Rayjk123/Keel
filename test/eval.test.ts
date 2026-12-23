import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { grade, type Evidence } from "../eval/grade.ts";
import { guard } from "../eval/driver.ts";
import { behavioral, behaviors, id, mechanics } from "../eval/tasks.ts";
import { report } from "../eval/report.ts";

const event = (name: string, step: number, data: Record<string, unknown>) => ({ name, step, data });
const read = (step: number, error = false) => event("tool.ended", step, { tool: "read", error });
const op = (action: string, step: number, extra: object = {}) =>
  event("capability.invoked", step, { action, error: false, ...extra });
const evidence = (output: string): Evidence => ({
  complete: true,
  termination: "model_finished",
  output,
  reads: ["case-1.txt"],
  events: [read(1)],
});
test("the offline suite has distinct IDs and covers each behavior with five variants", () => {
  const cases = [
    ...mechanics(),
    ...Array.from({ length: 5 }, (_, i) =>
      behaviors.flatMap((name) => behavioral(i + 1, name)),
    ).flat(),
  ];
  assert.equal(cases.length, 75);
  assert.equal(new Set(cases.map(id)).size, 75);
  for (const c of cases)
    if (c.tier === "E1")
      assert.ok(!c.task.includes(c.expected) || c.name === "missing" || c.name === "resources");
});
for (const name of behaviors) {
  test(name + " cannot pass with only a correct answer and no action evidence", () => {
    for (const c of behavioral(1, name))
      assert.ok(grade(c, { ...evidence(c.expected), events: [], reads: [] }).length);
  });
}
test("grading rejects wrong output, incomplete traces and false completion", () => {
  const [c] = behavioral(1, "selection");
  const e = evidence(c.expected);
  assert.deepEqual(grade(c, e), []);
  assert.ok(grade(c, { ...e, output: "wrong" }).includes("answer mismatch"));
  assert.ok(grade(c, { ...e, complete: false }).includes("incomplete trace"));
  assert.ok(grade(c, { ...e, termination: "step_limit" }).length);
  assert.ok(grade(c, { ...e, reads: ["other.txt"] }).includes("read sequence"));
  assert.ok(grade(c, { ...e, events: [read(1, true)] }).includes("read outcome"));
});
test("discovery requires a successful load of the right tool in a previous turn", () => {
  const c = behavioral(1, "discovery")[1],
    e = evidence(c.expected);
  for (const action of [
    op("load", 2, { tool: "read" }),
    op("load", 1, { tool: "write" }),
    op("load", 1, { tool: "read", error: true }),
  ])
    assert.ok(grade(c, { ...e, events: [action, read(2)] }).includes("missing prior read load"));
  assert.deepEqual(grade(c, { ...e, events: [op("load", 1, { tool: "read" }), read(2)] }), []);
});
test("restore evidence must refer to the same observation in order", () => {
  const [c] = behavioral(1, "restore"),
    e = evidence(c.expected);
  const steps = [read(1), op("list", 2), op("drop", 3, { id: 1 })];
  assert.deepEqual(grade(c, { ...e, events: [...steps, op("restore", 4, { id: 1 })] }), []);
  for (const last of [
    op("restore", 4, { id: 2 }),
    op("restore", 3, { id: 1 }),
    op("restore", 4, { id: 1, error: true }),
  ])
    assert.ok(grade(c, { ...e, events: [...steps, last] }).length);
});
test("the live guard refuses out-of-scope calls before the batch", () => {
  const c = behavioral(1, "selection")[0];
  const call = (name: string, path: string) => ({
    type: "tool_call" as const,
    id: "a",
    name,
    args: { path },
  });
  const read = call("read", "case-1.txt");
  guard(c, [read]);
  for (const bad of [
    call("bash", "case-1.txt"),
    call("write", "case-1.txt"),
    call("read", "../case-1.txt"),
    call("read", "/etc/passwd"),
  ])
    assert.throws(() => guard(c, [read, bad]), /guard blocked/);
});
test("offline CLI ignores provider overrides, counterbalances pairs, retains failures and never overwrites", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "keel-runner-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "probe");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: {
        ...process.env,
        MODEL: "bogus",
        API_KEY: "never-copy-this",
        BASE_URL: "http://invalid.invalid",
        FEATURES: "none",
      },
      timeout: 15000,
    });
  const args = [
    "eval/run.ts",
    "--tier",
    "E1",
    "--task",
    "discovery",
    "--variants",
    "1",
    "--repeat",
    "2",
    "--out",
    dir,
  ];
  const first = run(...args);
  assert.equal(first.status, 0, first.stderr);
  const manifest = readFileSync(join(dir, "manifest.json"), "utf8");
  assert.doesNotMatch(manifest, /never-copy-this|invalid.invalid/);
  assert.equal(JSON.parse(manifest).provider, "scripted");
  const log = join(dir, "results.jsonl");
  const rows = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.deepEqual(
    rows.map((r) => r.exposure),
    ["all", "progressive", "progressive", "all"],
  );
  assert.equal(run("eval/report.ts", dir).status, 0);
  assert.notEqual(run(...args).status, 0);
  assert.notEqual(
    run("eval/run.ts", "--model", "unknown", "--task", "discovery", "--tier", "E1").status,
    0,
  );
  assert.notEqual(run("eval/run.ts", "--task", "unknown").status, 0);
  rows[0].failed = ["answer mismatch"];
  writeFileSync(
    log,
    rows
      .slice(0, -1)
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  const review = run("eval/report.ts", dir);
  assert.equal(review.status, 1);
  assert.match(review.stdout, /answer mismatch/);
  assert.match(review.stdout, /Incomplete run/);
  assert.throws(() => report([], 0));
  assert.throws(() => report([rows[0], rows[0]], 2), /Duplicate/);
  assert.throws(() => report([rows[0]], 1, [["other", 1]]), /Unscheduled/);
});
test("a preplanned batch cannot pass as recovery or retention", () => {
  for (const name of ["recovery", "retention"] as const) {
    const c = behavioral(1, name)[0];
    const e = evidence(c.expected);
    e.reads = name === "recovery" ? ["old.txt", "case-1.txt"] : ["case-1.txt", "noise.txt"];
    e.events = [read(1, name === "recovery"), read(1)];
    assert.ok(grade(c, e).includes("expected separate read turns"));
    if (name === "retention") assert.ok(grade(c, e).includes("distractor too short"));
  }
});
