import { inventory } from "./data.mjs";
import { formatTable } from "./format.mjs";
console.log(formatTable(inventory, ["item", "qty", "price"]));
// item     qty  price
// ------  ----  -----
// apple    120   0.5
// banana    45  0.25
// cherry     8  3.99
