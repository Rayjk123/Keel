import assert from "node:assert/strict";
const load = (file) => import(process.cwd() + "/" + file);
const { design } = await load("eval/design.ts");
const spec = { models: ["scripted"], tasks: ["format"], repetitions: 1, seed: 3, base: {}, sweep: { completionPolicy: ["none", "summary"] } };
for (const base of ["", 1, true, [], null, new Map(), new Date()]) assert.throws(() => design({ ...spec, base }));
for (const levels of [[undefined, "summary"], [, "summary"]]) assert.throws(() => design({ ...spec, sweep: { completionPolicy: levels } }));
assert.deepEqual(design({ ...spec, sweep: { completionPolicy: [null, "summary"] } }).conditions[0].profile, {});
console.log("checks passed " + process.argv[2]);
