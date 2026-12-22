import assert from "node:assert/strict";
const { createOrder } = await import("/work/orders.mjs");
const { summary } = await import("/work/report.mjs");
const order = createOrder("x", [{ price: 2.5, quantity: 2 }, { price: 0.7, quantity: 1 }]);
assert.deepEqual(order, { id: "x", count: 2, totalCents: 570 });
assert.equal(createOrder("y", [{ price: 1.13, quantity: 7 }]).totalCents, 791);
assert.equal(summary([order]), "1 orders, $5.70");
console.log(["checks passed", ...process.argv.slice(2)].join(" "));
