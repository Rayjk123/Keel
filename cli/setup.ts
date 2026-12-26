// One command turns on what daily work needs: project instructions, code search, Git and the project's own checks.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { profile, readJson, type HookDef, type Profile } from "../config.ts";
import { graphHash, parseGraph, type Graph } from "../features/verification-graph.ts";
import { approveHooks, hookSummary, loadProjectHookDefs } from "./hooks.ts";
import { canSandbox } from "./sandbox.ts";
import { personalGuidancePath } from "../features/workspace.ts";
import { writePrivate, type Store } from "./store.ts";

export const defaults = (): Profile => ({
  model: "claude-sonnet-5-6",
  connection: "claude-code",
  effort: "medium",
  contextWindow: 200_000,
  maxSteps: 100,
  completionPolicy: "none",
  features: {
    native_tools: true,
    reasoning_replay: false,
    instructions: { control: "harness", files: ["AGENTS.md", "CLAUDE.md"], maxChars: 12_000 },
    code_search: true,
    git: true,
    personal_instructions: true,
  },
  limits: { requests: 80, tools: 200 },
});
const feedback = {
  control: "hybrid",
  maxRetries: 2,
  afterChanges: true,
  seconds: 600,
  maxChars: 8000,
} as const;

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

// The project's usual test command, or undefined when there is no clear one.
export function findTests(root: string): string[] | undefined {
  const at = (name: string) => path.join(root, name);
  const has = (name: string) => fs.existsSync(at(name));
  try {
    const script = JSON.parse(read(at("package.json")) || "{}").scripts?.test;
    if (typeof script === "string" && script.trim() && !script.includes("no test specified")) {
      if (has("pnpm-lock.yaml")) return ["pnpm", "test"];
      if (has("yarn.lock")) return ["yarn", "test"];
      if (has("bun.lock") || has("bun.lockb")) return ["bun", "run", "test"];
      return ["npm", "test"];
    }
  } catch {}
  if (has("Cargo.toml")) return ["cargo", "test"];
  if (has("go.mod")) return ["go", "test", "./..."];
  const names = (d: string) =>
    fs.statSync(at(d), { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(at(d)) : [];
  const folders = [".", "tests", "test"].filter((d) =>
    names(d).some((f) => /^test_.+\.py$|_test\.py$/.test(f)),
  );
  if (folders.length) {
    const venv = [".venv", "venv"].find((d) => has(d + "/bin/python"));
    const python = venv ? venv + "/bin/python" : "python3";
    // Nothing from the project may run here, because no limits apply yet.
    const found = venv
      ? names(venv + "/lib").some((d) => has(`${venv}/lib/${d}/site-packages/pytest`))
      : spawnSync(python, ["-I", "-c", "import pytest"], { cwd: "/", timeout: 20_000 }).status ===
        0;
    if (found) return [python, "-m", "pytest", "-q"];
    const folder = folders.find((d) => names(d).some((f) => /^test.*\.py$/.test(f)));
    if (
      folder &&
      !/pytest/.test(
        read(at("pyproject.toml")) +
          read(at("pytest.ini")) +
          read(at("setup.cfg")) +
          read(at("requirements.txt")) +
          read(at("requirements-dev.txt")),
      )
    )
      return [
        python,
        "-m",
        "unittest",
        ...(folder === "." || has(folder + "/__init__.py") ? [] : ["discover", "-s", folder]),
      ];
  }
  if (/^test\s*:/m.test(read(at("Makefile")))) return ["make", "test"];
}

export const asArgv = (text: string) =>
  /[^\w\s./:=@,+-]|^\s*\w+=/.test(text) ? ["bash", "-c", text] : text.trim().split(/\s+/);

// The model can edit a project's graph, so a changed one needs your yes again.
export function approved(store: Store, graph: Graph) {
  try {
    return fs.readFileSync(store.file("approved-graph"), "utf8") === graphHash(graph);
  } catch {
    return false;
  }
}
export function steps(source: string | Graph) {
  const graph = typeof source === "string" ? parseGraph(readJson(source)) : source;
  return Object.entries(graph.nodes)
    .flatMap(([name, node]) =>
      node.type === "command"
        ? [
            `\n                 ${name}: ${[...Object.entries(node.env ?? {}).map(([k, v]) => k + "=" + v), ...(node.argv ?? [`review by ${node.review!.model} through ${node.review!.connection ?? "openai"}${node.review!.baseUrl ? " at " + node.review!.baseUrl : ""}${node.review!.apiKeyEnv ? " with the key in " + node.review!.apiKeyEnv : ""}`])].join(" ")}`,
          ]
        : [],
    )
    .join("");
}
export type Checks = {
  test?: string[];
  graph?: string;
  hooks?: string;
  allowUnsandboxed?: boolean;
};
// Keeps anything you changed by hand. Only the checks are looked up again.
export function setUp(store: Store, checks: Checks = {}): Profile {
  const file = store.file("profile.json");
  const mine: Profile = fs.existsSync(file) ? profile(readJson(file)) : {};
  const base = defaults();
  const { test_feedback, verification_graph, ...features } = { ...base.features, ...mine.features };
  let graph: Profile["verificationGraph"] = checks.graph;
  if (typeof graph === "string") {
    // Naming the file is your yes to what is in it now.
    graph = path.resolve(store.root, graph);
    writePrivate(store.file("approved-graph"), graphHash(parseGraph(readJson(graph))));
  } else if (
    !checks.test &&
    !(typeof mine.verificationGraph === "string" && !fs.existsSync(mine.verificationGraph))
  ) {
    graph = mine.verificationGraph; // A graph you chose stays while its file exists.
  }
  // Hooks: naming the file is your yes to the commands in it now. A changed file needs a new yes.
  let hookDefsPath: string | undefined;
  if (typeof checks.hooks === "string") {
    hookDefsPath = path.resolve(store.root, checks.hooks);
    const defs = loadProjectHookDefs(hookDefsPath);
    approveHooks(store, defs, store.root, { allowUnsandboxed: checks.allowUnsandboxed });
    if (!canSandbox()) {
      console.warn(
        "Note: macOS sandbox is not available on this system. Hooks will run outside the sandbox.",
      );
    }
  } else if (typeof mine.hookDefs === "string" && fs.existsSync(mine.hookDefs)) {
    hookDefsPath = mine.hookDefs; // A hooks file you chose stays while it exists.
  }
  const next: Profile = { ...base, ...mine, features };
  delete next.testCommand;
  delete next.verificationGraph;
  delete next.hookDefs;
  const command = graph ? undefined : (checks.test ?? findTests(store.root) ?? mine.testCommand);
  if (graph) {
    next.verificationGraph = graph;
    next.features = {
      ...features,
      verification_graph: verification_graph || { control: "harness" },
    };
  } else if (command) {
    next.testCommand = command;
    next.features = { ...features, test_feedback: test_feedback ?? feedback };
  }
  if (hookDefsPath) next.hookDefs = hookDefsPath;
  writePrivate(file, JSON.stringify(profile(next), null, 2) + "\n");
  return next;
}

export const show = (argv: string[]) =>
  argv[0] === "bash" && argv[1] === "-c" ? argv[2] : argv.join(" ");
export function summary(store: Store, p: Profile): string {
  const guidance = ["AGENTS.md", "CLAUDE.md"].find((f) => fs.existsSync(path.join(store.root, f)));
  const unused = !p.verificationGraph && fs.existsSync(path.join(store.root, "checks.json"));
  let hooksLine = "none";
  if (typeof p.hookDefs === "string") {
    try {
      const defs = loadProjectHookDefs(p.hookDefs);
      hooksLine = `${path.relative(store.root, p.hookDefs)} (${hookSummary(defs)})`;
    } catch {
      hooksLine = `${path.relative(store.root, p.hookDefs)} (unreadable)`;
    }
  } else if (Array.isArray(p.hookDefs) && p.hookDefs.length) {
    hooksLine = hookSummary(p.hookDefs as HookDef[]);
  }
  const personalFile = personalGuidancePath();
  let personalLine: string;
  if (!fs.existsSync(personalFile)) {
    personalLine = "none found. Add an AGENTS.md at " + personalFile;
  } else {
    try {
      const st = fs.statSync(personalFile);
      if (!st.isFile()) {
        personalLine = personalFile + " (ignored: not a regular file)";
      } else if (st.size === 0) {
        personalLine = personalFile + " (ignored: empty)";
      } else if (st.size > 256 * 1024) {
        personalLine = personalFile + " (ignored: over 256 KB)";
      } else {
        const b = fs.readFileSync(personalFile);
        const text = b.toString();
        if (b.includes(0) || !Buffer.from(text).equals(b)) {
          personalLine = personalFile + " (ignored: not UTF-8 text)";
        } else if (text.length > 4000) {
          personalLine = personalFile + " (found, truncated to 4,000 characters)";
        } else {
          personalLine = personalFile;
        }
      }
    } catch {
      personalLine = personalFile + " (unreadable)";
    }
  }
  return [
    `Model:         ${p.model} through ${p.connection ?? "openai"}`,
    `Personal:      ${personalLine}`,
    `Instructions:  ${guidance ?? "none found. Add an AGENTS.md to tell Keel about this project"}`,
    `Checks:        ${p.verificationGraph ? `the graph in ${typeof p.verificationGraph === "string" ? path.relative(store.root, p.verificationGraph) : "your profile"}, after every change${steps(p.verificationGraph)}` : p.testCommand ? show(p.testCommand) + ", after every change" : 'none found. Set them with: keel setup --test "your command"'}`,
    ...(unused
      ? [
          "               This project also has a checks.json. If it is a verification graph you trust, run: keel setup --graph checks.json",
        ]
      : []),
    `Hooks:         ${hooksLine}`,
    `Also on:       code search, Git status and history`,
    `Settings:      ${store.file("profile.json")}`,
  ].join("\n");
}
