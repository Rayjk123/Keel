import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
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
      "features: all on except skills_support, personal_instructions, starting_snapshot, time_awareness, check_before_finishing, change_of_approach, early_draft",
    );
    assert.equal(
      describeFeatures(without("streaming", "cut_off_retry")),
      "features: all on except streaming, cut_off_retry, skills_support, personal_instructions, starting_snapshot, time_awareness, check_before_finishing, change_of_approach, early_draft",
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
