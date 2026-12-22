import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { nativeAdapter } = await load("features/native-tools.ts");
const { failureClass } = await load("reliability.ts");
const parse = (n) => nativeAdapter("fake").fromWire({ choices: [{ message: { tool_calls: Array.from({ length: n }, () => ({ function: { name: "read", arguments: "{}" } })) } }] });
assert.equal(parse(100).parts.length, 100);
assert.throws(() => parse(101), (e) => /101/.test(e.message) && failureClass(e.reason) === "protocol");
console.log("checks passed " + process.argv[2]);
