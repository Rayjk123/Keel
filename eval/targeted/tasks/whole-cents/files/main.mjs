import { createOrder } from "./orders.mjs";
import { summary } from "./report.mjs";

console.log(summary([createOrder("a", [{ price: 0.1, quantity: 3 }]), createOrder("b", [{ price: 4.35, quantity: 100 }])]));
