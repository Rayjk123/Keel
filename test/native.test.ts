import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { nativeAdapter } from "../features/native-tools.ts";
import { textAdapter } from "../text-mode.ts";

type WireCall = { id: string; type: string; function: { name: string; arguments: string } };
type WireMessage = {
  role: string;
  content: string | null;
  tool_calls?: WireCall[];
  tool_call_id?: string;
  reasoning?: string;
  reasoning_details?: unknown;
};
type Wire = {
  model: string;
  messages: WireMessage[];
  tools: { type: string; function: { name: string } }[];
};
type Reply = {
  content?: string | null;
  tool_calls?: unknown[];
  status?: number;
  drop?: boolean;
  error?: string;
  stream?: boolean;
  finish_reason?: string;
  reasoning?: string | null;
  reasoning_details?: unknown;
};

let script: Reply[] = [];
let requests: Wire[] = [];
let auth: (string | undefined)[] = [];

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  auth.push(req.headers.authorization);
  const { status, drop, error, stream, finish_reason, ...message } = script.shift() ?? {
    content: "script exhausted",
  };
  if (drop) {
    req.socket.destroy();
    return;
  }
  if (error && stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ error: { message: error } })}\n\n`);
    return;
  }
  if (status) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: error ?? `failure ${status}` } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: null, ...message }, finish_reason }],
    }),
  );
});

let keel: typeof import("../agent.ts");
let dir: string;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.MODEL = "fake";
  process.env.RETRY_DELAY_MS = "1";
  process.env.API_KEY = "sk-test-key";
  console.error = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-native-"));
  process.chdir(dir);
  keel = await import("../agent.ts");
});

after(() => server.close());

let callN = 0;
const call = (name: string, args: unknown, id = `c${callN++}`) => ({
  id,
  type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const tools = (...calls: unknown[]): Reply => ({ content: null, tool_calls: calls });
const finish = (text: string): Reply => ({ content: text });
const end = (text: string): Reply[] => [finish(text), finish(text)];

function run(replies: Reply[], maxSteps?: number) {
  script = [...replies];
  requests = [];
  return keel.agent(nativeAdapter("fake"), "the task", maxSteps);
}

const toolMessages = (n: number) => requests[n].messages.filter((m) => m.role === "tool");

describe("request", () => {
  test("sends all five tools as functions", async () => {
    await run(end("done"));
    assert.deepEqual(
      requests[0].tools.map((t) => [t.type, t.function.name]),
      [
        ["function", "bash"],
        ["function", "read"],
        ["function", "write"],
        ["function", "edit"],
        ["function", "patch"],
      ],
    );
  });

  test("starts with the native system prompt and the task", async () => {
    await run(end("done"));
    const [system, user] = requests[0].messages;
    assert.equal(system.role, "system");
    assert.match(system.content!, /reply without calling a tool/);
    assert.doesNotMatch(system.content!, /```bash/);
    assert.deepEqual(user, { role: "user", content: "the task" });
    assert.equal(requests[0].model, "fake");
  });
});

describe("authentication", () => {
  test("sends API_KEY as a bearer token on every request", async () => {
    auth = [];
    await run([tools(call("bash", { command: "true" })), ...end("ok")]);
    assert.deepEqual(auth, ["Bearer sk-test-key", "Bearer sk-test-key", "Bearer sk-test-key"]);
  });
});

describe("finishing", () => {
  test("a reply without tool calls is confirmed once, then ends the run", async () => {
    assert.equal(await run([finish("Working on it."), finish("All fixed.")]), "All fixed.");
    assert.equal(requests.length, 2);
    const nudge = requests[1].messages.at(-1)!;
    assert.equal(nudge.role, "user");
    assert.match(nudge.content!, /replied without calling a tool/);
    assert.equal(requests[1].messages.at(-2)!.content, "Working on it.");
  });

  test("a tool call after the nudge carries on, and the next text reply is confirmed again", async () => {
    const result = await run([
      finish("Let me check."),
      tools(call("bash", { command: "true" })),
      finish("Done."),
      finish("Really done."),
    ]);
    assert.equal(result, "Really done.");
    assert.equal(requests.length, 4);
  });

  test("falls back to the first summary when the confirming reply is empty", async () => {
    assert.equal(await run([finish("Summary here."), { content: "" }]), "Summary here.");
  });

  test("two empty replies still end the run", async () => {
    assert.equal(await run([{ content: "" }, { content: "" }]), "finished without a summary");
  });

  test("a cut-off reply is not run or confirmed, and the model is told it was cut off", async () => {
    const marker = path.join(dir, "cut-off-ran");
    const cut = { ...tools(call("bash", { command: `touch ${marker}` })), finish_reason: "length" };
    assert.equal(
      await run([
        finish("Half a summary"),
        { content: "", finish_reason: "length" },
        cut,
        ...end("Done."),
      ]),
      "Done.",
    );
    assert.equal(fs.existsSync(marker), false);
    assert.equal(requests.length, 5);
    for (const n of [2, 3])
      assert.match(requests[n].messages.at(-1)!.content!, /output token limit and was cut off/);
    assert.match(requests[4].messages.at(-1)!.content!, /replied without calling a tool/);
  });

  test("stops at the step limit", async () => {
    const result = await run(Array(10).fill(tools(call("bash", { command: "true" }))), 3);
    assert.equal(result, "stopped: step limit reached");
    assert.equal(requests.length, 3);
  });
});

describe("reasoning", () => {
  const details = [
    { type: "reasoning.text", text: "", signature: "c2ln" },
    { type: "reasoning.encrypted", data: "AAEC" },
  ];

  test("replays the reasoning text and details unchanged on the assistant message that carried them", async () => {
    await run([
      {
        ...tools(call("bash", { command: "true" }, "t")),
        reasoning: "Run it.",
        reasoning_details: details,
      },
      ...end("ok"),
    ]);
    const assistant = requests[1].messages[2];
    assert.equal(assistant.reasoning, "Run it.");
    assert.deepEqual(assistant.reasoning_details, details);
    assert.equal(assistant.tool_calls![0].id, "t");
  });

  test("replays the reasoning of a reply without tool calls", async () => {
    await run([{ content: "Done.", reasoning: "Looks finished." }, finish("Done.")]);
    assert.equal(requests[1].messages.at(-2)!.reasoning, "Looks finished.");
  });

  test("keeps details whose reasoning text is empty", async () => {
    await run([
      { ...tools(call("bash", { command: "true" })), reasoning: "", reasoning_details: details },
      ...end("ok"),
    ]);
    const assistant = requests[1].messages[2];
    assert.equal("reasoning" in assistant, false);
    assert.deepEqual(assistant.reasoning_details, details);
  });

  test("sends no reasoning fields when the reply had none, or only empty ones", async () => {
    const empty = {
      ...tools(call("bash", { command: "true" })),
      reasoning: "",
      reasoning_details: null,
    };
    const none = { ...tools(call("bash", { command: "true" })), reasoning_details: [] };
    await run([none, empty, ...end("ok")]);
    for (const m of requests[2].messages)
      assert.ok(!("reasoning" in m) && !("reasoning_details" in m));
  });

  test("a cut-off reply's reasoning is not replayed", async () => {
    await run([
      { content: "", reasoning: "lost", reasoning_details: details, finish_reason: "length" },
      ...end("ok"),
    ]);
    for (const m of requests[1].messages)
      assert.ok(!("reasoning" in m) && !("reasoning_details" in m));
  });
});

describe("tool calls", () => {
  test("runs a call and sends the result back as a tool message with the same id", async () => {
    await run([tools(call("bash", { command: "echo hi" }, "abc")), ...end("ok")]);
    const history = requests[1].messages;
    const assistant = history[2];
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.content, null);
    assert.deepEqual(assistant.tool_calls, [
      {
        id: "abc",
        type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) },
      },
    ]);
    assert.deepEqual(history[3], {
      role: "tool",
      tool_call_id: "abc",
      content: "hi\n[exit code: 0]",
    });
  });

  test("runs several calls from one reply in order, each answered by id", async () => {
    await run([
      tools(
        call("write", { path: "a.txt", content: "one\n" }, "w"),
        call("read", { path: "a.txt" }, "r"),
      ),
      ...end("ok"),
    ]);
    const results = toolMessages(1);
    assert.deepEqual(
      results.map((m) => m.tool_call_id),
      ["w", "r"],
    );
    assert.match(results[0].content!, /Created a\.txt/);
    assert.equal(results[1].content, "     1\tone");
  });

  test("keeps the reply's text next to its tool calls", async () => {
    await run([
      { content: "Let me look.", tool_calls: [call("bash", { command: "true" }, "t")] },
      ...end("ok"),
    ]);
    assert.equal(requests[1].messages[2].content, "Let me look.");
  });

  test("a final reply after tool calls is part of the history", async () => {
    await run([
      tools(call("bash", { command: "true" })),
      tools(call("bash", { command: "true" })),
      ...end("ok"),
    ]);
    assert.equal(requests.length, 4);
    assert.equal(requests[2].messages.length, 6);
  });

  test("invalid JSON arguments get an error result and the run continues", async () => {
    const result = await run([tools(call("bash", "{not json", "bad")), ...end("recovered")]);
    assert.equal(result, "recovered");
    const [toolMsg] = toolMessages(1);
    assert.equal(toolMsg.tool_call_id, "bad");
    assert.match(toolMsg.content!, /not valid JSON/);
    assert.equal(requests[1].messages[2].tool_calls![0].function.arguments, "{not json");
  });

  test("an unknown tool gets an error result", async () => {
    await run([tools(call("browse", { url: "x" })), ...end("ok")]);
    assert.match(toolMessages(1)[0].content!, /unknown tool "browse"/);
  });

  test("a failing tool gets an error result and the run continues", async () => {
    await run([tools(call("read", { path: "missing.txt" })), ...end("ok")]);
    assert.match(toolMessages(1)[0].content!, /^error: file not found/);
  });

  test("accepts arguments sent as an object instead of a JSON string", async () => {
    await run([
      {
        tool_calls: [
          {
            id: "o",
            type: "function",
            function: { name: "bash", arguments: { command: "echo obj" } },
          },
        ],
      },
      ...end("ok"),
    ]);
    assert.equal(toolMessages(1)[0].content, "obj\n[exit code: 0]");
  });

  test("gives an id to a call that arrives without one", async () => {
    await run([
      {
        tool_calls: [
          { type: "function", function: { name: "bash", arguments: '{"command":"true"}' } },
        ],
      },
      ...end("ok"),
    ]);
    const id = requests[1].messages[2].tool_calls![0].id;
    assert.ok(id);
    assert.equal(toolMessages(1)[0].tool_call_id, id);
  });

  test("treats missing arguments as an empty object", async () => {
    await run([
      { tool_calls: [{ id: "e", type: "function", function: { name: "read" } }] },
      ...end("ok"),
    ]);
    assert.match(toolMessages(1)[0].content!, /missing required argument "path"/);
  });
});

describe("end to end", () => {
  test("the model reads, edits and checks a file, then finishes", async () => {
    fs.writeFileSync(path.join(dir, "calc.py"), "def add(a, b):\n    return a - b\n");
    const result = await run([
      tools(call("read", { path: "calc.py" })),
      tools(
        call("edit", { path: "calc.py", old_string: "return a - b", new_string: "return a + b" }),
      ),
      tools(call("bash", { command: "python3 -c 'import calc; print(calc.add(2, 3))'" })),
      ...end("Fixed add."),
    ]);
    assert.equal(result, "Fixed add.");
    assert.equal(
      fs.readFileSync(path.join(dir, "calc.py"), "utf8"),
      "def add(a, b):\n    return a + b\n",
    );
    assert.equal(toolMessages(3).at(-1)!.content, "5\n[exit code: 0]");
  });

  test("the model must read a file before replacing it", async () => {
    fs.writeFileSync(path.join(dir, "keep.txt"), "important\n");
    await run([
      tools(call("write", { path: "keep.txt", content: "clobbered\n" })),
      tools(call("read", { path: "keep.txt" })),
      tools(call("write", { path: "keep.txt", content: "replaced\n" })),
      ...end("ok"),
    ]);
    assert.match(toolMessages(1)[0].content!, /read the file before you replace it/);
    assert.match(toolMessages(3).at(-1)!.content!, /^Overwrote keep\.txt/);
    assert.equal(fs.readFileSync(path.join(dir, "keep.txt"), "utf8"), "replaced\n");
  });

  test("the model applies a patch across two files", async () => {
    fs.writeFileSync(path.join(dir, "x.py"), "X = 1\n");
    await run([
      tools(call("read", { path: "x.py" })),
      tools(
        call("patch", {
          patch:
            "*** Begin Patch\n*** Update File: x.py\n-X = 1\n+X = 2\n*** Add File: y.py\n+Y = 3\n*** End Patch",
        }),
      ),
      ...end("ok"),
    ]);
    assert.equal(fs.readFileSync(path.join(dir, "x.py"), "utf8"), "X = 2\n");
    assert.equal(fs.readFileSync(path.join(dir, "y.py"), "utf8"), "Y = 3\n");
    assert.equal(toolMessages(2).at(-1)!.content, "Applied patch: updated x.py, added y.py");
  });
});

describe("model errors", () => {
  test("retries a server error and carries on", async () => {
    const result = await run([
      { status: 500 },
      tools(call("bash", { command: "true" })),
      { status: 503 },
      ...end("ok"),
    ]);
    assert.equal(result, "ok");
    assert.equal(requests.length, 5);
  });

  test("retries a rate limit", async () => {
    assert.equal(await run([{ status: 429 }, ...end("ok")]), "ok");
  });

  test("stops cleanly after the retries run out", async () => {
    const result = await run([
      { status: 500 },
      { status: 500 },
      { status: 500 },
      { status: 500 },
      ...end("never"),
    ]);
    assert.match(result, /^stopped: the model request failed: 500 .*failure 500/);
    assert.equal(requests.length, 4);
  });

  test("names the cause of a failed connection", async () => {
    const result = await run([
      { drop: true },
      { drop: true },
      { drop: true },
      { drop: true },
      ...end("never"),
    ]);
    assert.match(
      result,
      /^stopped: the model request failed: TypeError: fetch failed \(\w+Error: .+\)$/,
    );
  });

  test("does not retry a request the server rejects", async () => {
    const result = await run([{ status: 400 }, ...end("never")]);
    assert.match(result, /^stopped: the model request failed: 400/);
    assert.equal(requests.length, 1);
  });

  test("the text adapter stops cleanly too", async () => {
    script = [{ status: 400 }];
    requests = [];
    assert.match(
      await keel.agent(textAdapter("fake"), "task"),
      /^stopped: the model request failed: 400/,
    );
  });
});

describe("nativeAdapter.fromWire", () => {
  const parse = (message: Reply) => nativeAdapter("m").fromWire({ choices: [{ message }] });

  test("turns tool calls into tool_call parts with parsed arguments", () => {
    const msg = parse({ content: "Plan.", tool_calls: [call("read", { path: "a" }, "1")] });
    assert.deepEqual(msg.parts, [
      { type: "text", text: "Plan." },
      { type: "tool_call", id: "1", name: "read", args: { path: "a" } },
    ]);
  });

  test("drops format tokens that leak into a tool name", () => {
    const msg = parse({
      content: null,
      tool_calls: [call("bash<|channel|>analysis", { command: "ls" }, "1")],
    });
    assert.deepEqual(msg.parts, [
      { type: "tool_call", id: "1", name: "bash", args: { command: "ls" } },
    ]);
  });

  test("stores reasoning as one part ahead of the text and tool calls", () => {
    const details = [{ type: "reasoning.text", text: "Look.", signature: "s" }];
    const msg = parse({
      content: "Plan.",
      tool_calls: [call("read", { path: "a" }, "1")],
      reasoning: "Look.",
      reasoning_details: details,
    });
    assert.deepEqual(msg.parts, [
      { type: "reasoning", text: "Look.", opaque: details },
      { type: "text", text: "Plan." },
      { type: "tool_call", id: "1", name: "read", args: { path: "a" } },
    ]);
  });

  test("a plain reply is text only", () => {
    assert.deepEqual(parse({ content: "just talking" }).parts, [
      { type: "text", text: "just talking" },
    ]);
  });

  test("a fenced bash block in plain text is not a tool call", () => {
    assert.ok(parse({ content: "```bash\nls\n```" }).parts.every((p) => p.type !== "tool_call"));
  });
});

describe("a tool call the server could not parse", () => {
  const error = `error parsing tool call: raw='{"command":"printf 1234567890123456789012345678901234567890 secret-text"]}', err=invalid character ']' after object key:value pair`;
  const bad: Reply = { status: 500, error };
  const notes = (n: number) =>
    requests[n].messages.filter((m) => m.role === "user" && /not valid JSON/.test(m.content!));

  test("tells the model what was wrong and carries on", async () => {
    assert.equal(await run([bad, tools(call("bash", { command: "true" })), ...end("ok")]), "ok");
    assert.equal(requests.length, 4);
    assert.equal(notes(0).length, 0);
    assert.match(
      notes(1)[0].content!,
      /nothing ran: invalid character '\]' after object key:value pair\. It began with \{"command":"printf \d+\n/,
    );
    assert.doesNotMatch(JSON.stringify(requests[1]), /secret-text/);
  });

  test("reads the same error from a stream", async () => {
    assert.equal(await run([{ error, stream: true }, ...end("ok")]), "ok");
    assert.equal(notes(1).length, 1);
  });

  test("keeps one note while the model keeps failing, then stops after four", async () => {
    assert.match(
      await run([bad, bad, bad, bad, ...end("never")]),
      /^stopped: the model request failed: 500/,
    );
    assert.equal(requests.length, 4);
    assert.equal(notes(3).length, 1);
    assert.match(notes(3)[0].content!, /3 times in a row/);
  });

  test("starts counting again after a good reply", async () => {
    const good = () => tools(call("bash", { command: "true" }));
    assert.equal(await run([bad, bad, bad, good(), bad, bad, bad, good(), ...end("ok")]), "ok");
  });

  test("leaves other server errors to the normal retries", async () => {
    assert.equal(
      await run([{ status: 500, error: "the tool said: error parsing tool call" }, ...end("ok")]),
      "ok",
    );
    assert.equal(notes(1).length, 0);
  });

  test("asks for a bash block in text mode", async () => {
    script = [
      bad,
      finish("```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```"),
      finish("```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\n```"),
    ];
    requests = [];
    await keel.agent(textAdapter("fake"), "the task");
    assert.match(notes(1)[0].content!, /one ```bash block/);
    assert.equal(requests.length, 2);
  });
});
