import type { Case } from "./tasks.ts";

export type Evidence = {
  complete: boolean;
  termination: string;
  output: string;
  events: { name: string; step: number; data: Record<string, unknown> }[];
  reads: string[];
  ranges?: { offset?: unknown; limit?: unknown }[];
};
// Success requires both the answer and evidence of the requested behavior.
export function grade(c: Case, e: Evidence) {
  const failed: string[] = [];
  const check = (ok: boolean, label: string) => {
    if (!ok) failed.push(label);
  };
  check(e.complete, "incomplete trace");
  check(e.termination === c.termination, "expected " + c.termination + ", got " + e.termination);
  if (c.expected) check(e.output.trim() === c.expected, "answer mismatch");
  const events = (name: string) => e.events.filter((x) => x.name === name);
  const tools = events("tool.ended");
  const actions = events("capability.invoked").filter((x) => !x.data.error);
  const operation = (name: string) => actions.find((x) => x.data.action === name);
  if (c.tier === "E0") {
    const attempts = events("model.started").length;
    if (c.name === "transient")
      check(events("retry.started").length === 1 && attempts === 3, "retry count");
    if (c.name === "permanent" || c.name === "request-cap")
      check(attempts === 1, "unexpected request");
    if (c.name === "guard" || c.name === "batch-cap") check(!tools.length, "unexpected dispatch");
    if (c.name === "confirmation") check(attempts === 2, "confirmation missing");
    if (c.name === "loop" || c.name === "stall") check(tools.length === 3, "wrong stop boundary");
    return failed;
  }
  const reads = tools.filter((t) => t.data.tool === "read");
  const target = "case-" + c.variant + ".txt";
  const sequences: Record<string, string[]> = {
    resources: [],
    recovery: ["old.txt", target],
    "loop-escape": ["old.txt", "index.txt", target],
    verification: [target, "check.txt"],
    retention: [target, "noise.txt"],
    pressure: [target, "noise.txt"],
  };
  const sequence = sequences[c.name] ?? [target];
  if (c.name === "arguments")
    check(e.ranges?.[0]?.offset === c.variant + 1 && e.ranges[0].limit === 2, "wrong read range");
  if (c.name === "pressure") {
    const drop = operation("drop");
    check(
      !!drop &&
        Number(drop.data.before_chars) >= 5000 &&
        drop.data.id === 1 &&
        Number(drop.data.before_chars) > Number(drop.data.after_chars) &&
        reads[0]?.step < drop.step &&
        drop.step < reads[1]?.step,
      "no reduction between reads",
    );
  }
  check(JSON.stringify(e.reads) === JSON.stringify(sequence), "read sequence");
  check(
    reads.length === sequence.length &&
      reads.every(
        (r, i) =>
          !!r.data.error === (["recovery", "missing", "loop-escape"].includes(c.name) && i === 0),
      ),
    "read outcome",
  );
  if (["recovery", "loop-escape", "retention"].includes(c.name)) {
    check(
      reads.every((r, i) => !i || r.step > reads[i - 1].step),
      "expected separate read turns",
    );
  }
  if (["retention", "pressure"].includes(c.name)) {
    check(Number(reads[1]?.data.output_bytes) >= 3000, "distractor too short");
  }
  if (c.exposure === "progressive") {
    const load = actions.find((x) => x.data.action === "load" && x.data.tool === "read");
    check(!!load && !!reads[0] && load.step < reads[0].step, "missing prior read load");
  }
  if (c.name === "resources") check(!!operation("status"), "missing status");
  if (c.name === "restore") {
    const list = operation("list"),
      drop = operation("drop"),
      restore = operation("restore");
    check(
      !!reads[0] &&
        !!list &&
        !!drop &&
        !!restore &&
        reads[0].step < list.step &&
        list.step < drop.step &&
        drop.step < restore.step &&
        drop.data.id === 1 &&
        restore.data.id === 1,
      "missing ordered archive and restore",
    );
  }
  return failed;
}
