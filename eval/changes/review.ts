// Scores a reviewer on real Keel changes: how many bad ones it catches and how many good ones it wrongly rejects.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { command, type Output } from "../../subprocess.ts";
import { random } from "../targeted/plan.ts";
import { interval, signFlip } from "../targeted/verdict.ts";
import {
  caseNames,
  loadCase,
  Projects,
  touched,
  variants,
  type Case,
  type Variant,
} from "./cases.ts";

export type Trial = { case: string; variant: Variant; round: number };
export type Review = Trial & { outcome: "pass" | "fail" | "error"; feedback: string; ms: number };
type Run = { contract: string; command: string[]; split: string; schedule: Trial[] };

export function schedule(cases: string[], rounds: number): Trial[] {
  const all = Array.from({ length: rounds }, (_, i) =>
    cases.flatMap((id) => variants.map((variant) => ({ case: id, variant, round: i + 1 }))),
  ).flat();
  const next = random(5);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

export function judge(
  r: Pick<Output, "status" | "signal" | "error" | "stdout" | "stderr">,
): Pick<Review, "outcome" | "feedback"> {
  const failed = (why: string) => ({
    outcome: "error" as const,
    feedback: (why + "\n" + r.stderr.slice(-2000)).trim(),
  });
  if (r.error || r.signal) return failed(r.error?.message ?? "stopped by " + r.signal);
  if (r.status === 126 || r.status === 127) return failed("the reviewer could not run");
  let said;
  try {
    said = JSON.parse(r.stdout);
  } catch {
    return failed("the reviewer did not print one JSON object");
  }
  if (!said || typeof said !== "object" || Array.isArray(said))
    return failed("the reviewer did not print one JSON object");
  const outcome = said.outcome ?? (r.status === 0 ? "pass" : "fail");
  if (outcome !== "pass" && outcome !== "fail") return failed("outcome must be pass or fail");
  if (outcome === "pass" && r.status !== 0) return failed("said pass but exited with " + r.status);
  if (said.feedback !== undefined && typeof said.feedback !== "string")
    return failed("feedback must be text");
  return { outcome, feedback: said.feedback ?? "" };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function score(rows: Review[], plan: Trial[]) {
  const ids = [...new Set(plan.map((t) => t.case))].sort();
  const cases = ids.map((id) => {
    const of = (variant: Variant) =>
      rows.filter((r) => r.case === id && r.variant === variant && r.outcome !== "error");
    const rejected = (variant: Variant) => of(variant).filter((r) => r.outcome === "fail").length;
    return {
      id,
      bad: of("bad").length,
      caught: rejected("bad"),
      good: of("good").length,
      wrong: rejected("good"),
    };
  });
  const errors = rows.filter((r) => r.outcome === "error").length;
  const complete = !errors && rows.length === plan.length;
  const caught = cases.map((c) => c.caught / c.bad);
  const wrong = cases.map((c) => c.wrong / c.good);
  const skill = caught.map((x, i) => x - wrong[i]);
  const chance = complete ? signFlip(skill) : NaN;
  return {
    cases,
    errors,
    complete,
    skill,
    chance,
    ranges: complete ? { caught: interval(caught), wrong: interval(wrong) } : undefined,
    result: !complete
      ? "incomplete"
      : chance > 0.05
        ? "can't tell good changes from bad"
        : mean(skill) > 0
          ? "tells good changes from bad"
          : "backwards",
  };
}

export function against(now: ReturnType<typeof score>, then: ReturnType<typeof score>) {
  if (now.cases.map((c) => c.id).join() !== then.cases.map((c) => c.id).join())
    throw Error("The two runs used different cases");
  if (!now.complete || !then.complete) return { result: "incomplete", lift: NaN, chance: NaN };
  const diffs = now.skill.map((x, i) => x - then.skill[i]);
  const chance = signFlip(diffs);
  return {
    result: chance > 0.05 ? "no clear difference" : mean(diffs) > 0 ? "better" : "worse",
    lift: mean(diffs),
    chance,
  };
}

const pct = (x: number) => Math.round(x * 100) + "%";
const share = (n: number, of: number, range?: [number, number]) =>
  `${n}/${of}${of ? ` (${pct(n / of)}${range ? `, 95% range ${pct(range[0])} to ${pct(range[1])}` : ""})` : ""}`;
export function report(
  rows: Review[],
  plan: Trial[],
  bugs: Map<string, string>,
  previous?: ReturnType<typeof score>,
) {
  const s = score(rows, plan);
  const sum = (pick: (c: (typeof s.cases)[number]) => number) =>
    s.cases.reduce((n, c) => n + pick(c), 0);
  const md = [
    "# Reviewer eval",
    "",
    `**${s.result}**${s.complete ? `, chance ${s.chance.toFixed(3)}` : ""}`,
    "",
    `- Bad changes caught: ${share(
      sum((c) => c.caught),
      sum((c) => c.bad),
      s.ranges?.caught,
    )}`,
    `- Good changes wrongly rejected: ${share(
      sum((c) => c.wrong),
      sum((c) => c.good),
      s.ranges?.wrong,
    )}`,
    `- Reviews finished: ${rows.length - s.errors} of ${plan.length}${s.errors ? `, and ${s.errors} broke` : ""}`,
    `- Mean time: ${rows.length ? (mean(rows.map((r) => r.ms)) / 1000).toFixed(1) : 0} s`,
    "",
  ];
  if (previous) {
    const v = against(s, previous);
    md.push(
      Number.isFinite(v.lift)
        ? `Against the earlier run: **${v.result}**, ${v.lift > 0 ? "+" : ""}${Math.round(v.lift * 100)} points of caught minus wrongly rejected, chance ${v.chance.toFixed(3)}.`
        : "Against the earlier run: **incomplete**.",
      "",
    );
  }
  md.push("| Case | Caught | Wrongly rejected | The bug |", "|---|---:|---:|---|");
  for (const c of s.cases)
    md.push(`| ${c.id} | ${c.caught}/${c.bad} | ${c.wrong}/${c.good} | ${bugs.get(c.id) ?? ""} |`);
  md.push(
    "",
    "A catch only counts if the reason is right. Read the bad changes' feedback in `results.jsonl` against the bug above.",
  );
  return md.join("\n") + "\n";
}

const key = (t: Trial) => [t.case, t.variant, t.round].join(" ");
export function latest(file: string): Review[] {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  return [...new Map(lines.map((l) => JSON.parse(l) as Review).map((r) => [key(r), r])).values()];
}
function earlier(folder: string) {
  const run = JSON.parse(readFileSync(join(folder, "protocol.json"), "utf8")) as Run;
  return score(latest(join(folder, "results.jsonl")), run.schedule);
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
  const cases: Case[] = (o.cases ?? caseNames())
    .map((id) => loadCase(id))
    .filter((c) => c.split === split);
  if (!cases.length || (o.cases && cases.length !== new Set(o.cases).size))
    throw Error(`Name different cases from the ${split} split`);
  if (!o.command.length) throw Error("Put the reviewer's command after --");
  const plan = schedule(
    cases.map((c) => c.id),
    o.rounds ?? 3,
  );
  const seconds = o.seconds ?? 900;
  const contract = createHash("sha256")
    .update(JSON.stringify([cases, plan, o.command, seconds]))
    .digest("hex");
  const previous = o.against ? earlier(o.against) : undefined;
  const out = resolve(o.out);
  const protocol = join(out, "protocol.json");
  if (o.resume) {
    if (JSON.parse(readFileSync(protocol, "utf8")).contract !== contract)
      throw Error("The cases, the command or the settings changed since this run started");
  } else {
    if (existsSync(out)) throw Error("The output folder exists. Pass --resume to continue it");
    mkdirSync(out, { recursive: true, mode: 0o700 });
    const facts: Run = { contract, command: o.command, split, schedule: plan };
    writeFileSync(protocol, JSON.stringify(facts, null, 2) + "\n");
  }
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
          const c = byId.get(t.case)!;
          const project = await projects.open(c, t.variant);
          try {
            const input = {
              node: "review",
              task: c.request,
              answer: "The change is finished.",
              changed: touched(c[t.variant]),
              revision: "",
              repairs: 0,
              state: {},
            };
            const began = performance.now();
            const r = await command(
              o.command,
              seconds * 1000,
              o.signal,
              JSON.stringify(input) + "\n",
              { cwd: project.dir },
            );
            const row: Review = { ...t, ...judge(r), ms: Math.round(performance.now() - began) };
            rows.push(row);
            appendFileSync(file, JSON.stringify(row) + "\n");
            console.error(
              `${rows.length}/${plan.length} ${c.id}: ${row.outcome === "error" ? "the reviewer broke" : "reviewed"}`,
            );
          } finally {
            project.remove();
          }
        }
      }),
    );
  } catch (e) {
    if (!o.signal?.aborted) throw e;
  } finally {
    await projects.close();
  }
  const md = report(rows, plan, new Map(cases.map((c) => [c.id, c.bug])), previous);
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
    throw Error("Use NEW_OUTPUT_FOLDER [--rounds 3] [--split held] -- REVIEWER COMMAND");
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
