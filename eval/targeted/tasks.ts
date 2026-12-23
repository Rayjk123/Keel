// Loads the small coding tasks and works out which files a run changed.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const kinds = ["fix-function", "change-together", "find-cause", "shell"] as const;
export type Files = Record<string, string>;
export type Task = {
  id: string;
  kind: (typeof kinds)[number];
  split: "compare" | "held";
  prompt: string;
  mayChange: string[];
  files: Files;
  hidden: Files;
  checks: Files;
  solution: Files;
  wrong: Files;
};

const ROOT = new URL("./tasks/", import.meta.url).pathname;
const encode = (path: string) => readFileSync(path).toString("base64");

export function readTree(root: string): Files {
  if (!existsSync(root)) return {};
  return Object.fromEntries(
    readdirSync(root, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((path) => [path.slice(root.length).replace(/^\//, ""), encode(path)]),
  );
}

export function loadTask(id: string, root = ROOT): Task {
  const dir = join(root, id);
  const meta = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
  const keys = ["kind", "split", "prompt", "mayChange"];
  if (Object.keys(meta).some((k) => !keys.includes(k)) || keys.some((k) => !(k in meta)))
    throw Error(`${id}: task.json needs exactly ${keys.join(", ")}`);
  const task: Task = {
    id,
    ...meta,
    files: readTree(join(dir, "files")),
    hidden: readTree(join(dir, "hidden")),
    checks: readTree(join(dir, "checks")),
    solution: readTree(join(dir, "solution")),
    wrong: readTree(join(dir, "wrong")),
  };
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error("Invalid task name " + id);
  if (!kinds.includes(task.kind) || !["compare", "held"].includes(task.split))
    throw Error(id + ": invalid kind or split");
  if (typeof task.prompt !== "string" || !task.prompt.trim()) throw Error(id + ": missing prompt");
  if (!Array.isArray(task.mayChange) || !task.mayChange.length)
    throw Error(id + ": missing mayChange");
  if (!Object.keys(task.files).length) throw Error(id + ": no files");
  if (Object.keys(task.checks).length && !checkCommand({ hidden: task.checks }))
    throw Error(id + ": checks/ needs check.mjs or check.py");
  if (!checkCommand(task)) throw Error(id + ": needs hidden/check.mjs or hidden/check.py");
  for (const side of [task.solution, task.wrong]) {
    if (!Object.keys(side).length) throw Error(id + ": needs a solution and a wrong answer");
    for (const path of Object.keys(side))
      if (!task.mayChange.includes(path)) throw Error(`${id}: ${path} is not in mayChange`);
  }
  return task;
}

export function checkCommand(task: Pick<Task, "hidden">) {
  if (task.hidden["check.mjs"]) return ["node", "check.mjs"];
  if (task.hidden["check.py"]) return ["python3", "check.py"];
}

export const taskNames = (root = ROOT) =>
  readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

export function selectTasks(choice: unknown, held: boolean, root = ROOT): Task[] {
  const all = taskNames(root).map((id) => loadTask(id, root));
  let chosen: Task[];
  if (choice === "compare" || choice === "held") chosen = all.filter((t) => t.split === choice);
  else if (Array.isArray(choice) && choice.length && new Set(choice).size === choice.length)
    chosen = choice.map((id) => {
      const task = all.find((t) => t.id === id);
      if (!task) throw Error("Unknown task " + id);
      return task;
    });
  else throw Error('tasks must be "compare", "held" or a list of names');
  if (!chosen.length) throw Error("No tasks selected");
  if (!held && chosen.some((t) => t.split === "held"))
    throw Error("Held-back tasks are for confirming a winner. Pass --held to use them");
  return chosen;
}

export function changes(task: Task, after: Files) {
  const damaged = Object.keys(task.files).filter(
    (p) => !task.mayChange.includes(p) && after[p] !== task.files[p],
  );
  const extra = Object.keys(after).filter((p) => !(p in task.files) && !task.mayChange.includes(p));
  return { damaged, extra };
}

export const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
