import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const { execute } = await load("agent.ts");
const { nativeAdapter } = await load("features/native-tools.ts");
const { textAdapter } = await load("text-mode.ts");
const { parseFeatures } = await load("features/index.ts");
const work = { native: { tool_calls: [{ id: "a", function: { name: "bash", arguments: '{"command":"true"}' } }] }, text: { content: "```bash\ntrue\n```" } };
for (const mode of ["native", "text"]) {
  globalThis.fetch = async () => Response.json({ choices: [{ message: work[mode], finish_reason: mode === "native" ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const r = await execute((mode === "native" ? nativeAdapter : textAdapter)("fake"), "task", 3, parseFeatures(mode === "native" ? "none,+native_tools" : "none"));
  assert.match(r.output, /3/);
  writeFileSync("/tmp/run.log", "$ true\n" + r.output + "\n");
  const py = "import sys; sys.path.insert(0, 'bench'); from pathlib import Path; import summarize; print(summarize.agent_reason(Path('/tmp/run.log')))";
  const said = spawnSync("python3", ["-c", py], { encoding: "utf8" });
  assert.equal(said.stdout.trim(), "step-limit", r.output + said.stderr);
}
console.log("checks passed " + process.argv[2]);
