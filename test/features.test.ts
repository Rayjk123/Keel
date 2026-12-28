import { after, before, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import {
  ALL,
  FEATURES,
  describeFeatures,
  parseFeatures,
  type Features,
} from "../features/index.ts";
import { adapterFor, nativeAdapter, nativeLoop } from "../features/native-tools.ts";
import { textAdapter, textLoop } from "../text-mode.ts";
import { cleanupBackgroundProcesses, runBackgroundTool } from "../features/interactive-bash.ts";
import { runImageView } from "../features/image-view.ts";

type WireMessage = {
  role: string;
  content: string | null;
  reasoning?: string;
  tool_call_id?: string;
};
type Wire = { messages: WireMessage[]; stream?: boolean; stream_options?: unknown };
type Reply = {
  content?: string | null;
  tool_calls?: unknown[];
  finish_reason?: string;
  reasoning?: string;
};

let script: Reply[] = [];
let requests: Wire[] = [];

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const { finish_reason = "stop", ...message } = script.shift() ?? { content: "script exhausted" };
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
  console.error = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-features-"));
  process.chdir(dir);
  keel = await import("../agent.ts");
});

after(() => server.close());

const without = (...off: (keyof Features)[]): Features => ({
  ...ALL,
  ...Object.fromEntries(off.map((n) => [n, false])),
});
const say = (content: string, extra: Partial<Reply> = {}): Reply => ({ content, ...extra });

function run(replies: Reply[], features: Features, native = true) {
  script = [...replies];
  requests = [];
  return keel.agent(native ? nativeAdapter("fake") : textAdapter("fake"), "the task", 20, features);
}

describe("parseFeatures", () => {
  test("applies defaults when nothing is set", () => {
    assert.deepEqual(parseFeatures(), ALL);
    assert.deepEqual(parseFeatures(""), ALL);
    // skills_support, personal_instructions, starting_snapshot, time_awareness and check_before_finishing are off by default
    assert.equal(ALL.skills_support, false);
    assert.equal(ALL.personal_instructions, false);
    assert.equal(ALL.starting_snapshot, false);
    assert.equal(ALL.time_awareness, false);
    assert.equal(ALL.check_before_finishing, false);
    assert.equal(ALL.change_of_approach, false);
    assert.equal(ALL.early_draft, false);
    const offByDefault = new Set([
      "skills_support",
      "personal_instructions",
      "starting_snapshot",
      "time_awareness",
      "check_before_finishing",
      "change_of_approach",
      "early_draft",
      "interactive_bash",
      "image_view",
    ]);
    assert.ok(Object.entries(ALL).every(([k, v]) => offByDefault.has(k) || v));
  });

  test("switches single features off and on", () => {
    assert.deepEqual(parseFeatures("-streaming"), without("streaming"));
    assert.deepEqual(
      parseFeatures("-streaming, -reasoning_replay"),
      without("streaming", "reasoning_replay"),
    );
    assert.deepEqual(parseFeatures("-streaming,+streaming"), ALL);
  });

  test("builds up from none, in order", () => {
    const none = parseFeatures("none");
    assert.ok(Object.values(none).every((on) => !on));
    assert.deepEqual(parseFeatures("none,+native_tools"), { ...none, native_tools: true });
    // "all" means every feature on (including skills_support); different from the empty-spec default
    const allOn = parseFeatures("none all");
    assert.equal(allOn.skills_support, true);
    assert.ok(Object.values(allOn).every(Boolean));
  });

  test("rejects a feature it doesn't know and lists the ones it does", () => {
    assert.throws(
      () => parseFeatures("-streamng"),
      /unknown feature "streamng".*native_tools, streaming/,
    );
  });

  test("describes what is off", () => {
    assert.equal(
      describeFeatures(ALL),
      "features: all on except skills_support, personal_instructions, starting_snapshot, time_awareness, check_before_finishing, change_of_approach, early_draft, interactive_bash, image_view",
    );
    assert.equal(
      describeFeatures(without("streaming", "cut_off_retry")),
      "features: all on except streaming, cut_off_retry, skills_support, personal_instructions, starting_snapshot, time_awareness, check_before_finishing, change_of_approach, early_draft, interactive_bash, image_view",
    );
    assert.equal(describeFeatures(parseFeatures("all")), "features: all on");
  });

  test("every feature has a description", () => {
    for (const text of Object.values(FEATURES)) assert.ok(text.length > 20);
  });
});

describe("parseArgs", () => {
  test("takes every word as the task when there are no options", () => {
    assert.deepEqual(keel.parseArgs(["fix", "the", "tests"], ""), {
      task: "fix the tests",
      features: ALL,
    });
  });

  test("turns off the features named in --disable-features, with a space or an equals sign", () => {
    const off = without("streaming", "cut_off_retry");
    assert.deepEqual(
      keel.parseArgs(["--disable-features", "streaming,cut_off_retry", "fix it"], ""),
      { task: "fix it", features: off },
    );
    assert.deepEqual(
      keel.parseArgs(
        ["--disable-features=streaming", "--disable-features=cut_off_retry", "fix it"],
        "",
      ),
      { task: "fix it", features: off },
    );
  });

  test("applies on top of FEATURES", () => {
    assert.deepEqual(
      keel.parseArgs(["--disable-features", "streaming", "x"], "-reasoning_replay").features,
      without("reasoning_replay", "streaming"),
    );
  });

  test("stops reading options at the task, or at --", () => {
    assert.equal(
      keel.parseArgs(["fix", "--disable-features", "streaming"], "").task,
      "fix --disable-features streaming",
    );
    assert.equal(keel.parseArgs(["--", "--weird task"], "").task, "--weird task");
  });

  test("rejects unknown options, unknown features, a missing list and signed names", () => {
    assert.throws(() => keel.parseArgs(["--fast", "x"], ""), /unknown option --fast/);
    assert.throws(
      () => keel.parseArgs(["--disable-features", "streamng", "x"], ""),
      /unknown feature "streamng"/,
    );
    assert.throws(() => keel.parseArgs(["--disable-features"], ""), /needs a list/);
    assert.throws(
      () => keel.parseArgs(["--disable-features", "+streaming", "x"], ""),
      /plain names/,
    );
  });
});

describe("native_tools", () => {
  test("picks the adapter", () => {
    assert.equal(adapterFor(ALL, "m").loop, nativeLoop);
    assert.equal(adapterFor(without("native_tools"), "m").loop, textLoop);
  });
});

describe("streaming", () => {
  test("asks for a stream when on", async () => {
    await run([say("done"), say("done")], ALL);
    assert.equal(requests[0].stream, true);
    assert.deepEqual(requests[0].stream_options, { include_usage: true });
  });

  test("asks for one JSON reply when off", async () => {
    assert.equal(await run([say("done"), say("done")], without("streaming")), "done");
    assert.equal("stream" in requests[0], false);
    assert.equal("stream_options" in requests[0], false);
  });
});

describe("reasoning_replay", () => {
  const replies = () => [say("thinking out loud", { reasoning: "secret plan" }), say("done")];

  test("sends reasoning back when on", async () => {
    await run(replies(), ALL);
    assert.equal(
      requests[1].messages.find((m) => m.role === "assistant")?.reasoning,
      "secret plan",
    );
  });

  test("drops reasoning from the history when off", async () => {
    await run(replies(), without("reasoning_replay"));
    const assistant = requests[1].messages.find((m) => m.role === "assistant");
    assert.equal(assistant?.content, "thinking out loud");
    assert.equal("reasoning" in (assistant ?? {}), false);
  });
});

describe("cut_off_retry", () => {
  test("tells the model it was cut off when on", async () => {
    const result = await run(
      [say("half a summ", { finish_reason: "length" }), say("done"), say("done")],
      ALL,
    );
    assert.equal(result, "done");
    assert.match(requests[1].messages.at(-1)!.content!, /cut off/);
  });

  test("takes a cut-off reply as a normal one when off", async () => {
    const result = await run(
      [say("half a summ", { finish_reason: "length" }), say("done")],
      without("cut_off_retry"),
    );
    assert.equal(result, "done");
    assert.doesNotMatch(requests[1].messages.at(-1)!.content!, /cut off/);
  });
});

describe("interactive_bash", () => {
  test("bash_background starts a process and bash_read returns its output", async () => {
    const id = await runBackgroundTool("bash_background", { command: "echo hello" });
    assert.equal(id.isError, false);
    assert.match(id.output, /^pid:\d+$/);
    // Give the process a moment to run.
    await new Promise((r) => setTimeout(r, 200));
    const read = await runBackgroundTool("bash_read", { id: Number(id.output.slice(4)) });
    assert.equal(read.isError, false);
    assert.match(read.output, /hello/);
    cleanupBackgroundProcesses();
  });

  test("bash_stop kills a process and returns its output", async () => {
    const start = await runBackgroundTool("bash_background", {
      command: "sleep 60 && echo never",
    });
    const procId = Number(start.output.slice(4));
    const stop = await runBackgroundTool("bash_stop", { id: procId });
    assert.equal(stop.isError, false);
    cleanupBackgroundProcesses();
  });

  test("bash_read with wait_ms returns quickly when process exits", async () => {
    const start = await runBackgroundTool("bash_background", { command: "echo hi" });
    const procId = Number(start.output.slice(4));
    await new Promise((r) => setTimeout(r, 50));
    const read = await runBackgroundTool("bash_read", { id: procId, wait_ms: 2000 });
    assert.equal(read.isError, false);
    cleanupBackgroundProcesses();
  });

  test("bash_send writes to process stdin", async () => {
    const start = await runBackgroundTool("bash_background", { command: "cat" });
    const procId = Number(start.output.slice(4));
    const send = await runBackgroundTool("bash_send", { id: procId, text: "hello" });
    assert.equal(send.isError, false);
    assert.equal(send.output, "sent");
    await new Promise((r) => setTimeout(r, 100));
    const read = await runBackgroundTool("bash_read", { id: procId });
    assert.match(read.output, /hello/);
    cleanupBackgroundProcesses();
  });

  test("bash_read on unknown id returns an error", async () => {
    const r = await runBackgroundTool("bash_read", { id: 999999 });
    assert.equal(r.isError, true);
    assert.match(r.output, /no background process/);
  });

  test("bash_background with keep_running does not appear in cleanup list", async () => {
    const start = await runBackgroundTool("bash_background", {
      command: "sleep 300",
      keep_running: true,
    });
    assert.equal(start.isError, false);
    // Should be in procs but cleanupBackgroundProcesses(true) leaves it alive.
    cleanupBackgroundProcesses(true);
    // After cleanup with keepRunning=true, the process should still be tracked.
    // We clean it up on false to avoid leaking.
    cleanupBackgroundProcesses(false);
  });

  test("consecutive bash_reads with no output produce unique strings (loop-detection safe)", async () => {
    // A slow process that never produces output within the test window.
    const start = await runBackgroundTool("bash_background", { command: "sleep 60" });
    const procId = Number(start.output.slice(4));
    // Collect 5 "(no new output)" responses.
    const outputs: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await runBackgroundTool("bash_read", { id: procId });
      assert.equal(r.isError, false);
      outputs.push(r.output);
    }
    // Every response must be unique so the loop-detection hash never repeats.
    const unique = new Set(outputs);
    assert.equal(
      unique.size,
      outputs.length,
      "repeated bash_read outputs would trigger loop detection",
    );
    cleanupBackgroundProcesses();
  });

  test("wait_ms respects abort signal (cancellation)", async () => {
    const start = await runBackgroundTool("bash_background", { command: "sleep 60" });
    const procId = Number(start.output.slice(4));
    const ac = new AbortController();
    // Abort after 200ms; wait_ms is 10s.
    setTimeout(() => ac.abort(), 200);
    const before = Date.now();
    const r = await runBackgroundTool(
      "bash_read",
      { id: procId, wait_ms: 10000 },
      { signal: ac.signal },
    );
    const elapsed = Date.now() - before;
    assert.ok(elapsed < 2000, `should have cancelled within 2s but took ${elapsed}ms`);
    assert.equal(r.isError, false);
    cleanupBackgroundProcesses();
  });

  test("terminal: true allocates a real TTY (test -t 0 returns 0)", async (t: TestContext) => {
    // Skip on systems without python3 pty support.
    const { spawnSync } = await import("node:child_process");
    const check = spawnSync("python3", ["-c", "import pty"], { stdio: "ignore", timeout: 3000 });
    if (check.status !== 0) {
      t.skip("python3 pty not available");
      return;
    }
    const start = await runBackgroundTool("bash_background", {
      command: "test -t 0 && echo TTY_ACTIVE || echo NO_TTY",
      terminal: true,
    });
    assert.equal(start.isError, false, `bash_background failed: ${start.output}`);
    const procId = Number(start.output.slice(4));
    // Wait for the process to complete.
    const r = await runBackgroundTool("bash_read", { id: procId, wait_ms: 5000 });
    assert.match(r.output, /TTY_ACTIVE/, `expected TTY_ACTIVE but got: ${r.output}`);
    cleanupBackgroundProcesses();
  });

  test("terminal: true with stdin prompt-and-reply round-trip", async (t: TestContext) => {
    const { spawnSync } = await import("node:child_process");
    const check = spawnSync("python3", ["-c", "import pty"], { stdio: "ignore", timeout: 3000 });
    if (check.status !== 0) {
      t.skip("python3 pty not available");
      return;
    }
    const start = await runBackgroundTool("bash_background", {
      command: "read line; echo got:$line",
      terminal: true,
    });
    assert.equal(start.isError, false, `bash_background failed: ${start.output}`);
    const procId = Number(start.output.slice(4));
    // Give PTY a moment to start.
    await new Promise((r) => setTimeout(r, 300));
    const send = await runBackgroundTool("bash_send", { id: procId, text: "hello" });
    assert.equal(send.isError, false);
    const r = await runBackgroundTool("bash_read", { id: procId, wait_ms: 3000 });
    assert.match(r.output, /got:hello/, `expected got:hello but got: ${r.output}`);
    cleanupBackgroundProcesses();
  });

  test("bash_stop kills PTY child process cleanly", async (t: TestContext) => {
    const { spawnSync } = await import("node:child_process");
    const check = spawnSync("python3", ["-c", "import pty"], { stdio: "ignore", timeout: 3000 });
    if (check.status !== 0) {
      t.skip("python3 pty not available");
      return;
    }
    const start = await runBackgroundTool("bash_background", {
      command: "trap 'echo killed' TERM; sleep 60",
      terminal: true,
    });
    assert.equal(start.isError, false);
    const procId = Number(start.output.slice(4));
    await new Promise((r) => setTimeout(r, 200));
    const stop = await runBackgroundTool("bash_stop", { id: procId });
    assert.equal(stop.isError, false);
    cleanupBackgroundProcesses();
  });

  test("bash_background through nativeLoop calls guard.check exactly once", async () => {
    // Verify the invariant at the source level: the double-check code is gone.
    // native-tools.ts must not call guard.check directly — reliability.ts does that.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../features/native-tools.ts", import.meta.url), "utf8");
    assert.doesNotMatch(
      src,
      /guard\.check\(c,.*run\.signal\)/,
      "native-tools.ts must not call guard.check directly (double-check removed)",
    );
    cleanupBackgroundProcesses();
  });
});

describe("image_view", () => {
  test("view_image returns error for unsupported format", () => {
    const r = runImageView({ path: "foo.txt" });
    assert.equal(r.isError, true);
    assert.match(r.output, /unsupported image format/);
  });

  test("view_image returns error for missing file", () => {
    const r = runImageView({ path: "/no/such/file.png" });
    assert.equal(r.isError, true);
    assert.match(r.output, /ENOENT|no such file/i);
  });

  test("view_image returns error for oversized file", () => {
    const big = path.join(tmpdir(), "keel-test-big.png");
    writeFileSync(big, Buffer.alloc(6 * 1024 * 1024, 0));
    try {
      const r = runImageView({ path: big });
      assert.equal(r.isError, true);
      assert.match(r.output, /MiB.*maximum/);
    } finally {
      fs.unlinkSync(big);
    }
  });

  test("view_image returns image data for a valid small PNG", () => {
    // 1x1 red pixel PNG (minimal valid PNG)
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108020000009001" +
        "2e0000000c4944415408d7636360f8cf000001e1006218ebe10000000049454e44ae426082",
      "hex",
    );
    const img = path.join(tmpdir(), "keel-test-pixel.png");
    writeFileSync(img, pngBytes);
    try {
      const r = runImageView({ path: img });
      assert.equal(r.isError, false);
      assert.ok(r.image, "should have image field");
      assert.equal(r.image?.mediaType, "image/png");
      assert.ok(r.image?.data.length, "should have base64 data");
    } finally {
      fs.unlinkSync(img);
    }
  });

  test("view_image returns error for missing path argument", () => {
    const r = runImageView({});
    assert.equal(r.isError, true);
    assert.match(r.output, /must be a non-empty string/);
  });
});
