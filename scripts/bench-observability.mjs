// A zero-latency model isolates client overhead. No network or tool execution.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { load } from "./traces.mjs";

const root = await mkdtemp(join(tmpdir(), "keel-bench-"));
process.env.CONTEXT_WINDOW = "32768";
delete process.env.USAGE_FILE;
globalThis.fetch = async () =>
  Response.json({ choices: [{ message: { content: "Finished." }, finish_reason: "stop" }] });
async function bench(mode, n, rounds) {
  const directory = join(root, mode + String(n));
  Object.assign(process.env, { TRACE: mode, TRACE_DIR: directory });
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    await Promise.all(Array.from({ length: n }, () => agent(nativeAdapter("fixture"), "fixture")));
    samples.push(performance.now() - start);
  }
  const runs = mode === "off" ? [] : await load(directory);
  const missing = mode === "off" ? 0 : n * rounds - runs.filter((r) => r.complete).length;
  if (missing) process.exitCode = 1;
  return {
    mode,
    concurrency: n,
    rounds,
    median_batch_ms: +samples.sort((a, b) => a - b)[Math.floor(rounds / 2)].toFixed(2),
    missing,
  };
}
try {
  await bench("off", 5, 2);
  const rows = [];
  for (const n of [1, 10, 50, 100])
    for (const mode of ["off", "metrics", "full"])
      rows.push(await bench(mode, n, n === 1 ? 15 : 5));
  console.table(rows);
} finally {
  await rm(root, { recursive: true, force: true });
}
