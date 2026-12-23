import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { validatePlan, type Row } from "./report.ts";
import { id, type Case } from "./tasks.ts";

const metrics = ["requests", "tools", "input", "output", "ms"] as const;
type Metric = (typeof metrics)[number];
type Trial = Pick<Row, Metric | "termination" | "failed" | "trace">;
type Snapshot = {
  version: 1;
  model: string;
  provider: "scripted" | "ollama";
  commit: string;
  environment: string;
  contract: Record<string, string>;
  trials: Record<string, Trial>;
};
const key = (name: string, round: number) => name + "#" + round;
const digest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ),
    )
    .digest("hex");
function validate(s: Snapshot) {
  if (
    s?.version !== 1 ||
    !["scripted", "ollama"].includes(s.provider) ||
    typeof s.model !== "string" ||
    !s.model ||
    typeof s.commit !== "string" ||
    !s.commit ||
    !s.environment ||
    !s.trials ||
    !Object.keys(s.trials).length
  )
    throw Error("Invalid baseline metadata");
  for (const field of ["cases", "controls", "grader", "driver"]) {
    if (!/^[0-9a-f]{64}$/.test(s.contract?.[field]))
      throw Error("Missing or invalid " + field + " fingerprint");
  }
  for (const [name, t] of Object.entries(s.trials)) {
    if (
      !/^E[01]-[a-z0-9-]+-[1-9]\d*-(all|progressive)#[1-9]\d*$/.test(name) ||
      !Array.isArray(t.failed) ||
      !t.failed.every((x) => typeof x === "string" && x.length) ||
      typeof t.termination !== "string" ||
      !t.termination ||
      metrics.some(
        (m) => !Number.isFinite(t[m]) || t[m] < 0 || (m !== "ms" && !Number.isSafeInteger(t[m])),
      )
    )
      throw Error("Invalid trial " + name);
    if (t.failed.includes("runner error") || t.failed.includes("incomplete trace"))
      throw Error("Unusable evidence for " + name);
  }
  return s;
}
export function readRun(dir: string): Snapshot {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const rows: Row[] = readFileSync(join(dir, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  if (
    m.version !== 1 ||
    !Array.isArray(m.order) ||
    !Array.isArray(m.cases) ||
    rows.length !== m.expected ||
    m.order.length !== m.expected
  )
    throw Error("Incomplete evaluation or invalid manifest");
  validatePlan(rows, m.expected, m.order);
  if (
    !m.features ||
    !m.context ||
    typeof m.resourceFeedback !== "boolean" ||
    !Number.isSafeInteger(m.loopRepeats) ||
    !Number.isSafeInteger(m.staleSteps)
  )
    throw Error("Missing controls in evaluation manifest");
  const cases = new Map<string, Case>(m.cases.map((c: Case) => [id(c), c]));
  if (cases.size !== m.cases.length || new Set(rows.map((r) => r.id)).size !== cases.size)
    throw Error("Case inventory mismatch");
  const trials: Record<string, Trial> = {};
  for (const r of rows) {
    const c = cases.get(r.id);
    if (
      !c ||
      r.model !== m.model ||
      c.name !== r.name ||
      c.tier !== r.tier ||
      c.exposure !== r.exposure ||
      !Number.isSafeInteger(r.round) ||
      r.round < 1
    )
      throw Error("Row conflicts with manifest for " + r.id);
    const { termination, failed, requests, tools, input, output, ms, trace } = r;
    trials[key(r.id, r.round)] = { termination, failed, requests, tools, input, output, ms, trace };
  }
  const { features, context, resourceFeedback, loopRepeats, staleSteps, profile_sha256 } = m;
  return validate({
    version: 1,
    model: m.model,
    provider: m.provider,
    commit: m.keel_commit,
    environment: [m.platform, m.arch, m.node].join("/"),
    contract: {
      cases: digest(Object.fromEntries(cases)),
      controls: digest({
        features,
        context,
        resourceFeedback,
        loopRepeats,
        staleSteps,
        profile_sha256,
        ...(m.codingSuite ? { codingConditions: m.codingConditions } : {}),
      }),
      grader: m.source_sha256[m.codingSuite ? "eval/coding.ts" : "eval/grade.ts"],
      driver: m.source_sha256[m.codingSuite ? "eval/coding.ts" : "eval/driver.ts"],
    },
    trials,
  });
}
export function freeze(dir: string, path: string) {
  const s = readRun(dir);
  // Keep the checked-in snapshot independent of local trace paths.
  for (const t of Object.values(s.trials)) delete t.trace;
  const { trials, ...metadata } = s;
  const entries = Object.entries(trials).map(
    ([name, t]) => "    " + JSON.stringify(name) + ": " + JSON.stringify(t),
  );
  const header = JSON.stringify(metadata, null, 2).slice(0, -2);
  writeFileSync(path, header + ',\n  "trials": {\n' + entries.join(",\n") + "\n  }\n}\n", {
    flag: "wx",
  });
}
function total(s: Snapshot, m: Metric) {
  return Object.values(s.trials).reduce((sum, t) => sum + t[m], 0);
}
const round = (n: number) => Math.round(n * 100) / 100;
const signed = (n: number) => (n > 0 ? "+" + n : String(n));
const status = (t: Trial) => (t.failed.length ? "fail" : "pass");
export function compare(base: Snapshot, candidate: Snapshot) {
  validate(base);
  validate(candidate);
  for (const field of ["model", "provider"] as const)
    if (base[field] !== candidate[field]) throw Error("Incompatible " + field);
  for (const field of ["cases", "controls", "driver", "grader"])
    if (base.contract[field] !== candidate.contract[field])
      throw Error("Incompatible " + field + " fingerprint");
  const names = Object.keys(base.trials).sort();
  if (
    names.length !== Object.keys(candidate.trials).length ||
    names.some((n) => !Object.hasOwn(candidate.trials, n))
  )
    throw Error("Unmatched trial IDs or rounds");
  const live = base.provider === "ollama";
  const measures = metrics.filter((m) => live || !["input", "output"].includes(m));
  const totals = measures.map((metric) => {
    const before = total(base, metric),
      after = total(candidate, metric);
    return {
      metric,
      before: round(before),
      after: round(after),
      delta: round(after - before),
      percent: before ? round((100 * (after - before)) / before) : null,
    };
  });
  const pairs = names.map((name) => {
    const before = base.trials[name],
      after = candidate.trials[name];
    const outcome =
      status(before) === status(after)
        ? after.failed.length
          ? "still failing"
          : "still passing"
        : after.failed.length
          ? "regression"
          : "improvement";
    const delta = Object.fromEntries(measures.map((m) => [m, round(after[m] - before[m])]));
    return { name, outcome, before, after, delta };
  });
  const groups = new Map<string, typeof pairs>();
  for (const pair of pairs) {
    const task = pair.name.replace(/-\d+-(all|progressive)#\d+$/, " · $1");
    if (!groups.has(task)) groups.set(task, []);
    groups.get(task)!.push(pair);
  }
  const tasks = Array.from(groups, ([task, items]) => ({
    task,
    matched: items.length,
    beforePassed: items.filter((p) => !p.before.failed.length).length,
    afterPassed: items.filter((p) => !p.after.failed.length).length,
    delta: Object.fromEntries(
      measures.map((m) => [m, round(items.reduce((sum, p) => sum + p.after[m] - p.before[m], 0))]),
    ),
  }));
  const count = (kind: string) => pairs.filter((p) => p.outcome === kind).length;
  return {
    model: base.model,
    provider: base.provider,
    baseline: base.commit,
    candidate: candidate.commit,
    environments: [base.environment, candidate.environment],
    matched: names.length,
    beforePassed: pairs.filter((p) => !p.before.failed.length).length,
    afterPassed: pairs.filter((p) => !p.after.failed.length).length,
    regressions: count("regression"),
    improvements: count("improvement"),
    stillFailing: count("still failing"),
    totals,
    tasks,
    pairs,
  };
}
export function markdown(diff: ReturnType<typeof compare>) {
  const lines = [
    "# Keel regression comparison · " + diff.model,
    "",
    "Baseline `" +
      diff.baseline.slice(0, 12) +
      "` → candidate `" +
      diff.candidate.slice(0, 12) +
      "`",
    "",
    diff.matched +
      " matched trials · " +
      diff.beforePassed +
      " → " +
      diff.afterPassed +
      " passed · " +
      diff.regressions +
      " regressions · " +
      diff.improvements +
      " improvements · " +
      diff.stillFailing +
      " still failing",
    "",
    "Environments " + diff.environments.join(" → ") + ". Timing is descriptive only.",
    diff.provider === "scripted"
      ? "Scripted runs measure harness behavior. Token usage is unavailable."
      : "Live results are observed differences. Model tags may resolve to different weights.",
    "",
    "| Resource | Baseline | Candidate | Change | Relative |",
    "|---|---:|---:|---:|---:|",
  ];
  for (const t of diff.totals)
    lines.push(
      "| " +
        [
          t.metric,
          t.before,
          t.after,
          signed(t.delta),
          t.percent === null ? "—" : signed(t.percent) + "%",
        ].join(" | ") +
        " |",
    );
  lines.push(
    "",
    "## Matched tasks",
    "",
    "| Task · exposure | Passes | Δ requests | Δ tools | Δ input | Δ output | Δ ms |",
    "|---|---:|---:|---:|---:|---:|---:|",
  );
  for (const t of diff.tasks) {
    const scores = t.beforePassed + "/" + t.matched + " → " + t.afterPassed + "/" + t.matched;
    lines.push(
      "| " +
        [t.task, scores, ...metrics.map((m) => (m in t.delta ? signed(t.delta[m]) : "—"))].join(
          " | ",
        ) +
        " |",
    );
  }
  lines.push("", "## Trial changes", "");
  for (const p of diff.pairs) {
    const changes = Object.entries(p.delta)
      .filter(([m, d]) => m !== "ms" && d)
      .map(([m, d]) => m + " " + signed(d));
    if (
      p.outcome === "still passing" &&
      !changes.length &&
      p.before.termination === p.after.termination
    )
      continue;
    const details = (t: Trial) => [t.termination, ...t.failed].join(", ");
    lines.push(
      "- **" +
        p.outcome +
        "** `" +
        p.name +
        "` · " +
        details(p.before) +
        " → " +
        details(p.after) +
        (changes.length ? " · " + changes.join(", ") : ""),
    );
  }
  if (lines.at(-1) === "") lines.push("No outcome or non-timing resource changes.");
  return lines.join("\n") + "\n";
}
export function compareRun(baseline: string, dir: string) {
  const before = statSync(baseline).isDirectory()
    ? readRun(baseline)
    : JSON.parse(readFileSync(baseline, "utf8"));
  return compare(before, readRun(dir));
}
export function publish(diff: ReturnType<typeof compare>, dir?: string) {
  const md = markdown(diff);
  if (dir) {
    writeFileSync(join(dir, "comparison.json"), JSON.stringify(diff, null, 2) + "\n", {
      flag: "wx",
    });
    writeFileSync(join(dir, "comparison.md"), md, { flag: "wx" });
  }
  console.log(md);
  if (diff.regressions) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { save: { type: "boolean" } },
    });
    if (positionals.length !== 2) throw Error("Pass BASELINE CANDIDATE or --save RUN NEW_FILE");
    const [a, b] = positionals;
    if (values.save) freeze(a, b);
    else publish(compareRun(a, b));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 2;
  }
}
