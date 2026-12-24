import assert from "node:assert/strict";
import { sort } from "/work/sort.mjs";

const data = [
  { name: "Alice", age: 30, score: 88 },
  { name: "bob", age: 25, score: 92 },
  { name: "Carol", age: 30, score: 88 },
  { name: "dave", age: 25, score: 75 },
  { name: "Eve", age: 35, score: 92 },
  { name: "frank", age: 25, score: 92 },
];

// single key ascending
const byAge = sort(data, [{ field: "age", dir: "asc" }]);
assert.equal(byAge[0].age, 25);
assert.equal(byAge[5].age, 35);

// single key descending
const byAgeDesc = sort(data, [{ field: "age", dir: "desc" }]);
assert.equal(byAgeDesc[0].age, 35);
assert.equal(byAgeDesc[5].age, 25);

// tiebreak: age asc, then name asc (case-insensitive)
const byAgeName = sort(data, [
  { field: "age", dir: "asc" },
  { field: "name", dir: "asc" },
]);
const age25 = byAgeName.filter(p => p.age === 25);
assert.equal(age25[0].name, "bob", "bob < dave < frank case-insensitively");
assert.equal(age25[1].name, "dave");
assert.equal(age25[2].name, "frank");

// tiebreak reversed: name desc within same age
const byAgeNameDesc = sort(data, [
  { field: "age", dir: "asc" },
  { field: "name", dir: "desc" },
]);
const age25d = byAgeNameDesc.filter(p => p.age === 25);
assert.equal(age25d[0].name, "frank", "frank > dave > bob descending");
assert.equal(age25d[2].name, "bob");

// score descending, then name ascending
const byScore = sort(data, [
  { field: "score", dir: "desc" },
  { field: "name", dir: "asc" },
]);
assert.equal(byScore[0].score, 92);
assert.equal(byScore[0].name, "bob", "92: bob < Eve < frank");
assert.equal(byScore[1].name, "Eve");
assert.equal(byScore[2].name, "frank");
assert.equal(byScore[3].score, 88);

// does not mutate original
const orig = [...data];
sort(data, [{ field: "age", dir: "asc" }]);
assert.deepEqual(data, orig, "original must not change");

// single element
const one = sort([{ x: 1 }], [{ field: "x", dir: "asc" }]);
assert.equal(one.length, 1);

// empty list
const empty = sort([], [{ field: "x", dir: "asc" }]);
assert.equal(empty.length, 0);

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
