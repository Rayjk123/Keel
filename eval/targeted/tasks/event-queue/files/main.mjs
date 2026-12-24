import { PriorityQueue } from "./queue.mjs";

const q = new PriorityQueue();
q.push("low",  1);
q.push("high", 3);
q.push("mid",  2);
q.push("high2", 3);
// Should print: high, high2, mid, low
// (high and high2 same priority → push order: high first)
while (q.size()) console.log(q.pop());
