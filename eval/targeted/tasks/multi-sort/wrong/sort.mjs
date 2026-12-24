export function sort(records, keys) {
  return [...records].sort((a, b) => {
    for (const { field, dir } of keys) {
      const cmp = a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0;
      if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}
