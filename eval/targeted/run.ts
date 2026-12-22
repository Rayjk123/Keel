// Command line for the targeted evals: check the tasks, plan a run, run it, and write one report.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { live, ollamaDigests, recording, scripted, Spending, type Exchange } from "./models.ts";
import { makePlan, type Plan } from "./plan.ts";
import { buildImage, grade, runAgent, sourceDigest, stage, type Ask } from "./sandbox.ts";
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
};
const OLLAMA = "http://127.0.0.1:11434";
const HERE = new URL("./", import.meta.url).pathname;
const text = (b64: string) => Buffer.from(b64, "base64").toString("utf8");

export async function inBatches<T, R>(items: T[], size: number, work: (item: T, i: number) => Promise<R>) {
  const out: R[] = Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i], i);
      }
    }),
  );
  return out;
}

export async function checkTasks(tasks: Task[], workers: number) {
  const cases = tasks.flatMap((task) =>
    (["starting files", "solution", "wrong answer"] as const).map((side) => ({ task, side })),
  );
  const found = await inBatches(cases, workers, async ({ task, side }) => {
    const files = { ...task.files, ...(side === "solution" ? task.solution : side === "wrong answer" ? task.wrong : {}) };
    const g = await grade(task, files);
    if (g.broken) return `${task.id}: the grader broke on the ${side}: ${g.broken}`;
    if (g.passed !== (side === "solution"))
      return `${task.id}: the ${side} ${g.passed ? "passed" : "failed"}\n${g.detail}`;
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

export function report(plan: Plan, rows: Result[]) {
  const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}`;
  const models = [...new Set(plan.schedule.map((s) => s.model))];
  const tasks = [...new Set(plan.schedule.map((s) => s.task))].sort();
  const md = [
    "# " + plan.name,
    "",
    `${rows.length} of ${plan.schedule.length} runs finished. ${rows.filter((r) => !r.valid).length} were lost to provider or harness failures and are not graded.`,
    "",
  ];
  const all = verdicts(rows, plan);
  if (all.length) {
    md.push(
      "## Verdicts",
      "",
      "Each task counts once. Lift is in percentage points, with a 95% range across tasks. The chance column is adjusted for the number of comparisons.",
      "",
      "| Model | Comparison | Result | Lift | Range | Tasks up / down | Chance | Requests per run | Tokens per run |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|",
    );
    for (const v of all)
      md.push(
        v.result === "incomplete"
          ? `| ${v.model} | ${v.label} | incomplete | | | | | | |`
          : `| ${v.model} | ${v.label} | ${v.result} | ${pct(v.lift)} | ${pct(v.low)} to ${pct(v.high)} | ${v.up} / ${v.down} | ${v.adjusted.toFixed(3)} | ${v.requests.toFixed(1)} | ${v.tokens === null ? "unknown" : Math.round(v.tokens)} |`,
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
    [...new Set(xs)].sort().map((x) => `${x} ${xs.filter((y) => y === x).length}`).join(", ") || "none";
  for (const model of models)
    for (const setup of plan.setups) {
      const group = rows.filter((r) => r.valid && r.model === model && r.setup === setup.name);
      if (!group.length) continue;
      md.push(
        `| ${model} | ${setup.name} | ${group.filter((r) => r.passed).length}/${group.length} | ${group.filter((r) => r.commands).length}/${group.length} | ${tally(group.flatMap((r) => r.rejected))} | ${tally(group.map((r) => r.termination))} |`,
      );
    }
  if (plan.axes.length)
    md.push("", "Setup names give the position of each value, in this order:", "", ...plan.axes.map((a) => `- ${a.path}: ${a.values.map((v) => JSON.stringify(v)).join(", ")}`));
  if (plan.impossible.length) md.push("", "Pairs that Keel refused, with every other setting at its first value or one step away:", "", ...plan.impossible.map((x) => "- " + x));
  md.push("", "## Tasks", "", "A task is useful for a model when it passes some runs and fails others.", "", "| Task | " + models.join(" | ") + " |", "|---|" + models.map(() => "---:|").join(""));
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
    for (const r of bad.slice(0, 200)) md.push(`- ${r.n} · ${r.model} · ${r.setup} · ${r.task} · ${r.failed.join(", ")}`);
  }
  const spent = rows.reduce((n, r) => n + r.spent, 0);
  if (spent) md.push("", `Estimated spend: $${spent.toFixed(4)}`);
  return md.join("\n") + "\n";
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
  signal?: AbortSignal;
};
export async function run(o: RunOptions) {
  const input = JSON.parse(readFileSync(o.file, "utf8"));
  const { tasks: choice, ...rest } = input;
  const tasks = selectTasks(choice, !!o.held);
  const plan = makePlan(rest, tasks.map((t) => t.id), o.models);
  const models = [...new Set(plan.schedule.map((s) => s.model))];
  const local = models.filter((m) => m.startsWith("ollama/")).map((m) => m.slice(7));
  const paid = models.filter((m) => m.startsWith("hosted/"));
  if ((local.length || paid.length) && !o.live) throw Error("Pass --live to call real models");
  if (paid.length && !o.hosted) throw Error("Pass --hosted to spend money on " + paid.join(", "));
  const endpoint = process.env.EVAL_BASE_URL;
  if (paid.length && !endpoint) throw Error("Set EVAL_BASE_URL to an OpenAI-style endpoint for hosted models");
  const digests = local.length ? await ollamaDigests(local, OLLAMA) : {};
  const image = await buildImage();
  const contract = digest({
    input,
    models,
    tasks,
    digests,
    image,
    keel: sourceDigest(),
    runner: ["run", "plan", "tasks", "sandbox", "models"].map((f) => readFileSync(join(HERE, f + ".ts"), "utf8")),
  });
  const out = resolve(o.out);
  const ledger = join(out, "results.jsonl");
  let rows: Result[] = [];
  if (existsSync(out)) {
    if (!o.resume) throw Error("The output folder exists. Pass --resume to continue it");
    if (JSON.parse(readFileSync(join(out, "protocol.json"), "utf8")).contract !== contract)
      throw Error("The eval, tasks, models, runner or Keel changed since this run started");
    if (existsSync(ledger))
      rows = readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Result);
    if (new Set(rows.map((r) => r.n)).size !== rows.length) throw Error("The ledger lists a run twice");
  } else {
    mkdirSync(out, { recursive: true, mode: 0o700 });
    writeFileSync(join(out, "protocol.json"), JSON.stringify({ contract, digests, image, endpoint: paid.length ? endpoint : undefined, input, plan, started: new Date().toISOString() }, null, 2) + "\n");
  }
  const spendFile = join(out, "spend.json");
  const spending = new Spending(plan.maxSpendUsd, existsSync(spendFile) ? JSON.parse(readFileSync(spendFile, "utf8")).usd : 0);
  const keel = stage();
  const byName = new Map(tasks.map((t) => [t.id, t]));
  const setups = new Map(plan.setups.map((s) => [s.name, s]));
  const finished = new Set(rows.map((r) => r.n));
  const todo = plan.schedule.map((trial, n) => ({ ...trial, n })).filter(({ n }) => !finished.has(n));
  const workers = local.length || paid.length ? 1 : (o.workers ?? 4);
  let lost = 0;
  try {
    await inBatches(todo, workers, async (trial) => {
      if (o.signal?.aborted || lost >= 3) return;
      const task = byName.get(trial.task)!;
      const [provider] = trial.model.split("/", 1);
      const model = trial.model.slice(provider.length + 1);
      const exchanges: Exchange[] = [];
      const before = spending.spent;
      const persist = (ask: Ask): Ask => async (...args) => {
        try {
          return await ask(...args);
        } finally {
          writeFileSync(spendFile, JSON.stringify({ usd: spending.spent }) + "\n");
        }
      };
      const ask: Ask =
        provider === "scripted"
          ? scripted(model, task)
          : provider === "ollama"
            ? live(OLLAMA + "/v1", undefined, plan)
            : persist(live(endpoint!, process.env.EVAL_API_KEY, plan, { price: plan.prices[trial.model], spending }));
      const started = performance.now();
      const { result, log, error } = await runAgent(
        keel.dir,
        {
          task: task.id,
          prompt: task.prompt,
          files: task.files,
          profile: setups.get(trial.setup)!.profile,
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
      const classification = !result || graded?.broken ? "harness" : result.classification;
      const valid = !["harness", "provider", "cancelled", "unknown"].includes(classification);
      const failed = [
        ...(error ? [error] : []),
        ...(graded?.broken ? ["the grader broke: " + graded.broken] : []),
        ...(graded && !graded.passed && !graded.broken ? ["hidden checks"] : []),
        ...damaged.map((p) => "changed " + p),
        ...(result && result.termination !== "model_finished" ? [result.termination] : []),
      ];
      const text = setups.get(trial.setup)!.profile.features?.native_tools === false;
      const submitted = text && result?.termination === "model_finished" ? 1 : 0;
      const missing = Object.values(result?.resources ?? {}).reduce((n, r) => n + r.missing, 0);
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
        commands: seen.filter((e) => e.name === "tool.started" && e.data.tool !== "keel").length - submitted,
        rejected: seen.filter((e) => e.name === "reply.rejected").map((e) => String(e.data.reason)),
        extra: [...extra, ...(result?.skipped ?? [])],
        tokens: result && !missing ? result.usage.input_tokens + result.usage.output_tokens : null,
        spent: spending.spent - before,
        ms,
      };
      const dir = join(out, "runs", String(trial.n));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "exchanges.jsonl"), exchanges.map((e) => JSON.stringify(e) + "\n").join(""));
      writeFileSync(join(dir, "keel.txt"), log + (result ? result.output + "\n" : ""));
      writeFileSync(join(dir, "check.txt"), (graded?.broken ?? graded?.detail ?? "not graded") + "\n");
      for (const [folder, files] of [["files", result?.files], ["trace", result?.trace]] as const)
        for (const [name, body] of Object.entries(files ?? {})) {
          const to = resolve(dir, folder, name);
          if (!to.startsWith(join(dir, folder) + "/")) throw Error("Unsafe path from the container");
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, Buffer.from(body, "base64"));
        }
      rows.push(row);
      appendFileSync(valid ? ledger : join(out, "lost.jsonl"), JSON.stringify(row) + "\n");
      lost = valid ? 0 : lost + 1;
    });
  } finally {
    keel.remove();
  }
  rows.sort((a, b) => a.n - b.n);
  const md = report(plan, rows);
  writeFileSync(join(out, "report.md"), md);
  writeFileSync(join(out, "verdicts.json"), JSON.stringify(verdicts(rows, plan), null, 2) + "\n");
  return { plan, rows, md, stopped: lost >= 3 ? "three runs in a row were lost" : undefined };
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
    },
  });
  const workers = values.workers === undefined ? undefined : Number(values.workers);
  if (workers !== undefined && !(Number.isInteger(workers) && workers > 0 && workers <= 16)) throw Error("Invalid workers");
  if (values["check-tasks"]) {
    await buildImage();
    const tasks = (positionals.length ? positionals : taskNames()).map((id) => loadTask(id));
    const problems = await checkTasks(tasks, workers ?? 4);
    console.log(problems.length ? problems.join("\n") : `${tasks.length} tasks: starting files fail, solutions pass, wrong answers fail`);
    if (problems.length) process.exitCode = 1;
    return;
  }
  const [file, out, ...extra] = positionals;
  if (!file || extra.length || (!out && !values.plan)) throw Error("Use EVAL.json NEW_OUTPUT_FOLDER, or EVAL.json --plan");
  if (values.plan) {
    const { tasks, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    const plan = makePlan(rest, selectTasks(tasks, !!values.held).map((t) => t.id), values.model);
    console.log(`${plan.setups.length} setups, ${plan.schedule.length} runs`);
    for (const s of plan.setups) console.log(s.name, JSON.stringify(s.profile));
    if (plan.impossible.length) console.log("Keel refused these pairs:\n" + plan.impossible.join("\n"));
    return;
  }
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const done = await run({ ...values, file, out, models: values.model, workers, signal: controller.signal });
  console.log(done.md);
  const incomplete = done.rows.length < done.plan.schedule.length;
  if (done.stopped) console.error("Stopped: " + done.stopped + ". Fix the cause, then pass --resume");
  const solving = done.rows.filter((r) => r.model === "scripted/solve");
  if (incomplete || done.rows.some((r) => !r.valid) || solving.some((r) => !r.passed)) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
