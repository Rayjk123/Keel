import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { usageOf } = await load("anthropic.ts");
assert.equal(usageOf(undefined), undefined);
for (const n of [null, "5", -1, 1.5, NaN]) {
  assert.equal(usageOf({ input_tokens: n, output_tokens: 1 }), undefined, String(n));
  assert.equal(usageOf({ input_tokens: 4, output_tokens: n }).completion_tokens, undefined, String(n));
  assert.equal(usageOf({ input_tokens: 4, output_tokens: 1, cache_read_input_tokens: n }).prompt_tokens, 4, String(n));
}
const zero = usageOf({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 90 });
assert.equal(zero.prompt_tokens, 90);
assert.equal(zero.completion_tokens, 0);
console.log("checks passed " + process.argv[2]);
