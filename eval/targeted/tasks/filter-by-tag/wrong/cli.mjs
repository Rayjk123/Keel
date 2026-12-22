import { add, list } from "./store.mjs";

export function run(args) {
  const [command, ...rest] = args;
  if (command === "add") {
    const [text, ...tags] = rest;
    return `added ${add(text, tags).id}`;
  }
  if (command === "list") return list(rest[1]).map((n) => `${n.id} ${n.text}`).join("\n");
  return "unknown command";
}
