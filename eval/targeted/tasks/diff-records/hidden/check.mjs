import assert from "node:assert/strict";
import { diff } from "/work/diff.mjs";

const b1 = [
  { id: 1, name: "Alice", role: "admin" },
  { id: 2, name: "Bob",   role: "user" },
  { id: 3, name: "Carol", role: "user" },
];
const a1 = [
  { id: 1, name: "Alice", role: "owner" },
  { id: 3, name: "Carol", role: "user" },
  { id: 4, name: "Dave",  role: "user" },
];

const r = diff(b1, a1);
assert.equal(r.added.length, 1);
assert.equal(r.added[0].id, 4);
assert.equal(r.removed.length, 1);
assert.equal(r.removed[0].id, 2);
assert.equal(r.changed.length, 1);
assert.equal(r.changed[0].id, 1);
assert.equal(r.changed[0].field, "role");
assert.equal(r.changed[0].before, "admin");
assert.equal(r.changed[0].after, "owner");

const b2 = [{ id: 10, a: 1, b: 2, c: 3 }];
const a2 = [{ id: 10, a: 9, b: 2, c: 7 }];
const r2 = diff(b2, a2);
assert.equal(r2.changed.length, 2);
assert.equal(r2.changed[0].field, "a");
assert.equal(r2.changed[1].field, "c");

assert.deepEqual(diff([], []), { added: [], removed: [], changed: [] });

console.log("checks passed " + process.argv[2]);
