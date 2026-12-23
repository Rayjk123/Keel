// Local single-file proposals. Never import, run or install the generated module.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { execute } from "../agent.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { parseFeatures } from "../features/index.ts";
import { toolCallsOf } from "../messages.ts";
import { Halt } from "../trajectory.ts";
const [model, file, path] = process.argv.slice(2);
if (!model || !file || !path || /cloud/i.test(model)) throw Error("Use MODEL TASK.txt NEW_DIR");
const host = "http://127.0.0.1:11434";
const tag = (await (await fetch(host + "/api/tags")).json()).models.find(
  (x: { name: string }) => x.name === model,
);
if (!tag?.digest || tag.remote_model || tag.remote_host)
  throw Error("Local installed model required");
const task = readFileSync(file, "utf8");
const out = resolve(path);
mkdirSync(out, { mode: 0o700 });
process.chdir(out);
for (const name of ["API_KEY", "EFFORT", "USAGE_FILE", "TRACEPARENT"]) delete process.env[name];
Object.assign(process.env, {
  TRACE: "metrics",
  TRACE_PROVIDER: "ollama",
  TRACE_DIR: join(out, "traces"),
  MODEL: model,
  BASE_URL: host + "/v1",
  CONTEXT_WINDOW: "32768",
});
const adapter = nativeAdapter(model),
  parse = adapter.fromWire;
const toWire = adapter.toWire.bind(adapter);
adapter.toWire = (messages, tools) =>
  toWire(
    messages,
    tools.filter((tool) => ["read", "write", "edit"].includes(tool.name)),
  );
adapter.fromWire = (r) => {
  const m = parse(r);
  for (const c of toolCallsOf(m.parts)) {
    const path = (c.args as { path?: unknown })?.path;
    if (!["read", "write", "edit"].includes(c.name) || path !== "candidate.ts")
      throw new Halt("guard_blocked");
  }
  return m;
};
const syntax = [process.execPath, "--check", "candidate.ts"];
const r = await execute(
  adapter,
  task +
    "\nWrite the complete TypeScript module to candidate.ts using the write tool. Only read, write and edit on that path are permitted. No shell. Submit when finished.",
  10,
  parseFeatures("test_feedback,-reasoning_replay"),
  {
    testCommand: syntax,
    completionPolicy: "none",
    coding: { test_feedback: { control: "harness", maxRetries: 2 } },
    limits: { tools: 10, requests: 10, milliseconds: 420000 },
  },
);
writeFileSync(
  "result.json",
  JSON.stringify(
    {
      model,
      digest: tag.digest,
      termination: r.termination,
      usage: r.usage,
      resources: r.resources,
    },
    null,
    2,
  ),
);
if (r.termination !== "model_finished" || !readFileSync("candidate.ts", "utf8").trim())
  throw Error("No valid proposal: " + r.termination);
console.log("Candidate ready for independent review", out);
