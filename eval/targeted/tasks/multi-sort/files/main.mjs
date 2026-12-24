import { people } from "./records.mjs";
import { sort } from "./sort.mjs";

const byAgeDesc = sort(people, [{ field: "age", dir: "desc" }]);
console.log(byAgeDesc.map(p => `${p.name} ${p.age}`).join(", "));
// Eve 35, Alice 30, Carol 30, bob 25, dave 25

const byAgeThenName = sort(people, [
  { field: "age", dir: "asc" },
  { field: "name", dir: "asc" },
]);
console.log(byAgeThenName.map(p => p.name).join(", "));
// bob 25, dave 25, Alice 30, Carol 30, Eve 35
