export function formatTable(rows, cols) {
  const widths = cols.map(c => {
    const vals = [c, ...rows.map(r => String(r[c]))];
    return Math.max(...vals.map(v => v.length));
  });
  const sep = "  ";
  const pad = (val, w) =>
    typeof val === "number" ? String(val).padStart(w) : String(val).padEnd(w);
  const line = cols.map((c, i) => c.padEnd(widths[i])).join(sep);
  const dash = widths.map(w => "-".repeat(w)).join(sep);
  const lines = rows.map(r => cols.map((c, i) => pad(r[c], widths[i])).join(sep));
  return [line, dash, ...lines].join("\n");
}
