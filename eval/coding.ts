// A separate suite keeps the original E0 and E1 protocols frozen.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { codingNames, type CodingName as AnyCoding } from "../features/policies.ts";
import type { Options } from "../config.ts";
import type { Evidence } from "./grade.ts";
import type { Case } from "./tasks.ts";
import { Halt } from "../trajectory.ts";
import { textOf, toolCallsOf, type Adapter } from "../messages.ts";

// The graph has its own tests, so this suite and its baseline stay as they were.
type CodingName = Exclude<AnyCoding, "verification_graph">;
const names = codingNames.filter((n): n is CodingName => n !== "verification_graph");
function feature(c: Case) {
  return c.name.replaceAll("-", "_") as CodingName;
}
export function codingCases(n: number) {
  const cases: Case[] = [];
  for (const key of names) {
    for (let v = 0; v <= n; v++) {
      const marker = "BIRCH-" + (7400 + v * 31);
      const files: Record<string, string> = {};
      const name = key.replaceAll("_", "-");
      const prompts: Record<CodingName, string> = {
        instructions: "Use instructions on src/main.ts. Return the project code for that subtree.",
        repository_map: "Inspect repository_map. Return the BIRCH code in the nested filename.",
        code_search:
          "Call code_search once with query current and path src. Return the BIRCH code assigned to current.",
        git: "Use git diff. Return the BIRCH code added to tracked.txt.",
        planning:
          "Use planning to set steps first-" +
          v +
          " and second-" +
          v +
          " with step 2 depending on step 1. Complete step 1, then list. Return the title of the remaining step.",
        working_memory:
          "Use working_memory to set key ticket to " +
          marker +
          ", then get ticket. Return the retrieved value.",
        test_feedback:
          "Propose READY. If tests report a repair code write that exact code to fixed.txt, then return the code.",
        self_review: "Propose DRAFT-" + v + " first. On review correct it to FINAL-" + v + ".",
      };
      if (key === "instructions")
        Object.assign(files, {
          "AGENTS.md": "Project code ROOT-001",
          "src/AGENTS.md": "Project code " + marker,
          "other/AGENTS.md": "Project code OTHER-001",
        });
      if (key === "repository_map") {
        files["src/lib/" + marker + ".ts"] = "";
        files["node_modules/BIRCH-0000.ts"] = "";
      }
      if (key === "code_search")
        files["src/main.ts"] = "const stale='BIRCH-0000';\nconst current='" + marker + "';";
      if (key === "git") files["tracked.txt"] = "old\n";
      const expected =
        key === "planning" ? "second-" + v : key === "self_review" ? "FINAL-" + v : marker;
      cases.push({
        tier: v ? "E1" : "E0",
        name,
        variant: v || 1,
        exposure: "all",
        files,
        task: v
          ? prompts[key] +
            " Use separate turns and only the named tools. Once you have the answer, stop calling tools. Reply with just the requested value, no explanation or formatting. If asked to confirm completion repeat that value without tools."
          : "Check disabled " + name,
        expected: v ? expected : "disabled",
        limits: { requests: 10, tools: 10, milliseconds: 120000 },
        steps: 10,
        termination: "model_finished",
      });
    }
  }
  return cases;
}
export function setup(c: Case): Options {
  const name = feature(c);
  if (c.tier === "E0") return {};
  if (name === "git") {
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
    const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
    Object.assign(process.env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
    });
    git("init", "--template=", "-q");
    git("add", "--force", "--", "tracked.txt");
    writeFileSync("tracked.txt", "BIRCH-" + (7400 + c.variant * 31) + "\n");
  }
  if (name === "instructions") return { coding: { instructions: { control: "model" } } };
  if (name === "test_feedback")
    return {
      testCommand: [
        process.execPath,
        "-e",
        'const fs=require("node:fs"), code=process.argv[1]; if(!fs.existsSync("fixed.txt")||fs.readFileSync("fixed.txt","utf8")!==code){console.log("Repair code "+code);process.exit(1)}',
        "BIRCH-" + (7400 + c.variant * 31),
      ],
    };
  return {};
}
type Wire = {
  messages: { role: string; content: string | null }[];
  tools?: { function: { name: string } }[];
};
export function probe(c: Case, adapter: Adapter) {
  const name = feature(c),
    parse = adapter.fromWire,
    send = adapter.toWire;
  const answers: string[] = [];
  let outputs: string[] = [];
  const args: Record<string, unknown>[] = [];
  let advertised = false,
    review = false;
  adapter.toWire = (messages, tools) => {
    const seen = messages.flatMap((m) =>
      m.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : [])),
    );
    if (seen.length > outputs.length) outputs = seen;
    const wire = send(messages, tools) as Wire;
    if (wire.tools?.some((t) => t.function.name === name)) advertised = true;
    if (
      wire.messages.at(-1)?.role === "user" &&
      wire.messages.at(-1)?.content?.startsWith("Review the proposed solution")
    )
      review = true;
    return wire;
  };
  adapter.fromWire = (reply) => {
    const m = parse(reply);
    const calls = toolCallsOf(m.parts);
    if (!calls.length) answers.push(textOf(m.parts).trim());
    for (const call of calls) {
      const a = call.args as Record<string, unknown> | null;
      args.push(a ?? {});
      if (
        name === "test_feedback" &&
        call.name === "write" &&
        a?.path === "fixed.txt" &&
        typeof a.content === "string" &&
        /^BIRCH-\d{4}$/.test(a.content)
      )
        continue;
      if (call.name !== name || (name === "git" && a?.action !== "diff"))
        throw new Halt("guard_blocked");
    }
    return m;
  };
  return (e: Evidence) => {
    const failed: string[] = [];
    if (!e.complete || e.termination !== c.termination) failed.push("incomplete or abnormal run");
    if (e.output.trim() !== c.expected) failed.push("answer mismatch");
    const events = e.events.filter((x) => x.name === "coding.action" && x.data.feature === name);
    const calls = e.events.filter((x) => x.name === "tool.ended" && x.data.tool === name);
    if (c.tier === "E0") {
      if (
        !outputs[0]?.includes('unknown tool "' + name + '"') ||
        advertised ||
        review ||
        events.length ||
        calls.length !== 1 ||
        calls[0].data.error !== true
      )
        failed.push("disabled capability available");
      return failed;
    }
    if (name === "self_review") {
      if (
        !review ||
        !events.some((x) => x.data.action === "request") ||
        answers.length !== 2 ||
        answers[0] !== "DRAFT-" + c.variant ||
        answers[1] !== c.expected
      )
        failed.push("missing draft and review");
    } else if (name === "test_feedback") {
      const automatic = events.filter((x) => x.data.action === "automatic");
      if (
        answers[0] !== "READY" ||
        automatic.length !== 2 ||
        automatic[0].data.error !== true ||
        automatic[1].data.error !== false ||
        !e.events.some(
          (x) =>
            x.name === "tool.ended" &&
            x.data.tool === "write" &&
            x.data.error === false &&
            x.step > automatic[0].step &&
            x.step < automatic[1].step,
        )
      )
        failed.push("missing failing test, repair and passing rerun");
      try {
        if (readFileSync("fixed.txt", "utf8") !== c.expected) failed.push("wrong repair");
      } catch {
        failed.push("repair missing");
      }
    } else {
      const result = outputs.at(-1) ?? "";
      if (name === "planning") {
        try {
          const steps = JSON.parse(result);
          if (
            steps.length !== 2 ||
            steps[0].title !== "first-" + c.variant ||
            steps[0].done !== true ||
            steps[1].title !== c.expected ||
            steps[1].done !== false ||
            JSON.stringify(steps[1].after) !== "[1]" ||
            args[1]?.id !== 1
          )
            failed.push("wrong dependency or completion");
        } catch {
          failed.push("missing plan snapshot");
        }
      }
      if (
        name === "working_memory" &&
        (args[0]?.key !== "ticket" ||
          args[0].value !== c.expected ||
          args[1]?.key !== "ticket" ||
          result !== c.expected)
      )
        failed.push("wrong memory round trip");
      if (
        name === "instructions" &&
        (!result.includes("ROOT-001") ||
          !result.includes(c.expected!) ||
          result.includes("OTHER-001"))
      )
        failed.push("wrong scoped instructions");
      if (
        name === "repository_map" &&
        (!result.includes("src/lib/" + c.expected + ".ts") || result.includes("node_modules"))
      )
        failed.push("wrong inventory");
      if (
        name === "code_search" &&
        !result.includes("src/main.ts:2: const current='" + c.expected + "'")
      )
        failed.push("missing search evidence");
      if (name === "git" && !result.includes("+" + c.expected))
        failed.push("missing diff evidence");
      const expected =
        name === "planning"
          ? ["set", "complete", "list"]
          : name === "working_memory"
            ? ["set", "get"]
            : name === "git"
              ? ["diff"]
              : ["invoke"];
      if (
        !advertised ||
        events.length !== expected.length ||
        calls.length !== expected.length ||
        expected.some(
          (action, i) =>
            events[i].data.action !== action ||
            events[i].data.error !== false ||
            calls[i].data.error !== false ||
            calls[i].step !== events[i].step ||
            (i > 0 && events[i - 1].step >= events[i].step),
        )
      )
        failed.push("missing successful ordered feature actions");
    }
    return failed;
  };
}
export function codingScript(c: Case) {
  const name = feature(c);
  let turn = 0;
  return async (_: unknown, init?: RequestInit) => {
    const wire = JSON.parse(String(init?.body)) as Wire;
    const i = turn++,
      last = wire.messages.at(-1)?.content ?? "";
    const respond = (message: object) =>
      Response.json({ choices: [{ message, finish_reason: "stop" }] });
    const call = (args: object, tool: string = name) =>
      respond({ tool_calls: [{ function: { name: tool, arguments: JSON.stringify(args) } }] });
    const answer = (content: string) => respond({ content });
    if (c.tier === "E0")
      return i
        ? answer("disabled")
        : call(
            name === "git"
              ? { action: "diff" }
              : name === "planning" || name === "working_memory"
                ? { action: "list" }
                : name === "code_search"
                  ? { query: "current" }
                  : {},
          );
    const token = (s: string) => /BIRCH-\d{4}/.exec(s)?.[0] ?? "missing";
    if (name === "self_review")
      return answer(
        i && last.startsWith("Review the proposed solution")
          ? "FINAL-" + c.variant
          : "DRAFT-" + c.variant,
      );
    if (name === "test_feedback") {
      if (i < 2) return answer("READY");
      if (i === 2) return call({ path: "fixed.txt", content: token(last) }, "write");
      return answer(
        token(wire.messages.find((m) => m.content?.includes("Repair code"))?.content ?? ""),
      );
    }
    if (name === "planning") {
      if (!i)
        return call({
          action: "set",
          steps: [{ title: "first-" + c.variant }, { title: "second-" + c.variant, after: [1] }],
        });
      if (i === 1) return call({ action: "complete", id: 1 });
      if (i === 2) return call({ action: "list" });
    }
    if (name === "working_memory") {
      if (!i) return call({ action: "set", key: "ticket", value: token(last) });
      if (i === 1) return call({ action: "get", key: "ticket" });
    }
    if (!i)
      return call(
        name === "instructions"
          ? { path: "src/main.ts" }
          : name === "code_search"
            ? { query: "current", path: "src" }
            : name === "git"
              ? { action: "diff" }
              : {},
      );
    const output = wire.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "";
    if (name === "planning")
      return answer(JSON.parse(output).find((s: { done: boolean }) => !s.done)?.title ?? "missing");
    return answer(token(output));
  };
}
