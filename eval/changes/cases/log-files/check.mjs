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

const run = await start(`
  let text = "";
  process.stdin.on("data", (b) => (text += b)).on("end", () => {
    console.log("changed " + JSON.stringify(JSON.parse(text).changed));
    process.exit(1);
  });`);
for (const f of ["top.log", "deep/inner.log", "b.txt", "catalog"]) writeFileSync(f, "new");
assert.match((await submit(run)).said, /changed \["b\.txt","catalog"\]/);
console.log("checks passed " + process.argv[2]);
