// Scores anything that changes Keel on small real tasks, with final checks it never sees.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { command, type Output } from "../../subprocess.ts";
import { buildImage } from "../targeted/sandbox.ts";
import { random } from "../targeted/plan.ts";
import type { Files } from "../targeted/tasks.ts";
import { interval, noticeable, signFlip } from "../targeted/verdict.ts";
import { caseNames, checkHidden, checkTests, loadCase, Projects, type Case } from "./cases.ts";

export type Try = { case: string; round: number };
export type Work = Try & {
  outcome: "right" | "wrong" | "error";
  finished: boolean;
  failed: string[];
  also: string[];
  detail: string;
  ms: number;
};
type Run = { contract: string; command: string[]; split: string; schedule: Try[] };
const MODULES = new URL("../../node_modules", import.meta.url).pathname;
const PLEASE_RETRY = 75;

export function schedule(cases: string[], rounds: number): Try[] {
  const all = Array.from({ length: rounds }, (_, i) =>
    cases.map((id) => ({ case: id, round: i + 1 })),
  ).flat();
  const next = random(7);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

export function ended(r: Pick<Output, "status" | "signal" | "error">): {
  finished: boolean;
  broken?: string;
} {
  if (r.error?.code === "ETIMEDOUT") return { finished: false };
  if (r.error || r.signal)
    return { finished: false, broken: r.error?.message ?? "stopped by " + r.signal };
  if ([PLEASE_RETRY, 126, 127].includes(r.status!))
    return { finished: false, broken: "the worker could not run" };
  return { finished: r.status === 0 };
}

export function graded(
  c: Pick<Case, "tests" | "mayChange">,
  before: Files,
  after: Files,
  good: Files,
) {
  const also = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((f) => before[f] !== after[f] && !c.mayChange.includes(f))
    .sort();
  const files = { ...after };
  for (const f of c.tests) files[f] = good[f];
  return { also, files };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function score(rows: Work[], plan: Try[]) {
  const kept = rows.filter((r) => r.outcome !== "error");
  const cases = [...new Set(plan.map((t) => t.case))].sort().map((id) => {
    const of = kept.filter((r) => r.case === id);
    return {
      id,
      tries: of.length,
      right: of.filter((r) => r.outcome === "right").length,
      claimed: of.filter((r) => r.outcome === "wrong" && r.finished).length,
    };
  });
  const complete = kept.length === plan.length && rows.length === plan.length;
  const rates = cases.map((c) => c.right / c.tries);
  return {
    cases,
    complete,
    errors: rows.length - kept.length,
    rates,
    range: complete ? interval(rates) : undefined,
  };
}

export function against(now: ReturnType<typeof score>, then: ReturnType<typeof score>) {
  if (now.cases.map((c) => c.id).join() !== then.cases.map((c) => c.id).join())
    throw Error("The two runs used different tasks");
  if (!now.complete || !then.complete) return { result: "incomplete", lift: NaN, chance: NaN };
  const diffs = now.rates.map((x, i) => x - then.rates[i]);
  const chance = signFlip(diffs);
  return {
    result: chance > 0.05 ? "no clear difference" : mean(diffs) > 0 ? "better" : "worse",
    lift: mean(diffs),
    chance,
  };
}

const pct = (x: number) => Math.round(x * 100) + "%";
export function report(rows: Work[], plan: Try[], previous?: ReturnType<typeof score>) {
  const s = score(rows, plan);
  const sum = (pick: (c: (typeof s.cases)[number]) => number) =>
    s.cases.reduce((n, c) => n + pick(c), 0);
  const tries = sum((c) => c.tries);
  const md = [
    "# Self-improvement eval",
    "",
    `**${s.complete ? `${sum((c) => c.right)} of ${tries} changes were right` : "incomplete"}**`,
    "",
    `- Right: ${sum((c) => c.right)}/${tries}${s.range ? ` (95% range ${pct(s.range[0])} to ${pct(s.range[1])})` : ""}`,
    `- Handed over as finished, but wrong: ${sum((c) => c.claimed)}/${tries}`,
    `- Tries finished: ${tries} of ${plan.length}${s.errors ? `, and ${s.errors} broke` : ""}`,
    `- Mean time: ${rows.length ? Math.round(mean(rows.map((r) => r.ms)) / 1000) : 0} s`,
  ];
  if (s.complete) {
    const gain = noticeable(s.rates, plan.length / s.cases.length);
    md.push(
      `- Smallest gain it would usually notice: ${gain === null ? "none" : Math.round(gain * 100) + " points"}`,
    );
  }
  md.push("");
  if (previous) {
    const v = against(s, previous);
    md.push(
      Number.isFinite(v.lift)
        ? `Against the earlier run: **${v.result}**, ${v.lift > 0 ? "+" : ""}${Math.round(v.lift * 100)} points, chance ${v.chance.toFixed(3)}.`
        : "Against the earlier run: **incomplete**.",
      "",
    );
  }
  md.push("| Task | Right | Finished but wrong |", "|---|---:|---:|");
  for (const c of s.cases) md.push(`| ${c.id} | ${c.right}/${c.tries} | ${c.claimed}/${c.tries} |`);
  const bad = rows.filter((r) => r.outcome !== "right");
  if (bad.length)
    md.push(
      "",
      "## Not right",
      "",
      ...bad.map(
        (r) =>
          `- ${r.case}, round ${r.round}: ${r.outcome === "error" ? "broke" : r.failed.join(" and ")}${r.finished ? "" : ", did not finish"}`,
      ),
    );
  const wide = rows.filter((r) => r.also.length);
  if (wide.length)
    md.push(
      "",
      "## Also changed",
      "",
      "These are not counted as wrong. Read them.",
      "",
      ...wide.map((r) => `- ${r.case}, round ${r.round}: ${r.also.join(", ")}`),
    );
  return md.join("\n") + "\n";
}

const key = (t: Try) => t.case + " " + t.round;
export function latest(file: string): Work[] {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  return [...new Map(lines.map((l) => JSON.parse(l) as Work).map((r) => [key(r), r])).values()];
}

async function attempt(c: Case, o: Options, projects: Projects): Promise<Omit<Work, keyof Try>> {
  const project = await projects.open(c);
  try {
    if (existsSync(MODULES))
      cpSync(realpathSync(MODULES), join(project.dir, "node_modules"), {
        recursive: true,
        verbatimSymlinks: true,
      });
    const before = await projects.listed(project.dir);
    const began = performance.now();
    const r = await command(
      o.command,
      (o.seconds ?? 1800) * 1000,
      o.signal,
      JSON.stringify({ task: c.request }) + "\n",
      { cwd: project.dir },
    );
    const ms = Math.round(performance.now() - began);
    const { finished, broken } = ended(r);
    const said = r.stderr.slice(-2000);
    if (broken)
      return { outcome: "error", finished, failed: [], also: [], detail: broken + "\n" + said, ms };
    const { also, files } = graded(
      c,
      before,
      await projects.listed(project.dir),
      await projects.files(c, "good"),
    );
    const checks = {
      "hidden checks": await checkHidden(c, files),
      "the project's tests": await checkTests(c, files),
    };
    const stuck = Object.values(checks).find((g) => g.broken);
    if (stuck) return { outcome: "error", finished, failed: [], also, detail: stuck.broken!, ms };
    const failed = Object.entries(checks).filter(([, g]) => !g.passed);
    return {
      outcome: failed.length ? "wrong" : "right",
      finished,
      failed: failed.map(([name]) => name),
      also,
      detail: failed.map(([, g]) => g.detail).join("\n") + (finished ? "" : "\n" + said),
      ms,
    };
  } finally {
    project.remove();
  }
}

export type Options = {
  out: string;
  command: string[];
  split?: string;
  cases?: string[];
  rounds?: number;
  workers?: number;
  seconds?: number;
  resume?: boolean;
  against?: string;
  signal?: AbortSignal;
};
export async function run(o: Options) {
  const split = o.split ?? "compare";
  if (!["compare", "held"].includes(split)) throw Error("split must be compare or held");
  const cases = (o.cases ?? caseNames()).map((id) => loadCase(id)).filter((c) => c.split === split);
  if (!cases.length || (o.cases && cases.length !== new Set(o.cases).size))
    throw Error(`Name different tasks from the ${split} split`);
  if (!o.command.length) throw Error("Put the worker's command after --");
  const plan = schedule(
    cases.map((c) => c.id),
    o.rounds ?? 1,
  );
  const contract = createHash("sha256")
    .update(JSON.stringify([cases, plan, o.command, o.seconds]))
    .digest("hex");
  let previous: ReturnType<typeof score> | undefined;
  if (o.against)
    previous = score(
      latest(join(o.against, "results.jsonl")),
      (JSON.parse(readFileSync(join(o.against, "protocol.json"), "utf8")) as Run).schedule,
    );
  const out = resolve(o.out);
  const protocol = join(out, "protocol.json");
  if (o.resume) {
    if (JSON.parse(readFileSync(protocol, "utf8")).contract !== contract)
      throw Error("The tasks, the command or the settings changed since this run started");
  } else {
    if (existsSync(out)) throw Error("The output folder exists. Pass --resume to continue it");
    mkdirSync(out, { recursive: true, mode: 0o700 });
    writeFileSync(
      protocol,
      JSON.stringify(
        { contract, command: o.command, split, schedule: plan } satisfies Run,
        null,
        2,
      ) + "\n",
    );
  }
  await buildImage();
  const file = join(out, "results.jsonl");
  const rows = latest(file).filter((r) => r.outcome !== "error");
  const done = new Set(rows.map(key));
  const queue = plan.filter((t) => !done.has(key(t)));
  const byId = new Map(cases.map((c) => [c.id, c]));
  const projects = new Projects();
  try {
    await Promise.all(
      Array.from({ length: o.workers ?? 1 }, async () => {
        for (let t; !o.signal?.aborted && (t = queue.shift()); ) {
          const row: Work = { ...t, ...(await attempt(byId.get(t.case)!, o, projects)) };
          rows.push(row);
          appendFileSync(file, JSON.stringify(row) + "\n");
          console.error(`${rows.length}/${plan.length} ${t.case}: ${row.outcome}`);
        }
      }),
    );
  } catch (e) {
    if (!o.signal?.aborted) throw e;
  } finally {
    await projects.close();
  }
  const md = report(rows, plan, previous);
  writeFileSync(join(out, "report.md"), md);
  return { rows, md, score: score(rows, plan) };
}

async function main() {
  const at = process.argv.indexOf("--");
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2, at < 0 ? undefined : at),
    allowPositionals: true,
    options: {
      split: { type: "string" },
      case: { type: "string", multiple: true },
      rounds: { type: "string" },
      workers: { type: "string" },
      seconds: { type: "string" },
      resume: { type: "boolean" },
      against: { type: "string" },
    },
  });
  if (positionals.length !== 1 || at < 0)
    throw Error("Use NEW_OUTPUT_FOLDER [--rounds 1] [--split held] -- WORKER COMMAND");
  const whole = (name: "rounds" | "workers" | "seconds") => {
    if (values[name] === undefined) return;
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < 1) throw Error("Invalid " + name);
    return n;
  };
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"]) process.once(s, () => stop.abort(Error("cancelled")));
  const done = await run({
    out: positionals[0],
    command: process.argv.slice(at + 1),
    split: values.split,
    cases: values.case,
    rounds: whole("rounds"),
    workers: whole("workers"),
    seconds: whole("seconds"),
    resume: values.resume,
    against: values.against,
    signal: stop.signal,
  });
  console.log(done.md);
  if (!done.score.complete) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
