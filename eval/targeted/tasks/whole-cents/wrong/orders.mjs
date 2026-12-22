// Each line has a price in dollars and a quantity.
export function createOrder(id, lines) {
  let totalCents = 0;
  for (const line of lines) totalCents += Math.floor(line.price * 100) * line.quantity;
  return { id, count: lines.length, totalCents };
}
