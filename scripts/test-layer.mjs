// Run each file once in CI. New tests join integration unless explicitly grouped.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
const groups = {
  unit: ["bedrock", "compare", "features", "tools", "eval"],
  replay: ["replay"],
  faults: ["faults"],
  integration: [],
};
const layer = process.argv[2];
if (!Object.hasOwn(groups, layer)) throw Error("Unknown test layer");
const files = readdirSync("test").filter((f) => f.endsWith(".test.ts"));
const names = Object.values(groups).flat();
for (const name of names)
  if (!files.includes(name + ".test.ts")) throw Error("Missing test file " + name);
const chosen = files.filter((f) => {
  const name = f.slice(0, -".test.ts".length);
  return layer === "integration" ? !names.includes(name) : groups[layer].includes(name);
});
if (!chosen.length) throw Error("Empty test layer");
const result = spawnSync(process.execPath, ["--test", ...chosen.map((f) => "test/" + f)], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
