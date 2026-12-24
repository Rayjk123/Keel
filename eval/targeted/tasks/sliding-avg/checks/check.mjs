import assert from "node:assert/strict";
import { SlidingAvg } from "/work/window.mjs";

// window of 3
const w = new SlidingAvg(3);
assert.equal(w.avg(), 0, "empty window returns 0");

w.add(10);
assert.equal(w.avg(), 10);
w.add(20);
assert.equal(w.avg(), 15);
w.add(30);
assert.equal(w.avg(), 20, "full window: (10+20+30)/3");

// now eviction should kick in
w.add(40);
assert.equal(w.avg(), 30, "after eviction: (20+30+40)/3");
w.add(50);
assert.equal(w.avg(), 40, "(30+40+50)/3");
w.add(50);
assert.equal(w.avg(), (40 + 50 + 50) / 3);

// window of 1
const w1 = new SlidingAvg(1);
w1.add(99);
assert.equal(w1.avg(), 99);
w1.add(1);
assert.equal(w1.avg(), 1, "window of 1 always returns last value");

// window of 2
const w2 = new SlidingAvg(2);
w2.add(0); w2.add(10);
assert.equal(w2.avg(), 5);
w2.add(20);
assert.equal(w2.avg(), 15);

// two independent instances
const a = new SlidingAvg(2);
const b = new SlidingAvg(2);
a.add(10); b.add(100);
assert.equal(a.avg(), 10);
assert.equal(b.avg(), 100, "instances are independent");

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
