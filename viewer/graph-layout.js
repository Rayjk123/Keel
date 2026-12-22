// Place a verification graph in rows, top to bottom. Edges that go back up run along the outside.
const W = 176,
  H = 52,
  GAP = 34,
  ROW = 80,
  THIN = 16;

export function layout(graph) {
  const names = Object.keys(graph.nodes);
  const links = [];
  for (const from of names) {
    const targets = new Map();
    for (const [outcome, to] of Object.entries(graph.nodes[from].on ?? {}))
      if (Object.hasOwn(graph.nodes, to)) targets.set(to, [...(targets.get(to) ?? []), outcome]);
    for (const [to, outcomes] of targets) links.push({ from, to, outcomes, back: false });
  }
  const out = (name) => links.filter((l) => l.from === name);

  // An edge to a node that is still being visited closes a loop.
  const state = new Map();
  const order = [];
  for (const root of [graph.entry, ...names]) {
    if (!Object.hasOwn(graph.nodes, root) || state.has(root)) continue;
    const stack = [[root, out(root)]];
    state.set(root, "open");
    while (stack.length) {
      const [name, rest] = stack.at(-1);
      const l = rest.shift();
      if (!l) {
        state.set(name, "done");
        order.unshift(name);
        stack.pop();
      } else if (state.get(l.to) === "open") l.back = true;
      else if (!state.has(l.to)) {
        state.set(l.to, "open");
        stack.push([l.to, out(l.to)]);
      }
    }
  }
  const row = Object.fromEntries(names.map((n) => [n, 0]));
  for (const name of order) for (const l of out(name)) if (!l.back) row[l.to] = Math.max(row[l.to], row[name] + 1);

  // A long edge passes through one thin slot in each row it crosses.
  const rows = [];
  const slot = (r, w) => {
    const s = { w, x: 0, up: [], down: [] };
    (rows[r] ??= []).push(s);
    return s;
  };
  const at = Object.fromEntries(order.map((n) => [n, slot(row[n], W)]));
  for (const l of links) {
    if (l.back) continue;
    l.via = [at[l.from]];
    for (let r = row[l.from] + 1; r < row[l.to]; r++) l.via.push(slot(r, THIN));
    l.via.push(at[l.to]);
    l.via.slice(1).forEach((s, i) => (s.up.push(l.via[i]), l.via[i].down.push(s)));
  }
  const mean = (list, or) => (list.length ? list.reduce((a, s) => a + s.x, 0) / list.length : or);
  const pack = (line, want) => {
    let edge = -Infinity;
    line.forEach((s, i) => {
      s.x = Math.max(want[i], edge + s.w / 2);
      edge = s.x + s.w / 2 + GAP;
    });
    const shift = line.reduce((a, s, i) => a + want[i] - s.x, 0) / line.length;
    for (const s of line) s.x += shift;
  };
  for (const line of rows) pack(line, line.map((_, i) => i * (W + GAP)));
  for (let pass = 0; pass < 12; pass++) {
    const down = pass % 2 === 0;
    for (const line of down ? rows : [...rows].reverse()) {
      const want = new Map(line.map((s) => [s, mean(down ? s.up : s.down, s.x)]));
      if (pass < 8) line.sort((a, b) => want.get(a) - want.get(b));
      pack(line, line.map((s) => want.get(s)));
    }
  }

  const nodes = Object.fromEntries(names.map((n) => [n, { x: at[n].x, y: row[n] * (H + ROW), w: W, h: H }]));
  // Spread the ends of edges along a node so that they do not start or finish in the same place.
  const spread = (list, name, key, toward) => {
    list.sort((a, b) => toward(a) - toward(b));
    list.forEach((l, i) => (l[key] = nodes[name].x + ((i + 1) / (list.length + 1) - 0.5) * (W - 24)));
  };
  const all = Object.values(nodes);
  let left = Math.min(...rows.flat().map((s) => s.x - s.w / 2)),
    right = Math.max(...rows.flat().map((s) => s.x + s.w / 2));
  const middle = (left + right) / 2;
  for (const l of links) if (l.back) l.side = nodes[l.from].x < middle - 1 ? -1 : 1;
  const far = (l) => l.side * 1e6;
  for (const n of names) {
    spread(links.filter((l) => l.from === n), n, "x1", (l) => (l.back ? far(l) : l.via[1].x));
    spread(links.filter((l) => l.to === n), n, "x2", (l) => (l.back ? far(l) : l.via.at(-2).x));
  }
  let lane = 0;
  const edges = links.map((l) => {
    const a = nodes[l.from],
      b = nodes[l.to];
    const base = { from: l.from, to: l.to, outcomes: l.outcomes, back: l.back };
    if (l.back) {
      const step = 7 * (lane++ % 4);
      const x = l.side < 0 ? (left -= 26) : (right += 26);
      const y1 = a.y + H + 20 + step,
        y2 = b.y - 20 - step;
      const p = [[l.x1, a.y + H], [l.x1, y1], [x, y1], [x, y2], [l.x2, y2], [l.x2, b.y]];
      return { ...base, path: corners(p), x: l.x1 + l.side * 34, y: y1 };
    }
    const p = l.via.map((s, i) => [s.x, (row[l.from] + i) * (H + ROW) + H / 2]);
    p[0] = [l.x1, a.y + H];
    p[p.length - 1] = [l.x2, b.y];
    let path = `M${p[0]}`;
    for (let i = 1; i < p.length; i++) {
      const bend = (p[i][1] - p[i - 1][1]) / 2;
      path += `C${p[i - 1][0]},${p[i - 1][1] + bend} ${p[i][0]},${p[i][1] - bend} ${p[i]}`;
    }
    const t = 0.36,
      ease = 3 * t * t - 2 * t * t * t;
    return { ...base, path, x: p[0][0] + (p[1][0] - p[0][0]) * ease, y: p[0][1] + (p[1][1] - p[0][1]) * t };
  });
  const top = Math.min(...all.map((n) => n.y)) - 56,
    bottom = Math.max(...all.map((n) => n.y)) + H + 56;
  return { nodes, edges, box: [left - 40, top, right - left + 80, bottom - top] };
}
function corners(p) {
  let d = "M" + p[0];
  for (let i = 1; i < p.length - 1; i++) {
    const near = (q) => {
      const dx = q[0] - p[i][0],
        dy = q[1] - p[i][1],
        n = Math.hypot(dx, dy) || 1,
        r = Math.min(9, n / 2);
      return [p[i][0] + (dx / n) * r, p[i][1] + (dy / n) * r];
    };
    d += `L${near(p[i - 1])}Q${p[i]} ${near(p[i + 1])}`;
  }
  return d + "L" + p.at(-1);
}
