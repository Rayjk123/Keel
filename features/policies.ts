// Sparse additions keep old experiments and the original switch matrix intact.
export const memories = ["pinned", "recent", "recall"] as const;
export const CODING = {
  instructions: ["harness", "model"],
  planning: ["model", "harness"],
  repository_map: ["model", "harness"],
  code_search: ["model"],
  working_memory: ["model", "hybrid", "harness"],
  git: ["model"],
  test_feedback: ["harness", "model", "hybrid"],
  self_review: ["harness"],
  verification_graph: ["harness", "model", "hybrid", "observe"],
} as const;
export type CodingName = keyof typeof CODING;
export type Policy = {
  control: "model" | "harness" | "hybrid" | "observe" | "off";
  maxRetries?: number;
  allowUndo?: boolean;
  architecture?: (typeof memories)[number];
  capacity?: number;
};
export type Policies = Partial<Record<CodingName, Policy>>;
export const codingNames = Object.keys(CODING) as CodingName[];
export function policy(name: CodingName, value: unknown): Policy {
  if (typeof value === "boolean") return { control: value ? CODING[name][0] : "off" };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid " + name + " policy");
  const p = value as Policy;
  if (p.control !== "off" && !(CODING[name] as readonly string[]).includes(p.control))
    throw Error("Invalid " + name + " control");
  for (const k of Object.keys(p)) {
    if (k === "control") continue;
    if (name === "working_memory" && (p.control === "model" || p.control === "hybrid")) {
      if (k === "architecture" && memories.some((x) => x === p.architecture)) continue;
      if (k === "capacity" && Number.isInteger(p.capacity) && p.capacity! >= 1 && p.capacity! <= 12) continue;
    }
    if (
      k === "maxRetries" &&
      name === "test_feedback" &&
      ["hybrid", "harness"].includes(p.control) &&
      Number.isSafeInteger(p.maxRetries) &&
      p.maxRetries! >= 0 &&
      p.maxRetries! <= 5
    )
      continue;
    if (k === "allowUndo" && name === "git" && p.control === "model" && typeof p.allowUndo === "boolean")
      continue;
    throw Error("Invalid " + name + " setting " + k);
  }
  return p;
}
