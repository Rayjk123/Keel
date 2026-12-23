// The simplest worker to beat: the everyday keel command gets the request once and nothing checks its answer.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { task } = JSON.parse(readFileSync(0, "utf8")) as { task: string };
const keel = new URL("../../cli/keel.ts", import.meta.url).pathname;
const r = spawnSync(process.execPath, [keel, "--print", ...process.argv.slice(2), task], {
  stdio: ["ignore", 2, 2],
});
process.exitCode = r.status ?? 1;
