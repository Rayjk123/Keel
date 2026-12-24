import assert from "node:assert/strict";
import { buildTree } from "/work/tree.mjs";

const flat = [
  { id: 1, parentId: null, name: "root-b" },
  { id: 2, parentId: null, name: "root-a" },
  { id: 3, parentId: 2,    name: "child-b" },
  { id: 4, parentId: 2,    name: "child-a" },
  { id: 5, parentId: 3,    name: "grandchild-a" },
  { id: 6, parentId: 3,    name: "grandchild-b" },
  { id: 7, parentId: 1,    name: "child-c" },
];

const roots = buildTree(flat);

// two roots, sorted
assert.equal(roots.length, 2);
assert.equal(roots[0].name, "root-a");
assert.equal(roots[1].name, "root-b");

// root-a children
const ra = roots[0];
assert.equal(ra.children.length, 2);
assert.equal(ra.children[0].name, "child-a");
assert.equal(ra.children[1].name, "child-b");

// child-b has grandchildren, sorted
const cb = ra.children[1];
assert.equal(cb.children.length, 2);
assert.equal(cb.children[0].name, "grandchild-a");
assert.equal(cb.children[1].name, "grandchild-b");
assert.equal(cb.children[0].children.length, 0);

// root-b has one child
assert.equal(roots[1].children.length, 1);
assert.equal(roots[1].children[0].name, "child-c");
assert.equal(roots[1].children[0].children.length, 0);

// child-a has no children
assert.equal(ra.children[0].children.length, 0);

// single root
const single = buildTree([{ id: 1, parentId: null, name: "only" }]);
assert.equal(single.length, 1);
assert.equal(single[0].children.length, 0);

// empty
assert.deepEqual(buildTree([]), []);

// does not mutate input
const before = JSON.stringify(flat);
buildTree(flat);
assert.equal(JSON.stringify(flat), before);

console.log(["checks passed", ...process.argv.slice(2)].join(" "));
