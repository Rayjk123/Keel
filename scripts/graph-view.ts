// A local page to draw, edit and generate verification graphs, and to replay runs that used one.
// It never runs a check. Only this computer can reach it, and only with the key in the address it prints.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseGraph } from "../features/verification-graph.ts";
import { load } from "./traces.mjs";

const keel = path.join(import.meta.dirname, "..");
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const print = (graph: unknown) => JSON.stringify(graph, null, 2) + "\n";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
class Refused extends Error {
  status: number;
  constructor(status: number, why: string) {
    super(why);
    this.status = status;
  }
}

// Read the project's own setup and collect the checks it already has. No model is involved.
export function detect(dir: string): { checks: Record<string, string[]>; from: string[] } {
  const checks: Record<string, string[]> = {};
  const from = new Set<string>();
  const add = (file: string, name: string, ...argv: string[]) => {
    if (Object.hasOwn(checks, name))
      name = path.basename(file).split(".")[0].toLowerCase() + "_" + name;
    checks[name] = argv;
    from.add(file);
  };
  const has = (f: string) => existsSync(path.join(dir, f));
  const text = (f: string) => read(path.join(dir, f));
  if (has("package.json")) {
    let scripts: Record<string, unknown> = {};
    try {
      scripts = JSON.parse(text("package.json")).scripts ?? {};
    } catch {}
    const tool = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
        ? "yarn"
        : has("bun.lock") || has("bun.lockb")
          ? "bun"
          : "npm";
    for (const [name, choices] of [
      ["typecheck", ["typecheck", "type-check", "check-types", "tsc"]],
      ["lint", ["lint"]],
      ["tests", ["test"]],
    ] as const) {
      const script = choices.find((c) => typeof scripts[c] === "string");
      if (script && !/no test specified/.test(String(scripts[script])))
        add("package.json", name, tool, "run", script);
    }
  }
  const python = text("pyproject.toml");
  if (/^\[tool\.ruff/m.test(python) || has("ruff.toml"))
    add(python ? "pyproject.toml" : "ruff.toml", "lint", "ruff", "check", ".");
  if (/^\[tool\.mypy/m.test(python) || has("mypy.ini"))
    add(python ? "pyproject.toml" : "mypy.ini", "types", "mypy", ".");
  const pytest =
    ["pytest.ini", "conftest.py", "tests/conftest.py"].find(has) ??
    (/pytest/.test(python) ? "pyproject.toml" : "");
  if (pytest) add(pytest, "tests", "python3", "-m", "pytest", "-q");
  if (has("Cargo.toml")) {
    add("Cargo.toml", "compile", "cargo", "check");
    add("Cargo.toml", "tests", "cargo", "test");
  }
  if (has("go.mod")) {
    add("go.mod", "vet", "go", "vet", "./...");
    add("go.mod", "tests", "go", "test", "./...");
  }
  if (!Object.keys(checks).length && /^test:/m.test(text("Makefile")))
    add("Makefile", "tests", "make", "test");
  return { checks, from: [...from] };
}
// Run every check, then repair everything that failed in one go.
export function generate(checks: Record<string, string[]>) {
  const names = Object.keys(checks);
  const several = names.length > 1;
  const nodes: Record<string, unknown> = {};
  names.forEach((name, i) => {
    const next = names[i + 1] ?? "anything_failed";
    nodes[name] = {
      type: "command",
      argv: checks[name],
      on: several ? { pass: next, fail: next } : { pass: "done", fail: "repair" },
    };
  });
  if (several)
    nodes.anything_failed = {
      type: "branch",
      when: { failed: names },
      on: { matched: "repair", unmatched: "done" },
    };
  nodes.repair = {
    type: "repair",
    message: "Fix the code, not the checks, unless the task asked for different behavior.",
    on: { changed: names[0] },
  };
  nodes.done = { type: "success" };
  return { version: 1, entry: names[0], required: names, nodes };
}

const looksLikeGraph = (text: string) => {
  try {
    const g = JSON.parse(text);
    return (
      g?.version === 1 && typeof g.entry === "string" && !!g.nodes && typeof g.nodes === "object"
    );
  } catch {
    return false;
  }
};
function graphs(dir: string, depth = 2): string[] {
  const found: string[] = [];
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (
      f.name.startsWith(".") ||
      ["node_modules", "traces", "dist", "build", "target", "vendor"].includes(f.name)
    )
      continue;
    const file = path.join(dir, f.name);
    try {
      if (f.isDirectory() && depth) found.push(...graphs(file, depth - 1));
      if (
        f.isFile() &&
        f.name.endsWith(".json") &&
        lstatSync(file).size < 1e6 &&
        looksLikeGraph(read(file))
      )
        found.push(file);
    } catch {} // Skip what cannot be opened.
  }
  return found.sort();
}
async function body(req: IncomingMessage) {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? ""))
    throw new Refused(415, "expected JSON");
  let text = "";
  for await (const chunk of req.setEncoding("utf8"))
    if ((text += chunk).length > 2e6) throw new Refused(413, "too large");
  return JSON.parse(text);
}

export function serve(o: {
  project: string;
  traces: string;
  open?: string;
  key?: string;
}): Server & { key: string } {
  const key = o.key ?? randomBytes(18).toString("base64url");
  const project = realpathSync(o.project);
  const open = o.open && realpathSync(o.open);
  if (open && !open.startsWith(project + path.sep))
    throw Error("Start this in the folder that holds " + open);
  if (open && !looksLikeGraph(read(open))) throw Error(open + " is not a verification graph");
  const asset = (name: string) => readFileSync(path.join(keel, "viewer", name), "utf8");
  // Only a JSON file inside the project, never through a link and never over something that is not a graph.
  const place = (file: unknown) => {
    if (typeof file !== "string" || !file.endsWith(".json") || file.includes("\0"))
      throw new Refused(400, "use a file name that ends in .json");
    const full = path.resolve(project, file);
    let folder: string;
    try {
      folder = realpathSync(path.dirname(full));
    } catch {
      throw new Refused(400, "that folder does not exist");
    }
    if (!(folder + path.sep).startsWith(project + path.sep))
      throw new Refused(400, "the file must be inside the project");
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Refused(400, "that name is a folder or a link");
    return full;
  };
  const check = (graph: unknown) => {
    try {
      parseGraph(graph);
      return {};
    } catch (e) {
      return { error: (e as Error).message.replace(/^verification graph: /, "") };
    }
  };
  const item = (file: string, example = false) => {
    const text = read(file);
    return {
      file: example ? path.basename(file) : path.relative(project, file),
      example,
      graph: JSON.parse(text),
      was: digest(text),
    };
  };
  const api: Record<string, (v: any) => unknown> = {
    "/api/project": () => {
      const own = graphs(project);
      if (open && !own.includes(open) && looksLikeGraph(read(open))) own.unshift(open);
      const examples = path.join(keel, "examples", "verification");
      return {
        project,
        open: open && path.relative(project, open),
        graphs: [
          ...own.map((f) => item(f)),
          ...(project === realpathSync(keel) ? [] : graphs(examples, 0).map((f) => item(f, true))),
        ],
      };
    },
    "/api/check": (v) => check(v.graph),
    "/api/generate": () => {
      const { checks, from } = detect(project);
      if (!Object.keys(checks).length)
        throw new Refused(
          404,
          "Keel found no checks it knows in this project. Open the example simple.json and put your own test command in it.",
        );
      return { graph: generate(checks), from };
    },
    "/api/save": (v) => {
      const { error } = check(v.graph);
      if (error) throw new Refused(400, error);
      const file = place(v.file);
      const old = existsSync(file) ? read(file) : undefined;
      if (old !== undefined && !looksLikeGraph(old))
        throw new Refused(409, "that file exists and is not a verification graph");
      if (old !== undefined && digest(old) !== v.was)
        throw new Refused(
          409,
          v.was
            ? "the file changed on disk since you opened it"
            : "that file already exists. Open it first to change it",
        );
      const text = print(v.graph);
      const temporary = file + "." + randomBytes(6).toString("hex");
      writeFileSync(temporary, text, { flag: "wx" });
      renameSync(temporary, file);
      return { file: path.relative(project, file), was: digest(text) };
    },
    "/api/runs": async () => {
      if (!existsSync(o.traces)) return { runs: [] };
      const runs = await load(o.traces);
      return {
        runs: runs
          .map(({ events, meta, termination, complete }) => ({
            id: meta.run_id,
            started: meta.started,
            model: meta.model,
            task: meta.task,
            termination,
            complete,
            events: events.filter((e: { name: string }) =>
              e.name.startsWith("verification_graph."),
            ),
          }))
          .filter((r) =>
            r.events.some((e: { name: string }) => e.name === "verification_graph.graph"),
          )
          .slice(0, 100),
      };
    },
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, type: string, text: string) =>
      res
        .writeHead(status, {
          "content-type": type + "; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        })
        .end(text);
    try {
      const { port } = server.address() as { port: number };
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const given = Buffer.from(
        String(req.headers["x-keel-key"] ?? url.searchParams.get("key") ?? ""),
      );
      // Checking the host name stops another website from reaching this page under a name of its own.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? ""))
        throw new Refused(403, "wrong host");
      if (given.length !== key.length || !timingSafeEqual(given, Buffer.from(key)))
        throw new Refused(403, "open the full address that Keel printed");
      if (req.method === "GET" && url.pathname === "/") {
        const script =
          asset("graph-layout.js").replace("export function", "function") + asset("graph.js");
        const page = asset("graph.html")
          .replace("/*STYLE*/", () => asset("graph.css"))
          .replace("/*APP*/", () => script);
        return send(200, "text/html", page);
      }
      const run = Object.hasOwn(api, url.pathname) ? api[url.pathname] : undefined;
      if (!run || req.method !== "POST" || !req.headers["x-keel-key"])
        throw new Refused(404, "not found");
      send(200, "application/json", JSON.stringify(await run(await body(req))));
    } catch (e) {
      send(
        e instanceof Refused ? e.status : 500,
        "application/json",
        JSON.stringify({ error: (e as Error).message }),
      );
    }
  });
  return Object.assign(server, { key });
}

function main() {
  const { values, positionals } = parseArgs({
    options: { traces: { type: "string" }, port: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length > 1)
    throw Error("usage: npm run graph:view -- [checks.json] [--traces folder] [--port number]");
  // npm starts scripts in Keel's folder. The graph belongs to the folder the person is in.
  if (process.env.npm_lifecycle_event === "graph:view" && process.env.INIT_CWD)
    process.chdir(process.env.INIT_CWD);
  const port = Number(values.port ?? 4317);
  const server = serve({
    project: process.cwd(),
    traces: path.resolve(values.traces ?? process.env.TRACE_DIR ?? "traces"),
    open: positionals[0] && path.resolve(positionals[0]),
  });
  server.on("listening", () =>
    console.log(
      `Open http://127.0.0.1:${(server.address() as { port: number }).port}/?key=${server.key}\nPress Ctrl-C to stop.`,
    ),
  );
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EADDRINUSE" || values.port) throw e;
    server.listen(0, "127.0.0.1"); // The usual port is taken, so let the system choose one.
  });
  server.listen(port, "127.0.0.1");
}
if (import.meta.main ?? process.argv[1]?.endsWith("graph-view.ts"))
  try {
    main();
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 2;
  }
