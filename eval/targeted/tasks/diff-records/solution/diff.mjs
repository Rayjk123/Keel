export function diff(before, after) {
  const bMap = new Map(before.map(r => [r.id, r]));
  const aMap = new Map(after.map(r => [r.id, r]));
  const added = [...aMap.values()].filter(r => !bMap.has(r.id)).sort((a, b) => a.id - b.id);
  const removed = [...bMap.values()].filter(r => !aMap.has(r.id)).sort((a, b) => a.id - b.id);
  const changed = [];
  for (const id of [...bMap.keys()].filter(id => aMap.has(id)).sort((a, b) => a - b)) {
    const bRec = bMap.get(id);
    const aRec = aMap.get(id);
    for (const field of Object.keys({ ...bRec, ...aRec }).filter(k => k !== "id").sort()) {
      if (bRec[field] !== aRec[field]) changed.push({ id, field, before: bRec[field], after: aRec[field] });
    }
  }
  return { added, removed, changed };
}
