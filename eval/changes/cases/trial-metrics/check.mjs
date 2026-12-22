import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { validate } = await load("eval/pairs.ts");
const { design } = await load("eval/design.ts");
const plan = design({ models: ["scripted"], tasks: ["format"], repetitions: 1, seed: 3, base: {}, sweep: { completionPolicy: ["none", "summary"] } });
const rows = [0, 1].map((i) => ({
  model: "scripted", task: "format", round: 1, levels: [i], passed: false, draft: null, missing: 1, input: 1, output: 1, requests: 1,
  ms: 0.5, run: String(i), tools: 1, termination: "model_finished", classification: "grade", failed: ["answer"],
}));
validate(rows, plan);
const change = (patch) => () => validate([{ ...rows[0], ...patch }, rows[1]], plan);
for (const key of ["requests", "missing", "input", "output", "tools"]) for (const bad of [1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(change({ [key]: bad }), key);
for (const patch of [{ missing: 2 }, { missing: -1 }, { missing: undefined }, { classification: 2 }, { termination: null }, { run: "  " }, { termination: "  " }, { classification: "  " }, { failed: [" "] }])
  assert.throws(change(patch), JSON.stringify(patch));
console.log("checks passed " + process.argv[2]);
