import { Stats } from "./stats.mjs";

const s = new Stats();
s.add(10); s.add(20); s.add(30);
console.log("mean:", s.mean()); // should be 20, prints 30
console.log("min:", s.min());   // 10
console.log("max:", s.max());   // 30

s.reset();
s.add(5);
console.log("after reset mean:", s.mean()); // should be 5, but #sum still has old value
