import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { Spending } = await load("eval/targeted/models.ts");
const price = { input: 1, output: 1 };
const after = (usage) => {
  const s = new Spending(1);
  const settle = s.reserve(price, 1000, 1000);
  const held = s.spent;
  const cost = settle(usage);
  assert.ok(Math.abs(cost - s.spent) < 1e-12);
  return s.spent === held;
};
for (const n of [null, undefined, "5", NaN, -5, 1.5, Infinity]) {
  assert.ok(after({ prompt_tokens: n, completion_tokens: 5 }), "prompt " + n);
  assert.ok(after({ prompt_tokens: 5, completion_tokens: n }), "completion " + n);
}
assert.ok(after(undefined));
assert.equal(after({ prompt_tokens: 0, completion_tokens: 5, good: true }), false);
console.log("checks passed " + process.argv[2]);
