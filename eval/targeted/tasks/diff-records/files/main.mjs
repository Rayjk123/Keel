import { v1, v2 } from "./records.mjs";
import { diff } from "./diff.mjs";

const result = diff(v1, v2);
console.log("added:", result.added.map(r => r.name).join(", "));   // Dave
console.log("removed:", result.removed.map(r => r.name).join(", ")); // Bob
console.log("changed:", result.changed.map(c => `${c.id}.${c.field}: ${c.before}→${c.after}`).join(", "));
// 1.role: admin→owner
