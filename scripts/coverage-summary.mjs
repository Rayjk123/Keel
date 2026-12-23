#!/usr/bin/env node
// Reads Node built-in test coverage from stdin (TAP + coverage output piped via 2>&1)
// and prints a markdown summary to stdout (suitable for $GITHUB_STEP_SUMMARY or console).
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let inCoverage = false;
let headerSeen = false;
const rows = [];

for await (const raw of rl) {
  const line = raw.startsWith("# ") ? raw.slice(2) : raw.startsWith("#") ? raw.slice(1) : null;
  if (line === null) continue;

  if (line.trim() === "start of coverage report") {
    inCoverage = true;
    continue;
  }
  if (line.trim() === "end of coverage report") break;
  if (!inCoverage) continue;

  // Skip separator lines (all dashes/spaces)
  if (/^[-\s]+$/.test(line.trim())) continue;

  // Column header line
  if (line.includes("line %") && !headerSeen) {
    headerSeen = true;
    continue;
  }

  // Data line: " file | line % | branch % | function % | uncovered lines"
  const parts = line.split("|").map((p) => p.trim());
  if (parts.length >= 4) {
    rows.push(parts);
  }
}

if (rows.length === 0) {
  process.stderr.write("coverage-summary: no coverage data found in input\n");
  process.exit(0);
}

// Separate totals row from file rows
const totalRow = rows.find((r) => r[0] === "all files");
const fileRows = rows.filter((r) => r[0] !== "all files" && r[1] !== "");

// Find weakest areas (line coverage < 50%)
const weak = fileRows
  .filter((r) => parseFloat(r[1]) < 50)
  .sort((a, b) => parseFloat(a[1]) - parseFloat(b[1]))
  .slice(0, 10);

const pct = (v) => (v ? `${parseFloat(v).toFixed(1)}%` : "");
const esc = (s) => s.replace(/\|/g, "\\|");

const lines = [
  "## Test Coverage",
  "",
  "| File | Lines | Branches | Functions |",
  "| --- | ---: | ---: | ---: |",
];

if (totalRow) {
  lines.push(
    `| **all files** | **${pct(totalRow[1])}** | **${pct(totalRow[2])}** | **${pct(totalRow[3])}** |`,
  );
}

if (weak.length > 0) {
  lines.push("", "### Weakest areas (line coverage < 50%)", "");
  lines.push("| File | Lines | Branches | Functions | Uncovered |");
  lines.push("| --- | ---: | ---: | ---: | --- |");
  for (const r of weak) {
    lines.push(
      `| \`${esc(r[0])}\` | ${pct(r[1])} | ${pct(r[2])} | ${pct(r[3])} | ${esc(r[4] ?? "")} |`,
    );
  }
}

process.stdout.write(lines.join("\n") + "\n");
