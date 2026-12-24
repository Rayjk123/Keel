import assert from "node:assert/strict";
import { sort } from "/work/sort.mjs";

const data = [
  { name: "Alice", age: 30, score: 88 },
  { name: "bob",   age: 25, score: 92 },
  { name: "Carol", age: 30, score: 88 },
  { name: "dave",  age: 25, score: 75 },
  { name: "Eve",   age: 35, score: 92 },
  { name: "frank", age: 25, score: 92 },
];

const byAge = sort(data, [{ field: "age", dir: "asc" }]);
assert.equal(byAge[0].age, 25);
assert.equal(byAge[5].age, 35);

const byAgeDesc = sort(data, [{ field: "age", dir: "desc" }]);
assert.equal(byAgeDesc[0].age, 35);

const byAgeName = sort(data, [
  { field: "age", dir: "asc" },
  { field: "name", dir: "asc" },
]);
const age25 = byAgeName.filter(p => p.age === 25);
assert.equal(age25[0].name, "bob");
assert.equal(age25[1].name, "dave");
assert.equal(age25[2].name, "frank");

const byScore = sort(data, [
  { field: "score", dir: "desc" },
  { field: "name", dir: "asc" },
]);
assert.equal(byScore[0].name, "bob");
assert.equal(byScore[3].score, 88);

const orig = [...data];
sort(data, [{ field: "age", dir: "asc" }]);
assert.deepEqual(data, orig);

console.log("checks passed " + process.argv[2]);
