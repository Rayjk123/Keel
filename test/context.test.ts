import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { contextManager, managedChat, TRIMMED } from "../features/context-management.ts";
import { ALL, type Features } from "../features/index.ts";
import { resolveWindow } from "../features/context-window.ts";
import { textAdapter } from "../text-mode.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { say, type Message } from "../messages.ts";
import { estimate, newUsage, type Usage } from "../model.ts";
import { COMPACT } from "../prompts.ts";
import { readFile, writeFile } from "../tools.ts";

type Wire = { messages: { role: string; content: string | null }[] };

let replies: (string | { error: string } | { partial: string })[] = [];
let requests: Wire[] = [];

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const reply = replies.shift() ?? "";
  if (typeof reply !== "string" && "error" in reply) {
    res.writeHead(400);
    res.end(reply.error);
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  const message = { role: "assistant", content: typeof reply === "string" ? reply : reply.partial };
  res.end(
    JSON.stringify({
      choices: [{ message, finish_reason: typeof reply === "string" ? "stop" : "length" }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
  );
});

let dir: string;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.RETRY_DELAY_MS = "1";
  console.error = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-context-"));
  process.chdir(dir);
});

after(() => {
  server.close();
  delete process.env.CONTEXT_WINDOW;
});

beforeEach(() => {
  delete process.env.CONTEXT_WINDOW;
  replies = [];
  requests = [];
});

const OFF: Features = { ...ALL, context_management: false };
const SUMMARY = "## Task\nFix the parser.\n\n## Next step\nRun the tests.";

let n = 0;
function turn(lines: number, reasoning = true): Message[] {
  const id = `c${n++}`;
  const output = Array.from(
    { length: lines },
    (_, i) => `line ${i} of the output from step ${id}`,
  ).join("\n");
  return [
    {
      role: "assistant",
      parts: [
        ...(reasoning
          ? [{ type: "reasoning" as const, text: "thinking it through ".repeat(20) }]
          : []),
        { type: "tool_call", id, name: "bash", args: { command: `step ${id}` } },
      ],
    },
    { role: "tool", parts: [{ type: "tool_result", callId: id, output }] },
  ];
}

function history(turns: number, lines = 40, reasoning = true, task = "the task"): Message[] {
  return [
    say("system", "you are a coding agent"),
    say("user", task),
    ...Array.from({ length: turns }, () => turn(lines, reasoning)).flat(),
  ];
}

const measure = (messages: Message[], usage: Usage) =>
  estimate(nativeAdapter("fake"), messages, usage, ALL);
const setWindow = (messages: Message[], usage: Usage, fraction: number) => {
  process.env.CONTEXT_WINDOW = String(Math.ceil(measure(messages, usage) / fraction));
  return Number(process.env.CONTEXT_WINDOW);
};

const outputs = (messages: Message[]) =>
  messages.flatMap((m) => m.parts).flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
const hasReasoning = (m: Message) => m.parts.some((p) => p.type === "reasoning");

describe("trimming", () => {
  test("does nothing below half the window", async () => {
    const usage = newUsage();
    const messages = history(8);
    setWindow(messages, usage, 0.45);
    const before = JSON.stringify(messages);
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    assert.equal(JSON.stringify(messages), before);
    assert.equal(usage.trims, 0);
  });

  test("past half the window, trims down to 40% and keeps the latest results and reasoning whole", async () => {
    const usage = newUsage();
    const messages = history(8);
    const window = setWindow(messages, usage, 0.55);
    const latest = outputs(messages).slice(-3);
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    assert.ok(measure(messages, usage) <= window * 0.4);
    assert.deepEqual(outputs(messages).slice(-3), latest);
    assert.ok(
      messages
        .filter((m) => m.role === "assistant")
        .slice(-3)
        .every(hasReasoning),
    );
    assert.equal(usage.trims, 1);
    assert.equal(requests.length, 0);
  });

  test("drops old reasoning before touching tool output", async () => {
    const usage = newUsage();
    const messages = history(8);
    const window = setWindow(messages, usage, 0.52);
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    assert.ok(measure(messages, usage) <= window * 0.4);
    assert.equal(hasReasoning(messages.filter((m) => m.role === "assistant")[0]), false);
    const trimmed = outputs(messages).filter((o) => o.includes(TRIMMED));
    assert.ok(trimmed.length < outputs(messages).length - 3);
  });

  test("a trimmed result keeps its first lines and its last line", async () => {
    const usage = newUsage();
    const messages = history(8, 40, false);
    setWindow(messages, usage, 0.6);
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    const [first] = outputs(messages).filter((o) => o.includes(TRIMMED));
    const lines = first.split("\n");
    assert.equal(lines.length, 5);
    assert.match(lines[0], /^line 0 /);
    assert.match(lines[3], /\[\.\.\. 36 lines trimmed/);
    assert.match(lines[4], /^line 39 /);
  });

  test("doesn't trim again until 75%, then trims to 65%", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(8);
    const window = setWindow(messages, usage, 0.55);
    await fit(nativeAdapter("fake"), messages, usage);
    while (measure(messages, usage) <= window * 0.6) messages.push(...turn(40));
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.trims, 1);
    while (measure(messages, usage) <= window * 0.76) messages.push(...turn(40));
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.trims, 2);
    assert.ok(measure(messages, usage) <= window * 0.65);
    assert.equal(requests.length, 0);
  });

  test("does nothing when switched off", async () => {
    const usage = newUsage();
    const messages = history(8);
    setWindow(messages, usage, 0.95);
    const before = JSON.stringify(messages);
    await contextManager(OFF)(nativeAdapter("fake"), messages, usage);
    assert.equal(JSON.stringify(messages), before);
    assert.equal(requests.length, 0);
  });
});

describe("compaction", () => {
  test("past 85% with nothing to trim, the task continues from a summary the model writes", async () => {
    const usage = newUsage();
    const messages = history(10, 3, false);
    setWindow(messages, usage, 0.9);
    const latest = structuredClone(messages.slice(-2));
    replies = [SUMMARY];
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].messages.at(-1)!.content, COMPACT);
    assert.ok(!("tools" in requests[0]));
    assert.match(requests[0].messages[0].content!, /Summarize/);
    assert.equal(messages.length, 5);
    assert.deepEqual(messages.slice(0, 2), [
      say("system", "you are a coding agent"),
      say("user", "the task"),
    ]);
    assert.match(
      messages[2].parts[0].type === "text" ? messages[2].parts[0].text : "",
      /summary of the work so far[\s\S]*Fix the parser/,
    );
    assert.deepEqual(messages.slice(3), latest);
    assert.equal(usage.compactions, 1);
    assert.equal(usage.trims, 0);
  });

  test("compacts past 85% even after the trims succeeded", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(8);
    const window = setWindow(messages, usage, 0.55);
    await fit(nativeAdapter("fake"), messages, usage);
    while (measure(messages, usage) <= window * 0.76) messages.push(...turn(40));
    await fit(nativeAdapter("fake"), messages, usage);
    while (measure(messages, usage) <= window * 0.86) messages.push(...turn(2, false));
    replies = [SUMMARY];
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.compactions, 1);
    assert.equal(messages.length, 5);
  });

  test("compacts when the second trim frees some room but can't reach 65%", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(8, 9, false);
    const window = setWindow(messages, usage, 0.55);
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.trims, 1);
    while (measure(messages, usage) <= window * 0.8) messages.push(...turn(9, false));
    assert.ok(measure(messages, usage) < window * 0.85);
    replies = [SUMMARY];
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.trims, 2);
    assert.equal(usage.compactions, 1);
  });

  test("starts the trims over after a compaction", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(10, 3, false);
    setWindow(messages, usage, 0.9);
    replies = [SUMMARY];
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.compactions, 1);
    const bigger = setWindow(messages, usage, 0.1);
    while (measure(messages, usage) <= bigger * 0.55) messages.push(...turn(8, false));
    assert.ok(measure(messages, usage) < bigger * 0.75);
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.trims, 1);
  });

  test("makes the model read files again before changing them", async () => {
    fs.writeFileSync(path.join(dir, "kept.txt"), "v1\n");
    readFile("kept.txt");
    const usage = newUsage();
    const messages = history(10, 3, false);
    setWindow(messages, usage, 0.9);
    replies = [SUMMARY];
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    assert.throws(() => writeFile("kept.txt", "v2\n"), /read the file before/);
  });

  test("leaves the history alone when the summary comes back empty, and stops trying after two", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(10, 3, false);
    setWindow(messages, usage, 0.9);
    const before = JSON.stringify(messages);
    replies = ["", ""];
    await fit(nativeAdapter("fake"), messages, usage);
    await fit(nativeAdapter("fake"), messages, usage);
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(JSON.stringify(messages), before);
    assert.equal(requests.length, 2);
    assert.equal(usage.compactions, 0);
  });

  test("keeps a big latest result after compacting, then trims it once newer results arrive", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = [...history(10, 3, false), ...turn(160, false)];
    const window = setWindow(messages, usage, 0.9);
    const big = outputs(messages).at(-1)!;
    replies = [SUMMARY];
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(usage.compactions, 1);
    assert.equal(outputs(messages).at(-1), big);
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(requests.length, 1);
    messages.push(...turn(3, false), ...turn(3, false), ...turn(3, false));
    await fit(nativeAdapter("fake"), messages, usage);
    assert.ok(outputs(messages).some((o) => o.includes(TRIMMED)));
    assert.ok(measure(messages, usage) <= window * 0.4);
    assert.equal(usage.compactions, 1);
  });

  test("stops compacting when a summary can't get the history under half the window", async () => {
    const usage = newUsage();
    const fit = contextManager(ALL);
    const messages = history(4, 3, false, "a very long task. ".repeat(400));
    setWindow(messages, usage, 0.9);
    replies = [SUMMARY, SUMMARY];
    await fit(nativeAdapter("fake"), messages, usage);
    messages.push(...turn(3, false), ...turn(3, false));
    await fit(nativeAdapter("fake"), messages, usage);
    assert.equal(requests.length, 1);
    assert.equal(usage.compactions, 1);
  });
});

describe("window and accounting", () => {
  test("a cold Ollama model is checked again after loading, then cached; explicit window wins", async (t) => {
    const url = process.env.BASE_URL!;
    process.env.BASE_URL = "http://localhost:11434/v1";
    t.after(() => {
      process.env.BASE_URL = url;
    });
    const usage = newUsage();
    const fetchMock = t.mock.method(globalThis, "fetch", async (url: URL) => {
      assert.equal(url.pathname, "/api/ps");
      return Response.json({
        models: [
          { name: "other", context_length: 64000 },
          ...(usage.steps ? [{ name: "fake:latest", context_length: 32768 }] : []),
        ],
      });
    });
    assert.equal(await resolveWindow("fake", usage), 4096);
    usage.steps++;
    assert.equal(await resolveWindow("fake", usage), 32768);
    assert.equal(await resolveWindow("fake", usage), 32768);
    process.env.CONTEXT_WINDOW = "8000";
    assert.equal(await resolveWindow("fake", usage), 8000);
    assert.equal(fetchMock.mock.callCount(), 2);
  });

  test("rejects invalid windows only when enabled", async () => {
    process.env.CONTEXT_WINDOW = "-1";
    await assert.rejects(
      contextManager(ALL)(nativeAdapter("fake"), history(1), newUsage()),
      /positive integer/,
    );
    await contextManager(OFF)(nativeAdapter("fake"), history(1), newUsage());
  });

  test("includes tool schemas but excludes reasoning that is not replayed", async () => {
    const messages = history(1, 2, false);
    const usage = newUsage();
    const size = measure(messages, usage);
    assert.ok(size > estimate(textAdapter("fake"), messages, usage, ALL));
    messages[2].parts.push({ type: "reasoning", text: "z".repeat(50000) });
    const features = { ...ALL, reasoning_replay: false };
    assert.equal(estimate(nativeAdapter("fake"), messages, usage, features), size);
    process.env.CONTEXT_WINDOW = String(size * 3);
    await contextManager(features)(nativeAdapter("fake"), messages, usage);
    assert.equal(requests.length, 0);
  });
});

const overflow = { error: "maximum context length exceeded" };

describe("recovery and recall", () => {
  test("keeps the first call paired and bounds both requests after a huge single-line result", async () => {
    const messages = history(1, 1, false);
    const result = messages[3].parts[0];
    assert.ok(result.type === "tool_result");
    result.output = "start" + "x".repeat(30000) + "end";
    process.env.CONTEXT_WINDOW = "4096";
    replies = [SUMMARY, "done"];
    const usage = newUsage();
    await managedChat(ALL)(nativeAdapter("fake"), messages, usage);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.ok(JSON.stringify(request).length / 3 < 4096 * 0.9);
      const output = request.messages.find((m) => m.role === "tool");
      assert.match(output!.content!, /^start[\s\S]+end$/);
    }
    assert.deepEqual(
      messages.slice(-2).map((m) => m.role),
      ["assistant", "tool"],
    );
    assert.ok(usage.emergency_trims);
  });

  test("keeps a release ID when two consecutive summaries omit it", async () => {
    const usage = newUsage();
    const messages = history(14, 3, false);
    const first = messages[3].parts[0];
    assert.ok(first.type === "tool_result");
    first.output = "Release ID: LIME-7429";
    const fit = contextManager(ALL);
    for (let i = 1; i <= 2; i++) {
      setWindow(messages, usage, 0.87);
      replies = [SUMMARY];
      await fit(nativeAdapter("fake"), messages, usage);
      assert.equal(usage.compactions, i);
      assert.match(JSON.stringify(messages[2]), /LIME-7429/);
      messages.push(...history(14, 3, false).slice(2));
    }
  });

  for (const bad of [{ partial: "unfinished summary" }, overflow, "x".repeat(30000)]) {
    test(
      "preserves history after " +
        (typeof bad === "string"
          ? "an oversized summary"
          : "partial" in bad
            ? "a cutoff"
            : "a rejected summary"),
      async () => {
        const usage = newUsage();
        const messages = history(12, 3, false);
        const before = structuredClone(messages);
        setWindow(messages, usage, 0.87);
        replies = [bad];
        await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
        assert.deepEqual(messages, before);
        assert.equal(usage.failed_compactions, 1);
      },
    );
  }

  for (const adapter of [nativeAdapter("fake"), textAdapter("fake")]) {
    test("retries a smaller request once in " + adapter.loop.name, async () => {
      const usage = newUsage();
      replies = [overflow, "done"];
      await managedChat(ALL)(adapter, history(2), usage);
      assert.equal(usage.overflow_retries, 1);
      assert.ok(JSON.stringify(requests[1]).length < JSON.stringify(requests[0]).length);
      assert.equal(usage.steps, 1);
    });
  }

  test("does not retry unrelated errors or intervene in the control", async () => {
    replies = [{ error: "unknown model" }, overflow];
    const messages = history(2);
    const before = structuredClone(messages);
    await assert.rejects(
      managedChat(ALL)(nativeAdapter("fake"), messages, newUsage()),
      /unknown model/,
    );
    await assert.rejects(
      managedChat(OFF)(nativeAdapter("fake"), messages, newUsage()),
      /maximum context/,
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(messages, before);
  });

  test("stops before sending a task too large to fit, without clipping it", async () => {
    process.env.CONTEXT_WINDOW = "4096";
    const messages = history(0, 0, false, "x".repeat(20000));
    const before = structuredClone(messages);
    await assert.rejects(
      managedChat(ALL)(nativeAdapter("fake"), messages, newUsage()),
      /cannot fit/,
    );
    assert.equal(requests.length, 0);
    assert.deepEqual(messages, before);
  });
});

test("summary cost is already included in totals and does not calibrate normal requests", async () => {
  const usage = newUsage();
  const messages = history(12, 3, false);
  setWindow(messages, usage, 0.87);
  replies = [SUMMARY, "answer"];
  await managedChat(ALL)(nativeAdapter("fake"), messages, usage);
  assert.equal(requests.length, 2);
  assert.ok("tools" in requests[1]);
  assert.equal(usage.summary_requests, 1);
  assert.equal(usage.summary_input_tokens, 100);
  assert.equal(usage.summary_output_tokens, 20);
  assert.equal(usage.input_tokens, 200);
  assert.equal(usage.output_tokens, 40);
  assert.equal(usage.calibration?.chars, JSON.stringify(requests[1].messages).length);
});

test("trimming keeps a significant line from the middle of an older result", async () => {
  const messages = history(8, 40, false);
  const result = messages[3].parts[0];
  assert.ok(result.type === "tool_result");
  result.output = result.output.replace("line 14", "Build: IRIS-8153");
  const usage = newUsage();
  setWindow(messages, usage, 0.6);
  await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
  assert.ok(result.output.includes(TRIMMED));
  assert.match(result.output, /IRIS-8153/);
});

test("a second overflow stops without a retry loop", async () => {
  replies = [overflow, overflow];
  await assert.rejects(
    managedChat(ALL)(nativeAdapter("fake"), history(2), newUsage()),
    /maximum context/,
  );
  assert.equal(requests.length, 2);
});

test("a configurable context threshold isolates truncation from model summaries", async () => {
  const { Session } = await import("../reliability.ts");
  for (const strategy of ["truncate", "summarize"] as const) {
    const messages = history(10, 100);
    const usage = newUsage();
    const session = new Session(
      usage,
      ALL,
      { context: { control: "harness", strategy, threshold: 0.4 } },
      "task",
      "fake",
    );
    setWindow(messages, usage, 0.48);
    replies = [SUMMARY];
    await contextManager(ALL)(nativeAdapter("fake"), messages, usage);
    if (strategy === "truncate") {
      assert.ok(usage.trims > 0);
      assert.equal(usage.compactions, 0);
      assert.equal(session.lifecycle.totals.context_management, undefined);
    } else {
      assert.equal(usage.trims, 0);
      assert.equal(usage.compactions, 1);
      assert.equal(session.lifecycle.totals.context_management.requests, 1);
      assert.equal(session.lifecycle.totals.context_management.input, 100);
    }
  }
});
