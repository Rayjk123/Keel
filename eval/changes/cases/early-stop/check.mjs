import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { anthropic } = await load("anthropic.ts");
const read = (first, order) => {
  const block = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
    { type: "content_block_stop", index: 0 },
  ];
  const delta = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } };
  const events = [{ type: "message_start", message: { usage: { input_tokens: 1 }, stop_reason: first } }, ...(order === "late" ? [...block, delta] : [delta, ...block]), { type: "message_stop" }];
  const body = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
  return anthropic.read(new Response(body, { headers: { "content-type": "text/event-stream" } }), { alive() {}, note() {}, spent() {} });
};
for (const first of [null, undefined]) assert.equal((await read(first, "late")).choices[0].message.content, "hello");
await assert.rejects(read(null, "early"));
await assert.rejects(read("end_turn", "late"));
console.log("checks passed " + process.argv[2]);
