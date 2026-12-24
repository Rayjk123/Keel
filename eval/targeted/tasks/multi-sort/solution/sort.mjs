export function sort(records, keys) {
  return [...records].sort((a, b) => {
    for (const { field, dir } of keys) {
      const av = a[field];
      const bv = b[field];
      let cmp;
      if (typeof av === "number" && typeof bv === "number") {
        cmp = av - bv;
      } else {
        cmp = String(av).toLowerCase().localeCompare(String(bv).toLowerCase());
      }
      if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}
