import assert from "node:assert/strict";
const { run } = await import("/work/cli.mjs");
run(["add", "water plants", "Garden"]);
run(["add", "call bank", "money"]);
assert.equal(run(["list"]), "1 water plants\n2 call bank");
assert.equal(run(["list", "--tag", "garden"]), "1 water plants");
assert.equal(run(["list", "--tag", "travel"]), "no notes");
assert.equal(run(["list", "--tag"]), "missing tag name");
console.log(["checks passed", ...process.argv.slice(2)].join(" "));
