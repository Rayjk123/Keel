import { test } from "node:test";
import assert from "node:assert/strict";
import { align, sameTask, suggest } from "../viewer/compare.js";

function run(id: string, window = 4096, mode = "metrics") {
  return {
    meta: { run_id: id, task_id: "a", task: "same", mode },
    usage: { context_window: window },
    complete: true,
    ops: [op(1), op(2)],
  };
}
function op(step: number, name = "model.ended", data: Record<string, unknown> = {}) {
  return { step, name, kind: "Model", data };
}

test("prefers a different configuration of the same prompt and never pairs a run with itself", () => {
  const a = run("a"),
    b = run("b"),
    c = run("c", 8192);
  c.meta.task_id = "renamed";
  assert.equal(suggest(a, [a]), undefined);
  assert.equal(suggest(a, [a, b, c]), c);
  c.meta.task = "different";
  assert.ok(!sameTask(a, c));
  assert.equal(suggest(a, [a, b, c]), b);
});

test("retries do not offset later steps and timing alone is not a divergence", () => {
  const a = run("a"),
    b = run("b");
  a.ops[0].data.headers_ms = 10;
  assert.equal(
    align(a, b).some((row) => row.differs),
    false,
  );
  a.ops.splice(1, 0, op(1, "retry.ended"));
  b.ops.push(op(3));
  assert.deepEqual(
    align(a, b).map((row) => row.differs),
    [true, false, true],
  );
});

test("compaction, errors and changes to visible arguments are comparable", () => {
  const a = run("a", 4096, "full"),
    b = run("b", 4096, "full");
  a.ops[0] = op(1, "tool.ended", { tool: "read", args: "file1" });
  b.ops[0] = op(1, "tool.ended", { tool: "read", args: "file2" });
  a.ops.push(op(2, "context.compact.ended", { changed: true }));
  assert.deepEqual(
    align(a, b).map((row) => row.differs),
    [true, true],
  );
  b.meta.mode = "metrics";
  assert.equal(align(a, b)[0].differs, false);
  b.ops[0].data.exit_code = 1;
  assert.equal(align(a, b)[0].differs, true);
});
