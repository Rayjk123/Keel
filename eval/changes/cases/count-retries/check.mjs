import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { execute } = await load("agent.ts");
const { nativeAdapter } = await load("features/native-tools.ts");
const { parseFeatures } = await load("features/index.ts");
process.env.RETRY_DELAY_MS = "1";
let asked = 0;
globalThis.fetch = async () =>
  ++asked === 1
    ? Response.json({ error: { message: "error parsing tool call: raw='{', err=unexpected end of JSON input" } }, { status: 500 })
    : Response.json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
const seen = [];
const r = await execute(nativeAdapter("fake"), "task", 5, parseFeatures("none,+native_tools"), { completionPolicy: "none", hooks: [(e) => void seen.push(e)] });
assert.equal(r.termination, "model_finished");
assert.deepEqual(seen.filter((e) => e.reason === "asked_again").map((e) => [e.phase, e.feature]), [["decision", "rejected_call"]]);
console.log("checks passed " + process.argv[2]);
