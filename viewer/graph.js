const key = new URLSearchParams(location.search).get("key");
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children.flat().filter((c) => c !== undefined && c !== false && c !== ""));
  return e;
};
const svg = (tag, attrs = {}, ...children) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children);
  return e;
};
async function api(name, body = {}) {
  const r = await fetch("/api/" + name, {
    method: "POST",
    headers: { "content-type": "application/json", "x-keel-key": key },
    body: JSON.stringify(body),
  }).catch(() => {
    throw Error("Keel's page has stopped. Start it again with npm run graph:view.");
  });
  const v = await r.json();
  if (!r.ok) throw Error(v.error);
  return v;
}

let tab = "edit";
let files = [];
let graph, file, was, picked, problem, note;
let saved = ""; // The graph as it is on disk, to tell whether there is something to save.
let past = [];
let typed; // The file name in the box, while it differs from the one that was opened.
const opened = new Set(); // JSON sections the person has unfolded.
let runs = [];
let run, frames, at, timer;
const dirty = () => !!graph && JSON.stringify(graph) !== saved;

function draw(g, look = {}) {
  const l = layout(g);
  const links = l.edges.map((e) => {
    const state = look.edge?.(e) ?? "";
    return [
      svg("path", { class: "link " + state, d: e.path, "marker-end": state === "now" ? "url(#now)" : "url(#tip)" }),
      svg("text", { class: "name " + state, x: e.x, y: e.y + 4 }, e.outcomes.join(", ")),
    ];
  });
  const nodes = Object.entries(l.nodes).map(([name, n]) => {
    const node = g.nodes[name];
    const kind = node.type === "command" ? [node.private && "private", node.advisory && "advisory", node.review ? "reviewer" : "check"].filter(Boolean).join(" ") : node.type;
    const short = name.length > 22 ? name.slice(0, 21) + "…" : name;
    const box = svg("g", {
      class: `node ${node.type} ${look.node?.(name) ?? ""}`,
      transform: `translate(${n.x - n.w / 2},${n.y})`,
      tabindex: 0,
      role: "button",
      "aria-label": `${name}, ${kind}${look.said?.(name) ? ", " + look.said(name) : ""}`,
    },
      svg("title", {}, name),
      node.type === "branch"
        ? svg("path", { class: "box", d: `M14 0H${n.w - 14}L${n.w} ${n.h / 2}L${n.w - 14} ${n.h}H14L0 ${n.h / 2}Z` })
        : svg("rect", { class: "box", width: n.w, height: n.h, rx: node.type === "command" ? 7 : 26 }),
      svg("text", { x: n.w / 2, y: 22 }, short),
      svg("text", { class: "kind", x: n.w / 2, y: 39 }, look.said?.(name) || kind));
    const choose = () => look.pick?.(name);
    box.addEventListener("click", choose);
    box.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), choose()));
    return box;
  });
  const start = l.nodes[g.entry];
  const tip = (id, fill) => svg("marker", { id, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 9, markerHeight: 9, markerUnits: "userSpaceOnUse", orient: "auto" }, svg("path", { d: "M0 0L10 5L0 10z", fill }));
  // Small graphs should not fill the page with huge boxes.
  const [x, y, w, h] = l.box;
  const wide = Math.max(w, 620), tall = Math.max(h, 480);
  return svg("svg", { viewBox: [x - (wide - w) / 2, y - (tall - h) / 2, wide, tall].join(" ") },
    svg("defs", {}, tip("tip", "#7d9498"), tip("now", "#158367")),
    ...links.map((x) => x[0]),
    ...(start ? [svg("path", { class: "link", d: `M${start.x} ${start.y - 34}V${start.y}`, "marker-end": "url(#tip)" }), svg("text", { class: "name", x: start.x, y: start.y - 40 }, "start")] : []),
    ...nodes,
    ...links.map((x) => x[1]));
}

// Editing

function show(item) {
  graph = structuredClone(item.graph);
  file = item.example ? "checks.json" : (item.file ?? "checks.json");
  was = item.example ? undefined : item.was;
  saved = was ? JSON.stringify(graph) : "";
  picked = typed = undefined;
  past = [];
  note = item.note;
  check();
}
let checks = 0;
async function check() {
  const mine = ++checks;
  render();
  try {
    const { error } = await api("check", { graph });
    if (mine === checks) problem = error;
  } catch (e) {
    problem = e.message;
  }
  if (mine === checks) render();
}
function change(fn) {
  const before = JSON.stringify(graph);
  fn(graph);
  if (JSON.stringify(graph) === before) return;
  past.push(before);
  note = undefined;
  check();
}
function rename(g, from, to) {
  const swap = (x) => (x === from ? to : x);
  g.nodes = Object.fromEntries(Object.entries(g.nodes).map(([k, n]) => [swap(k), n]));
  g.entry = swap(g.entry);
  if (g.required) g.required = g.required.map(swap);
  for (const n of Object.values(g.nodes)) {
    for (const k of Object.keys(n.on ?? {})) n.on[k] = swap(n.on[k]);
    if (n.when?.failed) n.when.failed = n.when.failed.map(swap);
  }
}
function remove(g, name) {
  delete g.nodes[name];
  if (g.required) g.required = g.required.filter((x) => x !== name);
  for (const n of Object.values(g.nodes)) {
    for (const k of Object.keys(n.on ?? {})) if (n.on[k] === name) delete n.on[k];
    if (n.when?.failed) put(n.when, "failed", some(n.when.failed.filter((x) => x !== name)));
  }
}
const starters = {
  command: () => ({ type: "command", argv: ["npm", "test"], on: {} }),
  review: () => ({ type: "command", review: { model: "claude-sonnet-5-6", connection: "claude-code", effort: "medium" }, on: {} }),
  branch: () => ({ type: "branch", when: { changed: ["src/**"] }, on: {} }),
  repair: () => ({ type: "repair", on: {} }),
  success: () => ({ type: "success" }),
  failure: () => ({ type: "failure", message: "a person should look" }),
};
function add(type) {
  const base = type === "command" ? "check" : type;
  let name = base;
  for (let i = 2; Object.hasOwn(graph.nodes, name); i++) name = base + "_" + i;
  picked = name;
  change((g) => (g.nodes[name] = starters[type]()));
}
const outcomesOf = (n) =>
  n.type === "command"
    ? [...new Set(["pass", "fail", "timeout", "error", ...Object.values(n.exits ?? {}), ...(n.outcomes ?? [])])]
    : n.type === "branch"
      ? ["matched", "unmatched"]
      : n.type === "repair"
        ? ["changed", "unchanged", "exhausted"]
        : [];
const missing = { timeout: "same as fail", error: "stop: could not run", unchanged: "stop", exhausted: "stop" };

function field(label, control, hint) {
  return el("label", {}, el("span", {}, label), control, hint && el("span", {}, hint));
}
const input = (value, set, props = {}) => {
  const e = el(props.rows ? "textarea" : "input", { value: value ?? "", spellcheck: false, ...props });
  e.onchange = () => set(e.value);
  return e;
};
const tick = (label, on, set) => {
  const box = el("input", { type: "checkbox", checked: !!on });
  box.onchange = () => set(box.checked);
  return el("label", { className: "tick" }, box, label);
};
const some = (list) => (list.length ? list : undefined);
const lines = (text) => some(text.split("\n").map((x) => x.trim()).filter(Boolean));
const put = (o, k, v) => (v === undefined || v === "" || v === false ? delete o[k] : (o[k] = v));

function editor() {
  try {
    return picked && Object.hasOwn(graph.nodes, picked) ? step(picked) : overview();
  } catch {
    // JSON typed by hand can put the wrong kind of value anywhere.
    const n = graph.nodes[picked];
    return [
      el("h1", {}, n ? picked : "This graph"),
      el("p", {}, "Something here has the wrong form, so it can only be edited as JSON."),
      n ? json("This step as JSON", n, (v) => change((g) => (g.nodes[picked] = v)), true) : whole(true),
    ];
  }
}
function step(name) {
  const n = graph.nodes[name];
  const set = (fn) => change((g) => fn(g.nodes[name], g));
  const number = (k, label, hint, holder = (x) => x) =>
    field(label, input(holder(n)?.[k], (v) => set((x) => put(holder(x), k, v === "" ? undefined : Number(v))), { type: "number", min: 1 }), hint);
  const out = [
    el("h1", {}, name),
    field("Name", input(name, (v) => {
      if (!v || Object.hasOwn(graph.nodes, v)) return render();
      picked = v;
      change((g) => rename(g, name, v));
    })),
  ];
  if (n.review) {
    const setting = (k, label, hint, props = {}) =>
      field(label, input(n.review[k], (v) => set((x) => put(x.review, k, v === "" ? undefined : props.type === "number" ? Number(v) : v.trim())), props), hint);
    const link = el("select", {}, ...[["claude-code", "Claude Code, on your subscription"], ["anthropic", "Claude API"], ["openai", "OpenAI-style server, such as Ollama"]].map(([k, v]) => el("option", { value: k, selected: (n.review.connection ?? "openai") === k }, v)));
    link.onchange = () => set((x) => (x.review.connection = link.value));
    out.push(
      el("p", { className: "sub" }, "Another model gets a copy of the project and tries to break the change. Its reason for a rejection goes to the next repair."),
      setting("model", "Model"),
      field("How to reach it", link),
      setting("baseUrl", "Server address", "Leave empty for the usual one"),
      setting("apiKeyEnv", "Variable that holds its key", "Only for a service other than the run's own"),
      setting("effort", "Effort", "For example low, medium or high"),
      setting("steps", "Most replies", "12 if empty", { type: "number", min: 1 }),
      setting("instructions", "Extra instructions for the reviewer", "", { rows: 3 }),
    );
  }
  if (n.type === "command")
    out.push(
      n.review ? "" : n.argv?.some((a) => a.includes("\n"))
        ? el("p", { className: "sub" }, "This command has an argument with several lines. Edit it as JSON below.")
        : field("Command, one argument on each line", input((n.argv ?? []).join("\n"), (v) => set((x) => (x.argv = v.replace(/\n+$/, "").split("\n"))), { rows: Math.max(3, (n.argv ?? []).length + 1) }), "It runs directly, without a shell."),
      number("seconds", "Time limit in seconds", n.review ? "600 if empty. The graph's own limit also applies" : "300 if empty"),
      n.review ? "" : field("Folder", input(n.cwd, (v) => set((x) => put(x, "cwd", v.trim())), { placeholder: "the project folder" })),
      tick("Required for success", graph.required?.includes(name), (on) =>
        change((g) => {
          const rest = (g.required ?? []).filter((x) => x !== name);
          put(g, "required", some(on ? [...rest, name] : rest));
        })),
      tick("Advisory: a failure does not block success", n.advisory, (on) => set((x) => put(x, "advisory", on))),
      tick("Private: the model never learns about it", n.private, (on) => set((x) => put(x, "private", on))),
      tick("Try once more if it fails or runs out of time", n.retry, (on) => set((x) => put(x, "retry", on ? { on: ["fail", "timeout"], max: 1 } : undefined))),
    );
  if (n.type === "branch") {
    const w = n.when ?? {};
    out.push(
      el("p", { className: "sub" }, "Takes “matched” when every condition you fill in holds."),
      field("Files changed in this run, one pattern on each line", input((w.changed ?? []).join("\n"), (v) => set((x) => put((x.when ??= {}), "changed", lines(v))), { rows: 3 }), "For example src/** or **/*.ts"),
      el("h2", {}, "Any of these checks failed"),
      ...Object.keys(graph.nodes).filter((x) => graph.nodes[x].type === "command").map((x) =>
        tick(x, w.failed?.includes(x), (on) =>
          set((b) => {
            const rest = (b.when?.failed ?? []).filter((y) => y !== x);
            put((b.when ??= {}), "failed", some(on ? [...rest, x] : rest));
          }))),
      number("repairs", "At least this many repairs were used", "", (x) => (x.when ??= {})),
    );
  }
  if (n.type === "repair")
    out.push(
      field("Extra instructions for the model", input(n.message, (v) => set((x) => put(x, "message", v.trim())), { rows: 3 }), "Keel adds the output of the failed checks."),
      number("max", "Most visits to this step", "Only the graph's repair limit applies if empty"),
    );
  if (n.type === "failure") out.push(field("Reason to record", input(n.message, (v) => set((x) => put(x, "message", v.trim())))));
  if (n.on) {
    out.push(el("h2", {}, "What happens next"));
    for (const o of outcomesOf(n)) {
      const pick = el("select", { ariaLabel: `Next step after ${o}` }, el("option", { value: "" }, missing[o] ?? "choose…"), ...Object.keys(graph.nodes).map((x) => el("option", { value: x, selected: n.on[o] === x }, x)));
      pick.onchange = () => set((x) => put(x.on, o, pick.value));
      out.push(el("div", { className: "edge" }, el("span", {}, o), pick));
    }
  }
  out.push(json("This step as JSON", n, (v) => change((g) => (g.nodes[name] = v))));
  if (name !== graph.entry) {
    out.push(el("button", { onclick: () => change((g) => (g.entry = name)) }, "Start here"), " ");
    out.push(el("button", { className: "quiet", onclick: () => ((picked = undefined), change((g) => remove(g, name))) }, "Delete step"));
  }
  return out;
}
function json(label, value, set, unfold = opened.has(label)) {
  const wrong = el("p", { className: "sub" });
  const box = input(JSON.stringify(value, null, 2), (text) => {
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw Error("this must be an object");
      set(v);
    } catch (e) {
      wrong.textContent = "Not applied: " + e.message;
    }
  }, { rows: 9 });
  const fold = el("details", { open: unfold }, el("summary", {}, label), box, wrong);
  fold.ontoggle = () => (fold.open ? opened.add(label) : opened.delete(label));
  return fold;
}
const whole = (unfold) =>
  json("Whole graph as JSON", graph, (v) => {
    if (!v.nodes || typeof v.nodes !== "object" || Object.values(v.nodes).some((n) => !n || typeof n !== "object")) throw Error("nodes must hold objects");
    change(() => (graph = v));
  }, unfold);
function overview() {
  const limit = (k, label, or) =>
    field(label, input(graph.limits?.[k], (v) => change((g) => {
      put((g.limits ??= {}), k, v === "" ? undefined : Number(v));
      if (!Object.keys(g.limits).length) delete g.limits;
    }), { type: "number", min: 0, placeholder: or }));
  return [
    el("h1", {}, "This graph"),
    el("p", { className: "sub" }, "Choose a step in the drawing to edit it. Keel walks these steps each time the model says that it is done."),
    limit("repairs", "Most repairs", "3"),
    limit("seconds", "Most seconds spent in checks", "900"),
    limit("transitions", "Most steps", "40"),
    field("Files to ignore, one pattern on each line", input((graph.ignore ?? []).join("\n"), (v) => change((g) => put(g, "ignore", lines(v))), { rows: 3 }), "Reports and other output that your checks write"),
    whole(),
  ];
}
const discard = () => !dirty() || !past.length || confirm("Discard your unsaved changes?");
async function save() {
  try {
    const name = (typed ?? file).trim();
    const sent = JSON.stringify(graph); // The person can go on editing while this is on its way.
    ({ file, was } = await api("save", { file: name, graph, was: name === file ? was : undefined }));
    saved = sent;
    typed = undefined;
    note = `Saved ${file}. Use it with: node agent.ts --graph ${file} "your task"`;
    list();
  } catch (e) {
    note = "Not saved: " + e.message;
  }
  render();
}
async function list() {
  try {
    files = (await api("project")).graphs;
  } catch (e) {
    note = e.message;
  }
  render();
}
async function reopen({ file: name, example }) {
  await list(); // The file may have changed since the page last read it.
  const now = files.find((f) => f.file === name && f.example === example);
  if (now) return show(now);
  note = `Not opened: ${name} is gone or is no longer a graph.`;
  render();
}
async function make() {
  if (!discard()) return;
  try {
    const g = await api("generate");
    show({ graph: g.graph, note: `Made from ${g.from.join(", ")}. Read each command before you save.` });
  } catch (e) {
    note = e.message;
    render();
  }
}

// Replaying. Each trace event becomes one frame, and a frame says everything the page shows at that point.

const tone = (outcome) => (outcome === "pass" ? "pass" : ["timeout", "error"].includes(outcome) ? "warn" : "fail");
const clip = (s) => (s.length > 90 ? s.slice(0, 89) + "…" : s);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
function replay(r) {
  const { graph: drawn, control } = r.events.find((e) => e.name === "verification_graph.graph").data;
  const list = [];
  let results = {};
  let used = [];
  let sent = 0;
  for (const { name, data: d } of r.events) {
    if (name === "verification_graph.node") {
      const kind = drawn.nodes[d.node]?.type;
      const frame = { node: d.node, to: d.to, outcome: d.outcome, output: d.output, changed: d.changed, tone: "plain" };
      if (kind === "command") {
        const label = d.outcome === "pass" ? "passed" : d.outcome === "fail" ? "failed" : d.outcome === "timeout" ? "ran out of time" : d.outcome === "error" ? "could not run" : "ended with " + d.outcome;
        frame.tone = tone(d.outcome);
        frame.title = `${d.node} ${label}`;
        frame.detail = [d.exit_code >= 0 && d.exit_code !== null && "exit code " + d.exit_code, d.ms != null && (d.ms / 1000).toFixed(1) + " s", d.review && `${d.review.model}, ${plural(d.review.requests, "request")}, ${(d.review.input_tokens + d.review.output_tokens).toLocaleString()} tokens`, d.retry && "trying again on the same files", d.changed_files && "this check changed files"].filter(Boolean).join(", ");
        results = { ...results, [d.node]: { outcome: d.outcome, label } };
      } else if (kind === "branch") {
        frame.title = `${d.node}: ${d.outcome === "matched" ? "yes" : "no"}`;
        frame.detail = d.outcome === "matched" ? "The condition holds" : "The condition does not hold";
      } else if (d.outcome === "changed") {
        frame.title = "The model changed files and submitted again";
        frame.detail = "Earlier results are out of date";
        frame.tone = "warn";
        results = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { ...v, old: true }]));
      } else {
        frame.title = d.outcome === "unchanged" ? "The model submitted again without changing a file" : "No repairs left";
        frame.tone = "fail";
      }
      if (d.to) used = [...used, d.node + ">" + d.to];
      list.push({ ...frame, results, used });
    } else if (name === "verification_graph.submitted") {
      sent++;
      const end = list.at(-1)?.to;
      if (control === "observe") {
        const good = d.result === "passed";
        list.push({
          node: end,
          tone: good ? "pass" : "warn",
          title: good ? "The checks passed" : "The checks did not pass, but the answer was accepted",
          detail: "This run only observed the graph. The model was not told",
          results,
          used,
          end: d,
        });
        continue;
      }
      const over = d.result !== "repairing";
      list.push({
        node: end,
        tone: d.result === "passed" ? "pass" : over ? "fail" : "warn",
        title: over ? (d.result === "passed" ? "Success: the answer was accepted" : `Stopped: ${d.result}`) : `Sent back to the model for repair ${d.repairs}`,
        detail: over ? why(d, end, list) : "The model gets the output of the failed checks",
        results,
        used,
        end: over ? d : undefined,
      });
    }
  }
  if (early(r))
    list.push({
      tone: "fail",
      title: r.termination === "incomplete" ? "The recording ends here" : "Keel stopped the run here",
      detail: r.termination === "incomplete" ? "The run was cut off or is still going" : "Why: " + r.termination.replaceAll("_", " "),
      results,
      used,
    });
  return { graph: drawn, list, sent };
}
const final = (r) => r.events.findLast((e) => e.name === "verification_graph.submitted")?.data;
const mode = (r) => r.events.find((e) => e.name === "verification_graph.graph").data.control;
// The graph had not reached an end when the run did.
const early = (r) => mode(r) !== "observe" && (final(r) ? final(r).result === "repairing" : mode(r) !== "model");
const why = (d, end, list) =>
  d.reason
    ? "Why: " + d.reason
    : d.result === "limit"
      ? "Why: the graph reached one of its limits"
      : "Why: " + (end ? "it reached " + end : (list.at(-1)?.title ?? "no step ran"));
function open(r) {
  stop();
  run = r;
  frames = replay(r);
  at = 0;
  render();
}
function go(i) {
  at = Math.max(0, Math.min(frames.list.length - 1, i));
  if (at === frames.list.length - 1) stop();
  render();
}
function stop() {
  clearInterval(timer);
  timer = undefined;
}
function play() {
  if (timer) return stop(), render();
  if (at === frames.list.length - 1) at = 0;
  timer = setInterval(() => go(at + 1), 1200);
  render();
}
async function refresh() {
  try {
    runs = (await api("runs")).runs;
    const again = runs.find((r) => r.id === run?.id);
    const old = at;
    if (again) open(again), go(old);
    else if (runs.length) open(runs[0]);
    else run = undefined;
    note = undefined;
  } catch (e) {
    note = e.message;
  }
  render();
}
const verdict = (r) => {
  const last = final(r);
  if (early(r)) return [r.termination === "incomplete" ? "not finished" : "stopped early", "warn"];
  if (!last) return ["model's own check", "plain"];
  const good = last.result === "passed";
  if (mode(r) === "observe") return [good ? "observed: passed" : "observed: not passed", good ? "pass" : "warn"];
  return [last.result, good ? "pass" : "fail"];
};

// Drawing the page

function bar() {
  if (tab === "runs")
    return $("bar").replaceChildren(
      el("span", {}, "Step through a recorded run to see what failed, what was repaired and why it stopped."),
      el("button", { className: "push", onclick: refresh }, "Refresh"));
  const choose = el("select", { ariaLabel: "Open a graph" }, el("option", { value: "" }, "Open…"), ...files.map((f, i) => el("option", { value: i }, (f.example ? "Example: " : "") + f.file)));
  choose.onchange = () => (choose.value !== "" && discard() ? reopen(files[choose.value]) : (choose.value = ""));
  const kinds = el("select", { ariaLabel: "Add a step", disabled: !graph }, el("option", { value: "" }, "Add a step…"), ...Object.entries({ command: "Check: run a command", review: "Reviewer: another model tries to break the change", branch: "Branch: choose a path", repair: "Repair: back to the model", success: "Success", failure: "Failure" }).map(([k, v]) => el("option", { value: k }, v)));
  kinds.onchange = () => kinds.value && add(kinds.value);
  const box = el("input", { id: "file", value: typed ?? file ?? "checks.json", ariaLabel: "File name", spellcheck: false });
  box.oninput = () => (typed = box.value);
  $("bar").replaceChildren(
    choose,
    el("button", { onclick: make }, "Generate for this project"),
    kinds,
    el("button", { disabled: !past.length, onclick: () => ((graph = JSON.parse(past.pop())), check()) }, "Undo"),
    el("span", { className: "push sub" }, !graph ? "" : dirty() ? "Not saved" : "Saved"),
    box,
    el("button", { className: "main", disabled: !graph || !!problem || !dirty(), onclick: save }, "Save"));
}
function canvas() {
  const say = [];
  $("play").hidden = tab === "edit" || !run || !frames.list.length;
  const put = (e) => ($("notes").replaceChildren(...say), $("picture").replaceChildren(e));
  if (note) say.push(el("div", { className: "note" + (/^Not |no checks|stopped/.test(note) ? " bad" : ""), role: "status" }, note));
  if (tab === "edit") {
    if (!graph) return put(el("div", { className: "empty" }, "Open a graph, or let Keel generate one from the checks this project already has."));
    if (problem) say.push(el("div", { className: "note bad", role: "alert" }, "Keel would refuse this graph. " + problem));
    let picture;
    try {
      picture = draw(graph, { node: (n) => (n === picked ? "on" : ""), pick: (n) => ((picked = n === picked ? undefined : n), render()) });
    } catch {
      picture = el("div", { className: "empty" }, "This graph cannot be drawn until the problem above is fixed.");
    }
    return put(picture);
  }
  if (!run)
    return put(el("div", { className: "empty" }, el("p", {}, "No recorded runs used a graph yet."), el("p", {}, "Run one with ", el("code", {}, 'TRACE=full node agent.ts --graph checks.json "your task"'), " and press Refresh.")));
  const f = frames.list[at];
  put(
    draw(frames.graph, {
      node: (n) => {
        const r = f?.results[n];
        const seen = r || n === f?.node || f?.used.some((u) => u.split(">").includes(n));
        const end = f?.end && n === f.node ? (f.end.result === "passed" ? " s-pass" : " s-fail") : "";
        return (r ? "s-" + tone(r.outcome) + (r.old ? " old" : "") : "") + end + (n === f?.node ? " on" : "") + (seen ? "" : " dim");
      },
      said: (n) => (f?.results[n] ? f.results[n].label + (f.results[n].old ? ", out of date" : "") : ""),
      edge: (e) => {
        const name = e.from + ">" + e.to;
        return f?.to && name === f.node + ">" + f.to ? "now" : f?.used.includes(name) ? "used" : "dim";
      },
    }));
  // These stay in place while the rest is redrawn, so that the slider can be dragged.
  $("run-play").textContent = timer ? "Pause" : "Play";
  $("run-back").disabled = at === 0;
  $("run-next").disabled = at === frames.list.length - 1;
  $("run-step").max = frames.list.length - 1;
  $("run-step").value = at;
  $("run-at").textContent = `Step ${at + 1} of ${frames.list.length}`;
}
// A field reports its change while the person is already pressing the next button. Redrawing at that moment would
// remove the button before the click lands, so wait for it. Afterwards, put the keyboard focus back.
let held = false;
let queued = false;
function render() {
  if (queued) return;
  queued = true;
  setTimeout(flush);
}
const release = () => setTimeout(() => ((held = false), flush()));
addEventListener("pointerdown", (e) => (held = !e.target.closest("#play")), true);
for (const k of ["pointerup", "pointercancel", "blur"]) addEventListener(k, release);
// A menu can close without a pointerup.
addEventListener("change", (e) => e.target.tagName === "SELECT" && release(), true);
function flush() {
  if (!queued || held) return;
  queued = false;
  const focused = document.activeElement;
  const area = focused?.closest("#bar, #side, #picture, #panel");
  const stops = () => [...area.querySelectorAll("button, input, select, textarea, summary, [tabindex]")];
  const place = area ? stops().indexOf(focused) : -1;
  const { value, selectionStart, selectionEnd } = focused ?? {};
  redraw();
  const next = area && !focused.isConnected && stops()[place];
  if (!next) return;
  next.focus({ preventScroll: true });
  if (selectionStart != null && next.value === value) next.setSelectionRange?.(selectionStart, selectionEnd);
}
function redraw() {
  $("tab-edit").className = tab === "edit" ? "on" : "";
  $("tab-runs").className = tab === "runs" ? "on" : "";
  $("side").hidden = tab === "edit" || !runs.length;
  $("panel").hidden = tab === "edit" ? !graph : !run;
  bar();
  canvas();
  if (tab === "edit") return $("panel").replaceChildren(...(graph ? editor() : []));
  $("side").replaceChildren(
    ...runs.map((r) => {
      const [text, look] = verdict(r);
      return el("button", { className: "run" + (r === run ? " on" : ""), onclick: () => open(r) },
        el("span", { className: "pill " + look }, text), " ", el("b", {}, r.task ? clip(r.task) : "Run"),
        el("div", { className: "sub" }, `${new Date(r.started).toLocaleString()} · ${r.model ?? "unknown model"}${r.complete ? "" : " · incomplete recording"}`));
    }));
  if (!run) return;
  const f = frames.list[at];
  const total = run.events.findLast((e) => e.name === "verification_graph.submitted")?.data;
  $("panel").replaceChildren(
    ...(f
      ? [
          el("h1", {}, f.title),
          f.detail && el("p", {}, f.detail),
          ...(f.changed?.length ? [el("h2", {}, "Files changed so far in this run"), el("pre", {}, f.changed.join("\n"))] : []),
          ...(f.output ? [el("h2", {}, frames.graph.nodes[f.node]?.review ? "What the reviewer said" : "What the check printed"), el("pre", {}, f.output)] : []),
        ].filter(Boolean)
      : [el("p", {}, "This run has no steps.")]),
    ...(total
      ? [el("h2", {}, "The whole run"), el("p", { className: "sub" }, `${mode(run) === "observe" ? "" : `First answer: ${total.first}. Final result: ${total.result}. ${plural(frames.sent, "answer")} submitted, ${plural(total.repairs, "repair")}. `}${plural(total.commands, "check")} run in ${(total.ms / 1000).toFixed(1)} s.${total.flaky?.length ? " Passed only on a second try: " + total.flaky.join(", ") + "." : ""}`)]
      : []),
    ...frames.list.map((s, i) => el("button", { className: "step" + (i === at ? " on" : ""), onclick: () => (stop(), go(i)) }, el("span", { className: "sub" }, i + 1), el("span", {}, el("span", { className: "pill " + s.tone }, s.title)), s.detail && el("span", { className: "sub detail" }, s.detail))));
}
const turn = (to) => {
  tab = to;
  location.hash = to;
  stop();
  note = undefined;
  if (to === "runs") refresh();
  else render();
};
$("run-play").onclick = play;
$("run-back").onclick = () => (stop(), go(at - 1));
$("run-next").onclick = () => (stop(), go(at + 1));
$("run-step").oninput = () => (stop(), go(Number($("run-step").value)));
$("tab-edit").onclick = () => turn("edit");
$("tab-runs").onclick = () => turn("runs");
addEventListener("beforeunload", (e) => dirty() && past.length && e.preventDefault());
addEventListener("keydown", (e) => {
  if (tab !== "runs" || !run || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  if (e.key === "ArrowRight") stop(), go(at + 1);
  if (e.key === "ArrowLeft") stop(), go(at - 1);
});

try {
  const p = await api("project");
  files = p.graphs;
  $("project").textContent = p.project;
  const first = files.find((f) => !f.example && f.file === p.open) ?? files.find((f) => !f.example);
  if (first) show(first);
  else render();
  if (location.hash === "#runs") turn("runs");
} catch (e) {
  note = e.message + " (stopped)";
  render();
}
