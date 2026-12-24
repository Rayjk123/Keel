export function buildTree(nodes) {
  const byId = new Map(nodes.map(n => [n.id, { ...n, children: [] }]));
  const roots = [];
  for (const n of byId.values()) {
    if (n.parentId === null) roots.push(n);
    else byId.get(n.parentId)?.children.push(n);
  }
  const sort = arr => { arr.sort((a, b) => a.name.localeCompare(b.name)); arr.forEach(n => sort(n.children)); return arr; };
  return sort(roots);
}
