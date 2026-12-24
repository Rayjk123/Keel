import assert from "node:assert/strict";
import { formatTable } from "/work/format.mjs";

const rows = [
  { item: "apple",  qty: 120, price: 0.5 },
  { item: "banana", qty: 45,  price: 0.25 },
  { item: "cherry", qty: 8,   price: 3.99 },
];

const out = formatTable(rows, ["item", "qty", "price"]);
const lines = out.split("\n");
assert.equal(lines.length, 5);
assert.ok(lines[0].startsWith("item"));
assert.ok(/^[-\s]+$/.test(lines[1]));

const dataLines = lines.slice(2);
assert.ok(dataLines.some(l => l.includes("apple")));
assert.ok(dataLines.some(l => l.includes("banana")));
assert.ok(dataLines.some(l => l.includes("cherry")));

// right-aligned: all data rows end at the same column
const ends = dataLines.map(l => l.trimEnd().length);
assert.equal(ends[0], ends[1]);
assert.equal(ends[1], ends[2]);

// single column
const single = formatTable([{ x: 1 }, { x: 20 }], ["x"]);
assert.equal(single.split("\n").length, 4);

console.log("checks passed " + process.argv[2]);
