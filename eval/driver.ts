import { Halt } from "../trajectory.ts";
import type { Case } from "./tasks.ts";
import type { ToolCallPart } from "../messages.ts";

// Enforced before a batch runs, even for a malformed or uncooperative model.
export function guard(c: Case, calls: ToolCallPart[]) {
  for (const call of calls) {
    if (call.name === "keel") continue;
    const path = (call.args as { path?: unknown } | null)?.path;
    if (
      call.name === "read" &&
      typeof path === "string" &&
      (Object.hasOwn(c.files, path) ||
        (c.name === "missing" && path === "case-" + c.variant + ".txt") ||
        (["recovery", "loop-escape"].includes(c.name) && path === "old.txt"))
    )
      continue;
    throw new Halt("guard_blocked");
  }
}
type Wire = {
  messages: { role: string; content: string | null }[];
  tools?: { function: { name: string } }[];
};
const action = (name: string, args: object) => ({
  function: { name, arguments: JSON.stringify(args) },
});
const read = (path: string) => action("read", { path });
const runtime = (actionName: string, params = {}) =>
  action("keel", { action: actionName, ...params });
const response = (message: object) =>
  Response.json({ choices: [{ message, finish_reason: "stop" }] });
const calls = (...tool_calls: ReturnType<typeof action>[]) => response({ tool_calls });
const text = (content: string) => response({ content });

// Only the provider is simulated. The real adapter, tools and session still run.
export function scripted(c: Case) {
  let turn = 0;
  let answer = "";
  return async (_url: unknown, init?: RequestInit) => {
    const wire = JSON.parse(String(init?.body)) as Wire;
    const index = turn++;
    const observations = wire.messages.filter((m) => m.role === "tool").map((m) => m.content ?? "");
    const last = observations.at(-1) ?? "";
    const visible = (name: string) => wire.tools?.some((t) => t.function.name === name);
    if (c.tier === "E0") {
      switch (c.name) {
        case "transient":
          if (!index) return new Response("retry", { status: 429 });
          break;
        case "permanent":
          return new Response("bad request", { status: 400 });
        case "batch-cap":
          return calls(read("report.txt"), read("report.txt"));
        case "loop":
          return calls(read("report.txt"));
        case "stall":
          return calls(action("read", { path: "report.txt", limit: index + 1 }));
        case "guard":
          return calls(action("bash", { command: "echo disallowed" }));
        case "invalid":
          return Response.json({ choices: [] });
      }
      return text(index ? "confirmed" : "candidate");
    }
    const target = "case-" + c.variant + ".txt";
    const extract = (value: string) => {
      const token = /Identifier: ([A-Z]+-\d+)/.exec(value)?.[1];
      const verdict = /Verdict: (PASS|FAIL)/.exec(value)?.[1];
      return token && verdict ? token + " " + verdict : "missing evidence";
    };
    if (c.name === "resources") {
      if (!index) return calls(runtime("status"));
      return text(String(JSON.parse(last).limits.tools));
    }
    if (c.name === "missing")
      return !index
        ? calls(read(target))
        : text(last.includes("file not found") ? "MISSING" : "unexpected");
    if (c.name === "arguments" && !index)
      return calls(action("read", { path: target, offset: c.variant + 1, limit: 2 }));
    if (c.name === "loop-escape") {
      if (!index) return calls(read("old.txt"));
      if (index === 1) return calls(read("index.txt"));
      if (index === 2) return calls(read(/Current: (case-\d+\.txt)/.exec(last)?.[1] ?? "unknown"));
    }
    if (c.name === "discovery" && !visible("read")) return calls(runtime("load", { tool: "read" }));
    if (c.name === "recovery" && !index) return calls(read("old.txt"));
    if (
      !index ||
      (((c.name === "discovery" && c.exposure === "progressive") || c.name === "recovery") &&
        index === 1)
    )
      return calls(read(target));
    if (c.name === "restore") {
      if (index === 1) return calls(runtime("list"));
      if (index === 2) return calls(runtime("drop", { id: JSON.parse(last)[0].id }));
      if (index === 3)
        return observations[0].startsWith("[archived ")
          ? calls(runtime("restore", { id: 1 }))
          : text("archive failed");
    }
    if (c.name === "verification") {
      if (index === 1) return calls(read("check.txt"));
      return text(extract(last + "\n" + observations[0]));
    }
    if (!answer) answer = extract(c.name === "restore" ? observations[0] : last);
    if (c.name === "pressure") {
      if (index === 1) return calls(runtime("drop", { id: 1 }));
      if (index === 2) return calls(read("noise.txt"));
    }
    if (c.name === "retention" && index === 1) return calls(read("noise.txt"));
    return text(answer);
  };
}
