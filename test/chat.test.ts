// Conversations: follow-ups, interrupts, resume and compaction, against a scripted model server.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Chat, type Config } from "../cli/chat.ts";
import { Guard, type Answer } from "../cli/guard.ts";
import { parse } from "../cli/keel.ts";
import { Input } from "../cli/input.ts";
import type { Snapshots } from "../cli/snapshots.ts";
import { Store } from "../cli/store.ts";
import { parseFeatures } from "../features/index.ts";
import { settle, type Message } from "../messages.ts";

type Wire = {
  messages: { role: string; content: string | null; tool_calls?: unknown[] }[];
  tools?: unknown[];
};
type Reply = { content?: string | null; tool_calls?: unknown[] } | (() => void);
let script: Reply[] = [];
let requests: Wire[] = [];
const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const next = script.shift() ?? { content: "script exhausted" };
  if (typeof next === "function") return next();
  const message = { role: "assistant", content: null, ...next };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message, finish_reason: next.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
  );
});
const call = (name: string, args: unknown, id: string) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

let dir: string;
let store: Store;
const start = process.cwd();
const saved = { ...process.env };
const quiet = console.error;
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.RETRY_DELAY_MS = "1";
  console.error = () => {};
});
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-chat-")));
  process.env.KEEL_HOME = path.join(dir, "home");
  fs.mkdirSync(path.join(dir, "project"));
  process.chdir(path.join(dir, "project"));
  store = new Store(process.cwd());
  script = [];
  requests = [];
});
after(() => {
  server.closeAllConnections();
  server.close();
  process.chdir(start);
  process.env = saved;
  console.error = quiet;
});
const config = (extra: Partial<Config> = {}): Config => ({
  model: "fake",
  features: parseFeatures(),
  steps: 20,
  options: { completionPolicy: "none", systemPrompt: { text: "SYSTEM" } },
  ...extra,
});
const roles = (w: Wire) => w.messages.map((m) => m.role).join(" ");

test("a follow-up carries the whole conversation and may edit a file read earlier", async () => {
  fs.writeFileSync("a.txt", "one\n");
  const chat = new Chat(config(), store);
  script = [
    { tool_calls: [call("read", { path: "a.txt" }, "r1")] },
    { content: "It says one." },
    { tool_calls: [call("edit", { path: "a.txt", old_string: "one", new_string: "two" }, "e1")] },
    { content: "Changed." },
  ];
  assert.equal((await chat.send("What is in a.txt?")).output, "It says one.");
  assert.equal((await chat.send("Make it two")).output, "Changed.");
  assert.equal(fs.readFileSync("a.txt", "utf8"), "two\n");
  assert.equal(roles(requests[2]), "system user assistant tool assistant user");
  assert.equal(requests[2].messages.at(-1)!.content, "Make it two");
});

test("a file changed between messages must be read again", async () => {
  fs.writeFileSync("a.txt", "one\n");
  const chat = new Chat(config(), store);
  script = [{ tool_calls: [call("read", { path: "a.txt" }, "r1")] }, { content: "ok" }];
  await chat.send("read");
  fs.writeFileSync("a.txt", "one more\n");
  script = [
    { tool_calls: [call("edit", { path: "a.txt", old_string: "one", new_string: "two" }, "e1")] },
    { content: "ok" },
  ];
  await chat.send("edit");
  assert.match(requests.at(-1)!.messages.at(-1)!.content!, /has changed since/);
  assert.equal(fs.readFileSync("a.txt", "utf8"), "one more\n");
});

test("an interrupt during a command keeps earlier results and a valid history", async () => {
  const chat = new Chat(config(), store);
  script = [
    {
      tool_calls: [
        call("bash", { command: "echo first" }, "b1"),
        call("bash", { command: "touch started; sleep 30" }, "b2"),
        call("bash", { command: "touch never" }, "b3"),
      ],
    },
  ];
  const turn = chat.send("go");
  while (!fs.existsSync("started")) await new Promise((r) => setTimeout(r, 10));
  chat.interrupt();
  assert.equal((await turn).termination, "cancelled");
  script = [{ content: "Fine." }];
  assert.equal((await chat.send("go on")).output, "Fine.");
  const results = requests
    .at(-1)!
    .messages.filter((m) => m.role === "tool")
    .map((m) => m.content);
  assert.match(results[0]!, /^first/);
  assert.match(results[1]!, /may have run in part/);
  assert.match(results[2]!, /^Not run/);
  assert.equal(fs.existsSync("never"), false);
});

test("an interrupt during a model request leaves the message in place", async () => {
  const chat = new Chat(config(), store);
  script = [() => chat.interrupt()];
  assert.equal((await chat.send("one")).termination, "cancelled");
  script = [{ content: "Both." }];
  await chat.send("two");
  assert.deepEqual(
    requests
      .at(-1)!
      .messages.slice(1)
      .map((m) => m.content),
    ["one", "two"],
  );
});

test("a message stopped before it reached the model is still in the conversation", async () => {
  const chat = new Chat(
    config({
      features: parseFeatures("+instructions"),
      options: { ...config().options, coding: { instructions: { control: "harness" } } },
    }),
    store,
  );
  execFileSync("git", ["init", "-q"]);
  fs.writeFileSync("AGENTS.md", "rules");
  chat.tell("The developer undid your changes");
  const sent = chat.send("a long request");
  chat.interrupt();
  await sent.catch(() => {});
  script = [{ content: "ok" }];
  await chat.send("go on");
  const heard = JSON.stringify(requests.at(-1)!.messages);
  assert.match(heard, /undid your changes.*a long request.*go on/s);
  assert.equal(heard.match(/a long request/g)!.length, 1);
});

test("one failed snapshot is reported, and the next message has undo again", async () => {
  let n = 0;
  const snaps = {
    take: async () => {
      if (++n === 3) throw Error("busy");
      return "t" + n;
    },
    nested: async () => new Map(),
  } as unknown as Snapshots;
  const chat = new Chat(config(), store, {}, undefined, snaps);
  script = [{ content: "1" }, { content: "2" }, { content: "3" }];
  await chat.send("one");
  await chat.send("two");
  assert.equal(chat.missed, "last");
  assert.equal(chat.changes.length, 1);
  await chat.send("three");
  assert.equal(chat.missed, "earlier");
  assert.equal(chat.changes.length, 2);
});

test("a deleted nested repository counts as a change", async () => {
  let there = true;
  const snaps = {
    take: async () => "t",
    nested: async () => new Map(there ? [["sub", "1"]] : []),
  } as unknown as Snapshots;
  const chat = new Chat(
    config(),
    store,
    { hooks: [({ phase }) => void (phase === "before_model" && (there = false))] },
    undefined,
    snaps,
  );
  script = [{ content: "gone" }];
  assert.deepEqual((await chat.send("delete it")).nested, ["sub"]);
  assert.equal(chat.missed, undefined);
});

test("an unfinished plan ends with its message", async () => {
  const chat = new Chat(
    config({
      features: parseFeatures("+planning"),
      options: { ...config().options, coding: { planning: { control: "harness" } } },
    }),
    store,
  );
  chat.conversation.coding = {
    scopes: [],
    steps: [
      { title: "x", after: [], done: false },
      { title: "y", after: [1], done: false },
    ],
    memory: [],
    changes: [],
    failures: 0,
  } as never;
  script = [
    {
      tool_calls: [
        call("planning", { action: "set", steps: [{ title: "answer", after: [] }] }, "p1"),
      ],
    },
    { tool_calls: [call("planning", { action: "complete", id: 1 }, "p2")] },
    { content: "4" },
  ];
  assert.equal((await chat.send("What is 2+2?")).output, "4");
});

test("a saved session resumes, is private, and survives a damaged neighbour", async () => {
  const chat = new Chat(config(), store);
  script = [{ tool_calls: [call("bash", { command: "echo hi" }, "b1")] }, { content: "Said hi." }];
  await chat.send("Say hi\nplease");
  fs.writeFileSync(store.file("sessions/broken.json"), "{");
  fs.writeFileSync(
    store.file("sessions/partial.json"),
    JSON.stringify({ version: 1, id: "partial", messages: [] }),
  );
  const [found, ...others] = store.list();
  assert.equal(others.length, 0);
  assert.equal(found.title, "Say hi");
  assert.equal(fs.statSync(store.file(`sessions/${found.id}.json`)).mode & 0o777, 0o600);
  const now = config({
    options: { completionPolicy: "none", systemPrompt: { text: "NEW RULES" } },
  });
  const again = new Chat(now, store, {}, store.load(found.id));
  script = [{ content: "I said hi." }];
  await again.send("What did you do?");
  assert.equal(roles(requests.at(-1)!), "system user assistant tool assistant user");
  assert.equal(requests.at(-1)!.messages[0].content, "NEW RULES");
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].turns, 2);
  assert.throws(() => store.load("../../etc/passwd"), /invalid session id/);
});

test("a session cut off by a crash resumes with every call answered", async () => {
  const messages: Message[] = [
    { role: "system", parts: [] },
    { role: "user", parts: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      parts: [{ type: "tool_call", id: "x", name: "bash", args: { command: "true" } }],
    },
  ];
  settle(messages);
  settle(messages);
  assert.deepEqual(
    messages.map((m) => m.role),
    ["system", "user", "assistant", "tool"],
  );
});

test("a session is on disk before its commands run", async () => {
  const chat = new Chat(config(), store);
  script = [
    {
      tool_calls: [
        call(
          "bash",
          { command: `cp ${JSON.stringify(store.file("sessions"))}/*.json seen.json` },
          "b1",
        ),
      ],
    },
    { content: "ok" },
  ];
  await chat.send("go");
  assert.match(fs.readFileSync("seen.json", "utf8"), /tool_call/);
});

test("compaction keeps the latest request word for word", async () => {
  process.env.CONTEXT_WINDOW = "4000";
  try {
    const chat = new Chat(config(), store);
    script = [{ content: "First done." }];
    await chat.send("FIRST-REQUEST");
    let summaries = 0;
    const big = (id: string) => ({
      tool_calls: [
        call(
          "bash",
          { command: `echo ${id}; head -c 6000 /dev/zero | tr '\\0' 'x' | fold -w 90` },
          id,
        ),
      ],
    });
    script = ["a", "b", "c", "d", "e"].map(big);
    script.push(...Array(8).fill({ content: "Summary or answer." }));
    await chat.send("SECOND-REQUEST exact words");
    for (const r of requests) if (r.messages[0].content!.startsWith("Summarize")) summaries++;
    assert.ok(summaries > 0, "expected a compaction");
    const last = requests.filter((r) => !r.messages[0].content!.startsWith("Summarize")).at(-1)!;
    assert.equal(last.messages.filter((m) => m.content === "SECOND-REQUEST exact words").length, 1);
  } finally {
    delete process.env.CONTEXT_WINDOW;
  }
});

test("a conversation refuses recordings and text mode", async () => {
  await assert.rejects(
    new Chat(config({ features: parseFeatures("-native_tools") }), store).send("x"),
    /native tools/,
  );
  await assert.rejects(
    new Chat(config({ options: { record: "tape.json" } }), store).send("x"),
    /native tools/,
  );
});

test("arguments", () => {
  assert.deepEqual(parse(["-c", "fix", "it"]), {
    print: false,
    latest: true,
    allowUnsandboxed: false,
    message: "fix it",
  });
  assert.equal(parse(["sessions"])!.command, "sessions");
  assert.equal(parse(["--", "--odd"])!.message, "--odd");
  assert.equal(parse(["--help"]), undefined);
  assert.throws(() => parse(["-p"]), /needs a message/);
  assert.throws(() => parse(["--nope"]), /unknown option/);
  assert.throws(() => parse(["-c", "-r", "x"]), /not both/);
});

test("input joins a paste, queues early lines and answers a question with a fresh line", async () => {
  const stream = new PassThrough();
  const input = new Input(() => {}, stream, new PassThrough(), true);
  stream.write("one\ntwo\n");
  assert.equal(await input.next(), "one\ntwo");
  stream.write("one\ntwo\nthree");
  await new Promise((r) => setTimeout(r, 80));
  stream.write("\n");
  assert.equal(await input.next(), "one\ntwo\nthree");
  stream.write("early\n");
  await new Promise((r) => setTimeout(r, 80));
  const answer = input.ask("ok? ");
  stream.write("yes\n");
  assert.equal(await answer, "yes");
  assert.equal(await input.next(), "early");
  stream.write("half a message\\\n");
  assert.equal(input.clear(), true);
  stream.write("cancelled while busy\\\n");
  input.drop();
  stream.write("whole\n");
  assert.equal(await input.next(), "whole");
  const stop = new AbortController();
  const dropped = input.ask("ok? ", stop.signal);
  stop.abort();
  assert.equal(await dropped, undefined);
  const end = input.next();
  input.close();
  assert.equal(await end, undefined);
});

test("SIGTERM ends the command without starting queued messages", async () => {
  const profile = path.join(dir, "p.json");
  fs.writeFileSync(
    profile,
    JSON.stringify({ model: "fake", completionPolicy: "none", features: { cancellation: false } }),
  );
  const cli = fileURLToPath(new URL("../cli/keel.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "--profile", profile], { env: process.env });
  script = [() => setTimeout(() => child.kill("SIGTERM"), 50)];
  child.stdin.write("first\nsecond\n");
  await new Promise((r) => child.on("close", r));
  assert.equal(requests.length, 1);
});

test("the command runs a piped conversation from start to finish", async () => {
  const profile = path.join(dir, "p.json");
  fs.writeFileSync(profile, JSON.stringify({ model: "fake", completionPolicy: "none" }));
  script = [{ content: "Hello one." }, { content: "Hello two." }];
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../cli/keel.ts", import.meta.url)), "--profile", profile],
    {
      env: process.env,
    },
  );
  let out = "",
    err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));
  child.stdin.end("first\nsecond\n/status\n");
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0, err);
  assert.equal(out, "Hello one.\nHello two.\n");
  assert.match(err, /2 requests/);
  assert.match(err, /keel --resume/);
});

test("message counts read well and session times are local", async () => {
  const profile = path.join(dir, "p.json");
  fs.writeFileSync(profile, JSON.stringify({ model: "fake", completionPolicy: "none" }));
  const cli = fileURLToPath(new URL("../cli/keel.ts", import.meta.url));
  const run = async (args: string[], input: string, TZ = "UTC") => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, TZ } });
    let text = "";
    child.stdout.on("data", (b) => (text += b));
    child.stderr.on("data", (b) => (text += b));
    child.stdin.end(input);
    assert.equal(await new Promise((r) => child.on("close", r)), 0, text);
    return text;
  };
  const chat = new Chat(config(), store);
  script = [{ content: "Hello." }];
  await chat.send("hi");
  const updated = "2026-01-01T02:30:00.000Z";
  store.save({ ...store.load(chat.saved.id), updated });

  assert.match(await run(["sessions"], "", "Asia/Kolkata"), / 2026-01-01 08:00  1 message  hi/);
  assert.match(await run(["sessions"], "", "America/New_York"), / 2025-12-31 21:30  1 message  hi/);
  assert.equal(store.load(chat.saved.id).updated, updated);

  const out = await run(
    ["--profile", profile, "--continue"],
    "/status\n/sessions\n",
    "Asia/Kolkata",
  );
  assert.match(out, /: hi \(1 message\)/);
  assert.match(out, /session [\w-]+, 1 message\n/);
  assert.match(out, / 2026-01-01 08:00  1 message  hi/);

  store.save({ ...store.load(chat.saved.id), turns: 2 });
  assert.match(await run(["sessions"], ""), / 2 messages  hi/);
});

test("a declined call never runs and an approved one does, with and without coding tools", async () => {
  const outside = path.join(dir, "outside");
  const scratch = path.join(dir, "scratch");
  fs.mkdirSync(scratch);
  for (const names of [undefined, "native_tools", "native_tools,git,planning", "all,+git"]) {
    for (const allow of [false, true]) {
      for (const f of [outside, outside + ".sh"]) fs.rmSync(f, { force: true });
      const answer: Answer = allow ? { allow } : { allow, message: "not today" };
      let asked = 0;
      const guard = new Guard(
        process.cwd(),
        {},
        process.env,
        scratch,
        async () => (asked++, answer),
      );
      const c = config({ features: parseFeatures(names) });
      c.options.guard = guard;
      const shell = `git tag x; echo ran > ${outside}.sh`;
      const calls = [
        call("bash", { command: shell }, "a"),
        call("write", { path: outside, content: "after" }, "b"),
      ];
      script = [{ tool_calls: calls }, { content: "ok" }];
      requests = [];
      await new Chat(c, store).send("go");
      const label = `${names} ${allow}`;
      assert.equal(asked, 2, label);
      assert.equal(fs.existsSync(outside + ".sh"), allow, label);
      assert.equal(fs.existsSync(outside), allow, label);
      const sent = JSON.stringify(requests.at(-1)!.messages);
      assert.equal(sent.split("not today").length - 1, allow ? 0 : asked, label + sent);
    }
  }
});
