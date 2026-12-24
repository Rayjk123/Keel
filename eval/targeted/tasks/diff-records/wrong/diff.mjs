export function diff(before, after) {
  const bIds = new Set(before.map(r => r.id));
  const aIds = new Set(after.map(r => r.id));
  const added = after.filter(r => !bIds.has(r.id));
  const removed = before.filter(r => !aIds.has(r.id));
  return { added, removed, changed: [] }; // doesn't compute changed
}
