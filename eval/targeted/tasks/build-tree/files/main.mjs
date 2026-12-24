import { flat } from "./nodes.mjs";
import { buildTree } from "./tree.mjs";

function print(nodes, indent = "") {
  for (const n of nodes) {
    console.log(indent + n.name);
    print(n.children, indent + "  ");
  }
}
print(buildTree(flat));
// root-a
//   child-a
//   child-b
//     grandchild-a
//     grandchild-b
// root-b
//   child-c
