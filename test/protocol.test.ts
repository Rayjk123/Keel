import assert from "node:assert/strict";
import test from "node:test";
import { profile } from "../config.ts";
import { correctionFor } from "../protocols/index.ts";

test("an adapter is explicitly selected, never inferred from a model or arbitrary import path", () => {
  const policy = { strategy: "retry", attempts: 1, trigger: "invalid_tool_call" };
  for (const model of ["qwen3-coder:30b", "other"]) {
    assert.equal(profile({ model }).recovery, undefined);
    assert.throws(() => profile({ model, recovery: policy }), /explicit protocol/);
    for (const protocol of ["toString", "__proto__", "./function-tags.ts", null, "", {}])
      assert.throws(
        () => profile({ model, recovery: { ...policy, protocol } }),
        /explicit protocol/,
      );
    const recovery = { ...policy, protocol: "function-tags" };
    assert.deepEqual(profile({ model, recovery }).recovery, recovery);
    assert.throws(
      () => profile({ recovery: { ...recovery, trigger: "stall" } }),
      /protocol requires/,
    );
  }
});

test("the function-tags adapter matches only a missing wrapper and never reflects model content", () => {
  const hint = (s: string) => correctionFor("function-tags", s);
  const leaked = "<function=read_2-x>DO_NOT_ECHO</function>\n</tool_call>  ";
  const correction = hint(leaked);
  assert.ok(correction);
  assert.match(correction, /<tool_call>/);
  assert.doesNotMatch(correction, /DO_NOT_ECHO/);
  assert.equal(hint("preface\n" + leaked), correction);
  for (const other of [
    "ordinary text",
    "<tool_call>" + leaked,
    leaked + "trailing prose",
    "</function></tool_call>",
    "<function=>text</function></tool_call>",
    "<function=read>broken",
    "<function=read></function>",
    "<function=x></tool_call>",
  ])
    assert.equal(hint(other), undefined);
});
