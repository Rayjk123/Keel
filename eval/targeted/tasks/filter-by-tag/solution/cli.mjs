import { add, list } from "./store.mjs";

export function run(args) {
  const [command, ...rest] = args;
  if (command === "add") {
    const [text, ...tags] = rest;
    return `added ${add(text, tags).id}`;
  }
  if (command === "list") {
    if (rest[0] === "--tag" && !rest[1]) return "missing tag name";
    const found = rest[0] === "--tag" ? list(rest[1]) : list();
    if (rest[0] === "--tag" && !found.length) return "no notes";
    return found.map((n) => `${n.id} ${n.text}`).join("\n");
  }
  return "unknown command";
}
