import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  mkdtempSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { execute, parseArgs } from "../agent.ts";
import { configure, profile, type Options } from "../config.ts";
import { ALL, parseFeatures } from "../features/index.ts";
import { nativeAdapter, adapterFor } from "../features/native-tools.ts";
import { retryDelay } from "../model.ts";
import { failureClass } from "../reliability.ts";

const tmp = mkdtempSync(join(tmpdir(), "keel-tests-"));
const old = globalThis.fetch,
  env = { ...process.env };
const reply = (content = "done", calls: unknown[] = [], finish = "stop") => ({
  choices: [
    {
      message: { content, tool_calls: calls, reasoning: "omitted-reasoning" },
      finish_reason: finish,
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 3 },
});
const call = (command: string) => ({
  id: "one",
  type: "function",
  function: { name: "bash", arguments: JSON.stringify({ command }) },
});
const bash = (command: string) => reply("", [call(command)]);
const fixture = (entries: unknown[]) => {
  const file = join(tmp, "fixture.json");
  writeFileSync(file, JSON.stringify({ version: 1, model: "mock", task: "task", entries }));
  return file;
};
const answer = { kind: "model", purpose: "agent", reply: reply() };
function serve(...responses: unknown[]) {
  globalThis.fetch = async () => {
    if (!responses.length) throw Error("unexpected request");
    const next = responses.shift();
    return next instanceof Response ? next : Response.json(next);
  };
}
const run = (options: Options = {}, steps = 10, f = ALL) =>
  execute(nativeAdapter("mock"), "task", steps, f, options);
beforeEach(() => {
  Object.assign(process.env, {
    MODEL: "mock",
    TRACE: "off",
    BASE_URL: "http://localhost:8000/v1",
    RETRY_DELAY_MS: "0",
    CONTEXT_WINDOW: "32768",
  });
  delete process.env.USAGE_FILE;
});
afterEach(() => {
  globalThis.fetch = old;
  process.env = { ...env };
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test("profiles reject typos, invalid endpoint, limits and verification shape", () => {
  for (const bad of [
    null,
    { env: {} },
    { model: 1 },
    { baseUrl: "file:///tmp" },
    { maxSteps: 0 },
    { trace: "raw" },
    { features: { typo: true } },
    { features: { streaming: "false" } },
    { verify: "npm test" },
    { limits: { tokens: 0 } },
    { limits: { costUsd: 1 } },
    { loopRepeats: 1 },
  ])
    assert.throws(() => profile(bad));
  for (const name of ["devstral", "qwen", "gpt-oss"]) {
    const env: NodeJS.ProcessEnv = {};
    const config = configure(["--config", "profiles/" + name + ".json", "task"], env);
    assert.ok(env.MODEL);
    assert.equal(config.steps, 60);
    assert.equal(parseFeatures(config.features).reasoning_replay, name === "gpt-oss");
  }
});

test("environment and explicit disable override profile, options after task remain text", () => {
  const env = { MODEL: "override", MAX_STEPS: "21", FEATURES: "+reasoning_replay" };
  const config = configure(
    ["--config=profiles/qwen.json", "--disable-features", "streaming", "task", "--config", "x"],
    env,
  );
  assert.equal(env.MODEL, "override");
  assert.equal(config.steps, 21);
  const parsed = parseArgs(config.rest, config.features);
  assert.ok(parsed.features.reasoning_replay);
  assert.ok(!parsed.features.streaming);
  assert.equal(parsed.task, "task --config x");
  assert.throws(() => configure(["--replay", "a", "--record", "b"]));
});

test("replay never sends HTTP requests, executes recorded shell commands or launches a verifier", async () => {
  const marker = join(tmp, "marker"),
    record = join(tmp, "record.json");
  serve(bash("echo ok > " + marker), reply(), reply());
  const original = await run({ record });
  assert.ok(existsSync(marker));
  rmSync(marker);
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.ok(!readFileSync(record, "utf8").includes("omitted-reasoning"));
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw Error("offline");
  };
  process.env.BASE_URL = "http://localhost:11434/v1";
  delete process.env.CONTEXT_WINDOW;
  const replayed = await run({ replay: record, verify: ["touch", marker] });
  assert.equal(replayed.output, original.output);
  assert.equal(replayed.usage.steps, original.usage.steps);
  assert.equal(replayed.termination, "model_finished");
  assert.equal(requests, 0);
  assert.equal(existsSync(marker), false);
  const data = JSON.parse(readFileSync(record, "utf8"));
  data.entries[1].args = { command: "changed" };
  writeFileSync(record, JSON.stringify(data));
  assert.equal((await run({ replay: record })).termination, "replay_mismatch");
  assert.equal((await run({ replay: fixture([]) })).termination, "replay_mismatch");
  assert.equal(
    (await run({ replay: fixture([answer, answer, answer]) })).termination,
    "replay_mismatch",
  );
});

test("CLI replay is offline, uses the fixture task and stops on unexpected actions", () => {
  const replay = fixture([answer, answer]);
  const result = spawnSync(
    process.execPath,
    ["agent.ts", "--config", "profiles/qwen.json", "--replay", replay],
    { env: { ...process.env, TRACE: "off" }, encoding: "utf8", timeout: 3000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "done");
});

test("fault injection recovers transient HTTP, broken stream, malformed JSON and transport faults", async () => {
  for (const fault of [
    { status: 429 },
    { status: 503 },
    { status: 408 },
    { fault: "disconnect" },
    { fault: "broken_stream" },
    { fault: "timeout" },
    { fault: "malformed" },
  ]) {
    const result = await run({ replay: fixture([{ kind: "fault", ...fault }, answer, answer]) });
    assert.equal(result.termination, "model_finished", JSON.stringify(fault));
    assert.equal(result.usage.steps, 2);
  }
  const permanent = await run({ replay: fixture([{ kind: "fault", status: 401 }]) });
  assert.equal(permanent.termination, "model_error");
  assert.equal(permanent.classification, "provider");
  assert.equal(
    (await run({ replay: fixture(Array(4).fill({ kind: "fault", status: 429 })) })).termination,
    "rate_limit",
  );
  assert.equal(
    (
      await run({ replay: fixture([{ kind: "fault", status: 408 }, answer, answer]) }, 10, {
        ...ALL,
        adaptive_retry: false,
      })
    ).termination,
    "model_error",
  );
});

test("retry timing honors bounded Retry-After and exposes the original policy", () => {
  assert.equal(retryDelay(3, 100, true, null), 400);
  assert.equal(retryDelay(3, 100, false, "2"), 300);
  assert.equal(retryDelay(1, 100, true, "2"), 2000);
  assert.equal(retryDelay(1, 100, true, "99999"), 60000);
  assert.equal(retryDelay(2, 100, true, "invalid"), 200);
});

test("same command with changed results is progress, unchanged cycles stop", async () => {
  const actions = (values: string[]) =>
    values.flatMap((value, i) => [
      { kind: "model", purpose: "agent", reply: bash("command" + (i % 2)) },
      { kind: "tool", name: "bash", args: { command: "command" + (i % 2) }, output: value },
    ]);
  const repeated = fixture(actions(["a", "b", "a", "b"]));
  assert.equal((await run({ replay: repeated, loopRepeats: 2 })).termination, "loop_detected");
  assert.equal(
    (
      await run({ replay: repeated, loopRepeats: 2, staleSteps: 2 }, 10, {
        ...ALL,
        loop_detection: false,
      })
    ).termination,
    "no_progress",
  );
  assert.equal(
    (
      await run({ replay: repeated }, 4, {
        ...ALL,
        loop_detection: false,
        progress_detection: false,
      })
    ).termination,
    "step_limit",
  );
  const changing = fixture([...actions(["a", "b", "c", "d"]), answer, answer]);
  assert.equal(
    (await run({ replay: changing, loopRepeats: 2, staleSteps: 1 })).termination,
    "model_finished",
  );
});

test("request, tool, token and cost budgets prevent additional work", async () => {
  serve(reply(), reply());
  assert.equal((await run({ limits: { requests: 1 } })).termination, "request_limit");
  serve(bash("true"), bash("true"));
  assert.equal((await run({ limits: { tools: 1 } })).termination, "tool_limit");
  for (const limits of [
    { tokens: 13 },
    { costUsd: 0.00001, inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
  ]) {
    serve(bash("touch " + join(tmp, "forbidden")));
    const result = await run({ limits });
    assert.equal(result.termination, limits.tokens ? "token_limit" : "cost_limit");
    assert.ok(!existsSync(join(tmp, "forbidden")));
  }
  serve({ choices: reply().choices });
  assert.equal((await run({ limits: { tokens: 15 } })).termination, "usage_missing");
  serve(reply(), reply());
  assert.equal(
    (await run({ limits: { requests: 1 } }, 10, { ...ALL, execution_budgets: false })).termination,
    "model_finished",
  );
});

test("time budget aborts a model request and cancellation interrupts a shell", async () => {
  globalThis.fetch = async (_, options) =>
    new Promise((_, reject) =>
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason)),
    );
  assert.equal((await run({ limits: { milliseconds: 40 } })).termination, "time_limit");
  serve(bash("sleep 5"));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  const start = performance.now();
  try {
    assert.equal((await run({ signal: controller.signal })).termination, "cancelled");
  } finally {
    clearTimeout(timer);
  }
  assert.ok(performance.now() - start < 2500);
  serve(reply(), reply());
  assert.equal(
    (await run({ signal: controller.signal }, 10, { ...ALL, cancellation: false })).termination,
    "model_finished",
  );
});

test("verification runs only after completion and is recorded separately", async () => {
  const dir = join(tmp, "traces");
  Object.assign(process.env, { TRACE: "metrics", TRACE_DIR: dir });
  serve(reply(), reply());
  const failed = await run({ verify: [process.execPath, "-e", "process.exit(1)"] });
  assert.equal(failed.verification, "failed");
  assert.equal(failed.classification, "verification");
  const path = join(dir, readdirSync(dir)[0]);
  assert.equal(JSON.parse(readFileSync(join(path, "verification.json"), "utf8")).result, "failed");
  assert.equal(
    JSON.parse(readFileSync(join(path, "summary.json"), "utf8")).classification,
    "verification",
  );
  serve(reply(), reply());
  assert.equal((await run({ verify: ["true"] })).verification, "passed");
  serve(reply(), reply());
  assert.equal(
    (await run({ verify: ["false"] }, 10, { ...ALL, completion_verification: false })).verification,
    "unverified",
  );
  serve(reply(), reply());
  assert.equal(
    (await run({ verify: ["keel-no-such-executable"] })).termination,
    "verification_error",
  );
  assert.equal(failureClass("other"), "unknown");
});

test("checkpoint resume retains the completed tool exchange without repeating writes", async () => {
  const checkpoint = join(tmp, "state.json"),
    marker = join(tmp, "written");
  serve(bash("echo once >> " + marker));
  assert.equal((await run({ checkpoint }, 1)).termination, "step_limit");
  const saved = readFileSync(checkpoint, "utf8");
  assert.ok(!saved.includes("omitted-reasoning"));
  serve(reply(), reply());
  const resumed = await run({ resume: checkpoint }, 4);
  assert.equal(resumed.usage.steps, 3);
  assert.equal(resumed.termination, "model_finished");
  assert.equal(readFileSync(marker, "utf8"), "once\n");
  await assert.rejects(run({ resume: checkpoint }, 4, { ...ALL, streaming: false }), /mismatched/);
  writeFileSync(checkpoint, JSON.stringify({ ...JSON.parse(saved), busy: true }));
  await assert.rejects(run({ resume: checkpoint }), /unsafe/);
  await assert.rejects(run({ checkpoint }, 4, { ...ALL, checkpoints: false }), /switch/);
});

test("text recordings replay the submission without invoking the shell", async () => {
  const record = join(tmp, "text.json"),
    flags = { ...ALL, native_tools: false };
  serve(reply("```bash\necho COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT; echo text-result\n```"));
  const first = await execute(adapterFor(flags, "mock"), "text task", 4, flags, { record });
  assert.equal(first.output, "text-result");
  const cli = spawnSync(process.execPath, ["agent.ts", "--replay", record], {
    timeout: 3000,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), "text-result");
});

test("duplicate tool IDs stop the whole batch before any side effects", async () => {
  const marker = join(tmp, "duplicate-marker");
  serve(reply("", [call("touch " + marker), call("true")]));
  assert.equal((await run({ limits: { tools: 2 } })).termination, "invalid_reply");
  assert.equal(existsSync(marker), false);
});

test("a tool batch over budget cannot partially write files", async () => {
  const marker = join(tmp, "batch-marker");
  serve(reply("", [call("touch " + marker), { ...call("true"), id: "two" }]));
  assert.equal((await run({ limits: { tools: 1 } })).termination, "tool_limit");
  assert.equal(existsSync(marker), false);
});

test("a canceled retry sleep does not send a second request", async () => {
  const controller = new AbortController();
  let calls = 0;
  process.env.RETRY_DELAY_MS = "5000";
  globalThis.fetch = async () => {
    calls++;
    setTimeout(() => controller.abort(), 15);
    return new Response("busy", { status: 429 });
  };
  assert.equal((await run({ signal: controller.signal })).termination, "cancelled");
  assert.equal(calls, 1);
});

test("a verifier receives result JSON on stdin, never interpolated into its command", async () => {
  const marker = join(tmp, "injected");
  serve(reply(), reply("$(touch " + marker + ")"));
  const result = await run({
    verify: [
      process.execPath,
      "-e",
      'const r=JSON.parse(require("node:fs").readFileSync(0,"utf8"));process.exit(r.answer.startsWith("$(")&&r.requests===2?0:1)',
    ],
  });
  assert.equal(result.verification, "passed");
  assert.ok(!existsSync(marker));
});

test("one run's read cannot authorize another run to modify the file", async () => {
  const path = join(tmp, "isolated.txt");
  writeFileSync(path, "first");
  const tool = (name: string, args: unknown) =>
    reply("", [{ id: "x", function: { name, arguments: JSON.stringify(args) } }]);
  serve(tool("read", { path }), reply(), reply());
  await run();
  serve(tool("write", { path, content: "changed" }), reply(), reply());
  await run();
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("malformed provider replies stop with a protocol diagnosis", async () => {
  for (const value of [null, {}, { choices: [{ message: null }] }]) {
    serve(value);
    const result = await run();
    assert.equal(result.termination, "invalid_reply");
    assert.equal(result.classification, "protocol");
  }
});
test("reject negative provider usage when enforcing a budget", async () => {
  serve({ ...reply(), usage: { prompt_tokens: -10, completion_tokens: 2 } });
  assert.equal((await run({ limits: { tokens: 100 } })).termination, "usage_missing");
});
test("a smaller step limit cannot rewind a checkpoint", async () => {
  const checkpoint = join(tmp, "rewind.json");
  serve(reply(), reply("", [call("echo ok")]));
  assert.equal((await run({ checkpoint }, 2)).termination, "step_limit");
  const saved = readFileSync(checkpoint, "utf8");
  assert.equal((await run({ resume: checkpoint }, 1)).termination, "checkpoint_error");
  assert.equal(readFileSync(checkpoint, "utf8"), saved);
});

test("resume cannot spend a token budget already used before a tool call", async () => {
  const checkpoint = join(tmp, "carry.json");
  const limits = { tokens: 13 };
  serve(bash("echo limited"));
  assert.equal((await run({ checkpoint, limits })).termination, "token_limit");
  const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
  assert.equal(saved.requests, 1);
  assert.equal(saved.tools, 0);
  assert.equal(saved.usage.input_tokens, 10);
  let sent = false;
  globalThis.fetch = async () => {
    sent = true;
    return Response.json(reply());
  };
  assert.equal((await run({ resume: checkpoint, limits })).termination, "token_limit");
  assert.equal(sent, false);
});

test("interrupted shell leaves a busy checkpoint that cannot be resumed", async () => {
  const checkpoint = join(tmp, "busy.json");
  serve(bash("sleep 10"));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    assert.equal((await run({ checkpoint, signal: controller.signal })).termination, "cancelled");
    await assert.rejects(run({ resume: checkpoint }), /unsafe/);
  } finally {
    clearTimeout(timer);
  }
});

test("change_of_approach is off by default: loop still halts normally", async () => {
  const actions = (values: string[]) =>
    values.flatMap((value, i) => [
      { kind: "model", purpose: "agent", reply: bash("command" + (i % 2)) },
      { kind: "tool", name: "bash", args: { command: "command" + (i % 2) }, output: value },
    ]);
  const repeated = fixture(actions(["a", "b", "a", "b"]));
  const r = await run({ replay: repeated, loopRepeats: 2 });
  assert.equal(r.termination, "loop_detected");
});

test("change_of_approach injects a prompt instead of stopping on the first loop", async () => {
  const actions = [
    { kind: "model", purpose: "agent", reply: bash("cmd0") },
    { kind: "tool", name: "bash", args: { command: "cmd0" }, output: "a" },
    { kind: "model", purpose: "agent", reply: bash("cmd1") },
    { kind: "tool", name: "bash", args: { command: "cmd1" }, output: "b" },
    { kind: "model", purpose: "agent", reply: bash("cmd0") },
    { kind: "tool", name: "bash", args: { command: "cmd0" }, output: "a" },
    { kind: "model", purpose: "agent", reply: bash("cmd1") },
    { kind: "tool", name: "bash", args: { command: "cmd1" }, output: "b" },
    { kind: "model", purpose: "agent", reply: answer },
    answer,
  ];
  const r = await run({ replay: fixture(actions), loopRepeats: 2 }, 20, {
    ...ALL,
    change_of_approach: true,
  });
  // Should NOT halt as loop_detected; instead gets a prompt and continues
  assert.notEqual(r.termination, "loop_detected");
});

test("change_of_approach stops after MAX_APPROACH_CHANGES attempts", async () => {
  const actions = (values: string[]) =>
    values.flatMap((value, i) => [
      { kind: "model", purpose: "agent", reply: bash("command" + (i % 2)) },
      { kind: "tool", name: "bash", args: { command: "command" + (i % 2) }, output: value },
    ]);
  // 3 sets of 2 loops: first 2 loops → changeApproach #1, next 2 → changeApproach #2, next 2 → Halt
  const repeated = fixture(actions(["a", "b", "a", "b", "a", "b", "a", "b", "a", "b", "a", "b"]));
  const r = await run({ replay: repeated, loopRepeats: 2 }, 30, {
    ...ALL,
    change_of_approach: true,
  });
  assert.equal(r.termination, "loop_detected");
});
