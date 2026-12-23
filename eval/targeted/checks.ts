// Turns a task's own visible checks into a verification graph, so runs with no checks, checks only and checks with repair can be compared.
import type { Profile } from "../../config.ts";
import { checkCommand, type Files, type Task } from "./tasks.ts";

export const checkModes = ["observe", "stop", "repair"] as const;
export type CheckMode = (typeof checkModes)[number];
export type CheckResult = { first?: string; result?: string; repairs: number };

const LAUNCH = `
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const [program, file, files] = process.argv.slice(1);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(require("node:os").tmpdir(), "keel-")));
let r;
try {
  for (const [name, body] of Object.entries(JSON.parse(files))) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(body, "base64"));
  }
  r = spawnSync(program, [path.join(dir, file)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 25000, maxBuffer: 4e6 });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
const shown = (text) => (text ?? "").replaceAll(dir, "checks");
process.stdout.write(shown(r.stdout));
process.stderr.write(shown(r.stderr) + (r.error ? r.error.message : ""));
process.exitCode = r.status ?? 1;
`;

export function withChecks(profile: Profile, checks: Files, mode: CheckMode): Profile {
  const [program, file] = checkCommand({ hidden: checks })!;
  return {
    ...profile,
    features: {
      ...profile.features,
      verification_graph: { control: mode === "observe" ? "observe" : "harness" },
    },
    verificationGraph: {
      version: 1,
      entry: "tests",
      required: ["tests"],
      limits: { transitions: 40, repairs: mode === "repair" ? 3 : 0, seconds: 120 },
      ignore: [],
      nodes: {
        tests: {
          type: "command",
          argv: ["node", "-e", LAUNCH, program, file, JSON.stringify(checks)],
          seconds: 30,
          on: { pass: "done", fail: mode === "repair" ? "repair" : "failed" },
        },
        ...(mode === "repair"
          ? { repair: { type: "repair" as const, on: { changed: "tests" } } }
          : { failed: { type: "failure" as const } }),
        done: { type: "success" },
      },
    },
  };
}

export const withoutChecks = (tasks: Task[]) =>
  tasks.filter((t) => !Object.keys(t.checks).length).map((t) => t.id);
