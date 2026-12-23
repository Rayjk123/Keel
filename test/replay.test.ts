import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { ALL } from "../features/index.ts";
import { readFixture } from "../trajectory.ts";
import { load } from "../scripts/traces.mjs";

for (const [name, answer] of [
  ["control", "COPPER-8472"],
  ["retry", "Recovered."],
]) {
  test(
    name + " replays identical outputs, usage and event order without network access",
    async (t) => {
      const env = { ...process.env };
      const tmp = mkdtempSync(join(tmpdir(), "keel-replay-"));
      t.after(() => {
        process.env = env;
        rmSync(tmp, { recursive: true, force: true });
      });
      delete process.env.USAGE_FILE;
      Object.assign(process.env, { TRACE: "metrics", BASE_URL: "http://localhost:11434/v1" });
      const network = t.mock.method(globalThis, "fetch", async () => {
        throw Error("unexpected network");
      });
      const replay = "fixtures/" + name + ".json";
      const data = readFixture(replay);
      async function once(n: number) {
        const dir = join(tmp, String(n));
        process.env.TRACE_DIR = dir;
        const result = await execute(nativeAdapter(data.model), data.task, 12, ALL, { replay });
        assert.equal(result.output, answer);
        assert.equal(result.termination, "model_finished");
        const [trace] = await load(dir);
        assert.ok(trace.complete);
        return {
          result,
          events: trace.events.map((e: { name: string; step: number }) => [e.name, e.step]),
        };
      }
      assert.deepEqual(await once(1), await once(2));
      assert.equal(network.mock.callCount(), 0);
    },
  );
}
for (const mutation of ["truncate", "extra", "reorder", "changed args"]) {
  test("replay refuses " + mutation, async (t) => {
    const env = { ...process.env };
    const tmp = mkdtempSync(join(tmpdir(), "keel-mismatch-"));
    t.after(() => {
      process.env = env;
      rmSync(tmp, { recursive: true, force: true });
    });
    delete process.env.USAGE_FILE;
    process.env.TRACE = "off";
    const tape = JSON.parse(readFileSync("fixtures/control.json", "utf8"));
    const entries = tape.entries;
    if (mutation === "truncate") entries.pop();
    if (mutation === "extra") entries.push(entries.at(-1));
    if (mutation === "reorder") entries.reverse();
    if (mutation === "changed args") entries[3].args.path = "other.txt";
    const replay = join(tmp, "mutated.json");
    writeFileSync(replay, JSON.stringify(tape));
    const result = await execute(nativeAdapter(tape.model), tape.task, 12, ALL, { replay });
    assert.equal(result.termination, "replay_mismatch");
    assert.deepEqual(readdirSync(tmp), ["mutated.json"]);
  });
}
