// Build an offline snapshot. Only trace directories are read, never symlinks.
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function load(root) {
  const runs = [];
  async function walk(path) {
    const files = await readdir(path, { withFileTypes: true });
    const has = (name) => files.some((f) => f.isFile() && f.name === name);
    if (!has("events.jsonl")) {
      for (const f of files)
        if (f.isDirectory() && ![".git", "node_modules"].includes(f.name))
          await walk(join(path, f.name));
      return;
    }
    async function json(name) {
      if (has(name))
        try {
          return JSON.parse(await readFile(join(path, name), "utf8"));
        } catch {}
    }
    const events = [];
    let corrupt = false;
    for (const line of (await readFile(join(path, "events.jsonl"), "utf8")).split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (
          e.version !== 1 ||
          typeof e.name !== "string" ||
          !e.data ||
          e.sequence !== events.length + 1
        )
          corrupt = true;
        if (e.version === 1 && typeof e.name === "string" && e.data) events.push(e);
      } catch {
        corrupt = true;
      }
    }
    const meta =
      (await json("manifest.json")) ?? events.find((e) => e.name === "run.started")?.data;
    if (!meta?.run_id) return;
    const summary = await json("summary.json");
    const verification = await json("verification.json");
    const end = events.find((e) => e.name === "run.ended");
    const complete =
      !corrupt &&
      !!end &&
      summary?.recording?.complete &&
      summary.recording.written === events.length;
    runs.push({
      meta,
      events,
      complete: !!complete,
      classification: summary?.classification ?? end?.data.classification,
      termination: summary?.termination ?? end?.data.termination ?? "incomplete",
      usage: summary?.usage ?? end?.data.usage ?? {},
      ms: end?.duration_ms ?? events.at(-1)?.elapsed_ms ?? 0,
      verification:
        verification?.run_id === meta.run_id && ["passed", "failed"].includes(verification.result)
          ? verification.result
          : "unverified",
    });
  }
  await walk(root);
  return runs.sort((a, b) => String(b.meta.started).localeCompare(String(a.meta.started)));
}

function aggregate(runs) {
  const valid = runs.filter((r) => r.complete);
  const sum = (key) => valid.reduce((n, r) => n + (r.usage[key] ?? 0), 0);
  return {
    runs: runs.length,
    incomplete: runs.length - valid.length,
    finished: valid.filter((r) => r.termination === "model_finished").length,
    verified: valid.filter((r) => r.verification !== "unverified").length,
    passed: valid.filter((r) => r.verification === "passed").length,
    mean_ms: valid.length ? Math.round(valid.reduce((n, r) => n + r.ms, 0) / valid.length) : null,
    input: sum("input_tokens"),
    output: sum("output_tokens"),
    trims: sum("trims"),
    compactions: sum("compactions"),
  };
}

async function main(args) {
  const mode = ["inspect", "analyze", "compare"].includes(args[0]) ? args.shift() : "viewer";
  if (mode === "compare" && args.length !== 2) throw Error("Pass two trace directories");
  if (!args.length) args.push("traces");
  if (mode === "viewer" && args[0] === "traces") await mkdir("traces", { recursive: true });
  const runs = await load(args[0]);
  if (mode === "compare") return console.table([aggregate(runs), aggregate(await load(args[1]))]);
  if (mode === "analyze") return console.table([aggregate(runs)]);
  if (mode === "inspect") {
    const run = runs.find((r) => !args[1] || r.meta.run_id.startsWith(args[1]));
    if (!run) throw Error("No matching run");
    console.log(run.meta, run.termination, run.verification, run.complete ? "complete" : "partial");
    for (const e of run.events) console.log(e.elapsed_ms, e.step, e.name, JSON.stringify(e.data));
    return;
  }
  const asset = (name) => readFile(new URL("../viewer/" + name, import.meta.url), "utf8");
  const [css, compare, js] = await Promise.all([
    asset("style.css"),
    asset("compare.js"),
    asset("app.js"),
  ]);
  const html = (await asset("index.html"))
    .replace("/*STYLE*/", () => css)
    .replace("/*APP*/", () => compare + "\n" + js)
    .replace("/*RUNS*/", () => JSON.stringify(runs).replaceAll("<", "\\u003c"));
  await mkdir("traces", { recursive: true });
  const out = resolve("traces/index.html");
  await writeFile(out, html, { mode: 0o600 });
  console.log(runs.length, "runs ·", out);
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
