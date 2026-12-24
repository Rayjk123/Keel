import assert from "node:assert/strict";
import { PriorityQueue } from "/work/queue.mjs";

const q = new PriorityQueue();
q.push("low", 1); q.push("high", 3); q.push("mid", 2);
assert.equal(q.pop(), "high");
assert.equal(q.pop(), "mid");
assert.equal(q.pop(), "low");

const q2 = new PriorityQueue();
q2.push("first", 2); q2.push("second", 2); q2.push("third", 2);
assert.equal(q2.pop(), "first");
assert.equal(q2.pop(), "second");
assert.equal(q2.pop(), "third");

const q3 = new PriorityQueue();
q3.push("a", 1); q3.push("b", 3); q3.push("c", 3); q3.push("d", 2);
assert.equal(q3.pop(), "b");
assert.equal(q3.pop(), "c");
assert.equal(q3.pop(), "d");
assert.equal(q3.pop(), "a");

assert.equal(new PriorityQueue().pop(), undefined);

console.log("checks passed " + process.argv[2]);
