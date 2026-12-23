// Opt-in local smoke test. Only the synthetic file may be read. No shell calls.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { configure } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import { nativeAdapter } from "../features/native-tools.ts";
import { execute } from "../agent.ts";
import { Halt } from "../trajectory.ts";
import { toolCallsOf, textOf } from "../messages.ts";

const names = ["qwen", "devstral", "gpt-oss"];
const name = process.argv[2];
if (!name) {
  for (const model of names) {
    const child = spawnSync(process.execPath, [process.argv[1], model], {
      stdio: "inherit",
      timeout: 200000,
    });
    if (child.status !== 0) process.exitCode = 1;
  }
} else {
  if (!names.includes(name)) throw Error("Unknown local profile");
  for (const key of [
    "MODEL",
    "BASE_URL",
    "API_KEY",
    "USAGE_FILE",
    "FEATURES",
    "CONTEXT_WINDOW",
    "MAX_STEPS",
    "EFFORT",
    "TRACE",
  ])
    delete process.env[key];
  const profile = fileURLToPath(new URL("../profiles/" + name + ".json", import.meta.url));
  const { features, options } = configure(["--config", profile]);
  if (process.env.BASE_URL !== "http://127.0.0.1:11434/v1" || options.verify)
    throw Error("Local profiles only");
  process.env.TRACE_DIR = join(process.cwd(), "traces", "profile-smoke");
  process.env.EXPERIMENT_ID = "local-profile-smoke";
  const dir = await mkdtemp(join(tmpdir(), "keel-profile-"));
  const start = process.cwd();
  try {
    process.chdir(dir);
    await writeFile("report.txt", "Identifier: MARBLE-6328\nVerdict: PASS\n");
    const adapter = nativeAdapter(process.env.MODEL),
      parse = adapter.fromWire;
    let reads = 0;
    adapter.fromWire = (r) => {
      const msg = parse(r);
      if (process.env.SHOW_ANSWERS === "1")
        console.error("Visible reply", JSON.stringify(textOf(msg.parts)).slice(0, 350));
      for (const call of toolCallsOf(msg.parts)) {
        if (call.name !== "read" || call.args?.path !== "report.txt")
          throw new Halt("guard_blocked");
        reads++;
      }
      return msg;
    };
    const verify = [
      process.execPath,
      "-e",
      `const {answer,tools}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
      process.exit(tools>0&&answer.includes("MARBLE-6328")&&/\\bPASS\\b/.test(answer)?0:1)`,
    ];
    const result = await execute(
      adapter,
      "First call read with path report.txt. Do not guess. Reply with the exact identifier and verdict in every final response including confirmations. Use no other tools.",
      6,
      parseFeatures(features),
      { ...options, verify, limits: { requests: 8, tools: 5, milliseconds: 180000 } },
    );
    const passed =
      result.termination === "model_finished" &&
      reads > 0 &&
      result.output.includes("MARBLE-6328") &&
      /\bPASS\b/.test(result.output);
    console.log(
      JSON.stringify({
        name,
        passed,
        reads,
        verification: result.verification,
        termination: result.termination,
        usage: result.usage,
      }),
    );
    if (!passed) process.exitCode = 1;
  } finally {
    process.chdir(start);
    await rm(dir, { recursive: true, force: true });
  }
}
