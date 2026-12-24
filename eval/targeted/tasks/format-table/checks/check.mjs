import assert from "node:assert/strict";
import { formatTable } from "/work/format.mjs";

const rows = [
  { item: "apple",  qty: 120, price: 0.5 },
  { item: "banana", qty: 45,  price: 0.25 },
  { item: "cherry", qty: 8,   price: 3.99 },
];

const out = formatTable(rows, ["item", "qty", "price"]);
const lines = out.split("\n");

assert.equal(lines.length, 5, "header + dash + 3 rows = 5 lines");

// header: item is widest in its column (6 chars = "banana"), qty width = 3, price width = 5
const hdr = lines[0];
assert.ok(hdr.startsWith("item"), "header starts with item");
assert.ok(hdr.includes("qty"), "header includes qty");
assert.ok(hdr.includes("price"), "header includes price");

// separator is all dashes and spaces
const sep = lines[1];
assert.ok(/^[-\s]+$/.test(sep), "separator is dashes and spaces");
assert.ok(sep.includes("---"), "separator has at least 3 dashes");

// rows have correct content
const dataLines = lines.slice(2);
assert.ok(dataLines.some(l => l.includes("apple")), "apple row exists");
assert.ok(dataLines.some(l => l.includes("banana")), "banana row exists");
assert.ok(dataLines.some(l => l.includes("cherry")), "cherry row exists");

// numbers right-aligned: price column — "0.5" should end at same position as "3.99"
const appleL = dataLines.find(l => l.includes("apple"));
const cherryL = dataLines.find(l => l.includes("cherry"));
const bananaL = dataLines.find(l => l.includes("banana"));
// right-align means the last price digit aligns
const priceEnd = l => l.trimEnd().length;
// all three rows should have the same trimmed length (prices right-aligned to same column)
assert.equal(priceEnd(appleL), priceEnd(bananaL), "apple and banana rows same width");
assert.equal(priceEnd(bananaL), priceEnd(cherryL), "banana and cherry rows same width");

// single-column table
const single = formatTable([{ x: 1 }, { x: 20 }], ["x"]);
const sl = single.split("\n");
assert.equal(sl.length, 4);
assert.ok(sl[1].includes("--"), "dash separator for single col");
// numbers right-aligned: "20" is wider than "x" (2 vs 1)
assert.equal(sl[2].trimEnd().length, sl[3].trimEnd().length, "single col rows same width");

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
