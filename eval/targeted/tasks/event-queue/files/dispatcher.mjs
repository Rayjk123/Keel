import { PriorityQueue } from "./queue.mjs";

export function dispatch(events) {
  const q = new PriorityQueue();
  for (const e of events) q.push(e.name, e.priority);
  const out = [];
  while (q.size()) out.push(q.pop());
  return out;
}
