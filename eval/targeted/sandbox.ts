// Runs Keel and the hidden checks in throwaway containers with no network and no view of the graders.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { command } from "../../subprocess.ts";
import type { Profile } from "../../config.ts";
import type { Usage } from "../../model.ts";
import type { Limits } from "./plan.ts";
import { checkCommand, digest, type Files, type Task } from "./tasks.ts";

export const IMAGE = "keel-targeted-eval";
const REPO = new URL("../../", import.meta.url).pathname;
const HERE = new URL("./", import.meta.url).pathname;
const locked = (name: string) => [
  "run",
  "--rm",
  "-i",
  "--init",
  "--name",
  name,
  "--pull",
  "never",
  "--network",
  "none",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--user",
  "1000:1000",
  "--pids-limit",
  "256",
  "--memory",
  "1g",
  "--cpus",
  "1",
  "--read-only",
  "--tmpfs",
  "/work:exec,uid=1000,gid=1000,size=128m",
  "--tmpfs",
  "/tmp:exec,uid=1000,gid=1000,size=128m",
  "--env",
  "HOME=/tmp",
  "--env",
  "PYTHONDONTWRITEBYTECODE=1",
];

export type Reply = { status: number; contentType: string; retryAfter?: string; body: string };
export type Ask = (path: string, body: string, signal: AbortSignal) => Promise<Reply>;
export type AgentResult = {
  output: string;
  termination: string;
  classification: string;
  usage: Usage;
  resources: Record<string, { requests: number; missing: number; tools: number }>;
  files: Files;
  skipped: string[];
  lost: string[];
  trace: Files;
};
export type Job = {
  task: string;
  prompt: string;
  files: Files;
  mayChange: string[];
  profile: Profile;
  limits: Limits;
  model: string;
  provider: string;
  contextWindow: number;
  experiment: string;
};

export async function buildImage() {
  const built = await command(
    ["docker", "build", "-q", "--provenance=false", "--pull=false", "-t", IMAGE, HERE],
    300_000,
  );
  if (built.error || built.status !== 0)
    throw Error("Could not build the eval image: " + (built.error?.message ?? built.stderr));
  const id = await command(
    ["docker", "image", "inspect", "-f", "{{json .RootFS.Layers}}", IMAGE],
    30_000,
  );
  if (id.error || id.status !== 0)
    throw Error("Could not read the eval image: " + (id.error?.message ?? id.stderr));
  return JSON.parse(id.stdout) as string[];
}

export function sourceFiles() {
  const list = (dir: string) =>
    readdirSync(join(REPO, dir))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f));
  return ["", "features", "protocols"].flatMap(list).sort();
}
const git = async (...args: string[]) => {
  const r = await command(["git", "-C", REPO, ...args], 60_000);
  if (r.error || r.status !== 0)
    throw Error(`git ${args[0]} failed: ` + (r.error?.message ?? r.stderr.trim()));
  return r.stdout;
};
export async function commitOf(ref: string) {
  try {
    return (await git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim();
  } catch {
    throw Error("There is no commit called " + ref);
  }
}

export const sourceDigest = () =>
  digest([
    ...sourceFiles().map((f) => [f, readFileSync(join(REPO, f), "utf8")]),
    readFileSync(join(HERE, "inside.ts"), "utf8"),
  ]);

export async function stage(commit?: string) {
  const dir = mkdtempSync(join(tmpdir(), "keel-eval-"));
  if (commit) {
    const files = (await git("ls-tree", "-r", "--name-only", commit))
      .split("\n")
      .filter((f) => /^((features|protocols)\/)?[^/]+\.ts$/.test(f));
    for (const file of [...files, "package.json"]) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), await git("show", `${commit}:${file}`));
    }
  } else {
    for (const file of sourceFiles()) cpSync(join(REPO, file), join(dir, file));
    cpSync(join(REPO, "package.json"), join(dir, "package.json"));
  }
  cpSync(join(HERE, "inside.ts"), join(dir, "eval/targeted/inside.ts"));
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
    chmodSync(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644);
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

const kill = (name: string) => command(["docker", "kill", name], 30_000).catch(() => undefined);

export function runAgent(keel: string, job: Job, ask: Ask, signal?: AbortSignal) {
  const name = "keel-eval-" + randomUUID();
  const args = [
    ...locked(name),
    "--mount",
    `type=bind,src=${keel},dst=/keel,readonly`,
    IMAGE,
    "node",
    "/keel/eval/targeted/inside.ts",
  ];
  return new Promise<{ result?: AgentResult; log: string; error?: string }>((resolve) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const open = new Map<number, AbortController>();
    let log = "";
    let result: AgentResult | undefined;
    let error: string | undefined;
    const fail = (message: string) => {
      error ??= message;
      void kill(name);
    };
    const abort = () => fail("cancelled");
    const timer = setTimeout(
      () => fail("the container outlived its time limit"),
      job.limits.milliseconds + 90_000,
    );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdin.on("error", () => {});
    child.stderr.on("data", (b: Buffer) => {
      if (log.length < 2_000_000) log += b.toString();
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return fail("the container sent an unreadable message");
      }
      if (message.type === "result") result = message;
      else if (message.type === "cancel") open.get(message.id)?.abort();
      else if (message.type === "request") {
        const controller = new AbortController();
        open.set(message.id, controller);
        ask(message.path, message.body, controller.signal)
          .then(
            (reply) => ({ ...reply }),
            (e: Error) => ({
              status: 0,
              contentType: "",
              body: "",
              error: `${e.name}: ${e.message}`,
            }),
          )
          .then((reply) => {
            open.delete(message.id);
            if (!child.stdin.writable) return;
            child.stdin.write(
              JSON.stringify({ type: "response", id: message.id, ...reply }) + "\n",
            );
          });
      } else fail("the container sent an unknown message");
    });
    child.on("error", (e) => (error ??= e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      open.forEach((c) => c.abort());
      if (!result) error ??= `the container stopped with code ${code}`;
      resolve({ result: error ? undefined : result, log, error });
    });
    child.stdin.write(JSON.stringify(job) + "\n");
  });
}

const GRADER = `
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const job = JSON.parse(fs.readFileSync(0, "utf8"));
for (const [root, files] of [["/work", job.files], ["/tmp/hidden", job.hidden]])
  for (const [name, body] of Object.entries(files)) {
    const to = path.join(root, name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, Buffer.from(body, "base64"));
  }
const [program, file] = job.check;
const r = spawnSync(program, [path.join("/tmp/hidden", file), job.token], { cwd: "/work", encoding: "utf8", timeout: 60000, maxBuffer: 4e6 });
process.stdout.write(JSON.stringify({ status: r.status, error: r.error && r.error.message, stdout: r.stdout, stderr: r.stderr }));
`;
export type Grade = { passed: boolean; detail: string; broken?: string };

export async function grade(task: Pick<Task, "hidden">, files: Files): Promise<Grade> {
  const token = randomUUID();
  const name = "keel-grade-" + randomUUID();
  const job = JSON.stringify({ files, hidden: task.hidden, check: checkCommand(task), token });
  const r = await command(
    ["docker", ...locked(name), IMAGE, "node", "-e", GRADER],
    120_000,
    undefined,
    job,
  );
  if (r.error || r.status !== 0) {
    await kill(name);
    return { passed: false, detail: "", broken: r.error?.message ?? r.stderr.slice(-2000) };
  }
  const out = JSON.parse(r.stdout) as {
    status: number | null;
    error?: string;
    stdout: string;
    stderr: string;
  };
  const passed =
    out.status === 0 && out.stdout.trimEnd().split("\n").at(-1) === "checks passed " + token;
  return {
    passed,
    detail: [out.error, out.stdout, out.stderr]
      .filter(Boolean)
      .join("\n")
      .replaceAll(token, "")
      .slice(-4000),
  };
}
