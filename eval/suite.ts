import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Observation } from "./evidence.ts";
import { Halt } from "../trajectory.ts";

type Action = { tool: string; args: Record<string, unknown> };
type Check = Action & { error?: boolean; contains?: string };
export type Task = {
  id: string;
  tier: "E2" | "E3";
  prompt: string;
  files: Record<string, string>;
  limits: { requests: number; tools: number; milliseconds: number };
  script?: (Action | string)[];
  expect: {
    answer: string;
    calls: Check[];
    files?: Record<string, string>;
    context?: string;
    decision?: { feature: string; reason: string };
  };
  rubric?: string;
};
export type Suite = { version: 1; name: string; cases: Task[]; base?: unknown; sweep?: unknown };
const id = /^[a-z][a-z0-9-]{0,63}$/;
const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);
function fields(x: unknown, keys: string[]) {
  if (!object(x) || Object.keys(x).some((k) => !keys.includes(k)))
    throw Error("Invalid fields, expected " + keys.join(", "));
}
function text(x: unknown): x is string {
  return typeof x === "string" && x.length <= 65536 && !!x.trim();
}
function files(x: Record<string, string>) {
  if (
    !object(x) ||
    Object.keys(x).length > 16 ||
    Object.entries(x).some(
      ([k, v]) =>
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(k) || typeof v !== "string" || v.length > 65536,
    ) ||
    new Set(Object.keys(x).map((k) => k.toLowerCase())).size !== Object.keys(x).length
  )
    throw Error("Invalid fixture files");
}
export function guard(t: Task, tool: string, args: unknown) {
  if (!object(args)) throw new Halt("guard_blocked");
  if (["working_memory", "planning", "keel"].includes(tool)) return;
  if (typeof args.path === "string" && Object.hasOwn(t.files, args.path)) {
    if (tool === "read") return;
    if (tool === "edit" && t.tier === "E3" && Object.hasOwn(t.expect.files ?? {}, args.path))
      return;
  }
  throw new Halt("guard_blocked");
}
export function suite(input: unknown, scripted: boolean) {
  const s = input as Suite;
  fields(s, ["version", "name", "cases", "base", "sweep"]);
  if (
    s.version !== 1 ||
    !text(s.name) ||
    !id.test(s.name) ||
    !Array.isArray(s.cases) ||
    !s.cases.length
  )
    throw Error("Invalid suite");
  const tasks = new Map<string, Task>();
  for (const t of s.cases) {
    fields(t, ["id", "tier", "prompt", "files", "limits", "script", "expect", "rubric"]);
    if (
      !text(t.id) ||
      !id.test(t.id) ||
      tasks.has(t.id) ||
      !["E2", "E3"].includes(t.tier) ||
      !text(t.prompt) ||
      ("rubric" in t && !text(t.rubric))
    )
      throw Error("Invalid or duplicate case");
    files(t.files);
    fields(t.limits, ["requests", "tools", "milliseconds"]);
    for (const [k, max] of Object.entries({ requests: 24, tools: 20, milliseconds: 300000 })) {
      const n = t.limits[k as keyof Task["limits"]];
      if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error("Invalid limit " + k);
    }
    const e = t.expect;
    fields(e, ["answer", "calls", "files", "decision", "context"]);
    if (
      ("context" in e && !text(e.context)) ||
      !text(e.answer) ||
      !Array.isArray(e.calls) ||
      e.calls.length > t.limits.tools
    )
      throw Error("Invalid grader");
    if (e.decision !== undefined) {
      fields(e.decision, ["feature", "reason"]);
      if (!text(e.decision.feature) || !text(e.decision.reason)) throw Error("Invalid decision");
    }
    if (e.files !== undefined) files(e.files);
    if (t.tier === "E3" ? !Object.keys(e.files ?? {}).length : !!e.files)
      throw Error("Only E3 tasks require expected edits");
    for (const [path, content] of Object.entries(e.files ?? {}))
      if (!Object.hasOwn(t.files, path) || content === t.files[path])
        throw Error("Expected edit must change a fixture");
    for (const c of e.calls) {
      fields(c, ["tool", "args", "error", "contains"]);
      guard(t, c.tool, c.args);
      if (("error" in c && typeof c.error !== "boolean") || ("contains" in c && !text(c.contains)))
        throw Error("Invalid call check");
    }
    if (scripted || t.script !== undefined) {
      if (!Array.isArray(t.script) || !t.script.length || typeof t.script.at(-1) !== "string")
        throw Error("Script must end with an answer");
      for (const c of t.script)
        if (typeof c !== "string") {
          fields(c, ["tool", "args"]);
          guard(t, c.tool, c.args);
        }
    }
    tasks.set(t.id, t);
  }
  return tasks;
}
export function check(t: Task, events: Observation[], actual: Record<string, string>) {
  const failures: string[] = [];
  const steps = events;
  if (steps.length !== t.expect.calls.length) failures.push("call count");
  t.expect.calls.forEach((c, i) => {
    const e = steps[i];
    if (
      !e ||
      e.tool !== c.tool ||
      e.error !== !!c.error ||
      !object(e.args) ||
      !e.step ||
      e.step <= (steps[i - 1]?.step ?? 0) ||
      Object.entries(c.args).some(
        ([k, v]) => !isDeepStrictEqual((e.args as Action["args"])[k], v),
      ) ||
      (c.contains && !e.visible.includes(c.contains))
    )
      failures.push("call " + (i + 1) + " " + c.tool);
  });
  const expected = { ...t.files, ...t.expect.files };
  if (!isDeepStrictEqual(actual, expected)) {
    failures.push("workspace");
    const paths = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const path of paths) {
      if (!Object.hasOwn(actual, path)) failures.push(`missing: ${path}`);
      else if (!Object.hasOwn(expected, path)) failures.push(`unexpected: ${path}`);
      else if (actual[path] !== expected[path]) failures.push(`changed: ${path}`);
    }
  }
  return failures;
}
export function workspace() {
  return Object.fromEntries(readdirSync(".").map((p) => [p, readFileSync(p, "utf8")]));
}
export const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
