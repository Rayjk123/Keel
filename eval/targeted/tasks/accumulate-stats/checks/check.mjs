import assert from "node:assert/strict";
import { Stats } from "/work/stats.mjs";

const s = new Stats();
s.add(10); s.add(20); s.add(30);
assert.equal(s.count(), 3);
assert.equal(s.mean(), 20);
assert.equal(s.min(), 10);
assert.equal(s.max(), 30);

s.reset();
assert.equal(s.count(), 0, "count resets to 0");
s.add(5);
assert.equal(s.count(), 1);
assert.equal(s.mean(), 5, "mean after reset uses only new values");
assert.equal(s.min(), 5, "min after reset");
assert.equal(s.max(), 5, "max after reset");

// Two independent instances
const a = new Stats();
const b = new Stats();
a.add(1); a.add(3);
b.add(10); b.add(20);
assert.equal(a.mean(), 2, "instances are independent");
assert.equal(b.mean(), 15);

// single value
const c = new Stats();
c.add(42);
assert.equal(c.mean(), 42);
assert.equal(c.min(), 42);
assert.equal(c.max(), 42);

// negative values
const d = new Stats();
d.add(-5); d.add(-1); d.add(-3);
assert.equal(d.mean(), -3);
assert.equal(d.min(), -5);
assert.equal(d.max(), -1);

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
