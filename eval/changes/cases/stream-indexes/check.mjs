import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { readReply } = await load("features/streaming.ts");
const read = (delta) =>
  readReply(new Response("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n", { headers: { "content-type": "text/event-stream" } }));
for (const [key, bad] of [["reasoning_details", [-1, 2.5, 1024, "0", null]], ["tool_calls", [-1, 2.5, 1024, "0"]]])
  for (const index of bad) await assert.rejects(read({ [key]: [{ index }] }), /index/i);
await assert.rejects(read({ tool_calls: [{ index: 1023, id: "last" }, { id: "overflow" }] }), /index/i);
assert.equal((await read({ tool_calls: [{ id: "first" }, { id: "second" }] })).choices[0].message.tool_calls.length, 2);
const r = await read({ tool_calls: [{ index: 1023, id: "last" }, { index: 0, id: "first" }], reasoning_details: [{ text: "ok" }] });
assert.deepEqual(r.choices[0].message.tool_calls.map((c) => c.id), ["first", "last"]);
console.log("checks passed " + process.argv[2]);
