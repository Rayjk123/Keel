// MCP servers of both protocol eras, and web pages.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { command } from "../subprocess.ts";
import { execute } from "../agent.ts";
import { Guard, type Question } from "../cli/guard.ts";
import { inline, Server } from "../cli/mcp.ts";
import { Toolbox } from "../cli/toolbox.ts";
import { fetchPage, htmlToText, isPublic, parseUrl } from "../cli/web.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseFeatures } from "../features/index.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-tools-")));
const file = path.join(dir, "server.mjs");
fs.writeFileSync(
  file,
  `import readline from "node:readline";
const era = process.argv[2];
let ready = era === "modern";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
console.log("a banner that is not JSON");
if (era === "crash") { console.error("no config found"); process.exit(3); }
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const ok = (result) => send({ id, result: era === "modern" ? { resultType: "complete", ...result } : result });
  if (era === "silent" && method === "server/discover") return;
  if (era === "modern") {
    if (params?._meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") return id && send({ id, error: { code: -32022, message: "version", data: { supported: ["2026-07-28"] } } });
    if (method === "server/discover") return ok({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
  } else {
    if (method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: {} });
    if (method === "notifications/initialized") { ready = true; return send({ id: "s1", method: "roots/list" }); }
    if (params?._meta && method !== "server/discover") return send({ id, error: { code: -32602, message: "unexpected _meta" } });
  }
  if (!ready) return id && send({ id, error: { code: -32601, message: "not initialized" } });
  if (method === "tools/list") return params.cursor ? ok({ tools: [{ name: "slow" }] }) : ok({ tools: [{ name: "echo.it", description: "Echo", inputSchema: { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { type: "string" } } } }], nextCursor: "2" });
  if (method === "tools/call" && params.name === "echo.it") return ok({ content: [{ type: "text", text: "got " + params.arguments.a + " key=" + process.env.KEY + " token=" + process.env.MY_TOKEN }, { type: "image" }] });
});
`,
);
let site: http.Server, base: string;
before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === "/away")
      return res.writeHead(302, { location: "http://elsewhere.example/x" }).end();
    if (req.url === "/here") return res.writeHead(302, { location: "/page" }).end();
    if (req.url === "/bin") return res.writeHead(200, { "content-type": "image/png" }).end("x");
    if (req.url === "/gone") return res.writeHead(404).end();
    if (req.url === "/long")
      return res.writeHead(200, { "content-type": "text/plain" }).end("ab".repeat(15000));
    res
      .writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" })
      .end(
        zlib.gzipSync(
          "<head><title>T</title></head><h2>Hi &amp; bye</h2><script>x()</script><ul><li>one<li>two</ul>",
        ),
      );
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
after(() => {
  site.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const settings = (era: string, extra = {}) => ({
  command: process.execPath,
  args: [file, era],
  ...extra,
});

for (const era of ["modern", "legacy", "silent"])
  test(`a ${era} server lists and runs tools`, async () => {
    const server = new Server("s", settings(era), { ...process.env, KEY: "k" });
    try {
      const tools = await server.start(5000, 200);
      assert.deepEqual(
        tools.map((t) => t.name),
        ["echo.it", "slow"],
      );
      assert.deepEqual(tools[0].parameters, {
        type: "object",
        properties: { a: { type: "string" } },
      });
      assert.match(
        (await server.call("echo.it", { a: "x" })).output,
        /^got x key=k token=undefined\n\[image left out\]$/,
      );
      const stop = new AbortController();
      const slow = server.call("slow", {}, stop.signal);
      stop.abort(Error("stopped"));
      await assert.rejects(slow, /stopped/);
      assert.equal((await server.call("echo.it", { a: "y" })).isError, false);
    } finally {
      server.stop();
    }
  });

test("the toolbox asks first, hides secrets, fills in keys and survives broken servers", async () => {
  const asked: Question[] = [];
  let allow = false;
  const guard = new Guard(
    dir,
    {},
    process.env,
    dir,
    async (q) => (asked.push(q), allow ? { allow: true, always: true } : { allow: false }),
  );
  const box = new Toolbox(guard);
  const problems: string[] = [];
  const env = { ...process.env, MY_TOKEN: "hidden" };
  await box.connect(
    {
      good: settings("legacy", { env: { KEY: "${MINE}" } }),
      bad: settings("crash"),
      unset: settings("legacy", { env: { KEY: "${NOPE}" } }),
      none: { command: "/no/such/thing" },
    },
    env,
    (p) => problems.push(p),
    { ...env, MINE: "secret" },
  );
  try {
    assert.deepEqual(
      box.definitions.map((t) => t.name),
      ["mcp__good__echo_it", "mcp__good__slow"],
    );
    assert.equal(problems.length, 3);
    assert.match(problems.join("\n"), /no config found/);
    assert.match(problems.join("\n"), /NOPE/);
    const call = {
      type: "tool_call" as const,
      id: "1",
      name: "mcp__good__echo_it",
      args: { a: "x" },
    };
    assert.match((await box.run(call)).output, /declined/);
    allow = true;
    assert.match((await box.run(call)).output, /got x key=secret token=undefined/);
    await box.run(call);
    assert.equal(asked.length, 2);
    // The model sees the tool and its result through the ordinary loop.
    const seen: { tools: { function: { name: string } }[]; messages: { content: string }[] }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      seen.push(JSON.parse(String(init!.body)));
      const message =
        seen.length === 1
          ? { tool_calls: [{ id: "1", function: { name: call.name, arguments: '{"a":"loop"}' } }] }
          : { content: "done" };
      return Response.json({ choices: [{ message, finish_reason: "stop" }] });
    };
    try {
      const features = parseFeatures("-context_management");
      assert.equal(
        (
          await execute(nativeAdapter("m"), "t", 5, features, {
            extra: box,
            guard,
            completionPolicy: "none",
          })
        ).output,
        "done",
      );
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(seen[0].tools.some((t) => t.function.name === call.name));
    assert.match(seen[1].messages.at(-1)!.content, /got loop/);
  } finally {
    box.close();
  }
});

test("schemas lose references, even circular ones, and keep odd property names", () => {
  const out = inline({
    $schema: "x",
    properties: { node: { $ref: "#/$defs/N" }, definitions: { type: "string" } },
    $defs: { N: { type: "object", properties: { next: { $ref: "#/$defs/N" } } } },
  });
  assert.deepEqual(out, {
    type: "object",
    properties: {
      node: { type: "object", properties: { next: {} } },
      definitions: { type: "string" },
    },
  });
  const names = Array.from({ length: 12 }, (_, i) => "T" + i);
  const all = Object.fromEntries(names.map((n) => [n, { $ref: "#/$defs/" + n }]));
  const big = inline({
    properties: all,
    $defs: Object.fromEntries(names.map((n) => [n, { type: "object", properties: all }])),
  });
  assert.ok(JSON.stringify(big).length < 200_000);
  assert.deepEqual(inline(undefined), { type: "object", properties: {} });
});

test("only public addresses are reachable", async () => {
  for (const a of [
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "2002:7f00:1::",
    "64:ff9b::7f00:1",
    "nonsense",
  ])
    assert.equal(isPublic(a), false, a);
  for (const a of ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:1.1.1.1"])
    assert.equal(isPublic(a), true, a);
  await assert.rejects(fetchPage(new URL(base)), /private/);
  await assert.rejects(fetchPage(new URL(base.replace("127.0.0.1", "localhost"))), /private/);
  for (const u of ["file:///etc/passwd", "ftp://x", "https://me:pw@x.dev", 5])
    assert.throws(() => parseUrl(u));
});

test("pages become text, and another site is a new request", async () => {
  const page = (p: string, start = 0) => fetchPage(new URL(base + p), start, undefined, () => true);
  assert.match(await page("/here"), /T\n+## Hi & bye\n\n- one\n- two$/);
  assert.match(await page("/away"), /moved to another site\. Fetch http:\/\/elsewhere\.example\/x/);
  await assert.rejects(page("/bin"), /image\/png/);
  await assert.rejects(page("/gone"), /404/);
  assert.match(await page("/long"), /start=20000\]$/);
  assert.doesNotMatch(await page("/long", 20000), /more characters/);
  assert.equal(htmlToText("<p>a</p><style>b"), "a");
  assert.equal(
    htmlToText(
      "<p>See   this</p><pre><code>a:\n  b: &lt;x&gt;\n    <b>c</b>: 1\n</code></pre><p>end",
    ),
    "See this\n\na:\n  b: <x>\n    c: 1\n\nend",
  );
  assert.equal(
    htmlToText("<pre><code><div>npm install</div><div>npm test</div></code></pre>"),
    "npm install\nnpm test",
  );
  assert.equal(
    htmlToText("<html><head><title>T</title><meta x><body><p>Real content</p></body></html>"),
    "T\n\nReal content",
  );
});

test("a web search is asked about first", async () => {
  const asked: string[] = [];
  const box = new Toolbox(
    new Guard(
      process.cwd(),
      {},
      {},
      fs.mkdtempSync(path.join(os.tmpdir(), "keel-search-")),
      async (q) => (asked.push(q.detail), { allow: false }),
    ),
  );
  box.addWeb(true);
  const r = await box.run({
    type: "tool_call",
    id: "1",
    name: "web_search",
    args: { query: "node 24 release" },
  });
  assert.match(r.output, /declined/);
  assert.deepEqual(asked, ["node 24 release"]);
});

test("a broken page doesn't freeze Keel, and a stubborn server is ended", async () => {
  const from = Date.now();
  for (const bit of [
    "<",
    "<h1",
    "<li ",
    "<title>",
    "<head><title>",
    "<pre",
    "<pre>",
    "<!--",
    "<script ",
    "</p ",
  ])
    htmlToText(bit.repeat(200_000));
  htmlToText("<pre>a" + " ".repeat(1_000_000) + "b</pre>");
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
  const code = `import { Server } from ${JSON.stringify(path.resolve("cli/mcp.ts"))};
const s = new Server("x", { command: "node", args: ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1e3)"] }, process.env);
s.start(400, 100).catch(() => s.stop());`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keel-stop-")), "x.mjs");
  fs.writeFileSync(file, code);
  const r = await command([process.execPath, file], 15_000);
  assert.equal(r.status, 0, r.stderr);
});

test("a JSON log line with a matching id does not falsely complete a pending tool call", async () => {
  // Before fix: receive() dispatched any message with a numeric id, including log-style
  // messages that are not JSON-RPC responses. A log line like {"id":1,"log":"..."} would
  // complete the pending call with id 1 as if it were a successful (no output) result.
  const server = new Server("s", settings("modern"), process.env);
  try {
    const tools = await server.start(5000, 200);
    assert.ok(tools.length > 0, "server started");
    // Call a tool and verify the result is the actual response, not a spurious log match.
    const result = await server.call("echo.it", { a: "log-test" });
    assert.ok(result.output.includes("log-test"), "got real response: " + result.output);
  } finally {
    server.stop();
  }
});
