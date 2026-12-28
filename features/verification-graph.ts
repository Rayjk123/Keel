// The verification graph contract: parse it, reject unsafe shapes, and decide each move.
// Nothing here runs a command, reads a file or talks to a model, so the same recorded results always take the same path.
import { createHash } from "node:crypto";
import type { ConnectionName } from "../connections.ts";

type Scalar = string | number | boolean | null;
type Edges = Record<string, string>;
export type When = {
  changed?: string[];
  failed?: string[];
  state?: Record<string, Scalar>;
  repairs?: number;
};
// Another model that tries to break the change. scripts/review.ts runs it.
export type Review = {
  model: string;
  connection?: ConnectionName;
  baseUrl?: string;
  apiKeyEnv?: string; // The variable that holds the key
  effort?: string;
  provider?: string;
  contextWindow?: number;
  steps?: number;
  instructions?: string;
};
// A check is either a program or a reviewer.
export type CommandNode = {
  type: "command";
  argv?: string[];
  review?: Review;
  cwd?: string;
  env?: Record<string, string>;
  seconds?: number;
  retry?: { on: string[]; max: number };
  exits?: Record<string, string>;
  result?: "exit" | "json";
  outcomes?: string[];
  private?: boolean;
  advisory?: boolean;
  on: Edges;
};
export type GraphNode =
  | CommandNode
  | { type: "branch"; when: When; on: Edges }
  | { type: "repair"; message?: string; max?: number; on: Edges }
  | { type: "success" }
  | { type: "failure"; message?: string };
export type Graph = {
  version: 1;
  entry: string;
  limits: { transitions: number; repairs: number; seconds: number };
  required: string[];
  ignore: string[];
  nodes: Record<string, GraphNode>;
};
// A result is evidence about the files as they were when its command started.
export type Result = {
  outcome: string;
  revision: string;
  after: string;
  changed: string[];
  exit: number | null;
  ms: number;
  output: string;
  state?: Record<string, Scalar>;
  usage?: ReviewUsage;
};
export type ReviewUsage = {
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
};
export type End = { result: "passed" | "failed" | "error" | "limit"; reason: string };
export type State = {
  node: string;
  transitions: number;
  repairs: number;
  retries: number;
  attempt: number;
  ms: number;
  visits: Record<string, number>;
  results: Record<string, Omit<Result, "changed" | "state" | "usage"> & { round: number }>;
  data: Record<string, Scalar>;
  from: Record<string, string>; // Which check set each value in data.
  path: string[];
  flaky: string[];
  waiting?: string;
  end?: End;
};

const NAME = /^[a-z][a-z0-9_-]{0,63}$/i;
const COMMAND = ["pass", "fail", "timeout", "error"];
const own = <T>(o: Record<string, T> | undefined, k: string) =>
  o && Object.hasOwn(o, k) ? o[k] : undefined;

function fail(where: string, why: string): never {
  throw Error("verification graph: " + (where ? where + ": " : "") + why);
}
function object(v: unknown, allowed: string[], where: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(where, "must be an object");
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(where, "unknown setting " + k);
  return v as Record<string, unknown>;
}
function whole(v: unknown, min: number, max: number, where: string) {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max)
    fail(where, `must be a whole number from ${min} to ${max}`);
  return v as number;
}
function strings(v: unknown, where: string, empty = false) {
  if (
    !Array.isArray(v) ||
    (!v.length && !empty) ||
    v.some((x) => typeof x !== "string" || !x || x.includes("\0"))
  )
    fail(where, "must be a list of nonempty strings");
  return v as string[];
}
// A pattern that can never match would skip its check in silence, so refuse the forms glob() does not know.
function patterns(v: unknown, where: string, empty = false) {
  const list = strings(v, where, empty);
  for (const p of list) {
    if (p !== p.trim()) fail(where, JSON.stringify(p) + " has a space at one end");
    if (/^\/|\/$|\\|^!|(^|\/)\.{1,2}(\/|$)|\/\//.test(p))
      fail(
        where,
        JSON.stringify(p) + " must be a path inside the project, such as src/** or **/*.ts",
      );
    if (/[[\]]/.test(p))
      fail(
        where,
        JSON.stringify(p) + " uses [ or ], which is not supported. Use ? to match one character",
      );
    if (/[{}]/.test(p.replace(/\{[^{},]*(,[^{},]*)+\}/g, "")))
      fail(where, JSON.stringify(p) + " has an unfinished or nested {a,b} group");
  }
  return list;
}
export const scalar = (v: unknown): v is Scalar =>
  v === null ||
  typeof v === "boolean" ||
  Number.isFinite(v) ||
  (typeof v === "string" && v.length <= 500);
export const named = (k: string) => NAME.test(k);
function scalars(v: unknown, where: string) {
  const o = object(v, Object.keys(v ?? {}), where);
  if (!Object.keys(o).length || !Object.entries(o).every(([k, x]) => named(k) && scalar(x)))
    fail(where, "needs simple names with text, number, true, false or null values");
}

export const outcomes = (n: CommandNode) => [
  ...new Set([...COMMAND, ...Object.values(n.exits ?? {}), ...(n.outcomes ?? [])]),
];
// A timeout takes the fail edge unless it has its own. Anything else without an edge ends the graph.
export function edge(node: GraphNode, outcome: string) {
  if (!("on" in node)) return;
  return (
    own(node.on, outcome) ??
    (node.type === "command" && outcome === "timeout" ? node.on.fail : undefined)
  );
}

const CONNECTIONS = ["openai", "anthropic", "claude-code"] satisfies ConnectionName[];
export function parseReview(v: unknown, where: string): Review {
  const r = object(
    v,
    [
      "model",
      "connection",
      "baseUrl",
      "apiKeyEnv",
      "effort",
      "provider",
      "contextWindow",
      "steps",
      "instructions",
    ],
    where,
  );
  if (!("model" in r)) fail(where, "needs a model");
  for (const k of ["model", "effort", "provider", "instructions"])
    if (
      k in r &&
      (typeof r[k] !== "string" || !r[k].trim() || r[k].length > 4000 || r[k].includes("\0"))
    )
      fail(where, k + " must be text");
  if ("connection" in r && !CONNECTIONS.includes(r.connection as ConnectionName))
    fail(where, "connection must be " + CONNECTIONS.join(", "));
  if ("baseUrl" in r) {
    const u = typeof r.baseUrl === "string" ? URL.parse(r.baseUrl) : null;
    if (
      !u ||
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      fail(where, "baseUrl must be a plain web address");
    if (r.connection === "claude-code") fail(where, "connection claude-code takes no baseUrl");
  }
  if ("apiKeyEnv" in r && (typeof r.apiKeyEnv !== "string" || !/^[A-Za-z_]\w*$/.test(r.apiKeyEnv)))
    fail(where, "apiKeyEnv must name an environment variable");
  if ("contextWindow" in r) whole(r.contextWindow, 1000, 10_000_000, where + ".contextWindow");
  if ("steps" in r) whole(r.steps, 1, 100, where + ".steps");
  return r as Review;
}
function parseNode(name: string, v: unknown): GraphNode {
  const type = (v as GraphNode | null)?.type;
  if (type === "success") object(v, ["type"], name);
  else if (type === "failure") {
    const n = object(v, ["type", "message"], name);
    if ("message" in n && typeof n.message !== "string") fail(name, "message must be text");
  } else if (type === "branch") {
    const n = object(v, ["type", "when", "on"], name);
    const w = object(n.when, ["changed", "failed", "state", "repairs"], name + ".when");
    if (!Object.keys(w).length) fail(name, "when needs a condition");
    if ("changed" in w) patterns(w.changed, name + ".when.changed");
    if ("failed" in w) strings(w.failed, name + ".when.failed");
    if ("state" in w) scalars(w.state, name + ".when.state");
    if ("repairs" in w) whole(w.repairs, 1, 20, name + ".when.repairs");
    edges(name, n.on, ["matched", "unmatched"], ["matched", "unmatched"]);
  } else if (type === "repair") {
    const n = object(v, ["type", "message", "max", "on"], name);
    if (
      "message" in n &&
      (typeof n.message !== "string" || !n.message.trim() || n.message.length > 2000)
    )
      fail(name, "message must be up to 2000 characters");
    if ("max" in n) whole(n.max, 1, 20, name + ".max");
    edges(name, n.on, ["changed", "unchanged", "exhausted"], ["changed"]);
  } else if (type === "command") {
    const n = object(
      v,
      [
        "type",
        "argv",
        "review",
        "cwd",
        "env",
        "seconds",
        "retry",
        "exits",
        "result",
        "outcomes",
        "private",
        "advisory",
        "on",
      ],
      name,
    );
    if ("review" in n) {
      parseReview(n.review, name + ".review");
      for (const k of ["argv", "cwd", "env", "exits", "result", "outcomes"])
        if (k in n) fail(name, "a reviewer takes no " + k);
    } else if (
      !Array.isArray(n.argv) ||
      !n.argv[0] ||
      n.argv.some((x) => typeof x !== "string" || x.includes("\0"))
    )
      fail(name, "argv must list the program and its arguments");
    if (
      "cwd" in n &&
      (typeof n.cwd !== "string" ||
        !n.cwd ||
        /^([\\/]|[a-z]:)/i.test(n.cwd) ||
        n.cwd.split(/[\\/]/).includes(".."))
    )
      fail(name, "cwd must be a folder inside the workspace");
    if ("env" in n)
      for (const [k, x] of Object.entries(object(n.env, Object.keys(n.env ?? {}), name + ".env")))
        if (!/^[A-Za-z_]\w*$/.test(k) || typeof x !== "string" || x.includes("\0"))
          fail(name, "invalid env " + k);
    if ("seconds" in n) whole(n.seconds, 1, 86400, name + ".seconds");
    if ("result" in n && n.result !== "exit" && n.result !== "json")
      fail(name, "result must be exit or json");
    for (const k of ["private", "advisory"])
      if (k in n && typeof n[k] !== "boolean") fail(name, k + " must be true or false");
    const custom = (x: unknown) => {
      if (typeof x !== "string" || !named(x)) fail(name, "invalid outcome name");
    };
    if ("exits" in n)
      for (const [code, x] of Object.entries(
        object(n.exits, Object.keys(n.exits ?? {}), name + ".exits"),
      )) {
        if (!/^\d{1,3}$/.test(code) || Number(code) > 255 || String(Number(code)) !== code)
          fail(name, "exits needs exit codes from 0 to 255");
        custom(x);
      }
    if ("outcomes" in n) {
      if (n.result !== "json") fail(name, "outcomes needs result json");
      strings(n.outcomes, name + ".outcomes").forEach(custom);
    }
    const known = outcomes(v as CommandNode);
    if ("retry" in n) {
      const r = object(n.retry, ["on", "max"], name + ".retry");
      if (strings(r.on, name + ".retry.on").some((x) => x === "pass" || !known.includes(x)))
        fail(name, "retry.on must name outcomes other than pass");
      whole(r.max, 1, 5, name + ".retry.max");
    }
    edges(
      name,
      n.on,
      known,
      known.filter((x) => x !== "timeout" && x !== "error"),
    );
  } else fail(name, "type must be command, branch, repair, success or failure");
  return structuredClone(v) as GraphNode;
}
function edges(name: string, v: unknown, allowed: string[], needed: string[]) {
  const on = object(v, allowed, name + ".on");
  for (const k of needed) if (!Object.hasOwn(on, k)) fail(name, "needs an edge for " + k);
  for (const x of Object.values(on))
    if (typeof x !== "string") fail(name, "edges must name a node");
}

// Every node that can follow these, not going past the ones where `stop` says so.
function follow(
  nodes: Graph["nodes"],
  from: string[],
  stop: (name: string) => boolean = () => false,
) {
  const seen = new Set(from);
  for (const name of seen) {
    const n = nodes[name];
    if ("on" in n && !stop(name)) for (const to of Object.values(n.on)) seen.add(to);
  }
  return seen;
}

export function parseGraph(input: unknown): Graph {
  const g = object(input, ["version", "entry", "limits", "required", "ignore", "nodes"], "");
  if (g.version !== 1) fail("", "version must be 1");
  const raw = object(g.nodes, Object.keys(g.nodes ?? {}), "nodes");
  if (Object.keys(raw).length > 200) fail("nodes", "at most 200 nodes");
  const nodes: Graph["nodes"] = {};
  for (const [name, v] of Object.entries(raw)) {
    if (!named(name)) fail("nodes", "invalid node name " + JSON.stringify(name));
    nodes[name] = parseNode(name, v);
  }
  const limits = object(g.limits ?? {}, ["transitions", "repairs", "seconds"], "limits");
  const graph: Graph = {
    version: 1,
    entry: g.entry as string,
    limits: {
      transitions: whole(limits.transitions ?? 40, 1, 1000, "limits.transitions"),
      repairs: whole(limits.repairs ?? 3, 0, 20, "limits.repairs"),
      seconds: whole(limits.seconds ?? 900, 1, 86400, "limits.seconds"),
    },
    required: strings(g.required ?? [], "required", true),
    ignore: patterns(g.ignore ?? [], "ignore", true),
    nodes,
  };
  const names = Object.keys(nodes);
  if (typeof graph.entry !== "string" || !own(nodes, graph.entry))
    fail("entry", "must name a node");
  for (const [name, n] of Object.entries(nodes)) {
    if ("on" in n)
      for (const [k, to] of Object.entries(n.on))
        if (!own(nodes, to)) fail(name, `edge ${k} goes to unknown node ${to}`);
    if (n.type === "branch")
      for (const x of n.when.failed ?? [])
        if (own(nodes, x)?.type !== "command") fail(name, x + " is not a command");
  }
  for (const name of graph.required) {
    const n = own(nodes, name);
    if (n?.type !== "command") fail("required", name + " is not a command");
    if (n.advisory) fail("required", name + " cannot be advisory");
  }

  const reach = (from: string[], stop?: (name: string) => boolean) => follow(nodes, from, stop);
  const succeeds = (seen: Set<string>) => [...seen].some((x) => nodes[x].type === "success");
  const all = reach([graph.entry]);
  for (const name of names) if (!all.has(name)) fail(name, "cannot be reached from " + graph.entry);
  if (!succeeds(all)) fail("", "no path reaches a success node");
  // Success is refused while a check's last result is not a pass, so the shapes to reject here are the ones that
  // skip a check altogether. Changed files void earlier results, so every repair counts as a fresh start.
  const starts = [
    graph.entry,
    ...Object.values(nodes).flatMap((n) => (n.type === "repair" ? [n.on.changed] : [])),
  ];
  for (const start of starts) {
    if (
      succeeds(
        reach([start], (x) => nodes[x].type === "command" && !(nodes[x] as CommandNode).advisory),
      )
    )
      fail(start, "can reach success without running a check");
    for (const name of graph.required)
      if (succeeds(reach([start], (x) => x === name)))
        fail(start, "can reach success without required check " + name);
  }
  for (const [name, n] of Object.entries(nodes))
    if (n.type === "command" && !n.advisory)
      for (const [k, to] of Object.entries(n.on))
        if (k !== "pass" && nodes[to].type === "success")
          fail(name, k + " must not lead straight to success");
  for (const [name, n] of Object.entries(nodes)) {
    if (n.type !== "command" || !n.private) continue;
    const after = Object.entries(n.on).flatMap(([k, to]) => (k === "pass" ? [] : [to]));
    if ([...reach(after)].some((x) => nodes[x].type === "repair"))
      fail(
        name,
        "a private check that does not pass must not lead to a repair, because that tells the model about it",
      );
  }
  return graph;
}
export const graphHash = (g: Graph) => createHash("sha256").update(JSON.stringify(g)).digest("hex");

export const initial = (g: Graph): State => ({
  node: g.entry,
  transitions: 0,
  repairs: 0,
  retries: 0,
  attempt: 0,
  ms: 0,
  visits: {},
  results: {},
  data: {},
  from: {},
  path: [],
  flaky: [],
});

// `*` stays inside one folder, `**` crosses folders and `{a,b}` matches either. Dotfiles match like any other file.
export function glob(file: string, pattern: string) {
  const known: Record<string, string> = {
    "**/": "(?:.*/)?",
    "**": ".*",
    "*": "[^/]*",
    "?": "[^/]",
    "{": "(?:",
    "}": ")",
  };
  let group = false;
  const source = pattern.replace(/\*\*\/|[*]{1,2}|[?{},.+^$()|]/g, (x) => {
    if (x === "{" || x === "}") group = x === "{";
    return x === "," ? (group ? "|" : ",") : (known[x] ?? "\\" + x);
  });
  return new RegExp("^" + source + "$", "s").test(file);
}
export const matches = (w: When, s: State, changed: string[]) =>
  (!w.changed || changed.some((f) => w.changed!.some((p) => glob(f, p)))) &&
  (!w.failed ||
    w.failed.some((x) => {
      const r = own(s.results, x);
      return !!r && r.outcome !== "pass";
    })) &&
  (!w.state || Object.entries(w.state).every(([k, v]) => own(s.data, k) === v)) &&
  (w.repairs === undefined || s.repairs >= w.repairs);

// Take one edge. The caller supplies what happened and gets back a new state.
export function advance(g: Graph, old: State, outcome: string, result?: Result): State {
  if (old.end) throw Error("verification graph already ended");
  const s = structuredClone(old);
  const name = s.node;
  const node = g.nodes[name];
  const end = (kind: End["result"], reason: string) => {
    s.end = { result: kind, reason };
    return s;
  };
  s.transitions++;
  s.visits[name] = (s.visits[name] ?? 0) + 1;
  s.path.push(name + ":" + outcome);
  delete s.waiting;
  // Shared state describes the files before the repair.
  if (node.type === "repair" && outcome === "changed") (s.data = {}), (s.from = {});
  // After a repair, the changed files can take the walk away from a check that failed before. The graph has then
  // decided that the check no longer applies, so its old failure must not block success or start another repair.
  if (node.type === "branch" && node.when.changed && s.repairs) {
    const past = (from?: string) =>
      follow(g.nodes, from ? [from] : [], (x) => g.nodes[x].type === "repair");
    const ahead = past(edge(node, outcome));
    for (const x of past(edge(node, outcome === "matched" ? "unmatched" : "matched")))
      if (
        !ahead.has(x) &&
        !g.required.includes(x) &&
        (own(s.results, x)?.round ?? Infinity) < s.repairs
      )
        delete s.results[x];
  }
  let retry = false;
  if (node.type === "command") {
    if (!result) throw Error("a command needs a result");
    const { changed: _, state, usage: __, ...kept } = result;
    s.ms += result.ms;
    s.results[name] = { ...kept, round: s.repairs };
    // Values from an earlier run of this check would otherwise outlive a run that failed to set them.
    for (const [k, from] of Object.entries(s.from))
      if (from === name) delete s.data[k], delete s.from[k];
    for (const [k, v] of Object.entries(state ?? {})) (s.data[k] = v), (s.from[k] = name);
    // Another try is only a retry if the first one left the files alone.
    retry =
      !!node.retry?.on.includes(outcome) &&
      s.attempt < node.retry.max &&
      result.revision === result.after;
    if (outcome === "pass" && s.attempt && !s.flaky.includes(name)) s.flaky.push(name);
  }
  const target = retry ? name : edge(node, outcome);
  s.attempt = retry ? s.attempt + 1 : 0;
  if (retry) s.retries++;
  if (!target)
    return end(
      outcome === "error" ? "error" : "failed",
      outcome === "exhausted"
        ? `checks still failed after ${s.repairs} repairs`
        : outcome === "unchanged"
          ? "the model submitted again without changing any files"
          : `${name} ended with ${outcome}`,
    );
  s.node = target;
  const kind = g.nodes[target].type;
  if (kind === "success" || kind === "failure") return s;
  if (s.ms >= g.limits.seconds * 1000)
    return end("limit", `checks used their ${g.limits.seconds} seconds`);
  if (s.transitions >= g.limits.transitions)
    return end("limit", `the graph took its ${g.limits.transitions} steps`);
  return s;
}
// Arriving at a repair either spends one and waits for the model, or takes the exhausted edge.
export function repair(g: Graph, old: State, revision: string): State {
  const node = g.nodes[old.node];
  if (node.type !== "repair") throw Error("not a repair node");
  if (old.repairs >= g.limits.repairs || (own(old.visits, old.node) ?? 0) >= (node.max ?? Infinity))
    return advance(g, old, "exhausted");
  return { ...structuredClone(old), repairs: old.repairs + 1, waiting: revision };
}
// Reaching success is a claim. These are the reasons the recorded evidence does not support it.
export function blockers(g: Graph, s: State, revision: string) {
  const why: string[] = [];
  let proof = false;
  for (const [name, r] of Object.entries(s.results)) {
    if ((g.nodes[name] as CommandNode).advisory) continue;
    if (r.outcome !== "pass") why.push(`${name} last ended with ${r.outcome}`);
    else if (r.revision === revision) proof = true;
    else if (g.required.includes(name)) why.push(`files changed after ${name} started`);
  }
  for (const name of g.required) if (!own(s.results, name)) why.push(name + " never ran");
  if (!why.length && !proof) why.push("files changed after the last passing check started");
  return why;
}
export function finish(g: Graph, old: State, revision: string): State {
  const s = structuredClone(old);
  const node = g.nodes[s.node];
  if (node.type === "failure")
    s.end = { result: "failed", reason: node.message || "reached " + s.node };
  else if (node.type === "success") {
    const why = blockers(g, s, revision);
    s.end = why.length
      ? { result: "failed", reason: "success blocked: " + why.join(", ") }
      : { result: "passed", reason: "reached " + s.node };
  } else throw Error("not an end node");
  return s;
}
