import assert from "node:assert/strict";
import { Stats } from "/work/stats.mjs";

const s = new Stats();
s.add(10); s.add(20); s.add(30);
assert.equal(s.count(), 3);
assert.equal(s.mean(), 20);
assert.equal(s.min(), 10);
assert.equal(s.max(), 30);

s.reset();
assert.equal(s.count(), 0);
s.add(5);
assert.equal(s.mean(), 5);
assert.equal(s.min(), 5);
assert.equal(s.max(), 5);

const a = new Stats(); const b = new Stats();
a.add(1); a.add(3); b.add(10); b.add(20);
assert.equal(a.mean(), 2);
assert.equal(b.mean(), 15);

console.log("checks passed " + process.argv[2]);
