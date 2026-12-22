import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { check } = await load("eval/suite.ts");
const task = { id: "files", tier: "E2", prompt: "go", files: { z: "secret", m: "old", n: "keep" }, limits: { tools: 2, requests: 2, milliseconds: 1000 }, expect: { answer: "done", calls: [] } };
assert.deepEqual(check(task, [], task.files), []);
assert.deepEqual(check(task, [], { a: "secret", m: "new", n: "keep" }), ["workspace", "unexpected: a", "changed: m", "missing: z"]);
assert.deepEqual(check(task, [], { ...task.files, constructor: "extra" }), ["workspace", "unexpected: constructor"]);
console.log("checks passed " + process.argv[2]);
