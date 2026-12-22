import assert from "node:assert/strict";
const { paginate } = await import("/work/paginate.mjs");
const list = ["a", "b", "c", "d", "e", "f", "g"];
assert.deepEqual(paginate(list, 3, 3), { items: ["g"], page: 3, pages: 3 }, "the seventh item");
assert.deepEqual(paginate(list, 5, 3), { items: ["g"], page: 3, pages: 3 }, "a page past the end");
assert.deepEqual(paginate(list, -1, 4), { items: ["a", "b", "c", "d"], page: 1, pages: 2 }, "a page below 1");
assert.deepEqual(paginate([], 1, 3), { items: [], page: 1, pages: 1 }, "an empty list");
console.log(["checks passed", ...process.argv.slice(2)].join(" "));
