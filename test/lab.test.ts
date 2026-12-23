import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { interaction } from "../eval/interaction.ts";
import { transitions } from "../eval/transitions.ts";
import { design, analysis } from "../eval/design.ts";
import { behavior, type Observation } from "../eval/evidence.ts";
import { registry } from "../features/registry.ts";
import { FEATURES } from "../features/index.ts";
import { codingNames } from "../features/policies.ts";
import { profile } from "../config.ts";
const spec = JSON.parse(readFileSync(new URL("../eval/lab.json", import.meta.url), "utf8"));
test("registry covers the legacy switch surface plus all opt-ins exactly once", () => {
  const names = registry.map((x) => x.name);
  assert.equal(names.length, new Set(names).size);
  assert.equal(names.length, new Set(registry.map((x) => x.path)).size);
  for (const name of [...Object.keys(FEATURES), ...codingNames]) assert.ok(names.includes(name));
});
test("Keel contribution rejects incomplete cells and computes signed contrasts", () => {
  assert.equal(interaction([[0], [0], [0], [1]]), 1);
  assert.equal(interaction([[1], [1], [1], [0]]), -1);
  assert.equal(
    interaction([
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 1],
    ]),
    0.5,
  );
  for (const group of [[], [NaN], [Infinity], [-Infinity]])
    assert.equal(interaction([[0], group, [1], [1]]), null);
  assert.equal(interaction([[0], [1], [1]]), null);
  assert.equal(interaction([[0], [0], [1], [1], [0]]), null);
});
test("Keel transition counts distinguish ungraded drafts from rescues", () => {
  const rows = [true, false, null].flatMap((draft) =>
    [true, false].map((passed) => ({ draft, passed })),
  );
  assert.deepEqual(transitions(rows), {
    rescues: 1,
    regressions: 1,
    neutral: 2,
    ungradedDrafts: 2,
  });
});
test("sweeps have stable randomized schedules, matched tasks and complete cells", () => {
  const plan = design(spec);
  assert.equal(plan.schedule.length, 64);
  assert.deepEqual(plan, design(spec));
  assert.notDeepEqual(plan.schedule, design({ ...spec, seed: 17 }).schedule);
  const rows = plan.schedule.map(({ task, round, model, index }) => {
    const levels = plan.conditions[index].levels;
    return {
      model,
      task,
      round,
      levels,
      passed: !!(levels[0] && levels[1]),
      draft: false,
      ms: 1,
      input: 1,
      output: 2,
      requests: 1,
    };
  });
  for (const result of analysis(rows, plan)) {
    assert.deepEqual(
      result.interactions.map((x) => x.difference),
      [1, 0, 0],
    );
    assert.equal(result.cells.length, 8);
    assert.equal(result.cells.at(-1)?.rescues, 2);
  }
  assert.throws(() => analysis(rows.slice(1), plan), /Incomplete/);
  assert.throws(() => analysis([...rows, rows[0]], plan), /duplicate/);
});
test("unknown axes, privilege settings, duplicate cells and unbounded sweeps fail closed", () => {
  for (const sweep of [
    { "__proto__.canary": [1, 2] },
    { "features.working_memory": [true, false], "features.working_memory.capacity": [1, 2] },
    { verify: [["sh"], ["ls"]] },
    { "features.native_tools": [false, true] },
    { completionPolicy: ["none", "none"] },
    { completionPolicy: ["none", "oops"] },
    { "features.context_management.threshold": [0.1, 2] },
    { activation: [["git"], null] },
    { recovery: [{ strategy: "rollback", attempts: 9, trigger: "tool_error" }, null] },
  ])
    assert.throws(() => design({ ...spec, sweep }));
  assert.throws(() => design({ ...spec, base: { testCommand: ["sh"] } }));
  assert.throws(
    () =>
      design({
        ...spec,
        repetitions: 50,
        models: Array.from({ length: 10 }, (_, i) => "ollama/m" + i),
      }),
    /4096/,
  );
  assert.equal(({} as Record<string, unknown>).canary, undefined);
});
test("grader rejects answer-only success, failed operations, mismatched keys and same-turn fabrication", () => {
  const record: Observation = {
    tool: "working_memory",
    step: 1,
    error: false,
    visible: "",
    args: { action: "set", key: "ticket", value: "X" },
  };
  const get = { ...record, step: 2, visible: "X", args: { action: "get", key: "ticket" } };
  assert.ok(behavior("memory", "X", [record, get], false));
  for (const bad of [
    { ...get, step: 1 },
    { ...get, error: true },
    { ...get, visible: "Y" },
    { ...get, args: { action: "get", key: "other" } },
  ])
    assert.equal(behavior("memory", "X", [record, bad], false), false);
  const read = { ...record, tool: "read", args: { path: "data.txt" }, visible: "active=X" };
  for (const visible of ["inactive=X", "active=XY"])
    assert.equal(behavior("lookup", "X", [{ ...read, visible }], false), false);
  assert.equal(behavior("lookup", "X", [read], true), false);
  assert.equal(behavior("lookup", "X", [], false), false);
  assert.equal(behavior("lookup", "X", [{ ...read, error: true }], false), false);
  assert.equal(behavior("recover", "X", [read], false), false);
  assert.equal(behavior("format", "X", [read], false), false);
});
test("memory and context controls reject ambiguous combinations", () => {
  for (const setting of [
    { control: "model", strategy: "truncate" },
    { control: "harness", strategy: "invented" },
    { control: "off", threshold: 0.7 },
    { control: "hybrid", threshold: NaN },
  ])
    assert.throws(() => profile({ features: { context_management: setting } }));
  for (const setting of [
    { control: "model", capacity: 13 },
    { control: "model", capacity: 0 },
    { control: "harness", architecture: "recent" },
    { control: "hybrid", architecture: "implicit" },
  ])
    assert.throws(() => profile({ features: { working_memory: setting } }));
});

test("structured Sol actions work with Keel and fail closed on invalid edits", async () => {
  const { proxyResponse } = await import("../eval/proxy.ts");
  const answers: string[] = [];
  const send = (a: object) => proxyResponse(JSON.stringify(a), true, answers);
  const action = {
    action: "edit",
    path: "range.js",
    old_string: "<",
    new_string: "<=",
    content: "",
  };
  const wire = await send(action).json();
  const fn = wire.choices[0].message.tool_calls[0].function;
  assert.equal(fn.name, "edit");
  assert.deepEqual(JSON.parse(fn.arguments), {
    path: "range.js",
    old_string: "<",
    new_string: "<=",
  });
  for (const a of [
    { ...action, path: "other" },
    { ...action, action: "bash" },
    { ...action, old_string: null },
    { content: "DONE" },
  ])
    assert.throws(() => send(a));
  assert.throws(() => proxyResponse("not JSON", true, answers));
  assert.deepEqual(answers, []);
  send({ action: "reply", content: "DONE" });
  assert.deepEqual(answers, ["DONE"]);
});
