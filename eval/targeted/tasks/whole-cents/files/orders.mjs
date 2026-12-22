// Each line has a price in dollars and a quantity.
export function createOrder(id, lines) {
  let total = 0;
  for (const line of lines) total += line.price * line.quantity;
  return { id, count: lines.length, total };
}
