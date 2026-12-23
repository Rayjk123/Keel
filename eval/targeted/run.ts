// Command line for the targeted evals: check the tasks, plan a run, run it, and write one report.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { live, ollamaDigests, recording, scripted, Spending, type Exchange } from "./models.ts";
import { makePlan, type Plan } from "./plan.ts";
import { buildImage, commitOf, grade, runAgent, sourceDigest, stage, type Ask } from "./sandbox.ts";
import { withChecks, withoutChecks, type CheckResult } from "./checks.ts";
import { changes, digest, loadTask, selectTasks, taskNames, type Task } from "./tasks.ts";
import { verdicts, type Row } from "./verdict.ts";

export type Result = Row & {
  n: number;
  failed: string[];
  termination: string;
  classification: string;
  tools: number;
  commands: number;
  rejected: string[];
  extra: string[];
  spent: number;
  right?: boolean;
  checks?: CheckResult;
};
const OLLAMA = "http://127.0.0.1:11434";
const HERE = new URL("./", import.meta.url).pathname;
const text = (b64: string) => Buffer.from(b64, "base64").toString("utf8");

export async function inBatches<T, R>(
  items: T[],
  size: number,
  work: (item: T, i: number) => Promise<R>,
) {
  const out: R[] = Array(items.length);
  let next = 0;
  const lanes = await Promise.allSettled(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        try {
          out[i] = await work(items[i], i);
        } catch (e) {
          next = items.length;
          throw e;
        }
      }
    }),
  );
  const broken = lanes.find((lane) => lane.status === "rejected");
  if (broken) throw broken.reason;
  return out;
}

export async function checkTasks(tasks: Task[], workers: number) {
  const cases = tasks.flatMap((task) =>
    (["starting files", "solution", "wrong answer"] as const).map((side) => ({ task, side })),
  );
  const found = await inBatches(cases, workers, async ({ task, side }) => {
    const visible = side !== "wrong answer" && Object.keys(task.checks).length > 0;
    const files = {
      ...task.files,
      ...(side === "solution" ? task.solution : side === "wrong answer" ? task.wrong : {}),
    };
    const g = await grade(task, files);
    if (g.broken) return `${task.id}: the grader broke on the ${side}: ${g.broken}`;
    if (g.passed !== (side === "solution"))
      return `${task.id}: the ${side} ${g.passed ? "passed" : "failed"}\n${g.detail}`;
    const v = visible ? await grade({ hidden: task.checks }, files) : undefined;
    if (v?.broken) return `${task.id}: the visible checks broke on the ${side}: ${v.broken}`;
    if (v && v.passed !== (side === "solution"))
      return `${task.id}: the ${side} ${v.passed ? "passed" : "failed"} the visible checks\n${v.detail}`;
  });
  return found.filter((x) => x !== undefined);
}

function events(trace: Record<string, string>) {
  const file = Object.keys(trace).find((p) => p.endsWith("events.jsonl"));
  if (!file) return [];
  return text(trace[file])
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { name: string; data: Record<string, unknown> });
}

export function report(
  plan: Plan,
  rows: Result[],
  extra: { lost?: Result[]; spent?: number } = {},
) {
  const lost = extra.lost ?? [];
  const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}`;
  const models = [...new Set(plan.schedule.map((s) => s.model))];
  const tasks = [...new Set(plan.schedule.map((s) => s.task))].sort();
  const md = [
    "# " + plan.name,
    "",
    `${rows.length} of ${plan.schedule.length} runs finished. ${lost.length} attempts were lost to provider or harness failures and are not graded.`,
    "",
  ];
  const all = verdicts(rows, plan);
  if (all.length) {
    md.push(
      "## Verdicts",
      "",
      "Each task counts once. Lift is in percentage points, with a 95% range across tasks. The chance column is adjusted for the number of comparisons. The last column is the smallest real gain this run would have called better 4 times in 5, given how often each task passed before.",
      "",
      "| Model | Comparison | Result | Lift | Range | Tasks up / down | Chance | Change in requests | Change in tokens | Change in seconds | Smallest gain it would usually notice |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const v of all)
      md.push(
        v.result === "incomplete"
          ? `| ${v.model} | ${v.label} | incomplete | | | | | | | | |`
          : `| ${v.model} | ${v.label} | ${v.result} | ${pct(v.lift)} | ${pct(v.low)} to ${pct(v.high)} | ${v.up} / ${v.down} | ${v.adjusted.toFixed(3)} | ${v.requests > 0 ? "+" : ""}${v.requests.toFixed(1)} | ${v.tokens === null ? "unknown" : (v.tokens > 0 ? "+" : "") + Math.round(v.tokens)} | ${v.seconds > 0 ? "+" : ""}${v.seconds.toFixed(0)} | ${v.notice === null ? "none" : pct(v.notice)} |`,
      );
    md.push("");
  }
  md.push(
    "## Setups",
    "",
    "| Model | Setup | Passed | Ran a command before finishing | Rejected replies | Stopped because |",
    "|---|---|---:|---:|---|---|",
  );
  const tally = (xs: string[]) =>
    [...new Set(xs)]
      .sort()
      .map((x) => `${x} ${xs.filter((y) => y === x).length}`)
      .join(", ") || "none";
  for (const model of models)
    for (const setup of plan.setups) {
      const group = rows.filter((r) => r.valid && r.model === model && r.setup === setup.name);
      if (!group.length) continue;
      md.push(
        `| ${model} | ${setup.name} | ${group.filter((r) => r.passed).length}/${group.length} | ${group.filter((r) => r.commands).length}/${group.length} | ${tally(group.flatMap((r) => r.rejected))} | ${tally(group.map((r) => r.termination))} |`,
      );
    }
  if (plan.setups.some((s) => s.checks)) {
    md.push(
      "",
      "## Visible checks",
      "",
      "Finished means the run ended with an answer. Right means the hidden checks passed. First answer failed counts runs whose first answer failed the visible checks.",
      "",
      "| Model | Setup | Finished and right | Finished and wrong | Stopped by the checks | of those, right | Ended another way | First answer failed | Repairs |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const model of models)
      for (const setup of plan.setups.filter((s) => s.checks)) {
        const group = rows.filter((r) => r.valid && r.model === model && r.setup === setup.name);
        const count = (test: (r: Result) => unknown) =>
          `${group.filter(test).length}/${group.length}`;
        const finished = (r: Result) => r.termination === "model_finished";
        const stopped = (r: Result) => r.termination.startsWith("verification_");
        md.push(
          `| ${model} | ${setup.name} | ${count((r) => finished(r) && r.right)} | ${count((r) => finished(r) && !r.right)} | ${count(stopped)} | ${count((r) => stopped(r) && r.right)} | ${count((r) => !finished(r) && !stopped(r))} | ${count((r) => r.checks?.first === "failed")} | ${group.reduce((n, r) => n + (r.checks?.repairs ?? 0), 0)} |`,
        );
      }
  }
  if (plan.axes.length)
    md.push(
      "",
      "Setup names give the position of each value, in this order:",
      "",
      ...plan.axes.map((a) => `- ${a.path}: ${a.values.map((v) => JSON.stringify(v)).join(", ")}`),
    );
  if (plan.impossible.length)
    md.push(
      "",
      "Pairs with no working setup, after changing up to two other settings:",
      "",
      ...plan.impossible.map((x) => "- " + x),
    );
  md.push(
    "",
    "## Tasks",
    "",
    "A task is useful for a model when it passes some runs and fails others.",
    "",
    "| Task | " + models.join(" | ") + " |",
    "|---|" + models.map(() => "---:|").join(""),
  );
  for (const task of tasks)
    md.push(
      `| ${task} | ` +
        models
          .map((m) => {
            const group = rows.filter((r) => r.valid && r.model === m && r.task === task);
            return `${group.filter((r) => r.passed).length}/${group.length}`;
          })
          .join(" | ") +
        " |",
    );
  const bad = rows.filter((r) => !r.passed);
  if (bad.length) {
    md.push("", "## Runs that did not pass", "");
    for (const r of bad.slice(0, 200))
      md.push(`- ${r.n} · ${r.model} · ${r.setup} · ${r.task} · ${r.failed.join(", ")}`);
  }
  if (lost.length) {
    md.push("", "## Lost attempts", "");
    for (const r of lost)
      md.push(`- ${r.n} · ${r.model} · ${r.setup} · ${r.task} · ${r.failed.join(", ")}`);
  }
  if (extra.spent)
    md.push(
      "",
      `Spent, counting unanswered requests at their full reserved cost: $${extra.spent.toFixed(4)}`,
    );
  return md.join("\n") + "\n";
}

export function wellFormed(r: Result) {
  const numbers = [
    r.requests,
    r.tools,
    r.commands,
    r.spent,
    r.ms,
    ...(r.tokens === null ? [] : [r.tokens]),
  ];
  return (
    typeof r.valid === "boolean" &&
    r.passed === (r.valid && Array.isArray(r.failed) && !r.failed.length) &&
    [r.failed, r.rejected, r.extra].every(
      (list) => Array.isArray(list) && list.every((x) => typeof x === "string"),
    ) &&
    typeof r.termination === "string" &&
    typeof r.classification === "string" &&
    numbers.every((n) => Number.isFinite(n) && n >= 0)
  );
}

export function lock(path: string) {
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let alive = true;
    try {
      process.kill(Number(readFileSync(path, "utf8")), 0);
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code !== "ESRCH";
    }
    throw Error(
      alive
        ? "This run is already going in another process"
        : `The last run crashed. Delete ${path}, then pass --resume`,
    );
  }
  return () => rmSync(path, { force: true });
}

export type RunOptions = {
  file: string;
  out: string;
  live?: boolean;
  hosted?: boolean;
  held?: boolean;
  resume?: boolean;
  models?: string[];
  workers?: number;
  before?: string;
  after?: string;
  signal?: AbortSignal;
};
function readEval(o: Pick<RunOptions, "file" | "before" | "after">) {
  const input = JSON.parse(readFileSync(o.file, "utf8"));
  for (const side of ["before", "after"] as const) {
    if (!o[side]) continue;
    if (!input.setups?.[side])
      throw Error(`--${side} needs an eval file with a setup called ${side}`);
    input.setups[side].keel = o[side];
  }
  return input;
}
export async function run(o: RunOptions) {
  const input = readEval(o);
  for (const s of Object.values(input.setups ?? {}) as { keel?: unknown }[])
    if (typeof s.keel === "string") s.keel = await commitOf(s.keel);
  const { tasks: choice, ...rest } = input;
  const tasks = selectTasks(choice, !!o.held);
  const plan = makePlan(
    rest,
    tasks.map((t) => t.id),
    o.models,
  );
  const bare = plan.setups.some((s) => s.checks) ? withoutChecks(tasks) : [];
  if (bare.length) throw Error("These tasks have no visible checks: " + bare.join(", "));
  const models = [...new Set(plan.schedule.map((s) => s.model))];
  const local = models.filter((m) => m.startsWith("ollama/")).map((m) => m.slice(7));
  const paid = models.filter((m) => m.startsWith("hosted/"));
  if ((local.length || paid.length) && !o.live) throw Error("Pass --live to call real models");
  if (paid.length && !o.hosted) throw Error("Pass --hosted to spend money on " + paid.join(", "));
  const endpoint = process.env.EVAL_BASE_URL;
  if (paid.length && !endpoint)
    throw Error("Set EVAL_BASE_URL to an OpenAI-style endpoint for hosted models");
  const address = endpoint ? new URL(endpoint) : undefined;
  if (address && (address.username || address.password || address.search))
    throw Error("Put the key in EVAL_API_KEY, not in EVAL_BASE_URL");
  const digests = local.length ? await ollamaDigests(local, OLLAMA) : {};
  const image = await buildImage();
  const contract = digest({
    input,
    plan,
    tasks,
    digests,
    image,
    endpoint: paid.length ? endpoint : undefined,
    keel: sourceDigest(),
    runner: ["run", "plan", "tasks", "sandbox", "models", "verdict", "checks", "../design"].map(
      (f) => readFileSync(join(HERE, f + ".ts"), "utf8"),
    ),
  });
  const out = resolve(o.out);
  const fresh = !existsSync(out);
  if (fresh && o.resume) throw Error("There is no run to resume in " + out);
  if (!fresh && !o.resume) throw Error("The output folder exists. Pass --resume to continue it");
  if (fresh) {
    mkdirSync(dirname(out), { recursive: true });
    mkdirSync(out, { mode: 0o700 });
  }
  const release = lock(join(out, "running"));
  try {
    const protocol = join(out, "protocol.json");
    const spend = join(out, "spend.json");
    if (fresh) {
      writeFileSync(spend, JSON.stringify({ usd: 0 }) + "\n", { flush: true });
      const facts = {
        contract,
        digests,
        image,
        endpoint: paid.length ? endpoint : undefined,
        input,
        plan,
        started: new Date().toISOString(),
      };
      writeFileSync(protocol, JSON.stringify(facts, null, 2) + "\n", { flush: true });
    } else if (JSON.parse(readFileSync(protocol, "utf8")).contract !== contract)
      throw Error("The eval, tasks, models, runner or Keel changed since this run started");
    return await go(o, plan, tasks, out, endpoint);
  } finally {
    release();
  }
}

async function go(o: RunOptions, plan: Plan, tasks: Task[], out: string, endpoint?: string) {
  const ledger = join(out, "results.jsonl");
  const lostFile = join(out, "lost.jsonl");
  const load = (path: string) => {
    const saved = existsSync(path) ? readFileSync(path, "utf8") : "";
    const whole = saved.slice(0, saved.lastIndexOf("\n") + 1);
    if (whole.length < saved.length) writeFileSync(path, whole, { flush: true });
    const rows = whole
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Result);
    for (const r of rows) {
      if (!wellFormed(r)) throw Error("The saved results have a damaged row");
      const s = Number.isSafeInteger(r.n) ? plan.schedule[r.n] : undefined;
      if (
        !s ||
        s.model !== r.model ||
        s.task !== r.task ||
        s.round !== r.round ||
        s.setup !== r.setup ||
        r.valid !== (path === ledger)
      )
        throw Error("The saved results do not match the schedule");
    }
    return rows;
  };
  const rows = load(ledger);
  const lostRows = load(lostFile);
  if (new Set(rows.map((r) => r.n)).size !== rows.length)
    throw Error("The saved results list a run twice");
  const spendFile = join(out, "spend.json");
  const saveSpend = (usd: number) => {
    writeFileSync(spendFile + ".new", JSON.stringify({ usd }) + "\n", { flush: true });
    renameSync(spendFile + ".new", spendFile);
  };
  const spending = new Spending(
    plan.maxSpendUsd,
    JSON.parse(readFileSync(spendFile, "utf8")).usd,
    saveSpend,
  );
  const keels = new Map<string | undefined, Awaited<ReturnType<typeof stage>>>();
  for (const { keel } of plan.setups) if (!keels.has(keel)) keels.set(keel, await stage(keel));
  const byName = new Map(tasks.map((t) => [t.id, t]));
  const setups = new Map(plan.setups.map((s) => [s.name, s]));
  const finished = new Set(rows.map((r) => r.n));
  const todo = plan.schedule
    .map((trial, n) => ({ ...trial, n }))
    .filter(({ n }) => !finished.has(n));
  const workers = plan.schedule.some((s) => !s.model.startsWith("scripted/"))
    ? 1
    : (o.workers ?? 4);
  let lost = 0;
  let stopped: string | undefined;
  try {
    await inBatches(todo, workers, async (trial) => {
      if (o.signal?.aborted || stopped) return;
      const task = byName.get(trial.task)!;
      const [provider] = trial.model.split("/", 1);
      const model = trial.model.slice(provider.length + 1);
      const exchanges: Exchange[] = [];
      const before = spending.spent;
      const ask: Ask =
        provider === "scripted"
          ? scripted(model, task)
          : provider === "ollama"
            ? live(OLLAMA + "/v1", undefined, plan)
            : live(endpoint!, process.env.EVAL_API_KEY, plan, {
                price: plan.prices[trial.model],
                spending,
              });
      const setup = setups.get(trial.setup)!;
      const started = performance.now();
      const { result, log, error } = await runAgent(
        keels.get(setup.keel)!.dir,
        {
          task: task.id,
          prompt: task.prompt,
          files: task.files,
          mayChange: task.mayChange,
          profile: setup.checks
            ? withChecks(setup.profile, task.checks, setup.checks)
            : setup.profile,
          limits: plan.limits,
          model,
          provider,
          contextWindow: plan.contextWindow,
          experiment: plan.name,
        },
        recording(ask, exchanges),
        o.signal,
      );
      const ms = Math.round(performance.now() - started);
      if (o.signal?.aborted) return;
      const { damaged, extra } = result ? changes(task, result.files) : { damaged: [], extra: [] };
      const graded = result ? await grade(task, result.files) : undefined;
      const seen = result ? events(result.trace) : [];
      const outage = exchanges.filter((e) => e.fault === "provider" || e.fault === "cap").at(-1);
      const starved = ["request_limit", "step_limit", "time_limit"].includes(
        result?.termination ?? "",
      );
      const last = exchanges.at(-1);
      const lostTo =
        result?.termination === "model_finished"
          ? undefined
          : starved
            ? outage
            : last === outage
              ? last
              : undefined;
      const fault = lostTo?.fault ?? (last?.fault === "model" ? "model" : undefined);
      const classification =
        !result || graded?.broken
          ? "harness"
          : fault === "provider" || fault === "cap"
            ? "provider"
            : fault === "model" && result.classification === "provider"
              ? "protocol"
              : result.classification;
      const valid = !["harness", "provider", "cancelled", "unknown"].includes(classification);
      const failed = [
        ...(error ? [error] : []),
        ...(graded?.broken ? ["the grader broke: " + graded.broken] : []),
        ...(graded && !graded.passed && !graded.broken ? ["hidden checks"] : []),
        ...(lostTo
          ? [
              lostTo.fault === "cap"
                ? "spending cap"
                : `provider error ${lostTo.status || "with no reply"}`,
            ]
          : []),
        ...(result?.lost ?? []).map((p) => "could not collect " + p),
        ...damaged.filter((p) => !result?.lost.includes(p)).map((p) => "changed " + p),
        ...(result && result.termination !== "model_finished" ? [result.termination] : []),
      ];
      const submitted = seen.filter((e) => e.name === "tool.ended" && e.data.submitted).length;
      const missing = Object.values(result?.resources ?? {}).reduce((n, r) => n + r.missing, 0);
      const verified = seen.filter((e) => e.name === "verification_graph.submitted").at(-1)?.data;
      const row: Result = {
        n: trial.n,
        model: trial.model,
        task: trial.task,
        round: trial.round,
        setup: trial.setup,
        valid,
        passed: valid && !failed.length,
        failed,
        termination: result?.termination ?? "container_failed",
        classification,
        requests: exchanges.length,
        tools: Object.values(result?.resources ?? {}).reduce((n, r) => n + r.tools, 0),
        commands:
          seen.filter((e) => e.name === "tool.started" && e.data.tool === "bash").length -
          submitted,
        rejected: seen.filter((e) => e.name === "reply.rejected").map((e) => String(e.data.reason)),
        extra: [...extra, ...(result?.skipped ?? [])],
        tokens: result && !missing ? result.usage.input_tokens + result.usage.output_tokens : null,
        spent: spending.spent - before,
        ...(setup.checks
          ? {
              right: !!graded?.passed && !damaged.length && !result?.lost.length,
              checks: {
                first: verified?.first as string,
                result: verified?.result as string,
                repairs: Number(verified?.repairs ?? 0),
              },
            }
          : {}),
        ms,
      };
      let dir = join(out, "runs", String(trial.n));
      for (let again = 1; existsSync(dir); again++)
        dir = join(out, "runs", `${trial.n}-retry-${again}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dir, "exchanges.jsonl"),
        exchanges.map((e) => JSON.stringify(e) + "\n").join(""),
      );
      writeFileSync(join(dir, "keel.txt"), log + (result ? result.output + "\n" : ""));
      writeFileSync(
        join(dir, "check.txt"),
        (graded?.broken ?? graded?.detail ?? "not graded") + "\n",
      );
      for (const [folder, files] of [
        ["files", result?.files],
        ["trace", result?.trace],
      ] as const)
        for (const [name, body] of Object.entries(files ?? {})) {
          const to = resolve(dir, folder, name);
          if (!to.startsWith(join(dir, folder) + "/"))
            throw Error("Unsafe path from the container");
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, Buffer.from(body, "base64"));
        }
      (valid ? rows : lostRows).push(row);
      appendFileSync(valid ? ledger : lostFile, JSON.stringify(row) + "\n", { flush: true });
      lost = valid ? 0 : lost + 1;
      if (exchanges.some((e) => e.fault === "cap"))
        stopped = "the next request could pass the spending cap";
      else if (lost >= 3) stopped = "three runs in a row were lost";
    });
  } finally {
    keels.forEach((k) => k.remove());
  }
  rows.sort((a, b) => a.n - b.n);
  const md = report(plan, rows, { lost: lostRows, spent: spending.spent });
  writeFileSync(join(out, "report.md"), md);
  writeFileSync(join(out, "verdicts.json"), JSON.stringify(verdicts(rows, plan), null, 2) + "\n");
  return { plan, rows, md, stopped };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      live: { type: "boolean" },
      hosted: { type: "boolean" },
      held: { type: "boolean" },
      resume: { type: "boolean" },
      plan: { type: "boolean" },
      "check-tasks": { type: "boolean" },
      model: { type: "string", multiple: true },
      workers: { type: "string" },
      before: { type: "string" },
      after: { type: "string" },
    },
  });
  const workers = values.workers === undefined ? undefined : Number(values.workers);
  if (workers !== undefined && !(Number.isInteger(workers) && workers > 0 && workers <= 16))
    throw Error("Invalid workers");
  if (values["check-tasks"]) {
    await buildImage();
    const tasks = (positionals.length ? positionals : taskNames()).map((id) => loadTask(id));
    const problems = await checkTasks(tasks, workers ?? 4);
    console.log(
      problems.length
        ? problems.join("\n")
        : `${tasks.length} tasks: starting files fail, solutions pass, wrong answers fail`,
    );
    if (problems.length) process.exitCode = 1;
    return;
  }
  const [file, out, ...extra] = positionals;
  if (!file || extra.length || (!out && !values.plan))
    throw Error("Use EVAL.json NEW_OUTPUT_FOLDER, or EVAL.json --plan");
  if (values.plan) {
    const { tasks, ...rest } = readEval({ file, before: values.before, after: values.after });
    const plan = makePlan(
      rest,
      selectTasks(tasks, !!values.held).map((t) => t.id),
      values.model,
    );
    console.log(`${plan.setups.length} setups, ${plan.schedule.length} runs`);
    for (const s of plan.setups) console.log(s.name, JSON.stringify(s.profile));
    if (plan.impossible.length)
      console.log("No working setup has these pairs:\n" + plan.impossible.join("\n"));
    return;
  }
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const done = await run({
    ...values,
    file,
    out,
    models: values.model,
    workers,
    signal: controller.signal,
  });
  console.log(done.md);
  const incomplete = done.rows.length < done.plan.schedule.length;
  if (done.stopped)
    console.error("Stopped: " + done.stopped + ". Fix the cause, then pass --resume");
  const solving = done.rows.filter((r) => r.model === "scripted/solve");
  if (incomplete || solving.some((r) => !r.passed)) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
