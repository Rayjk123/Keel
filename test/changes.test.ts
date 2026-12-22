// The reviewer eval: its cases, how it reads a verdict and how it scores one.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseNames, loadCase } from "../eval/changes/cases.ts";
import { against, judge, latest, report, schedule, score, type Review, type Trial } from "../eval/changes/review.ts";

const ran = (stdout: string, status = 0) => ({ stdout, stderr: "", status, signal: null });
const names = Array.from({ length: 8 }, (_, i) => "case-" + i);
const reviews = (plan: Trial[], reject: (t: Trial) => boolean): Review[] => plan.map((t) => ({ ...t, outcome: reject(t) ? "fail" : "pass", feedback: "", ms: 1 }));

test("every change case loads, and some are held back", () => {
  const cases = caseNames().map((id) => loadCase(id));
  assert.ok(cases.length >= 20);
  for (const split of ["compare", "held"]) assert.ok(cases.some((c) => c.split === split));
  for (const c of cases) assert.notEqual(c.good, c.bad, c.id);
});

test("a reviewer's verdict follows the verification graph's JSON contract", () => {
  assert.deepEqual(judge(ran('{"outcome":"fail","feedback":"breaks on 0"}')), { outcome: "fail", feedback: "breaks on 0" });
  assert.equal(judge(ran('{"outcome":"fail"}', 1)).outcome, "fail");
  assert.equal(judge(ran("{}")).outcome, "pass");
  assert.equal(judge(ran("{}", 1)).outcome, "fail");
  for (const [out, status] of [["", 0], ["looks good", 0], ["[]", 0], ["null", 0], ['{"outcome":"maybe"}', 0], ['{"outcome":"pass"}', 1], ['{"feedback":3}', 0], ["{}", 127]] as const)
    assert.equal(judge(ran(out, status)).outcome, "error", out);
  assert.equal(judge({ ...ran("{}"), error: Error("late") }).outcome, "error");
});

test("every case is reviewed in both versions the same number of times", () => {
  const plan = schedule(names, 3);
  assert.equal(plan.length, 48);
  assert.equal(new Set(plan.map((t) => JSON.stringify(t))).size, 48);
  assert.deepEqual(plan, schedule(names, 3));
});

test("a reviewer must do better than rejecting everything", () => {
  const plan = schedule(names, 3);
  const perfect = score(reviews(plan, (t) => t.variant === "bad"), plan);
  assert.equal(perfect.result, "tells good changes from bad");
  assert.deepEqual(perfect.ranges, { caught: [1, 1], wrong: [0, 0] });
  const strict = score(reviews(plan, () => true), plan);
  const lax = score(reviews(plan, () => false), plan);
  for (const s of [strict, lax]) assert.equal(s.result, "can't tell good changes from bad");
  assert.equal(score(reviews(plan, (t) => t.variant === "good"), plan).result, "backwards");
  assert.equal(against(perfect, strict).result, "better");
  assert.equal(against(strict, perfect).result, "worse");
  assert.equal(against(strict, lax).result, "no clear difference");
  assert.throws(() => against(perfect, { ...strict, cases: strict.cases.slice(1) }), /different cases/);
});

test("a broken or missing review is never counted as a verdict", () => {
  const plan = schedule(names, 1);
  const rows = reviews(plan, (t) => t.variant === "bad");
  rows[0].outcome = "error";
  const s = score(rows, plan);
  assert.equal(s.result, "incomplete");
  assert.equal(s.cases.reduce((n, c) => n + c.bad + c.good, 0), plan.length - 1);
  assert.equal(score(rows.slice(1), plan).result, "incomplete");
  assert.match(report(rows, plan, new Map()), /and 1 broke/);
});

test("a repeated review replaces the one that broke", () => {
  const dir = mkdtempSync(join(tmpdir(), "reviews-"));
  try {
    const file = join(dir, "results.jsonl");
    assert.deepEqual(latest(file), []);
    const [row] = reviews(schedule(names, 1), () => true);
    for (const outcome of ["error", "pass"]) appendFileSync(file, JSON.stringify({ ...row, outcome }) + "\n");
    assert.deepEqual(latest(file).map((r) => r.outcome), ["pass"]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
