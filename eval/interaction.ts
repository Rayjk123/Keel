// Difference of differences. Cells are ordered 00, 01, 10, 11.
export function interaction(cells: readonly (readonly number[])[]) {
  const mean = (group: readonly number[]) => {
    const sum = group.reduce((a, b) => a + b, 0);
    return sum / group.length;
  };
  if (cells.length !== 4) return null;
  for (const cell of cells) {
    if (cell.length === 0 || cell.some((x) => !Number.isFinite(x))) return null;
  }
  const [a, b, c, d] = cells;
  return mean(d) - mean(c) - mean(b) + mean(a);
}
