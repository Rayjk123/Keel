import assert from "node:assert/strict";
import { SlidingAvg } from "/work/window.mjs";

const w = new SlidingAvg(3);
assert.equal(w.avg(), 0);
w.add(10); w.add(20); w.add(30);
assert.equal(w.avg(), 20);
w.add(40);
assert.equal(w.avg(), 30);
w.add(50);
assert.equal(w.avg(), 40);

const w1 = new SlidingAvg(1);
w1.add(99); assert.equal(w1.avg(), 99);
w1.add(1);  assert.equal(w1.avg(), 1);

const a = new SlidingAvg(2); const b = new SlidingAvg(2);
a.add(10); b.add(100);
assert.equal(a.avg(), 10);
assert.equal(b.avg(), 100);

console.log("checks passed " + process.argv[2]);
