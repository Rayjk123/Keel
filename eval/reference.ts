import { proxyResponse } from "./proxy.ts";
// Same requested Sol model, two harnesses. Only fixed, public synthetic prompts are sent.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  appendFileSync,
  readFileSync,
  lstatSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execute } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseFeatures } from "../features/index.ts";
import { toolCallsOf } from "../messages.ts";
import { Halt } from "../trajectory.ts";
const model = "gpt-6.2-sol";
const editing = process.argv[3] === "--edit";
const original = "export const inRange = (n, lo, hi) => n >= lo && n < hi;\n";
const corrected = original.replace("n < hi", "n <= hi");
const tasks = editing
  ? [
      [
        "inclusive",
        "Fix range.js so both endpoints are included. Change only the upper-bound comparison operator, preserving every other byte. Read range.js first. Do not run the code or create other files. When done reply only DONE.",
        "DONE",
      ],
    ]
  : [
      [
        "fallback",
        "In JavaScript, replace only the operator in count || 7 to preserve zero but default null and undefined. Return only the replacement operator.",
        "??",
      ],
      [
        "copy",
        "In Python, what does this print? Return only the integer. a = [[0]] * 3; a[0][0] += 2; print(sum(x[0] for x in a))",
        "6",
      ],
      [
        "bounds",
        "Given JavaScript function f(n){let a=0; for(let i=1;i<n;i++) a+=i; return a}, return only f(5) as an integer.",
        "10",
      ],
      [
        "truth",
        "Return the exact output of JSON.stringify([Boolean('0'),Boolean(0)]) in JavaScript, with no spaces.",
        "[true,false]",
      ],
    ];
const path = process.argv[2];
if (!path) throw Error("Supply a fresh output directory");
const out = resolve(path);
mkdirSync(out);
const schema = join(out, "action.json");
if (editing)
  writeFileSync(
    schema,
    JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["action", "path", "old_string", "new_string", "content"],
      properties: {
        action: { type: "string", enum: ["read", "edit", "reply"] },
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        content: { type: "string" },
      },
    }),
  );
const version = spawnSync("codex", ["--version"], { encoding: "utf8" }).stdout.trim();
const flags = parseFeatures("-streaming,-reasoning_replay");
const limits = editing
  ? { requests: 5, tools: 3, milliseconds: 360000 }
  : { requests: 2, tools: 1, milliseconds: 150000 };
const protocol = {
  transport: editing ? "structured action" : "JSON content",
  fixture: editing ? original : undefined,
  model,
  version,
  tasks,
  flags,
  limits,
  completionPolicy: "preserve_format" as const,
};
writeFileSync(join(out, "protocol.json"), JSON.stringify(protocol, null, 2) + "\n");
for (const k of ["API_KEY", "EFFORT", "USAGE_FILE", "TRACEPARENT", "KEEL_REVISION"])
  delete process.env[k];
Object.assign(process.env, {
  MODEL: model,
  TRACE: "metrics",
  TRACE_PROVIDER: "codex-exec-proxy",
  BASE_URL: "http://offline.invalid/v1",
  CONTEXT_WINDOW: "8192",
});
for (const [i, [id, prompt, expected]] of tasks.entries()) {
  const task = editing
    ? prompt
    : prompt +
      " No explanation or formatting. Do not use tools or inspect files. Preserve the exact format if asked to confirm.";
  for (const route of i % 2 ? ["keel", "codex"] : ["codex", "keel"]) {
    const usage: unknown[] = [],
      answers: string[] = [];
    const started = Date.now();
    const root = process.cwd();
    const fixture = mkdtempSync(join(tmpdir(), "keel-range-"));
    const directEdit = editing && route === "codex";
    const calls: string[] = [];
    try {
      if (editing) writeFileSync(join(fixture, "range.js"), original);
      if (editing && route === "keel") process.chdir(fixture);
      function ask(input: string) {
        const cwd = directEdit ? fixture : mkdtempSync(join(tmpdir(), "keel-reference-"));
        try {
          const cp = spawnSync(
            "codex",
            [
              "exec",
              "--ignore-user-config",
              "--ephemeral",
              "--sandbox",
              directEdit ? "workspace-write" : "read-only",
              "--skip-git-repo-check",
              "--json",
              ...(editing && !directEdit ? ["--output-schema", schema] : []),
              "-m",
              model,
              "-",
            ],
            { input, cwd, encoding: "utf8", timeout: 70000 },
          );
          const events = cp.stdout
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          const result = events
            .slice()
            .reverse()
            .find((e) => e.type === "item.completed" && e.item.type === "agent_message")?.item.text;
          if (
            cp.status !== 0 ||
            !result ||
            (!directEdit &&
              events.some(
                (e) => e.item && e.item.type !== "agent_message" && e.item.type !== "reasoning",
              ))
          )
            throw new Halt("reference_error");
          if (directEdit)
            for (const e of events)
              if (e.type === "item.completed" && e.item.type !== "agent_message")
                calls.push(e.item.type);
          usage.push(
            events
              .slice()
              .reverse()
              .find((e) => e.type === "turn.completed")?.usage ?? null,
          );
          return result.trim();
        } finally {
          if (!directEdit) rmSync(cwd, { recursive: true, force: true });
        }
      }
      let termination = "model_finished",
        answer = "";
      if (route === "codex") {
        answer = ask(task);
        answers.push(answer);
      } else {
        process.env.TASK_ID = id;
        process.env.TRACE_DIR = join(out, id);
        globalThis.fetch = async (_, init) => {
          const result = ask(
            editing
              ? "Select the next assistant action in this synthetic chat using the supplied JSON schema. Do not use your own tools. Use empty strings for unused fields. For reply put the assistant message in content. Request: " +
                  String(init?.body)
              : 'Respond as the assistant in this synthetic chat. Do not run Codex tools or inspect files. Output only a JSON object {"content":"your next assistant response"} for the next turn. Request: ' +
                  String(init?.body),
          );
          return proxyResponse(result, editing, answers);
        };
        const a = nativeAdapter(model),
          parse = a.fromWire;
        a.fromWire = (r) => {
          const m = parse(r);
          for (const c of toolCallsOf(m.parts)) {
            if (
              !editing ||
              !["read", "edit"].includes(c.name) ||
              (c.args as { path?: string })?.path !== "range.js"
            )
              throw new Halt("guard_blocked");
            calls.push(c.name);
          }
          return m;
        };
        const r = await execute(a, task, limits.requests, flags, {
          completionPolicy: protocol.completionPolicy,
          limits,
        });
        answer = r.output.trim();
        termination = r.termination;
      }
      const path = join(fixture, "range.js");
      const validEdit =
        editing &&
        readdirSync(fixture).length === 1 &&
        lstatSync(path).isFile() &&
        readFileSync(path, "utf8") === corrected;
      const passed =
        (!editing || validEdit) && termination === "model_finished" && answer === expected;
      appendFileSync(
        join(out, "results.jsonl"),
        JSON.stringify({
          id,
          route,
          task,
          expected,
          calls,
          validEdit: editing ? validEdit : undefined,
          answers,
          answer,
          passed,
          termination,
          usage,
          ms: Date.now() - started,
        }) + "\n",
      );
      console.log(id, route, termination, passed);
      if (termination === "reference_error") throw Error("Reference unavailable");
    } finally {
      process.chdir(root);
      rmSync(fixture, { recursive: true, force: true });
    }
  }
}
