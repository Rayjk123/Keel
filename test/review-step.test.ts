import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../agent.ts";
import { canSandbox } from "../cli/sandbox.ts";
import type { Options } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseGraph } from "../features/verification-graph.ts";
import { originOf } from "../features/workspace.ts";
import type { Conversation } from "../messages.ts";
import { copyProject, describe } from "../scripts/review.ts";
import { command } from "../subprocess.ts";

type Json = Record<string, any>;
const cwd = process.cwd(),
  env = { ...process.env },
  temp = tmpdir();
let root: string, dir: string, server: Server, url: string;
let requests: { model: string; key?: string; text: string; tools: string[] }[];
let script: Record<string, unknown[]>; // What each model says, in order.
const call = (name: string, args: unknown = {}) => ({
  function: { name, arguments: JSON.stringify(args) },
});
const bash = (command: string) => call("bash", { command });
const verdict = (outcome: string, feedback = "") => call("verdict", { outcome, feedback });
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: dir,
    encoding: "utf8",
  });

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(temp, "keel-step-")));
  dir = join(root, "work");
  mkdirSync(dir);
  requests = [];
  script = {};
  server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const wire = JSON.parse(body);
    requests.push({
      model: wire.model,
      key: req.headers.authorization,
      text: JSON.stringify(wire.messages),
      tools: (wire.tools ?? []).map((t: Json) => t.function.name),
    });
    const next = script[wire.model]?.shift() ?? "done";
    if (next === "hang") return;
    const message = typeof next === "string" ? { content: next } : { tool_calls: [next] };
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  writeFileSync(join(dir, "a.js"), "export const half = (n) => n / 2;\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "start");
  process.chdir(dir);
  Object.assign(process.env, {
    TRACE: "off",
    MODEL: "author",
    BASE_URL: url,
    API_KEY: "author-key",
    CONTEXT_WINDOW: "32000",
    RETRY_DELAY_MS: "0",
    TMPDIR: root,
  });
  for (const k of ["USAGE_FILE", "TRACE_DIR", "CRITIC_KEY", "FEATURES"]) delete process.env[k];
});
afterEach(() => {
  process.chdir(cwd);
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});
const graph = (review: Json = {}, node: Json = {}, extra: Json = {}) =>
  parseGraph({
    version: 1,
    entry: "review",
    nodes: {
      review: {
        type: "command",
        review: { model: "critic", ...review },
        on: { pass: "done", fail: node.private ? "no" : "repair" },
        ...node,
      },
      ...(node.private
        ? { no: { type: "failure" } }
        : { repair: { type: "repair", on: { changed: "review" } } }),
      done: { type: "success" },
    },
    ...extra,
  });
const run = (g: ReturnType<typeof graph> | undefined, opts: Options = {}) =>
  execute(nativeAdapter("author"), "Halve a number", 20, parseFeatures("verification_graph"), {
    completionPolicy: "none",
    verificationGraph: g,
    ...opts,
  });
const by = (model: string) => requests.filter((r) => r.model === model);
const leftovers = () => readdirSync(root).filter((f) => f.startsWith("keel-review"));

test("a rejection goes back to the author, who repairs it before the reviewer looks again", async () => {
  script = {
    author: [
      bash("echo '// broken' >> a.js"),
      "Finished.",
      bash("echo '// fixed' >> a.js"),
      "Fixed.",
    ],
    critic: [verdict("fail", "half(3) gives 1.5"), verdict("pass")],
  };
  const r = await run(graph());
  assert.equal(r.termination, "model_finished");
  assert.deepEqual(r.graph!.path, ["review:fail", "repair:changed", "review:pass"]);
  assert.deepEqual(r.graph!.reviews, { requests: 2, input_tokens: 200, output_tokens: 20 });
  assert.match(by("author")[2].text, /review: fail[\s\S]*half\(3\) gives 1\.5/);
  const seen = by("critic")[0];
  for (const x of [/Halve a number/, /Finished\./, /\+\/\/ broken/]) assert.match(seen.text, x);
  assert.ok(seen.tools.includes("verdict") && !by("author")[0].tools.includes("verdict"));
  assert.deepEqual(leftovers(), []);
});
test("the reviewer works in a copy and cannot reach the project, its Git repository or its secrets", {
  skip: !canSandbox(),
}, async () => {
  writeFileSync(join(dir, ".env"), "PASSWORD=hunter2");
  script = {
    author: ["Finished."],
    critic: [
      bash(
        `pwd; ls -a; echo changed > a.js; echo x > new; git log --oneline; cat ${dir}/a.js; echo y > ${dir}/planted; env`,
      ),
      call("read", { path: join(dir, ".env") }),
      verdict("pass"),
    ],
  };
  const r = await run(graph());
  assert.equal(r.graph!.result, "passed");
  assert.match(readFileSync("a.js", "utf8"), /half/);
  assert.equal(existsSync("planted") || existsSync("new"), false);
  const heard = by("critic").at(-1)!.text;
  assert.match(heard, /Before the change/);
  assert.doesNotMatch(heard, /hunter2|author-key/);
  assert.match(heard, /Operation not permitted/);
  assert.equal(git("status", "--porcelain"), "?? .env\n");
});
test("a reviewer without a verdict is asked once more, and then counts as broken and not as an approval", async () => {
  script = { author: ["x"], critic: [bash("true"), verdict("pass")] };
  assert.equal((await run(graph({ steps: 1 }))).graph!.result, "passed");
  script = { author: ["x"], critic: ["Looks fine to me."] };
  assert.equal((await run(graph())).termination, "verification_error");
  script = { author: ["x"], critic: ['{"outcome":"fail","feedback":"no"}'] };
  assert.equal(
    (await run(graph({}, {}, { limits: { repairs: 0 } }))).termination,
    "verification_failed",
  );
});
test("a reviewer that hangs ends as a timeout, and cancelling stops it, without leaving files", async () => {
  script = { author: ["x"], critic: ["hang"] };
  const r = await run(
    parseGraph({
      version: 1,
      entry: "tests",
      nodes: {
        tests: { type: "command", argv: ["true"], on: { pass: "review", fail: "no" } },
        review: {
          type: "command",
          review: { model: "critic" },
          seconds: 2,
          on: { pass: "done", fail: "no", timeout: "late" },
        },
        late: { type: "failure", message: "too slow" },
        no: { type: "failure" },
        done: { type: "success" },
      },
    }),
  );
  assert.deepEqual(r.graph!.path, ["tests:pass", "review:timeout"]);
  const stop = new AbortController();
  script = { author: ["x"], critic: ["hang"] };
  const began = requests.length;
  const waiting = run(graph(), { signal: stop.signal });
  while (by("critic").length < 2 && requests.length < began + 3)
    await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  assert.equal((await waiting).termination, "cancelled");
  assert.deepEqual(leftovers(), []);
});
test("the author's key is never sent to another service", async () => {
  script = { author: ["x"], critic: [verdict("pass")] };
  await run(graph());
  assert.equal(by("critic")[0].key, "Bearer author-key");
  requests = [];
  script = { author: ["x"], critic: [verdict("pass")] };
  await run(graph({ baseUrl: url.replace("127.0.0.1", "localhost") }));
  assert.equal(by("critic")[0].key, "Bearer none");
  requests = [];
  process.env.CRITIC_KEY = "critic-key";
  script = { author: ["x"], critic: [verdict("pass")] };
  await run(graph({ baseUrl: url.replace("127.0.0.1", "localhost"), apiKeyEnv: "CRITIC_KEY" }));
  assert.equal(by("critic")[0].key, "Bearer critic-key");
});
test("replay runs no reviewer, and a private reviewer's reason stays private", async () => {
  script = { author: ["x"], critic: [verdict("fail", "SECRET REASON")] };
  const g = graph({}, { private: true });
  const r = await run(g, { record: join(root, "tape") });
  assert.equal(r.termination, "verification_failed");
  assert.doesNotMatch(readFileSync(join(root, "tape"), "utf8"), /SECRET REASON/);
  requests = [];
  const again = await run(undefined, { replay: join(root, "tape") });
  assert.deepEqual(again.graph, r.graph);
  assert.equal(requests.length, 0);
});
test("reviewer settings are checked before anything runs", () => {
  graph({ connection: "claude-code", effort: "low", steps: 5, instructions: "Check dates." });
  for (const [bad, why] of [
    [{ model: "" }, /model/],
    [{ connection: "x" }, /connection/],
    [{ steps: 0 }, /steps/],
    [{ extra: 1 }, /unknown setting/],
    [{ apiKeyEnv: "a b" }, /apiKeyEnv/],
    [{ baseUrl: "http://a:b@c" }, /baseUrl/],
    [{ baseUrl: "http://a", connection: "claude-code" }, /takes no baseUrl/],
  ] as const)
    assert.throws(() => graph(bad), why);
  assert.throws(() => graph({}, { argv: ["true"] }), /takes no argv/);
});
const status = (at: string) =>
  execFileSync("git", ["status", "--porcelain"], { cwd: at, encoding: "utf8" });
const none = () => false;
test("the copy matches a subfolder of a repository, with deletions, links, dependencies and look-alike folders", async () => {
  for (const d of ["pkg/node_modules/dep", "pkg/credentials", "pkg/traces"])
    mkdirSync(d, { recursive: true });
  for (const f of ["old", "keep", "credentials/index.js", "traces/view.js", ".env"])
    writeFileSync("pkg/" + f, "1");
  writeFileSync(".gitignore", "node_modules\n");
  git("add", ".");
  git("commit", "-qm", "pkg");
  git("remote", "add", "origin", "https://example.com/x");
  writeFileSync("pkg/node_modules/dep/index.js", "1");
  rmSync("pkg/old");
  symlinkSync("keep", "pkg/link");
  process.env.GIT_DIR = join(dir, ".git");
  const { dir: to } = await copyProject(join(dir, "pkg"), root, {
    changed: ["old", "link", ".env"],
  });
  delete process.env.GIT_DIR;
  assert.deepEqual(readdirSync(to).sort(), [
    "credentials",
    "keep",
    "link",
    "node_modules",
    "traces",
  ]);
  assert.ok(existsSync(join(to, "node_modules/dep/index.js")) && existsSync(join(to, "../a.js")));
  assert.equal(status(to), " D pkg/old\n?? pkg/link\n");
  assert.doesNotMatch(
    execFileSync("git", ["log", "-p", "--all"], { cwd: to, encoding: "utf8" }),
    /\.env/,
  );
  assert.match(git("status", "-b", "--porcelain"), /^## (main|master)\n/);
  assert.equal(git("remote"), "origin\n");
});
test("edits from before the run are not shown as part of the change, inside Git or outside it", async () => {
  const at = async (place: string, name: string) => {
    process.chdir(place);
    writeFileSync("a.js", "one\nhalf-finished\n");
    writeFileSync("mine.txt", "draft\n");
    const origin = await originOf(["a.js", "mine.txt"], none);
    writeFileSync("a.js", "one\nhalf-finished\nadded\n");
    writeFileSync("mine.txt", "draft\nmore\n");
    if (origin.commit) git("commit", "-qam", "someone committed it");
    const input = { task: "t", changed: ["a.js", "mine.txt"], origin };
    mkdirSync(join(root, name));
    const { dir: to, known } = await copyProject(place, join(root, name), input);
    const text = await describe(input, to, known);
    assert.match(text, /^\+added$/m);
    assert.match(text, /^\+more$/m);
    assert.doesNotMatch(text, /^\+(half-finished|draft)$/m);
  };
  await at(dir, "one");
  const plain = join(root, "plain");
  mkdirSync(plain);
  await at(plain, "two");
});
test("the starting files keep no secrets, and say which were too large to keep", async () => {
  writeFileSync(".env", "PASSWORD=hunter2");
  writeFileSync("big.txt", "x".repeat(2_100_000));
  rmSync("a.js");
  const origin = await originOf([], none);
  assert.deepEqual([origin.before["a.js"], origin.large], [null, ["big.txt"]]);
  assert.doesNotMatch(JSON.stringify(await originOf([], (f) => f === ".env")), /hunter2/);
});
test("a read-only folder in the project does not cost the verdict", async () => {
  mkdirSync("locked");
  writeFileSync("locked/f", "1");
  chmodSync("locked", 0o555);
  script = { author: ["x"], critic: [verdict("pass")] };
  const r = await run(graph());
  chmodSync("locked", 0o755);
  assert.equal(r.graph!.result, "passed");
  assert.deepEqual(leftovers(), []);
});
test("changes no check has accepted stay visible to the reviewer after someone commits them", async () => {
  const conversation: Conversation = { messages: [], files: new Map() };
  const opts = { conversation };
  script = { author: [bash("echo first >> a.js"), "x"], critic: [verdict("fail", "no")] };
  const g = graph({}, {}, { limits: { repairs: 0 } });
  assert.equal((await run(g, opts)).termination, "verification_failed");
  git("commit", "-qam", "theirs");
  script = { author: [bash("echo second >> a.js"), "y"], critic: [verdict("pass")] };
  assert.equal((await run(g, opts)).graph!.result, "passed");
  assert.match(by("critic").at(-1)!.text, /\+first\\n\+second/);
});
test("the starting version is right for submodule files, line endings, other encodings and large files", async () => {
  writeFileSync(".gitattributes", "*.bat text eol=crlf\n");
  writeFileSync("run.bat", "one\r\ntwo\r\n");
  writeFileSync("latin.txt", Buffer.from([0x63, 0xe9, 10, 0x61, 10]));
  writeFileSync("large.json", "[\n" + "1,\n".repeat(18_000_000) + "1]\n");
  git("add", ".");
  git("commit", "-qm", "more");
  mkdirSync("lib");
  execFileSync("git", ["init", "-q"], { cwd: "lib" });
  writeFileSync("lib/util.js", "old line\n");
  const origin = await originOf(
    ["a.js", "run.bat", "latin.txt", "large.json", "lib/util.js"],
    none,
  );
  assert.deepEqual(Object.keys(origin.before), ["lib/util.js"]);
  writeFileSync("lib/util.js", "old line\nnew line\n");
  writeFileSync("run.bat", "one\r\ntwo\r\nthree\r\n");
  writeFileSync("latin.txt", Buffer.from([0x63, 0xe9, 10, 0x62, 10]));
  writeFileSync("large.json", "[]\n");
  writeFileSync("huge.js", "y".repeat(200_000));
  const input = {
    task: "t",
    changed: ["huge.js", "large.json", "latin.txt", "lib/util.js", "run.bat"],
    origin,
  };
  const { dir: to } = await copyProject(dir, root, input);
  const count = execFileSync("git", ["diff", "--numstat", "HEAD"], { cwd: to, encoding: "utf8" });
  assert.match(count, /^1\t0\trun\.bat$/m);
  assert.match(count, /^1\t0\tlib\/util\.js$/m);
  assert.match(count, /^1\t1\tlatin\.txt$/m);
  assert.match(count, /^1\t18000002\tlarge\.json$/m);
  assert.match(
    await describe({ ...input, changed: ["huge.js"] }, to, true),
    /not shown above[^]*huge\.js/,
  );
});
test("the copy leaves out what it cannot read, its own folder and secrets, says so, and keeps package certificates", async () => {
  mkdirSync("node_modules/ca", { recursive: true });
  writeFileSync("node_modules/ca/cert.pem", "1");
  for (const d of ["closed", "tmp"]) mkdirSync(d);
  for (const f of [".env", "server.key", "closed/f"]) writeFileSync(f, "1");
  chmodSync("closed", 0);
  try {
    const folder = join(dir, "tmp");
    const { dir: to, missing } = await copyProject(dir, folder, { changed: [] });
    assert.deepEqual(missing.sort(), [".env", "closed/", "server.key"]);
    assert.ok(existsSync(join(to, "node_modules/ca/cert.pem")));
    assert.equal(existsSync(join(to, "tmp")), false);
    assert.match(
      await describe({ task: "t", changed: [] }, to, true, undefined, missing),
      /don't report them as missing:\n[^]*server\.key/,
    );
  } finally {
    chmodSync("closed", 0o755);
  }
});
test("the reviewer's commands get no settings of Keel's, cannot read the shared temporary folder, and end with the review", {
  skip: !canSandbox(),
}, async () => {
  writeFileSync(join(root, "other-app"), "PRIVATE-TOKEN");
  process.env.CRITIC_ACCESS = "critic-value";
  script = {
    author: ["x"],
    critic: [
      bash(
        `env; cat ${root}/other-app; cat ../groups; (sleep 61.25 > /dev/null 2>&1 &) ; echo started`,
      ),
      verdict("pass"),
    ],
  };
  assert.equal((await run(graph({ apiKeyEnv: "CRITIC_ACCESS" }))).graph!.result, "passed");
  const heard = by("critic").at(-1)!.text;
  assert.match(heard, /started/);
  assert.doesNotMatch(heard, /PRIVATE-TOKEN|critic-value|KEEL_REVIEW|\\n(BASE_URL|MODEL|TRACE)=/);
  const left = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" });
  assert.doesNotMatch(left, /^sleep 61\.25$/m);
});
test("in a conversation the reviewer hears every request whose changes are still unaccepted", async () => {
  const conversation: Conversation = { messages: [], files: new Map() };
  const g = graph({}, {}, { limits: { repairs: 0 } });
  const ask = (text: string) =>
    execute(nativeAdapter("author"), text, 20, parseFeatures("verification_graph"), {
      completionPolicy: "none",
      verificationGraph: g,
      conversation,
    });
  script = {
    author: [bash("echo 1 >> a.js"), "x", bash("echo 2 >> a.js"), "y", bash("echo 3 >> a.js"), "z"],
    critic: [verdict("fail", "no"), verdict("pass"), verdict("pass")],
  };
  await ask("Add CSV export");
  await ask("ok, go on");
  await ask("Something new");
  const [, second, third] = by("critic");
  assert.match(second.text, /1\. Add CSV export[^]*2\. ok, go on/);
  assert.doesNotMatch(third.text, /CSV export/);
});
test("reviews the model asks for are counted, and the graph command refuses a graph it cannot review", async () => {
  script = { author: [call("verification_graph"), "x"], critic: [verdict("pass")] };
  const r = await run(graph(), { coding: { verification_graph: { control: "model" } } });
  assert.equal(r.graph!.reviews!.requests, 1);
  writeFileSync(
    "g.json",
    JSON.stringify({
      version: 1,
      entry: "r",
      nodes: {
        r: { type: "command", review: { model: "m" }, on: { pass: "d", fail: "n" } },
        d: { type: "success" },
        n: { type: "failure" },
      },
    }),
  );
  const out = await command(
    [process.execPath, join(cwd, "scripts/graph.ts"), "g.json", "--run"],
    20_000,
  );
  assert.equal(out.status, 2);
  assert.match(out.stderr, /graph with a reviewer/);
});
test("a program that asks for time to stop gets it, and is still ended if it does not stop", async () => {
  const js = (code: string) => [
    process.execPath,
    "-e",
    code + ";setInterval(()=>{},1000);console.log('up')",
  ];
  const one = await command(
    js("process.on('SIGTERM',()=>{console.log('cleaned');process.exit(3)})"),
    400,
    undefined,
    undefined,
    { grace: 3000 },
  );
  assert.match(one.stdout, /cleaned/);
  const two = await command(js("process.on('SIGTERM',()=>{})"), 400, undefined, undefined, {
    grace: 300,
  });
  assert.equal(two.signal, "SIGKILL");
});
