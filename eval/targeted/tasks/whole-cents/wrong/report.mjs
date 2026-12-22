export function summary(orders) {
  const cents = orders.reduce((sum, order) => sum + order.totalCents, 0);
  return `${orders.length} orders, $${(cents / 100).toFixed(2)}`;
}
