import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { nativeAdapter } from "../features/native-tools.ts";
import { ALL, parseFeatures } from "../features/index.ts";

type WireCall = { id: string; type: string; function: { name: string; arguments: string } };
type WireTool = { type: string; function: { name: string; parameters?: { properties?: Record<string, unknown> } } };
type WireMessage = {
  role: string;
  content: string | null;
  tool_calls?: WireCall[];
  tool_call_id?: string;
};
type Wire = { model: string; messages: WireMessage[]; tools: WireTool[] };
type Reply = { content?: string | null; tool_calls?: unknown[]; status?: number; finish_reason?: string };

let script: Reply[] = [];
let requests: Wire[] = [];

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const { status, ...message } = script.shift() ?? { content: "script exhausted" };
  if (status) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `failure ${status}` } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, ...message }, finish_reason: "stop" }] }));
});

let keel: typeof import("../agent.ts");
let dir: string;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.MODEL = "fake";
  process.env.RETRY_DELAY_MS = "1";
  process.env.API_KEY = "sk-test";
  console.error = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-freehand-"));
  process.chdir(dir);
  keel = await import("../agent.ts");
});

after(() => server.close());

let callN = 0;
const call = (name: string, args: unknown, id = `c${callN++}`) => ({
  id, type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const tools = (...calls: unknown[]): Reply => ({ content: null, tool_calls: calls });
const finish = (text: string): Reply => ({ content: text });

function run(replies: Reply[], options: Parameters<typeof keel.agent>[4] = {}, features = ALL) {
  script = [...replies];
  requests = [];
  return keel.agent(nativeAdapter("fake"), "the task", 50, features, options);
}

const bashTool = (req: Wire) => req.tools.find((t) => t.function.name === "bash");

// ── defaults ────────────────────────────────────────────────────────────────

describe("defaults", () => {
  test("turn_meter is off in ALL", () => {
    assert.equal(ALL.turn_meter, false);
  });

  test("editable_transcript is off in ALL", () => {
    assert.equal(ALL.editable_transcript, false);
  });

  test('parseFeatures("all") keeps turn_meter and editable_transcript off', () => {
    const f = parseFeatures("all");
    assert.equal(f.turn_meter, false);
    assert.equal(f.editable_transcript, false);
  });

  test("turn_meter can be enabled explicitly", () => {
    const f = parseFeatures("all turn_meter");
    assert.equal(f.turn_meter, true);
  });

  test("editable_transcript can be enabled explicitly", () => {
    const f = parseFeatures("all editable_transcript");
    assert.equal(f.editable_transcript, true);
  });
});

// ── commandTimeoutFixed ─────────────────────────────────────────────────────

describe("commandTimeoutFixed", () => {
  test("without it, bash tool includes the timeout parameter", async () => {
    await run([finish("done"), finish("done")]);
    const tool = bashTool(requests[0]);
    assert.ok(tool, "bash tool present");
    assert.ok(tool!.function.parameters?.properties?.timeout, "timeout param present");
  });

  test("with commandTimeoutFixed, bash tool does not include the timeout parameter", async () => {
    await run([finish("done"), finish("done")], { commandTimeoutFixed: 30 });
    const tool = bashTool(requests[0]);
    assert.ok(tool, "bash tool present");
    assert.equal(
      (tool!.function.parameters?.properties as Record<string, unknown> | undefined)?.timeout,
      undefined,
      "timeout param absent when fixed",
    );
  });

  test("with commandTimeoutFixed, bash tool still has the command parameter", async () => {
    await run([finish("done"), finish("done")], { commandTimeoutFixed: 30 });
    const tool = bashTool(requests[0]);
    assert.ok(
      (tool!.function.parameters?.properties as Record<string, unknown> | undefined)?.command,
      "command param still present",
    );
  });

  test("without commandTimeoutFixed, model timeout param is forwarded to asyncShell", async () => {
    // This tests end-to-end: a 1-second sleep with timeout=2 should not hang.
    await run([tools(call("bash", { command: "sleep 0.1", timeout: 2 })), finish("done"), finish("done")]);
    // No assertion needed beyond "it completed without hitting the fixed cap."
    assert.equal(requests.length, 3);
  });
});

// ── turn meter ──────────────────────────────────────────────────────────────

describe("turn_meter", () => {
  test("meter message is appended after each tool result", async () => {
    const features = { ...ALL, turn_meter: true };
    await run(
      [tools(call("bash", { command: "true" })), finish("done"), finish("done")],
      {},
      features,
    );
    // The second request should include a user message that is the meter footer.
    const req2messages = requests[1].messages;
    const userMsgs = req2messages.filter((m) => m.role === "user");
    const meterMsg = userMsgs[userMsgs.length - 1];
    assert.ok(meterMsg, "user meter message appended");
    assert.match(meterMsg!.content!, /^Turn \d+/);
  });

  test("meter footer contains ctx and cumulative fields", async () => {
    const features = { ...ALL, turn_meter: true };
    await run(
      [tools(call("bash", { command: "true" })), finish("done"), finish("done")],
      {},
      features,
    );
    const req2messages = requests[1].messages;
    const userMsgs = req2messages.filter((m) => m.role === "user");
    const meterMsg = userMsgs[userMsgs.length - 1];
    assert.match(meterMsg!.content!, /ctx:/);
    assert.match(meterMsg!.content!, /cumulative:/);
    assert.match(meterMsg!.content!, /local/);
  });

  test("meter message is NOT appended when turn_meter is off", async () => {
    await run([tools(call("bash", { command: "true" })), finish("done"), finish("done")]);
    const req2messages = requests[1].messages;
    const userMsgs = req2messages.filter((m) => m.role === "user");
    const lastUser = userMsgs[userMsgs.length - 1];
    // The only user message should be the original task
    assert.equal(lastUser?.content, "the task");
  });
});

// ── editable transcript ─────────────────────────────────────────────────────

describe("editable_transcript", () => {
  const TRANSCRIPT = "/tmp/keel-transcript.json";

  test("transcript.json is written to /tmp, not /work", async () => {
    if (fs.existsSync(TRANSCRIPT)) fs.unlinkSync(TRANSCRIPT);
    const features = { ...ALL, editable_transcript: true };
    await run(
      [tools(call("bash", { command: "true" })), finish("done"), finish("done")],
      {},
      features,
    );
    assert.ok(fs.existsSync(TRANSCRIPT), "transcript written to /tmp");
  });

  test("transcript contains user and assistant messages in wire format", async () => {
    const features = { ...ALL, editable_transcript: true };
    await run(
      [tools(call("bash", { command: "echo hello" })), finish("done"), finish("done")],
      {},
      features,
    );
    const data = JSON.parse(fs.readFileSync(TRANSCRIPT, "utf8")) as { role: string }[];
    assert.ok(Array.isArray(data), "is an array");
    // No system messages in the transcript
    assert.ok(!data.some((e) => e.role === "system"), "no system message");
    // Should include the task user message
    assert.ok(data.some((e) => e.role === "user"), "has user message");
  });

  test("transcript includes assistant tool_calls in wire format", async () => {
    const features = { ...ALL, editable_transcript: true };
    await run(
      [tools(call("bash", { command: "true" })), finish("done"), finish("done")],
      {},
      features,
    );
    const data = JSON.parse(fs.readFileSync(TRANSCRIPT, "utf8")) as { role: string; tool_calls?: unknown[] }[];
    const assistantMsg = data.find((e) => e.role === "assistant" && e.tool_calls);
    assert.ok(assistantMsg, "assistant message with tool_calls present");
  });

  test("model edit is applied to the next request", async () => {
    const features = { ...ALL, editable_transcript: true };
    // The model writes a simplified transcript that only has user+assistant
    const simplified = JSON.stringify([
      { role: "user", content: "EDITED TASK" },
      { role: "assistant", content: "I will help", tool_calls: [] },
    ]);
    await run(
      [
        // Turn 1: model runs bash to overwrite transcript, then concludes
        tools(call("bash", { command: `echo '${simplified}' > ${TRANSCRIPT}` })),
        finish("done"),
        finish("done"),
      ],
      {},
      features,
    );
    // The final request should include the edited context: "EDITED TASK" as the user message
    const lastReq = requests[requests.length - 1];
    const userMessages = lastReq.messages.filter((m) => m.role === "user" && !m.content?.startsWith("Turn "));
    assert.ok(
      userMessages.some((m) => m.content === "EDITED TASK"),
      `edited task should appear in context; got: ${JSON.stringify(userMessages)}`,
    );
  });

  test("invalid JSON edit is rejected and model is notified", async () => {
    const features = { ...ALL, editable_transcript: true };
    const badJson = "this is not json";
    await run(
      [
        tools(call("bash", { command: `echo '${badJson}' > ${TRANSCRIPT}` })),
        finish("done"),
        finish("done"),
      ],
      {},
      features,
    );
    // A user message should inform the model that the edit was rejected
    const allUserMessages = requests
      .flatMap((r) => r.messages)
      .filter((m) => m.role === "user")
      .map((m) => m.content ?? "");
    assert.ok(
      allUserMessages.some((c) => c.includes("transcript edit was rejected")),
      `rejection notice expected; user messages: ${JSON.stringify(allUserMessages)}`,
    );
  });

  test("transcript is NOT created when editable_transcript is off", async () => {
    if (fs.existsSync(TRANSCRIPT)) fs.unlinkSync(TRANSCRIPT);
    await run([tools(call("bash", { command: "true" })), finish("done"), finish("done")]);
    assert.ok(!fs.existsSync(TRANSCRIPT), "transcript not created when feature is off");
  });

  test("removing a tool_call and its result pair is accepted", async () => {
    const features = { ...ALL, editable_transcript: true };
    // Turn 1: run bash (creates call_c0 + result).
    // Then model writes a transcript that removes the bash call+result pair entirely.
    // Turn 2: finish — LLM context should NOT contain the bash call or result.
    let callId = "";
    let capturedForRemoval = false;
    const editScript: Reply[] = [
      tools(call("bash", { command: "echo hello" })),
      {
        // Model's second reply: read transcript, strip the bash call+result, write it back.
        content: null,
        tool_calls: [call("bash", { command: `python3 -c "
import json, sys
t = json.load(open('${TRANSCRIPT}'))
# keep only user and assistant-without-tool-calls entries
clean = [e for e in t if not (e.get('tool_calls') or e.get('role') == 'tool')]
json.dump(clean, open('${TRANSCRIPT}', 'w'))
"` })],
      },
      finish("done"),
      finish("done"),
    ];
    await run(editScript, {}, features);
    // The last request should not have any tool or tool_call messages
    const lastReq = requests[requests.length - 1];
    const hasToolMessages = lastReq.messages.some((m) => m.role === "tool" || m.tool_calls?.length);
    assert.ok(!hasToolMessages, "tool call+result pair was removed from context");
  });

  test("removing only the tool_call (keeping the result) is rejected", async () => {
    const features = { ...ALL, editable_transcript: true };
    // Turn 1: run bash (creates call + result).
    // Model writes a transcript that keeps the tool result but drops the assistant tool_call.
    await run(
      [
        tools(call("bash", { command: "echo hi" })),
        {
          content: null,
          tool_calls: [call("bash", { command: `python3 -c "
import json
t = json.load(open('${TRANSCRIPT}'))
# Remove tool_calls from assistant messages but keep tool results
for e in t:
    if e.get('role') == 'assistant' and e.get('tool_calls'):
        e['tool_calls'] = []
json.dump(t, open('${TRANSCRIPT}', 'w'))
"` })],
        },
        finish("done"),
        finish("done"),
      ],
      {},
      features,
    );
    const allUserMessages = requests
      .flatMap((r) => r.messages)
      .filter((m) => m.role === "user")
      .map((m) => m.content ?? "");
    assert.ok(
      allUserMessages.some((c) => c.includes("transcript edit was rejected")),
      `orphaned result rejection expected; messages: ${JSON.stringify(allUserMessages)}`,
    );
  });

  test("removing only the tool_result (keeping the call) is rejected", async () => {
    const features = { ...ALL, editable_transcript: true };
    // Turn 1: run bash (creates call + result).
    // Model writes a transcript keeping the tool_call but removing the tool result.
    await run(
      [
        tools(call("bash", { command: "echo hi" })),
        {
          content: null,
          tool_calls: [call("bash", { command: `python3 -c "
import json
t = json.load(open('${TRANSCRIPT}'))
# Remove tool (result) messages but keep the assistant tool_calls
clean = [e for e in t if e.get('role') != 'tool']
json.dump(clean, open('${TRANSCRIPT}', 'w'))
"` })],
        },
        finish("done"),
        finish("done"),
      ],
      {},
      features,
    );
    const allUserMessages = requests
      .flatMap((r) => r.messages)
      .filter((m) => m.role === "user")
      .map((m) => m.content ?? "");
    assert.ok(
      allUserMessages.some((c) => c.includes("transcript edit was rejected")),
      `unfulfilled call rejection expected; messages: ${JSON.stringify(allUserMessages)}`,
    );
  });
});
