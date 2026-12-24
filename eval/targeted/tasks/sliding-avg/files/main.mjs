import { SlidingAvg } from "./window.mjs";

const w = new SlidingAvg(3);
w.add(10); w.add(20); w.add(30);
console.log(w.avg()); // 20 ✓
w.add(40);
console.log(w.avg()); // should be 30 (20+30+40)/3, prints 25 (accumulates all 4)
w.add(50);
console.log(w.avg()); // should be 40, prints 30
