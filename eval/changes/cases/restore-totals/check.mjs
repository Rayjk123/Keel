import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { Lifecycle } = await load("features/lifecycle.ts");
const { newUsage } = await load("model.ts");
const l = new Lifecycle(newUsage());
l.emit("after_model", "agent", "done", { requests: 2, ms: 0.5 });
const record = { ...l.totals.agent };
for (const bad of [{ requests: 1.5 }, { bytes: Number.MAX_SAFE_INTEGER + 1 }, { tools: -1 }, { ms: Infinity }, { missing: NaN }]) {
  assert.throws(() => l.restore({ agent: { ...record, requests: 7 }, planning: { ...record, ...bad } }));
  assert.deepEqual(l.totals.agent, record);
}
l.restore({ planning: record });
record.ms = 900;
assert.equal(l.totals.planning.ms, 0.5);
assert.equal(l.totals.agent.requests, 2);
console.log("checks passed " + process.argv[2]);
