import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { resolveWindow } = await load("features/context-window.ts");
const { newUsage } = await load("model.ts");
delete process.env.CONTEXT_WINDOW;
process.env.BASE_URL = "http://localhost:11434/v1";
const get = (model, models) => {
  globalThis.fetch = async () => Response.json({ models });
  return resolveWindow(model, newUsage());
};
const latest = { name: "a:latest", context_length: 8000 };
assert.equal(await get("a", [latest, { model: "a", context_length: 12000 }]), 12000);
assert.equal(await get("a", [null, { name: "a", context_length: -1 }, { name: "a", context_length: 2.5 }, latest]), 8000);
assert.equal(await get("a", [{ name: "a", context_length: 0 }, { name: "a", context_length: 9000 }, latest]), 9000);
assert.equal(await get("local:5000/team/a", [{ name: "local:5000/team/a:latest", context_length: 777 }]), 777);
assert.equal(await get("a:7b", [{ name: "a:7b:latest", context_length: 6000 }]), 4096);
console.log("checks passed " + process.argv[2]);
