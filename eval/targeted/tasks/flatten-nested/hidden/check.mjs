import assert from "node:assert/strict";
import { flatten } from "/work/flatten.mjs";

const r = flatten({ a: { b: { c: 1 }, d: 2 }, e: 3 });
assert.equal(r["a.b.c"], 1);
assert.equal(r["a.d"], 2);
assert.equal(r["e"], 3);
assert.equal(Object.keys(r).length, 3);

const r2 = flatten({ tags: ["x", "y"], meta: { count: 2 } });
assert.deepEqual(r2["tags"], ["x", "y"]);
assert.equal(r2["meta.count"], 2);

const r3 = flatten({ a: { b: 1 } }, "/");
assert.equal(r3["a/b"], 1);

const r4 = flatten({ x: null, y: { z: null } });
assert.equal(r4["x"], null);
assert.equal(r4["y.z"], null);

assert.deepEqual(flatten({}), {});

const orig = { a: { b: 1 } };
flatten(orig);
assert.deepEqual(orig, { a: { b: 1 } });

console.log("checks passed " + process.argv[2]);
