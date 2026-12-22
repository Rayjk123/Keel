import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { faultOf } = await load("eval/targeted/models.ts");
for (const status of [429, 502, 503, 504]) {
  assert.equal(faultOf(status, "maximum context length service unavailable"), "provider", String(status));
  assert.equal(faultOf(status, "error parsing tool call"), "provider", String(status));
  assert.equal(faultOf(status, "busy"), "provider");
}
assert.equal(faultOf(400, "prompt is too long"), "model");
assert.equal(faultOf(500, "error parsing tool call"), "model");
assert.equal(faultOf(500, "oops"), "provider");
assert.equal(faultOf(200, "maximum context length"), "provider");
console.log("checks passed " + process.argv[2]);
