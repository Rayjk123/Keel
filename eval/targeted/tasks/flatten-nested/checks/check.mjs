import assert from "node:assert/strict";
import { flatten } from "/work/flatten.mjs";

// basic nested object
const r = flatten({ a: { b: { c: 1 }, d: 2 }, e: 3 });
assert.equal(r["a.b.c"], 1);
assert.equal(r["a.d"], 2);
assert.equal(r["e"], 3);
assert.equal(Object.keys(r).length, 3);

// arrays are leaves
const r2 = flatten({ tags: ["x", "y"], meta: { count: 2 } });
assert.deepEqual(r2["tags"], ["x", "y"], "arrays are leaves");
assert.equal(r2["meta.count"], 2);
assert.equal(Object.keys(r2).length, 2);

// custom separator
const r3 = flatten({ a: { b: 1 } }, "/");
assert.equal(r3["a/b"], 1);

// null values are leaves
const r4 = flatten({ x: null, y: { z: null } });
assert.equal(r4["x"], null);
assert.equal(r4["y.z"], null);

// empty object
assert.deepEqual(flatten({}), {});

// flat object (no nesting)
const r5 = flatten({ x: 1, y: "hello" });
assert.equal(r5["x"], 1);
assert.equal(r5["y"], "hello");

// config-shaped object
const cfg = {
  server: { host: "localhost", port: 8080, tls: { enabled: false } },
  db: { port: 5432 },
  tags: ["web", "api"],
};
const r6 = flatten(cfg);
assert.equal(r6["server.host"], "localhost");
assert.equal(r6["server.port"], 8080);
assert.equal(r6["server.tls.enabled"], false);
assert.equal(r6["db.port"], 5432);
assert.deepEqual(r6["tags"], ["web", "api"]);
assert.equal(Object.keys(r6).length, 5);

// does not mutate original
const orig = { a: { b: 1 } };
flatten(orig);
assert.deepEqual(orig, { a: { b: 1 } });

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
