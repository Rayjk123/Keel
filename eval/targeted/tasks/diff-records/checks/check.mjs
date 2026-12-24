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

// added
assert.equal(r.added.length, 1);
assert.equal(r.added[0].id, 4);
assert.equal(r.added[0].name, "Dave");

// removed
assert.equal(r.removed.length, 1);
assert.equal(r.removed[0].id, 2);

// changed
assert.equal(r.changed.length, 1);
assert.equal(r.changed[0].id, 1);
assert.equal(r.changed[0].field, "role");
assert.equal(r.changed[0].before, "admin");
assert.equal(r.changed[0].after, "owner");

// multiple field changes, alphabetical order
const b2 = [{ id: 10, a: 1, b: 2, c: 3 }];
const a2 = [{ id: 10, a: 9, b: 2, c: 7 }];
const r2 = diff(b2, a2);
assert.equal(r2.changed.length, 2);
assert.equal(r2.changed[0].field, "a");
assert.equal(r2.changed[1].field, "c");

// no changes
const r3 = diff(b1, b1);
assert.equal(r3.added.length, 0);
assert.equal(r3.removed.length, 0);
assert.equal(r3.changed.length, 0);

// empty inputs
assert.deepEqual(diff([], []), { added: [], removed: [], changed: [] });
assert.equal(diff([], b1).added.length, 3);
assert.equal(diff(b1, []).removed.length, 3);

// id ordering in added/removed
const b3 = [{ id: 5, x: 1 }, { id: 2, x: 1 }];
const a3 = [{ id: 7, x: 1 }, { id: 3, x: 1 }];
const r4 = diff(b3, a3);
assert.equal(r4.added[0].id, 3);
assert.equal(r4.added[1].id, 7);
assert.equal(r4.removed[0].id, 2);
assert.equal(r4.removed[1].id, 5);

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
