import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
const dir = mkdtempSync(join(tmpdir(), "proposal-"));
writeFileSync(join(dir, "task.txt"), "Create candidate.ts");
writeFileSync(
  join(dir, "stub.mjs"),
  `import { writeFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith("/api/tags")) return Response.json({ models: [{ name: "local", digest: "test" }] });
  const wire = JSON.parse(init.body);
  writeFileSync("schemas.json", JSON.stringify(wire.tools.map((x) => x.function.name).sort()));
  return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: "write", arguments: JSON.stringify({ path: "unexpected.ts", content: "wrong" }) } }] }, finish_reason: "tool_calls" }] });
};`,
);
const out = join(dir, "result");
const child = spawnSync(process.execPath, ["--import", join(dir, "stub.mjs"), resolve("scripts/propose.ts"), "local", join(dir, "task.txt"), out], { encoding: "utf8", timeout: 20000 });
assert.match(child.stderr, /guard_blocked/);
assert.equal(existsSync(join(out, "unexpected.ts")), false);
assert.deepEqual(JSON.parse(readFileSync(join(out, "schemas.json"), "utf8")), ["edit", "read", "write"]);
console.log("checks passed " + process.argv[2]);
