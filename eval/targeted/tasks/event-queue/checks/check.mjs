import assert from "node:assert/strict";
import { PriorityQueue } from "/work/queue.mjs";

// basic priority order
const q = new PriorityQueue();
q.push("low",  1);
q.push("high", 3);
q.push("mid",  2);
assert.equal(q.pop(), "high");
assert.equal(q.pop(), "mid");
assert.equal(q.pop(), "low");
assert.equal(q.size(), 0);

// FIFO tiebreak
const q2 = new PriorityQueue();
q2.push("first",  2);
q2.push("second", 2);
q2.push("third",  2);
assert.equal(q2.pop(), "first",  "same priority → push order");
assert.equal(q2.pop(), "second");
assert.equal(q2.pop(), "third");

// mixed priorities with tiebreak
const q3 = new PriorityQueue();
q3.push("a", 1);
q3.push("b", 3);
q3.push("c", 3);
q3.push("d", 2);
assert.equal(q3.pop(), "b", "first pushed with priority 3");
assert.equal(q3.pop(), "c", "second pushed with priority 3");
assert.equal(q3.pop(), "d");
assert.equal(q3.pop(), "a");

// pop from empty
const q4 = new PriorityQueue();
assert.equal(q4.pop(), undefined);
assert.equal(q4.size(), 0);

// single item
const q5 = new PriorityQueue();
q5.push("only", 5);
assert.equal(q5.size(), 1);
assert.equal(q5.pop(), "only");
assert.equal(q5.size(), 0);

// interleaved pushes and pops
const q6 = new PriorityQueue();
q6.push("x", 2);
q6.push("y", 4);
assert.equal(q6.pop(), "y");
q6.push("z", 4); // same priority as y, but pushed after
q6.push("w", 1);
assert.equal(q6.pop(), "z", "z has highest remaining priority (4)");
assert.equal(q6.pop(), "x");
assert.equal(q6.pop(), "w");

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
