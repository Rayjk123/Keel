import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { newUsage } = await load("model.ts");
const { parseFeatures } = await load("features/index.ts");
const { parseGraph } = await load("features/verification-graph.ts");
const { Session } = await load("reliability.ts");
const project = "/tmp/checked";
mkdirSync(join(project, "deep"), { recursive: true });
writeFileSync(join(project, "a.txt"), "a");
process.chdir(project);
const start = async (script) => {
  const verificationGraph = parseGraph({
    version: 1,
    entry: "tests",
    nodes: {
      tests: { type: "command", argv: [process.execPath, "-e", script], on: { pass: "done", fail: "repair", error: "repair" } },
      repair: { type: "repair", on: { changed: "tests" } },
      done: { type: "success" },
    },
  });
  const run = new Session(newUsage(), parseFeatures("none,+native_tools,+verification_graph"), { verificationGraph }, "task", "m");
  await run.coding.start();
  return run;
};
const submit = async (run) => {
  const messages = [];
  const ok = await run.coding.finish(messages, "done");
  return { ok, said: messages.map((m) => m.parts.map((p) => p.text).join("")).join("") };
};

const { ok, said } = await submit(await start(`console.log("x".repeat(30000) + "THE END"); process.exit(1)`));
assert.equal(ok, false);
assert.match(said, /THE END/);
assert.ok(said.length < 2800, "the model was sent " + said.length + " characters");
const killed = await submit(await start(`process.stdout.write("x".repeat(30000) + "THE END", () => process.kill(process.pid, "SIGKILL"))`));
assert.match(killed.said, /stopped by SIGKILL[\s\S]*THE END/);
console.log("checks passed " + process.argv[2]);
