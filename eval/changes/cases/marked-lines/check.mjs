import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { rejectedReply, rejection } = await load("text-mode.ts");
const breaks = ["\n", "\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"];
for (const b of breaks) {
  const text = "one" + b + "two";
  const lines = rejectedReply(text, rejection(text)).split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  assert.equal(lines.length, 3, JSON.stringify(b));
  assert.ok(lines.every((l) => l.startsWith("| ")), JSON.stringify(b));
}
console.log("checks passed " + process.argv[2]);
