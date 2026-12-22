export function summary(orders) {
  const total = orders.reduce((sum, order) => sum + order.total, 0);
  return `${orders.length} orders, $${total.toFixed(2)}`;
}
