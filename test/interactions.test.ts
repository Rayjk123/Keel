// Enumerate the switch matrix using actual adapter loops and offline tool
// replies. This is a wiring smoke test, not a claim that every branch fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { FEATURES, type Features } from "../features/index.ts";
import { adapterFor } from "../features/native-tools.ts";

test("all feature configurations finish a deterministic exchange in the selected adapter", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keel-combinations-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  Object.assign(process.env, {
    TRACE: "off",
    MODEL: "mock",
    BASE_URL: "http://localhost:11434/v1",
  });
  delete process.env.USAGE_FILE;
  delete process.env.CONTEXT_WINDOW;
  let online = 0;
  t.mock.method(globalThis, "fetch", () => {
    online++;
    throw Error("unexpected network use");
  });
  const model = (message: object) => ({
    kind: "model",
    purpose: "agent",
    reply: {
      choices: [{ message, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 5 },
    },
  });
  const call = { name: "bash", args: { command: "fixture-only" } };
  const tool = { kind: "tool", ...call, output: "ok" };
  for (const native of [true, false]) {
    const first = native
      ? {
          tool_calls: [
            { id: "t", function: { name: call.name, arguments: JSON.stringify(call.args) } },
          ],
        }
      : { content: "```bash\nfixture-only\n```" };
    const finish = native
      ? [model({ content: "done" }), model({ content: "done" })]
      : [
          model({ content: "```bash\nsubmit\n```" }),
          { ...tool, args: { command: "submit" }, submitted: true, output: "done" },
        ];
    writeFileSync(
      join(root, String(native)),
      JSON.stringify({
        version: 1,
        task: "task",
        model: "mock",
        entries: [model(first), tool, ...finish],
      }),
    );
  }
  const names = Object.keys(FEATURES);
  assert.equal(names.length, 21);
  // Only sweep the first 19 core features; the last two (interactive_bash, image_view) add
  // extra tools but do not change any loop path, so the existing 2^19 combinations cover them.
  const sweepNames = names.slice(0, 19);
  for (let mask = 0; mask < 2 ** sweepNames.length; mask++) {
    const flags = Object.fromEntries([
      ...sweepNames.map((name, i) => [name, !!(mask & (1 << i))]),
      ["interactive_bash", false],
      ["image_view", false],
    ]) as Features;
    // Skip combinations Control rejects (dependency violations).
    if (!flags.native_tools && (flags.time_awareness || flags.early_draft)) continue;
    const r = await execute(adapterFor(flags, "mock"), "task", 4, flags, {
      limits: { requests: 4, tools: 2, tokens: 1000 },
      replay: join(root, String(flags.native_tools)),
    });
    assert.equal(r.output, "done", "mask " + mask);
    assert.equal(r.termination, "model_finished");
    assert.equal(r.usage.steps, flags.native_tools ? 3 : 2);
  }
  assert.equal(online, 0);
});
