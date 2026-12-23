import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { compare, markdown, freeze, compareRun, readRun } from "../eval/compare.ts";

type Snapshot = ReturnType<typeof readRun>;
const sample = (): Snapshot => JSON.parse(readFileSync("eval/baselines/e0.json", "utf8"));
test("an improvement cannot mask a regression even at equal total score", () => {
  const a = sample(),
    b = sample();
  const [one, two, three] = Object.keys(a.trials);
  a.trials[one].failed = ["answer mismatch"];
  b.trials[two].failed = ["retry count"];
  a.trials[three].failed = b.trials[three].failed = ["stuck"];
  b.trials = Object.fromEntries(Object.entries(b.trials).reverse());
  const d = compare(a, b);
  assert.equal(d.beforePassed, d.afterPassed);
  assert.equal(d.tasks.length, 10);
  assert.ok(d.tasks.some((t) => t.task === "E0-transient · all" && t.afterPassed === 0));
  assert.deepEqual([d.regressions, d.improvements, d.stillFailing], [1, 1, 1]);
  assert.match(markdown(d), /retry count/);
  assert.match(markdown(d), /answer mismatch/);
  assert.ok(d.pairs.find((p) => p.name === two)?.outcome === "regression");
});
test("resource totals include failed trials, zero denominators and timing without scoring timing", () => {
  const a = sample(),
    b = sample();
  const k = Object.keys(a.trials)[0];
  b.trials[k].requests += 2;
  b.trials[k].ms += 10000;
  a.trials[k].failed = b.trials[k].failed = ["known failure"];
  const scripted = compare(a, b);
  assert.equal(scripted.regressions, 0);
  assert.equal(scripted.totals.find((t) => t.metric === "requests")?.delta, 2);
  assert.ok(!scripted.totals.some((t) => t.metric === "input"));
  assert.match(markdown(scripted), /requests \+2/);
  for (const s of [a, b]) {
    s.provider = "ollama";
    s.model = "qwen";
  }
  b.trials[k].input = 40;
  a.trials[k].output = 80;
  b.trials[k].output = 40;
  const d = compare(a, b);
  assert.equal(d.totals.find((t) => t.metric === "input")?.percent, null);
  assert.equal(d.totals.find((t) => t.metric === "output")?.percent, -50);
});
test("comparison refuses incompatible contracts, missing rounds and invalid data", () => {
  const a = sample(),
    key = Object.keys(a.trials)[0];
  for (const field of ["controls", "driver", "grader", "cases"]) {
    const b = sample();
    b.contract[field] = "0".repeat(64);
    assert.throws(() => compare(a, b), new RegExp("Incompatible " + field));
  }
  assert.throws(() => compare(a, { ...a, model: "other" }), /model/);
  assert.throws(() => compare(a, { ...a, provider: "ollama" }), /provider/);
  const b = sample();
  delete b.trials[key];
  assert.throws(() => compare(a, b), /Unmatched/);
  const c = sample();
  c.trials[key].ms = NaN;
  assert.throws(() => compare(a, c), /Invalid trial/);
  c.trials[key].ms = 0;
  c.trials[key].failed = ["runner error"];
  assert.throws(() => compare(a, c), /Unusable/);
});
test("saved runs, frozen snapshots and automatic comparison share a strict contract", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keel-baselines-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, args, { encoding: "utf8", timeout: 15000 });
  const full = join(root, "full"),
    frozen = join(root, "snapshot.json"),
    candidate = join(root, "new");
  const args = ["eval/run.ts", "--tier", "E0", "--out"];
  const r = run(...args, full);
  assert.equal(r.status, 0, r.stderr);
  freeze(full, frozen);
  assert.throws(() => freeze(full, frozen), /EEXIST/);
  assert.equal(run(...args, candidate, "--baseline", frozen).status, 0);
  assert.equal(compareRun(full, candidate).matched, 10);
  assert.equal(JSON.parse(readFileSync(join(candidate, "comparison.json"), "utf8")).regressions, 0);
  assert.match(readFileSync(join(candidate, "comparison.md"), "utf8"), /10 matched/);
  const incompatible = join(root, "different");
  assert.equal(run(...args, incompatible, "--baseline", "eval/baselines/e1.json").status, 2);
  assert.match(readFileSync(join(incompatible, "comparison.md"), "utf8"), /Incompatible/);
  const path = join(candidate, "results.jsonl");
  const rows = readFileSync(path, "utf8").trim().split("\n");
  rows[0] = JSON.stringify({ ...JSON.parse(rows[0]), failed: ["answer mismatch"] });
  writeFileSync(path, rows.join("\n"));
  const diff = run("eval/compare.ts", frozen, candidate);
  assert.equal(diff.status, 1);
  assert.match(diff.stdout, /answer mismatch/);
  writeFileSync(path, [rows[0], ...rows.slice(0, -1)].join("\n"));
  assert.throws(() => readRun(candidate), /Duplicate/);
  writeFileSync(path, rows.slice(1).join("\n"));
  assert.throws(() => readRun(candidate), /Incomplete/);
});
