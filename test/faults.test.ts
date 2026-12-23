import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { ALL } from "../features/index.ts";
import { load } from "../scripts/traces.mjs";

const cases: [string, object, string, number][] = [
  ["rate limited", { status: 429 }, "rate_limit", 4],
  ["provider unavailable", { status: 503 }, "model_error", 4],
  ["bad request", { status: 400 }, "model_error", 1],
  ["authentication failure", { status: 401 }, "model_error", 1],
  ["timeout", { fault: "timeout" }, "provider_timeout", 4],
  ["disconnect", { fault: "disconnect" }, "model_error", 4],
  ["truncated stream", { fault: "broken_stream" }, "model_error", 4],
  ["malformed JSON", { fault: "malformed" }, "model_error", 4],
  ["retry budget", { status: 503 }, "request_limit", 2],
];
for (const [label, fault, termination, attempts] of cases) {
  test("persistent fault stops at the right boundary — " + label, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "keel-faults-"));
    const env = { ...process.env };
    t.after(() => {
      process.env = env;
      rmSync(tmp, { recursive: true, force: true });
    });
    delete process.env.USAGE_FILE;
    const dir = join(tmp, "trace");
    Object.assign(process.env, { TRACE: "metrics", TRACE_DIR: dir });
    const replay = join(tmp, "fault.json");
    writeFileSync(
      replay,
      JSON.stringify({
        version: 1,
        task: "fault",
        model: "offline",
        entries: Array(5).fill({ kind: "fault", ...fault }),
      }),
    );
    const result = await execute(nativeAdapter("offline"), "fault", 8, ALL, {
      replay,
      limits: { requests: label === "retry budget" ? 2 : 8 },
    });
    assert.equal(result.termination, termination);
    const [trace] = await load(dir);
    assert.ok(trace.complete);
    const count = (name: string) =>
      trace.events.filter((e: { name: string }) => e.name === name).length;
    assert.equal(count("model.started"), attempts);
    assert.equal(count("retry.started"), attempts - 1);
    assert.equal(count("tool.started"), 0);
  });
}
