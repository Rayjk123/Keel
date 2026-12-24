export function formatTable(rows, cols) {
  const sep = "  ";
  const header = cols.join(sep);
  const dash = cols.map(c => "-".repeat(c.length)).join(sep);
  const lines = rows.map(r => cols.map(c => String(r[c])).join(sep));
  return [header, dash, ...lines].join("\n");
}
