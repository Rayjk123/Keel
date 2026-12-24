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
assert.equal(roots.length, 2);
assert.equal(roots[0].name, "root-a");
assert.equal(roots[1].name, "root-b");

const ra = roots[0];
assert.equal(ra.children[0].name, "child-a");
assert.equal(ra.children[1].name, "child-b");
assert.equal(ra.children[1].children[0].name, "grandchild-a");
assert.equal(ra.children[1].children[1].name, "grandchild-b");
assert.equal(roots[1].children[0].name, "child-c");

const before = JSON.stringify(flat);
buildTree(flat);
assert.equal(JSON.stringify(flat), before);

console.log("checks passed " + process.argv[2]);
