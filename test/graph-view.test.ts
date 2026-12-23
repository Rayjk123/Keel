import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseGraph } from "../features/verification-graph.ts";
import { detect, generate, serve } from "../scripts/graph-view.ts";
import { layout } from "../viewer/graph-layout.js";

const examples = new URL("../examples/verification/", import.meta.url);
const example = (name: string) => JSON.parse(readFileSync(new URL(name, examples), "utf8"));
const cwd = process.cwd(),
  env = { ...process.env },
  fetch = globalThis.fetch;
let dir: string;
let server: ReturnType<typeof serve>;
let port: number;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "keel-view-")));
  server = serve({ project: dir, traces: join(dir, "traces") });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  process.chdir(cwd);
  process.env = { ...env };
  globalThis.fetch = fetch;
  rmSync(dir, { recursive: true, force: true });
});
const post = async (name: string, body: unknown = {}, headers: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-keel-key": server.key, ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
};
const project = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};

test("a generated graph uses the checks the project has and is one that Keel accepts", () => {
  assert.deepEqual(detect(dir).checks, {});
  project({
    "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}',
  });
  assert.deepEqual(detect(dir).checks, {});
  project({
    "package.json": '{"scripts":{"test":"node --test","lint":"eslint ."}}',
    "pnpm-lock.yaml": "",
  });
  const one = detect(dir);
  assert.deepEqual(one, {
    checks: { lint: ["pnpm", "run", "lint"], tests: ["pnpm", "run", "test"] },
    from: ["package.json"],
  });
  project({
    "pyproject.toml": '[tool.ruff]\n[project.optional-dependencies]\ndev = ["pytest"]\n',
    "Cargo.toml": "",
    "go.mod": "",
  });
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests/conftest.py"), "");
  parseGraph(generate(detect(dir).checks));
  rmSync(join(dir, "tests"), { recursive: true });
  const { checks } = detect(dir);
  assert.deepEqual(checks.pyproject_tests, ["python3", "-m", "pytest", "-q"]);
  assert.deepEqual(checks.go_tests, ["go", "test", "./..."]);
  for (const c of [one.checks, checks, { tests: ["make", "test"] }]) {
    const g = parseGraph(generate(c));
    assert.deepEqual(g.required, Object.keys(c));
  }
});
test("every example is drawn without steps on top of each other, and unfinished graphs are still drawn", () => {
  const graphs = readdirSync(examples)
    .filter((f) => f.endsWith(".json"))
    .map(example);
  graphs.push({
    entry: "gone",
    nodes: { a: { type: "command", on: { pass: "missing", fail: "a" } }, b: { type: "repair" } },
  });
  for (const g of graphs) {
    const l = layout(g);
    const all = Object.values(l.nodes) as { x: number; y: number; w: number; h: number }[];
    assert.equal(all.length, Object.keys(g.nodes).length);
    all.forEach((a, i) =>
      all
        .slice(i + 1)
        .forEach((b) =>
          assert.ok(Math.abs(a.x - b.x) >= a.w || Math.abs(a.y - b.y) >= a.h, "steps overlap"),
        ),
    );
    assert.ok(
      !/NaN|undefined|Infinity/.test(
        JSON.stringify(l) + l.edges.map((e: { path: string }) => e.path).join(),
      ),
    );
  }
});
test("only this computer's page, with its key, can use the server", async () => {
  const get = (path: string, host = `127.0.0.1:${port}`) =>
    new Promise<number>((done) =>
      request(
        { port, host: "127.0.0.1", path, headers: { host } },
        (r) => (r.resume(), done(r.statusCode!)),
      ).end(),
    );
  assert.equal(await get("/"), 403);
  assert.equal(await get("/?key=wrong"), 403);
  assert.equal(await get("/?key=" + server.key), 200);
  assert.equal(await get("/?key=" + server.key, "evil.example"), 403);
  assert.equal(await get("/api/project?key=" + server.key), 404);
  assert.equal((await post("project", {}, { "x-keel-key": "x" })).status, 403);
  assert.equal((await post("project", {}, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post("toString")).status, 404);
});
test("saving writes a valid graph inside the project and never over something else", async () => {
  const graph = example("simple.json");
  const first = await post("save", { file: "checks.json", graph });
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "checks.json"), "utf8")), graph);
  assert.equal((await post("save", { file: "checks.json", graph })).status, 409);
  assert.equal(
    (await post("save", { file: "checks.json", graph, was: first.body.was })).status,
    200,
  );
  writeFileSync(join(dir, "checks.json"), JSON.stringify({ ...graph, limits: { repairs: 1 } }));
  assert.match(
    (await post("save", { file: "checks.json", graph, was: first.body.was })).body.error,
    /changed on disk/,
  );
  project({ "package.json": "{}" });
  mkdirSync(join(dir, "folder.json"));
  symlinkSync(tmpdir(), join(dir, "out"));
  symlinkSync(join(dir, "package.json"), join(dir, "link.json"));
  for (const file of [
    "package.json",
    "../x.json",
    "/tmp/x.json",
    "out/x.json",
    "link.json",
    "folder.json",
    "none/x.json",
    "run.sh",
    5,
  ])
    assert.ok((await post("save", { file, graph })).status >= 400, String(file));
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), "{}");
  assert.match(
    (await post("save", { file: "bad.json", graph: { ...graph, entry: "nope" } })).body.error,
    /entry/,
  );
  assert.equal(existsSync(join(dir, "bad.json")), false);
  assert.throws(
    () => serve({ project: dir, traces: dir, open: new URL("simple.json", examples).pathname }),
    /Start this in the folder/,
  );
  assert.throws(
    () => serve({ project: dir, traces: dir, open: join(dir, "package.json") }),
    /not a verification graph/,
  );
  const { graphs } = (await post("project")).body;
  assert.deepEqual(
    graphs.filter((g: { example: boolean }) => !g.example).map((g: { file: string }) => g.file),
    ["checks.json"],
  );
});
test("a run can be drawn from its trace alone, and a metrics trace holds no commands or file names", async () => {
  const argv = [
    process.execPath,
    "-e",
    'if(!require("fs").existsSync("SECRET-FILE"))process.exit(1)',
  ];
  const graph = parseGraph(generate({ tests: argv }));
  for (const mode of ["metrics", "full"]) {
    rmSync(join(dir, "SECRET-FILE"), { force: true });
    process.chdir(dir);
    Object.assign(process.env, {
      TRACE: mode,
      TRACE_DIR: join(dir, "traces", mode),
      MODEL: "fake",
      CONTEXT_WINDOW: "32000",
    });
    const script = [
      "first",
      { name: "bash", arguments: '{"command":"touch SECRET-FILE"}' },
      "second",
    ];
    globalThis.fetch = async () => {
      const next = script.shift();
      const message =
        typeof next === "string" ? { content: next } : { tool_calls: [{ function: next }] };
      return Response.json({
        choices: [{ message, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 1 },
      });
    };
    const r = await execute(nativeAdapter("fake"), "task", 9, parseFeatures("verification_graph"), {
      completionPolicy: "none",
      verificationGraph: graph,
    });
    globalThis.fetch = fetch;
    assert.equal(r.graph!.result, "passed");
    const { runs } = (await post("runs")).body;
    const events = runs[0].events;
    assert.deepEqual(events[0].data.graph.nodes.tests, {
      type: "command",
      on: graph.nodes.tests.type === "command" && graph.nodes.tests.on,
    });
    assert.deepEqual(
      events
        .slice(1)
        .map((e: any) => (e.data.node ? e.data.node + ":" + e.data.outcome : e.data.result)),
      ["tests:fail", "repairing", "repair:changed", "tests:pass", "passed"],
    );
    assert.equal(/SECRET-FILE/.test(JSON.stringify(events)), mode === "full");
  }
});
