import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type Row = {
  id: string;
  round: number;
  tier: string;
  name: string;
  exposure: string;
  model: string;
  termination: string;
  failed: string[];
  trace?: string;
  requests: number;
  tools: number;
  input: number;
  output: number;
  ms: number;
};
export function validatePlan(rows: Row[], expected: number, order?: [string, number][]) {
  const scheduled = order && new Set(order.map((pair) => JSON.stringify(pair)));
  if (scheduled && scheduled.size !== expected) throw Error("Invalid evaluation plan");
  const seen = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([row.id, row.round]);
    if (seen.has(key)) throw Error("Duplicate evaluation trial " + key);
    if (scheduled && !scheduled.has(key)) throw Error("Unscheduled evaluation trial " + key);
    if (row.model !== rows[0].model || !Array.isArray(row.failed))
      throw Error("Invalid evaluation row");
    seen.add(key);
  }
  if (!expected || !rows.length) throw Error("No evaluation results");
  return seen;
}
export function report(rows: Row[], expected: number, order?: [string, number][]) {
  const seen = validatePlan(rows, expected, order);
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = [row.tier, row.name, row.exposure].join(" | ");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const pass = (rs: Row[]) => rs.filter((r) => !r.failed.length).length;
  const lines = [
    "# Keel evaluation · " + rows[0].model,
    "",
    rows.length !== expected
      ? "Incomplete run. " + rows.length + " of " + expected + " trials recorded."
      : pass(rows) + " passed out of " + expected + " scheduled, " + rows.length + " recorded.",
    ...(rows[0].model === "scripted"
      ? ["", "Scripted provider. These results check harness and grader behavior only."]
      : []),
    "",
    "| Tier | Task | Exposure | Passed | Requests | Tools | Input tokens | Output tokens |",
    "|---|---|---|---:|---:|---:|---:|---:|",
  ];
  for (const [key, rs] of groups) {
    const sum = (k: "requests" | "tools" | "input" | "output") => rs.reduce((n, r) => n + r[k], 0);
    lines.push(
      "| " +
        key +
        " | " +
        pass(rs) +
        "/" +
        rs.length +
        " | " +
        [
          sum("requests"),
          sum("tools"),
          rs[0].model === "scripted" ? "—" : sum("input"),
          rs[0].model === "scripted" ? "—" : sum("output"),
        ].join(" | ") +
        " |",
    );
  }
  lines.push("", "## Failures", "");
  if (pass(rows) === rows.length && rows.length === expected) lines.push("None.");
  if (rows.length !== expected) {
    lines.push("Some scheduled trials are missing.");
    for (const pair of order ?? [])
      if (!seen.has(JSON.stringify(pair))) lines.push("- Missing " + pair[0] + " round " + pair[1]);
  }
  for (const row of rows.filter((r) => r.failed.length))
    lines.push(
      "- " +
        row.id +
        " round " +
        row.round +
        " — " +
        row.failed.join(", ") +
        (row.trace ? " · [trace](" + row.trace + "/events.jsonl)" : ""),
    );
  return lines.join("\n") + "\n";
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error("Pass an evaluation directory");
  const dir = resolve(process.argv[2]);
  const { expected, order } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const rows: Row[] = readFileSync(join(dir, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  console.log(report(rows, expected, order));
  if (rows.length !== expected || rows.some((r) => r.failed.length)) process.exitCode = 1;
}
