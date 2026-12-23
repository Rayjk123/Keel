// Acceptance tests are outside the model's one-file edit workspace.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { newUsage } from "../model.ts";
import { resolveWindow } from "../features/context-window.ts";
import { Lifecycle } from "../features/lifecycle.ts";
import { readReply } from "../features/streaming.ts";
import { Session } from "../reliability.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { reconcile } from "../eval/review.ts";
import { validate } from "../eval/pairs.ts";
import { design } from "../eval/design.ts";
import { check, type Task } from "../eval/suite.ts";

test("01 proposal exposes only permitted schemas and still rejects writes outside candidate.ts", () => {
  const dir = mkdtempSync(join(tmpdir(), "proposal-test-"));
  const task = join(dir, "task.txt"),
    out = join(dir, "result"),
    stub = join(dir, "stub.mjs");
  try {
    writeFileSync(task, "Create candidate.ts");
    writeFileSync(
      stub,
      `
   import {writeFileSync} from "node:fs"
   globalThis.fetch=async (url,init)=>{
    if(String(url).endsWith("/api/tags"))return Response.json({models:[{name:"local",digest:"test"}]})
    const wire=JSON.parse(init.body)
    writeFileSync("schemas.json",JSON.stringify(wire.tools.map(x=>x.function.name).sort()))
    return Response.json({choices:[{message:{tool_calls:[{function:{name:"write",arguments:JSON.stringify({path:"unexpected.ts",content:"wrong"})}}]},finish_reason:"tool_calls"}]})
   }`,
    );
    const child = spawnSync(
      process.execPath,
      ["--import", stub, resolve("scripts/propose.ts"), "local", task, out],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.match(child.stderr, /guard_blocked/);
    assert.equal(existsSync(join(out, "unexpected.ts")), false);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "schemas.json"), "utf8")), [
      "edit",
      "read",
      "write",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("02 Ollama discovery prefers usable exact matches and only infers tags for untagged names", async () => {
  const original = globalThis.fetch,
    env = { ...process.env };
  try {
    delete process.env.CONTEXT_WINDOW;
    process.env.BASE_URL = "http://localhost:11434/v1";
    const get = (model: string, models: unknown[]) => {
      globalThis.fetch = async () => Response.json({ models });
      return resolveWindow(model, newUsage());
    };
    const alias = { name: "a:latest", context_length: 8000 };
    assert.equal(await get("a", [alias, { model: "a", context_length: 12000 }]), 12000);
    assert.equal(
      await get("a", [
        null,
        { name: "a", context_length: -1 },
        { name: "a", context_length: 2.5 },
        alias,
      ]),
      8000,
    );
    assert.equal(
      await get("local:5000/team/a", [{ name: "local:5000/team/a:latest", context_length: 777 }]),
      777,
    );
    assert.equal(await get("a", [{ model: null, name: "a", context_length: 3200 }]), 3200);
    assert.equal(await get("a:7b", [{ name: "a:7b:latest", context_length: 6000 }]), 4096);
  } finally {
    process.env = env;
    globalThis.fetch = original;
  }
});
test("03 resource restore rejects malformed counts without partial updates", () => {
  const l = new Lifecycle(newUsage());
  l.emit("after_model", "agent", "done", { requests: 2, ms: 0.5 });
  const record = { ...l.totals.agent };
  for (const bad of [
    { requests: 1.5 },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { tools: -1 },
    { ms: Infinity },
    { missing: NaN },
  ]) {
    assert.throws(() =>
      l.restore({ agent: { ...record, requests: 7 }, planning: { ...record, ...bad } }),
    );
    assert.deepEqual(l.totals.agent, record);
  }
  l.restore({ planning: record });
  record.ms = 900;
  assert.equal(l.totals.planning.ms, 0.5);
  assert.equal(l.totals.agent.requests, 2);
});
test("04 bound both types of streamed array index before storing chunks", async () => {
  const read = (delta: object) =>
    readReply(
      new Response(
        "data: " +
          JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] }) +
          "\n\ndata: [DONE]\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  for (const index of [-1, 2.5, 1024, "0", null])
    for (const key of ["reasoning_details", "tool_calls"]) {
      await assert.rejects(read({ [key]: [{ index }] }), /index/i);
    }
  await assert.rejects(
    read({ tool_calls: [{ index: 1023, id: "last" }, { id: "overflow" }] }),
    /index/i,
  );
  const implicit = await read({ tool_calls: [{ id: "first" }, { id: "second" }] });
  assert.equal((implicit.choices![0].message as { tool_calls: unknown[] }).tool_calls.length, 2);
  const r = await read({
    tool_calls: [
      { index: 1023, id: "last" },
      { index: 0, id: "first" },
    ],
    reasoning_details: [{ text: "ok" }],
  });
  const msg = r.choices![0].message as { tool_calls: { id: string }[] };
  assert.deepEqual(
    msg.tool_calls.map((c) => c.id),
    ["first", "last"],
  );
});
test("05 delegated status follows configuration order and cannot mutate permissions", () => {
  const f = parseFeatures("planning,working_memory,code_search");
  const { control } = new Session(
    newUsage(),
    f,
    { activation: ["working_memory", "planning"] },
    "task",
    "m",
  );
  const status = () =>
    control.status() as { activation?: { active: string[]; inactive: string[] } };
  assert.deepEqual(status().activation, { active: [], inactive: ["working_memory", "planning"] });
  control.state.active = ["planning", "working_memory"];
  const snapshot = status().activation!;
  assert.deepEqual(snapshot, { active: ["working_memory", "planning"], inactive: [] });
  snapshot.active.length = 0;
  assert.equal(status().activation!.active.length, 2);
  assert.equal(
    Object.hasOwn(new Session(newUsage(), f, {}, "task", "m").control.status(), "activation"),
    false,
  );
});

test("06 review queue rejects malformed identities and rubric data before scoring", () => {
  const item = { run: "a", task: "read", rubric: "correct?" };
  const grade = { run: "a", pass: true, reason: "ok" };
  assert.equal(reconcile([item], [grade]).passed, 1);
  assert.throws(() => reconcile([], []), /Invalid review queue/);
  for (const k of ["task", "run", "rubric"])
    for (const bad of [null, 42, "  "])
      assert.throws(() => reconcile([{ ...item, [k]: bad }], [grade]), /Invalid review queue/);
  assert.throws(() => reconcile([null as never], [grade]), /Invalid review queue/);
  assert.throws(() => reconcile([item], [null as never]), /Invalid or duplicate grade/);
});

const spec = {
  models: ["scripted"],
  tasks: ["format"],
  repetitions: 1,
  seed: 3,
  base: {},
  sweep: { completionPolicy: ["none", "summary"] },
};
test("07 corrupt metrics and blank labels cannot enter baseline comparisons", () => {
  const plan = design(spec);
  const rows = [0, 1].map((i) => ({
    model: "scripted",
    task: "format",
    round: 1,
    levels: [i],
    passed: false,
    draft: null,
    missing: 1,
    input: 1,
    output: 1,
    requests: 1,
    ms: 0.5,
    run: String(i),
    tools: 1,
    termination: "model_finished",
    classification: "grade",
    failed: ["answer"],
  }));
  assert.doesNotThrow(() => validate(rows, plan));
  const mutate = (patch: object) => validate([{ ...rows[0], ...patch }, rows[1]], plan);
  for (const key of ["requests", "missing", "input", "output", "tools"])
    for (const bad of [1.5, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => mutate({ [key]: bad }));
  for (const patch of [
    { missing: 2 },
    { missing: -1 },
    { missing: 0.5 },
    { missing: undefined },
    { missing: NaN },
    { classification: 2 },
    { termination: null },
    { run: "  " },
    { termination: "  " },
    { classification: "  " },
    { failed: [" "] },
  ])
    assert.throws(() => mutate(patch));
});
test("08 workspace diagnostics name all differences, sorted without leaking file contents", () => {
  const task: Task = {
    id: "files",
    tier: "E2",
    prompt: "go",
    files: { z: "secret", m: "old", n: "keep" },
    limits: { tools: 2, requests: 2, milliseconds: 1000 },
    expect: { answer: "done", calls: [] },
  };
  assert.deepEqual(check(task, [], task.files), []);
  assert.deepEqual(check(task, [], { a: "secret", m: "new", n: "keep" }), [
    "workspace",
    "unexpected: a",
    "changed: m",
    "missing: z",
  ]);
  assert.deepEqual(check(task, [], { ...task.files, constructor: "unexpected" }), [
    "workspace",
    "unexpected: constructor",
  ]);
});
test("09 duplicate IDs in a single native batch are rejected before execution", () => {
  const adapter = nativeAdapter("fake");
  const parse = (...ids: (string | undefined)[]) =>
    adapter.fromWire({
      choices: [
        {
          message: {
            tool_calls: ids.map((id) => ({ id, function: { name: "read", arguments: "{}" } })),
          },
        },
      ],
    });
  const ambiguous = (e: unknown) =>
    e instanceof Error &&
    "reason" in e &&
    e.reason === "invalid_reply" &&
    e.message === "Duplicate tool call id";
  assert.throws(() => parse("x", "x"), ambiguous);
  assert.doesNotThrow(() => parse("x"));
  assert.doesNotThrow(() => parse("x"));
  assert.throws(() => parse(undefined, "call_0"), ambiguous);
  assert.equal(parse(undefined, undefined).parts.length, 2);
});
test("10 reject primitive experiment bases and holes, retain explicit null as deletion", () => {
  for (const base of ["", 1, true, [], null]) assert.throws(() => design({ ...spec, base }));
  for (const levels of [
    [undefined, "summary"],
    // biome-ignore lint/suspicious/noSparseArray: intentionally testing sparse array (undefined first element) alongside explicit undefined
    [, "summary"],
  ])
    assert.throws(() => design({ ...spec, sweep: { completionPolicy: levels } }));
  const plan = design({ ...spec, sweep: { completionPolicy: [null, "summary"] } });
  assert.deepEqual(plan.conditions[0].profile, {});
  const withDefault = design({
    ...spec,
    base: { completionPolicy: "none" },
    sweep: { completionPolicy: [null, "summary"] },
  });
  assert.deepEqual(withDefault.conditions[0].profile, {});
});
