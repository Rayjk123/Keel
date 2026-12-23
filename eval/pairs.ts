import type { Row } from "./design.ts";
import { analysis, type design } from "./design.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
type Plan = ReturnType<typeof design>;
type Result = Row & {
  run: string;
  tools: number;
  termination: string;
  classification: string;
  failed: string[];
};
const key = (r: Row) => JSON.stringify([r.model, r.task, r.round, r.levels]);
export function validate(rows: Result[], plan: Plan) {
  analysis(rows, plan);
  const runs = new Set<string>();
  for (const r of rows) {
    if (
      typeof r.run !== "string" ||
      !r.run.trim() ||
      runs.has(r.run) ||
      !Array.isArray(r.failed) ||
      r.failed.some((x) => typeof x !== "string" || !x.trim()) ||
      typeof r.termination !== "string" ||
      !r.termination.trim() ||
      typeof r.classification !== "string" ||
      !r.classification.trim() ||
      r.passed !== (r.failed.length === 0) ||
      r.passed !== (r.classification === "none") ||
      (r.passed && r.termination !== "model_finished") ||
      typeof r.ms !== "number" ||
      !Number.isFinite(r.ms) ||
      r.ms < 0 ||
      typeof r.missing !== "number" ||
      ![r.input, r.output, r.requests, r.tools, r.missing].every(
        (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
      ) ||
      r.missing > r.requests
    )
      throw Error("Invalid trial evidence");
    runs.add(r.run);
  }
  return rows;
}
export function baseline(dir: string, contract: string, plan: Plan) {
  const meta = JSON.parse(readFileSync(join(dir, "protocol.json"), "utf8"));
  if (meta.contract !== contract) throw Error("Incompatible suite, driver, model or conditions");
  const rows = readFileSync(join(dir, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return validate(rows, plan);
}
function pair(left: Result, right: Result) {
  const excluded = [left, right].some((r) =>
    ["provider", "harness", "cancelled"].includes(r.classification),
  );
  const outcome = excluded
    ? "unavailable"
    : left.passed === right.passed
      ? right.passed
        ? "both passed"
        : "both failed"
      : right.passed
        ? "improvement"
        : "regression";
  return {
    task: right.task,
    model: right.model,
    round: right.round,
    levels: right.levels,
    before: left.run,
    after: right.run,
    outcome,
    requests: right.requests - left.requests,
    tools: right.tools - left.tools,
    tokens:
      left.missing || right.missing ? null : right.input + right.output - left.input - left.output,
    ms: right.ms - left.ms,
  };
}
export function compare(rows: Result[], plan: Plan, previous?: Result[]) {
  validate(rows, plan);
  const before = new Map((previous ? validate(previous, plan) : rows).map((r) => [key(r), r]));
  return rows
    .filter((r) => previous || r.levels.some(Boolean))
    .map((r) => pair(before.get(key(previous ? r : { ...r, levels: r.levels.map(() => 0) }))!, r));
}
export function describe(pairs: ReturnType<typeof compare>, prior: boolean) {
  const count = (name: string) => pairs.filter((p) => p.outcome === name).length;
  const regressions = count("regression"),
    improvements = count("improvement"),
    excluded = count("unavailable");
  const title = prior ? "Previous run to candidate" : "First condition to each alternative";
  const summary =
    title +
    " · " +
    pairs.length +
    " pairs · " +
    improvements +
    " improvements · " +
    regressions +
    " regressions · " +
    excluded +
    " unavailable";
  const md = [
    "## " + title,
    "",
    summary,
    "",
    "Deltas are candidate minus reference. Missing token measurements are omitted.",
    "",
    "| Model | Task | Round | Levels | Outcome | Δ Requests | Δ Tools | Δ Tokens | Δ ms |",
    "|---|---|---|---|---|---:|---:|---:|---:|",
  ];
  for (const p of pairs.slice(0, 100))
    md.push(
      "| " +
        [
          p.model,
          p.task,
          p.round,
          p.levels.join(", "),
          p.outcome,
          p.requests,
          p.tools,
          p.tokens ?? "—",
          Math.round(p.ms),
        ].join(" | ") +
        " |",
    );
  if (pairs.length > 100) md.push("", "First 100 pairs shown. See the JSON file for every pair.");
  return { summary, md: md.join("\n"), regressions, excluded };
}
