// The self-improvement loop, a script on top of Keel: take a task from the project's list, do it in a separate copy, check it, and hand over a branch with proof.
// Keel itself only ever does one task, through scripts/work.ts. The list, the branches and your decisions are handled here.
// It never merges, pushes or touches the files you have open. Whether a change is kept is always your decision.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { profile, type Profile } from "../config.ts";
import { glob, parseGraph, type CommandNode, type Graph } from "../features/verification-graph.ts";
import { judge } from "../features/verifier.ts";
import { discard } from "../features/workspace.ts";
import { filesNow, PLEASE_RETRY, type Work } from "../scripts/work.ts";
import { command } from "../subprocess.ts";
import { Halt } from "../trajectory.ts";
import {
  isSecretFile,
  KEEL_ENV,
  readable,
  TrackingGuard,
  visible,
  type Permissions,
} from "../cli/guard.ts";
import { canSandbox } from "../cli/sandbox.ts";
import { steps } from "../cli/setup.ts";
import { Store, writePrivate } from "../cli/store.ts";

export const USAGE = `usage: npm run improve -- [list | run [ID] | show ID | accept ID | reject ID "why"]

  (nothing)     do the next task on the list
  run ID        do this task, also when it was tried before
    --count N   do up to N tasks, one after another
    --from REF  start from this commit or branch instead of the current one
    --profile F use another profile than improve/profile.json
    --yes       don't ask before running the checks for the first time
  list          every task, and how many changes you accepted
  show ID       what was changed and what checked it (--diff for the whole change)
  accept ID     say that you want this change. You merge it yourself
  reject ID     say that you don't, and why`;
const COMMANDS = ["list", "run", "show", "accept", "reject"];

export type Task = { id: string; title: string; task: string };
type Plan = {
  tasks: Task[];
  copy: string[];
  profile: Profile & { verificationGraph: Graph };
  hash: string;
};
type Check = { name: string; outcome: string; seconds: number; output: string };
export type Attempt = {
  version: 1;
  id: string;
  number: number;
  title: string;
  task: string;
  state: "ready" | "failed" | "blocked";
  reason: string;
  base: string;
  started: string;
  minutes: number;
  model: string;
  branch?: string;
  commit?: string;
  files: string[];
  left?: string[]; // new files no check looked at, so they are not in the commit
  careful: string[]; // changed files that decide what the project's checks are worth
  checks: Check[];
  again: Check[]; // the same checks, run once more on the commit itself
  work?: Omit<Work, "files">;
  decision?: { accepted: boolean; reason: string; at: string };
};

const LONGEST = 4 * 3600_000; // For a profile without a time limit of its own.
const WORKER = [process.execPath, path.join(import.meta.dirname, "../scripts/work.ts")];
const plain = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  ...extra,
});
async function git(dir: string, args: string[], signal?: AbortSignal, ok = [0]) {
  const r = await command(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.quotePath=false",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "advice.addIgnoredFile=false",
      "-C",
      dir,
      ...args,
    ],
    300_000,
    signal,
    undefined,
    { env: plain() },
  );
  if (r.error || !ok.includes(r.status ?? -1))
    throw Error(
      `git ${args.find((x) => !x.startsWith("-"))} failed: ` +
        (r.error?.message ?? r.stderr.trim().slice(-500)),
    );
  return r.stdout;
}
const list = (z: string) => z.split("\0").filter(Boolean);
function json(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw Error(`can't read ${file} (${(e as NodeJS.ErrnoException).code})`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
}

export function readTasks(file: string): { tasks: Task[]; copy: string[] } {
  const bad = (why: string): never => {
    throw Error(`${file}: ${why}`);
  };
  const v = json(file) as { version?: unknown; copy?: unknown; tasks?: unknown };
  if (!v || typeof v !== "object" || v.version !== 1 || !Array.isArray(v.tasks))
    return bad('needs "version": 1 and a list of tasks');
  const unknown = Object.keys(v).find((k) => !["version", "copy", "tasks"].includes(k));
  if (unknown) bad("unknown setting " + unknown);
  const seen = new Set<string>();
  for (const t of v.tasks as Record<string, unknown>[]) {
    if (
      !t ||
      typeof t !== "object" ||
      Object.keys(t).some((k) => !["id", "title", "task"].includes(k))
    )
      bad("each task takes id, title and task");
    if (typeof t.id !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(t.id))
      bad(`a task id takes small letters, numbers and dashes, not ${JSON.stringify(t.id)}`);
    if (/-\d+$/.test(t.id as string))
      bad(`${t.id} can't end in a number, because that is how a second try is named`);
    if (seen.has(t.id as string)) bad("two tasks are called " + t.id);
    seen.add(t.id as string);
    for (const k of ["title", "task"])
      if (typeof t[k] !== "string" || !(t[k] as string).trim()) bad(`${t.id} needs a ${k}`);
    if (/[\r\n]/.test(t.title as string) || (t.title as string).length > 72)
      bad(`the title of ${t.id} must be one line of up to 72 characters`);
  }
  const copy = v.copy ?? [];
  if (
    !Array.isArray(copy) ||
    copy.some(
      (c) =>
        typeof c !== "string" ||
        !c ||
        path.isAbsolute(c) ||
        path.normalize(c) !== c ||
        c.split("/").some((p) => p === ".." || p === "." || p.toLowerCase() === ".git") ||
        isSecretFile(c),
    )
  )
    bad("copy must list folders inside the project, such as node_modules");
  return { tasks: v.tasks as Task[], copy: copy as string[] };
}
export function readPlan(root: string, file?: string): Plan {
  const folder = path.join(root, "improve");
  if (!fs.existsSync(path.join(folder, "tasks.json")))
    throw Error(
      "this project has no improve/tasks.json. Keel's own improve folder is an example: tasks.json, profile.json and the checks it names",
    );
  const { tasks, copy } = readTasks(path.join(folder, "tasks.json"));
  const from = file ? path.resolve(file) : path.join(folder, "profile.json");
  const p = profile(json(from));
  if (!p.verificationGraph)
    throw Error(
      from + " needs a verificationGraph, because nobody checks the work before it is handed over",
    );
  const graph = parseGraph(
    typeof p.verificationGraph === "string"
      ? json(path.resolve(path.dirname(from), p.verificationGraph))
      : p.verificationGraph,
  );
  // The graph goes into the profile, so what you agreed to is what runs.
  const whole = { ...p, verificationGraph: graph };
  return {
    tasks,
    copy,
    profile: whole,
    hash: createHash("sha256")
      .update(JSON.stringify([whole, copy]))
      .digest("hex"),
  };
}

// The branches are shared by every worktree of a repository, so the history is too.
async function open(cwd: string) {
  let out: string;
  try {
    out = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
  } catch {
    throw Error("open a Git project first");
  }
  const [root, common] = out.split("\n");
  const store = new Store(path.basename(common) === ".git" ? path.dirname(common) : root);
  return { root: fs.realpathSync(root), store };
}
const runs = (store: Store) => store.file("improve");
const folderOf = (store: Store, a: Pick<Attempt, "id" | "number">) =>
  path.join(runs(store), `${a.id}-${a.number}`);
const save = (store: Store, a: Attempt) =>
  writePrivate(path.join(folderOf(store, a), "attempt.json"), JSON.stringify(a, null, 2) + "\n");
// Oldest first. One damaged file must not hide the others.
export function attempts(store: Store): Attempt[] {
  const found: Attempt[] = [];
  for (const name of fs.existsSync(runs(store)) ? fs.readdirSync(runs(store)) : [])
    try {
      const a = JSON.parse(
        fs.readFileSync(path.join(runs(store), name, "attempt.json"), "utf8"),
      ) as Attempt;
      if (a.version === 1 && name === `${a.id}-${a.number}`) found.push(a);
    } catch {}
  return found.sort((a, b) => a.started.localeCompare(b.started) || a.number - b.number);
}
// Never tried first, then the ones that could not be worked on, in the order of the list.
export function next(
  tasks: Task[],
  past: Attempt[],
  skip: Set<string> = new Set(),
): Task | undefined {
  const blocked = (t: Task) => past.filter((a) => a.id === t.id).length;
  return tasks
    .filter((t) => !skip.has(t.id) && past.every((a) => a.id !== t.id || a.state === "blocked"))
    .sort((a, b) => blocked(a) - blocked(b))[0];
}

// Only one loop at a time, so two never take the same task. Each makes its own file before it looks for others,
// so of two that start together at least one sees the other, and nothing but a dead loop's file is ever removed.
function lock(store: Store) {
  const folder = store.file("improve-locks"); // Not between the attempts, whose folders are named after tasks.
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const own = `${process.pid}-${randomUUID()}`;
  const release = () => fs.rmSync(path.join(folder, own), { force: true });
  fs.writeFileSync(path.join(folder, own), "", { flag: "wx", mode: 0o600 });
  try {
    let running = 0;
    for (const name of fs.readdirSync(folder)) {
      const pid = Number(/^(\d+)-/.exec(name)?.[1]);
      if (!pid || name === own) continue;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (alive) running = pid;
      else fs.rmSync(path.join(folder, name), { force: true });
    }
    if (running) throw Error(`the loop is already running here (process ${running})`);
  } catch (e) {
    release();
    throw e;
  }
  return release;
}

// A repository of its own with only the history up to the starting commit. Other branches could hold earlier tries.
async function copyOf(
  root: string,
  commit: string,
  dir: string,
  copy: string[],
  signal?: AbortSignal,
  exclude?: string,
) {
  fs.mkdirSync(dir);
  await git(dir, ["init", "-q", "-b", "work"], signal);
  await git(
    dir,
    [
      "fetch",
      "-q",
      "--no-tags",
      "--no-write-fetch-head",
      "--update-shallow",
      "--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack",
      root,
      `${commit}:refs/keel/base`,
    ],
    signal,
  );
  await git(dir, ["checkout", "-q", "-B", "work", "refs/keel/base"], signal);
  // Your private ignore rules hold in the copy too.
  exclude ??= (
    await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], signal)
  ).trim();
  fs.mkdirSync(path.join(dir, ".git/info"), { recursive: true });
  if (fs.existsSync(exclude)) fs.copyFileSync(exclude, path.join(dir, ".git/info/exclude"));
  bring(root, dir, copy);
}

// What each check said, from the trace of the run.
export function checksIn(traces: string): Check[] {
  const found: Check[] = [];
  for (const run of fs.existsSync(traces) ? fs.readdirSync(traces) : []) {
    const file = path.join(traces, run, "events.jsonl");
    for (const line of fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [])
      try {
        const { name, data } = JSON.parse(line);
        if (name === "verification_graph.node" && data.type === "command")
          found.push({
            name: data.node,
            outcome: data.outcome,
            seconds: Math.round((data.ms ?? 0) / 1000),
            output: data.output ?? "",
          });
      } catch {}
  }
  return found;
}

// Runs the checks that passed once more, on a fresh copy of the commit. It catches work that needs a file Git ignores.
// Checks that only hand something to later ones run too, but nothing depends on how they end.
async function confirm(
  dir: string,
  graph: Graph,
  ran: string[],
  passed: Set<string>,
  input: object,
  permissions: Permissions,
  signal?: AbortSignal,
): Promise<Check[]> {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-again-")));
  const scratch = path.join(temp, "scratch");
  fs.mkdirSync(scratch);
  const found: Check[] = [];
  const state: Record<string, unknown> = {};
  let guard: TrackingGuard | undefined;
  try {
    guard = new TrackingGuard(
      dir,
      permissions,
      Object.fromEntries(Object.entries(process.env).filter(([k]) => !KEEL_ENV.includes(k))),
      scratch,
    );
    guard.groups = path.join(temp, "groups");
    for (const name of ran) {
      const node = graph.nodes[name] as CommandNode;
      if (!node.argv || (node.result !== "json" && (node.advisory || !passed.has(name)))) continue;
      const refused = await guard.checks(node.argv, signal);
      if (refused) throw Error(refused);
      const run = guard.launch(node.argv);
      const began = performance.now();
      const r = await command(
        run.argv,
        (node.seconds ?? 300) * 1000,
        signal,
        JSON.stringify({ node: name, ...input, state }) + "\n",
        { env: { ...run.env, ...node.env }, cwd: path.join(dir, node.cwd ?? "") },
      );
      const ms = Math.round(performance.now() - began);
      const { outcome, output, state: said } = judge(node, r, ms);
      Object.assign(state, said);
      if (!passed.has(name) || node.advisory) continue;
      found.push({
        name,
        outcome,
        seconds: Math.round(ms / 1000),
        output: node.private || outcome === "pass" ? "" : output.trim().slice(-4000),
      });
      if (outcome !== "pass") break;
    }
    return found;
  } finally {
    guard?.stop();
    discard(temp);
  }
}

const TEST = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.|(^|\/)test_[^/]*$/i;
const BUILD =
  /(^|\/)(\.github|improve)\/|(^|\/)(conftest\.py|package\.json|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s|Makefile|pyproject\.toml|Cargo\.toml|\.gitattributes|\.gitignore)$/i;
function request(task: Task, past: Attempt[]) {
  const why = past
    .filter((a) => a.id === task.id && a.state !== "blocked")
    .map((a) => (a.decision ? (a.decision.accepted ? "" : a.decision.reason) : a.reason))
    .filter(Boolean);
  return (
    task.task +
    (why.length
      ? "\n\nEarlier tries at this were turned down. The reasons given, oldest first:\n" +
        why
          .slice(-4)
          .map((w) => "- " + w.slice(0, 1500))
          .join("\n")
      : "")
  );
}
// Git repositories in the copy, apart from the folders that were brought along. Git runs programs named in their settings.
function repositories(dir: string, skip: string[]) {
  const found: string[] = [];
  for (const folders = [""]; folders.length; ) {
    const at = folders.pop()!;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(path.join(dir, at), { withFileTypes: true });
    } catch {}
    for (const item of items) {
      const file = path.join(at, item.name);
      if (item.name.toLowerCase() === ".git") {
        if (at) found.push(at);
      } else if (item.isDirectory() && !skip.includes(file)) folders.push(file);
    }
  }
  return found;
}

export type Options = {
  cwd?: string;
  id?: string;
  count?: number;
  from?: string;
  profile?: string;
  agree?: (text: string) => Promise<boolean>; // asked when the checks or the model are new
  worker?: string[];
  permissions?: Permissions;
  signal?: AbortSignal;
  say?: (text: string) => void;
  show?: (text: string) => void; // the worker's output while it works
};
export async function improve(o: Options = {}): Promise<Attempt[]> {
  const say = o.say ?? (() => {});
  const { root, store } = await open(o.cwd ?? process.cwd());
  const plan = readPlan(root, o.profile);
  if (o.id && !plan.tasks.some((t) => t.id === o.id))
    throw Error(`no task called ${o.id} in improve/tasks.json`);
  const base = (
    await git(root, ["rev-parse", "--verify", "--end-of-options", (o.from ?? "HEAD") + "^{commit}"])
  ).trim();
  const release = lock(store);
  const done: Attempt[] = [];
  try {
    const agreed = store.file("improve-agreed");
    if (!fs.existsSync(agreed) || fs.readFileSync(agreed, "utf8") !== plan.hash) {
      const { model, connection = "openai", baseUrl } = plan.profile;
      const text = `Each task is done by ${model} through ${connection}${baseUrl ? " at " + baseUrl : ""}, in a separate copy of this project${plan.copy.length ? ` with ${plan.copy.join(", ")}` : ""}.\nThese checks decide whether it is handed to you:${steps(plan.profile.verificationGraph)}`;
      if (!(await o.agree?.(visible(text))))
        throw Error("not started, because you have not agreed to these checks yet");
      writePrivate(agreed, plan.hash);
    }
    const tried = new Set<string>();
    while (done.length < (o.count ?? 1)) {
      o.signal?.throwIfAborted();
      const past = attempts(store);
      const task = o.id
        ? plan.tasks.find((t) => t.id === o.id && !tried.has(t.id))
        : next(plan.tasks, past, tried);
      if (!task) break;
      tried.add(task.id);
      say(`\n${task.id}: ${task.title}`);
      const a = await attempt(task, base, plan, root, store, past, o).catch((e) => {
        if (o.signal?.aborted) say(`Stopped. Nothing of this try at ${task.id} is kept.`);
        throw e;
      });
      done.push(a);
      say(ending(a));
      // Whatever stopped this one would stop the next one too.
      if (a.state === "blocked") break;
    }
    if (!done.length)
      say(
        "Nothing left to do. Add tasks to improve/tasks.json, or do one again with: npm run improve -- run ID",
      );
    return done;
  } finally {
    release();
  }
}

async function attempt(
  task: Task,
  base: string,
  plan: Plan,
  root: string,
  store: Store,
  past: Attempt[],
  o: Options,
): Promise<Attempt> {
  const taken = new Set(
    (
      await git(root, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads/keel",
        "refs/heads/keel/",
      ])
    ).split("\n"),
  );
  for (const f of plan.copy) {
    const at = path.join(root, f);
    if (!fs.existsSync(at))
      throw Error(`${f} is missing here. Install the project's packages first`);
    const known = await git(root, ["ls-files", "--", ":(literal)" + f], o.signal);
    const ignored = await git(root, ["check-ignore", "--", f], o.signal, [0, 1]);
    if (known || !ignored)
      throw Error(
        `copy is only for folders Git ignores, and ${f} is ${known ? "partly tracked" : "not ignored"}`,
      );
  }
  if (taken.has("refs/heads/keel"))
    throw Error(
      "you have a branch called keel, so Git can't make keel/" +
        task.id +
        ". Rename that branch first",
    );
  let number = 1;
  const branch = () => `keel/${task.id}` + (number > 1 ? `-${number}` : "");
  while (
    fs.existsSync(folderOf(store, { id: task.id, number })) ||
    [...taken].some(
      (t) => t === "refs/heads/" + branch() || t.startsWith(`refs/heads/${branch()}/`),
    )
  )
    number++;
  const folder = folderOf(store, { id: task.id, number });
  const began = performance.now();
  const { verificationGraph: graph } = plan.profile;
  const a: Attempt = {
    version: 1,
    id: task.id,
    number,
    title: task.title,
    task: task.task,
    state: "failed",
    reason: "",
    base,
    started: new Date().toISOString(),
    minutes: 0,
    model: plan.profile.model ?? "",
    files: [],
    careful: [],
    checks: [],
    again: [],
  };
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-improve-")));
  try {
    const dir = path.join(temp, "work", path.basename(root));
    fs.mkdirSync(path.dirname(dir));
    await copyOf(root, base, dir, plan.copy, o.signal);
    // Git's own files from before the worker started. What it leaves in the copy's .git is never used.
    const mine = path.join(temp, "git");
    fs.cpSync(path.join(dir, ".git"), mine, {
      recursive: true,
      mode: fs.constants.COPYFILE_FICLONE,
    });
    const own = (args: string[]) =>
      git(dir, ["--git-dir=" + mine, "--work-tree=" + dir, ...args], o.signal);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const traces = path.join(folder, "traces");
    const settings = path.join(temp, "profile.json"),
      result = path.join(temp, "result.json");
    fs.writeFileSync(settings, JSON.stringify(plan.profile));
    const log = fs.openSync(path.join(folder, "log.txt"), "wx", 0o600);
    const decoder = new TextDecoder();
    const r = await command(
      ["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...(o.worker ?? WORKER), settings, result],
      (plan.profile.limits?.milliseconds ?? LONGEST) + 120_000,
      o.signal,
      JSON.stringify({ task: request(task, past) }) + "\n",
      {
        cwd: dir,
        grace: 15_000,
        env: plain({ TRACE_DIR: traces }),
        onOutput(bytes) {
          fs.writeSync(log, bytes);
          o.show?.(readable(decoder.decode(bytes, { stream: true })));
        },
      },
    ).finally(() => fs.closeSync(log));
    a.checks = checksIn(traces);
    const { files: passed, ...said } = (
      fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, "utf8")) : {}
    ) as Work;
    if (said.state) a.work = said;
    const finished = r.status === 0 && said.state === "finished" && !!passed;
    a.reason =
      said.reason ||
      (r.error?.message ??
        (finished ? "" : r.stdout.trim().split("\n").at(-1) || "the worker stopped"));
    if (r.status === PLEASE_RETRY || (!a.work && r.error?.code !== "ETIMEDOUT"))
      a.state = "blocked";
    try {
      await handOver();
    } catch (e) {
      o.signal?.throwIfAborted();
      const why = "the work could not be handed over: " + (e as Error).message;
      a.reason = finished ? why : `${a.reason}\n${why}`;
    }
    return a;

    async function handOver() {
      const nested = repositories(dir, plan.copy);
      // Git refuses to be told to leave out what it ignores anyway.
      const direct = (f: string) =>
        fs.realpathSync(path.dirname(path.join(dir, f))) === path.dirname(path.join(dir, f));
      const out = [...plan.copy, ...nested].filter(
        (f) => fs.existsSync(path.dirname(path.join(dir, f))) && direct(f),
      );
      const ignored = out.length
        ? new Set(
            (
              await git(
                dir,
                ["--git-dir=" + mine, "--work-tree=" + dir, "check-ignore", "--", ...out],
                o.signal,
                [0, 1],
              )
            ).split("\n"),
          )
        : undefined;
      const everything = [
        "--",
        ".",
        ...out.filter((f) => !ignored!.has(f)).map((f) => ":(exclude,literal)" + f),
      ];
      let broken: Error | undefined;
      await own(["add", "-A", ...everything]).catch(async (e: Error) => {
        broken = e;
        await own(["add", "-A", "--ignore-errors", ...everything]).catch(() => {});
      });
      const old = new Set(list(await own(["ls-tree", "-r", "-z", "--name-only", base])));
      const changed = async () =>
        list(
          await own([
            "diff",
            "--cached",
            "--name-only",
            "--no-renames",
            "--ignore-submodules=all",
            "-z",
            base,
          ]),
        );
      // A new file that no check saw, such as a cache, stays behind.
      const unseen = finished
        ? (await changed()).filter((f) => !old.has(f) && !Object.hasOwn(passed!, f))
        : [];
      for (let i = 0; i < unseen.length; i += 500)
        await own(["update-index", "--force-remove", "--", ...unseen.slice(i, i + 500)]);
      if (unseen.length) a.left = unseen;
      a.files = await changed();
      a.careful = a.files.filter((f) => BUILD.test(f) || (old.has(f) && TEST.test(f)));
      if (a.files.length) {
        const patch = path.join(folder, "change.patch");
        await own([
          "diff",
          "--cached",
          "--binary",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=all",
          "--output=" + patch,
          base,
        ]);
        fs.chmodSync(patch, 0o600);
      }
      if (broken) throw broken;
      if (!finished) return;
      if (nested.length)
        return void (a.reason = "it made a Git repository in " + nested.join(", "));
      if (!a.files.length) return void (a.reason = "it changed nothing that Git tracks");

      // The commit must hold exactly what passed, whatever was still running then: the folder still has it, and so does the index.
      const back = process.cwd();
      process.chdir(dir);
      const files = await filesNow(graph, o.signal).finally(() => process.chdir(back));
      const mixed = list(
        await own(["diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z"]),
      ).filter((f) => a.files.includes(f) || !graph.ignore.some((g) => glob(f, g)));
      // Also what was put back, which is no longer a change. New files that no check saw are left out above.
      const all = [
        ...Object.keys(passed!),
        ...[...files.keys()].filter((f) => old.has(f)),
        ...a.files,
      ];
      const differs = [...new Set([...all.filter((f) => files.get(f) !== passed![f]), ...mixed])];
      if (differs.length)
        return void (a.reason =
          "these changed after the checks passed: " + differs.slice(0, 5).join(", "));

      const who = async (key: string, other: string) =>
        (await git(root, ["config", "--get", key], o.signal, [0, 1])).trim() || other;
      await own([
        "-c",
        "user.name=" + (await who("user.name", "Keel")),
        "-c",
        "user.email=" + (await who("user.email", "keel@localhost")),
        "commit",
        "-q",
        "--no-verify",
        "-m",
        task.title,
        "-m",
        task.task,
      ]);
      const commit = (await own(["rev-parse", "HEAD"])).trim();
      const clean = path.join(temp, "again", path.basename(root));
      fs.mkdirSync(path.dirname(clean));
      await copyOf(mine, commit, clean, [], o.signal, path.join(mine, "info/exclude"));
      // Packages come from your project, not from the copy the worker could write to.
      bring(root, clean, plan.copy);
      o.say?.("Checking the finished commit once more, in a fresh copy.");
      const last = new Map<string, string>();
      for (const step of said.path) {
        const at = step.lastIndexOf(":"),
          name = step.slice(0, at);
        last.delete(name); // In the order of the last time each one ran.
        // What was found before a repair says nothing about the files after it, and the graph drops it too.
        if (graph.nodes[name]?.type === "repair" && step.endsWith(":changed")) last.clear();
        if (graph.nodes[name]?.type === "command") last.set(name, step.slice(at + 1));
      }
      const good = new Set(
        [...last].filter(([, outcome]) => outcome === "pass").map(([name]) => name),
      );
      const input = {
        task: task.task,
        answer: said.answer,
        changed: a.files,
        revision: commit,
        repairs: said.repairs,
      };
      a.again = await confirm(
        clean,
        graph,
        [...last.keys()],
        good,
        input,
        o.permissions ?? {},
        o.signal,
      );
      const broke = a.again.find((c) => c.outcome !== "pass");
      if (broke)
        return void (a.reason = `${broke.name} passed while it worked, but not on a fresh copy of the commit`);
      // First only the commit, then the branch, which Git makes only if there is none with that name by now.
      await git(
        root,
        [
          "fetch",
          "-q",
          "--no-tags",
          "--no-write-fetch-head",
          "--update-shallow",
          "--no-recurse-submodules",
          mine,
          "refs/heads/work",
        ],
        o.signal,
      );
      o.signal?.throwIfAborted();
      // Can't be stopped halfway, so a branch never exists without its report.
      await git(root, ["update-ref", "refs/heads/" + branch(), commit, ""]);
      Object.assign(a, { state: "ready", branch: branch(), commit });
    }
  } finally {
    discard(temp);
    if (o.signal?.aborted && a.state !== "ready") discard(folder);
    else if (fs.existsSync(folder)) {
      a.minutes = Math.round((performance.now() - began) / 6000) / 10;
      save(store, a);
      fs.writeFileSync(path.join(folder, "report.md"), report(a, folder), { mode: 0o600 });
    }
  }
}
function bring(root: string, dir: string, copy: string[]) {
  for (const name of copy) {
    const from = path.join(root, name);
    const to = path.join(dir, name);
    if (!fs.existsSync(from))
      throw Error(`${name} is missing here. Install the project's packages first`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // A link in the way would lead out of the copy.
    if (
      fs.realpathSync(path.dirname(to)) !== path.dirname(to) ||
      fs.lstatSync(to, { throwIfNoEntry: false })
    )
      throw Error(`the change put something where ${name} belongs`);
    fs.cpSync(fs.realpathSync(from), to, {
      recursive: true,
      verbatimSymlinks: true,
      mode: fs.constants.COPYFILE_FICLONE,
    });
  }
}

const name = (a: Attempt) => a.id + (a.number > 1 ? `-${a.number}` : "");
const ending = (a: Attempt) =>
  a.state === "ready"
    ? `Ready for you on branch ${a.branch}. Look at it with: npm run improve -- show ${name(a)}`
    : a.state === "blocked"
      ? `Stopped, because it could not work: ${a.reason}\nTo try it again: npm run improve -- run ${a.id}`
      : `Not handed over: ${a.reason}\nSee what happened with: npm run improve -- show ${name(a)}`;
const status = (a: Attempt) =>
  a.decision
    ? a.decision.accepted
      ? "accepted"
      : "rejected"
    : { ready: "ready for you", failed: "did not pass", blocked: "could not run" }[a.state];
const quote = (text: string) => text.trim().replace(/^/gm, "> ");

export function report(a: Attempt, folder: string): string {
  const row = (c: Check) => `| ${c.name} | ${c.outcome} | ${c.seconds} s |`;
  const table = (rows: Check[]) => [
    "| Check | Result | Time |",
    "|---|---|---:|",
    ...rows.map(row),
    "",
  ];
  const caught = a.checks.filter((c) => c.outcome !== "pass");
  const md = [`# ${a.title}`, "", `**${status(a)}**${a.reason ? ": " + a.reason : ""}`, ""];
  if (a.decision?.reason) md.push("Your reason: " + a.decision.reason, "");
  md.push("## Task", "", quote(a.task), "");
  if (a.careful.length)
    md.push(
      "## Look at these first",
      "",
      "They decide what the checks are worth.",
      "",
      ...a.careful.map((f) => "- " + f),
      "",
    );
  if (a.left?.length)
    md.push(
      "## Left out",
      "",
      "New files that no check looked at. They are not in the commit.",
      "",
      ...a.left.slice(0, 50).map((f) => "- " + f),
      "",
    );
  if (a.files.length) md.push("## Changed files", "", ...a.files.map((f) => "- " + f), "");
  if (a.checks.length) md.push("## Checks while it worked", "", ...table(a.checks));
  if (caught.length)
    md.push(
      "## What the checks caught",
      "",
      ...caught.flatMap((c) => [
        `**${c.name}: ${c.outcome}**`,
        "",
        quote(c.output.slice(-2500) || "no output"),
        "",
      ]),
    );
  if (a.again.length) md.push("## Checks on a fresh copy of the commit", "", ...table(a.again));
  if (a.work?.answer) md.push("## What Keel says about it", "", quote(a.work.answer), "");
  md.push(
    "## Details",
    "",
    `- Started from ${a.base.slice(0, 12)}, ${a.started.slice(0, 16).replace("T", " ")} UTC, ${a.minutes} minutes`,
    ...(a.branch ? [`- Branch ${a.branch}, commit ${a.commit!.slice(0, 12)}`] : []),
    `- ${a.model}: ${a.work ? `${a.work.usage.requests} requests, ${a.work.usage.input} tokens in, ${a.work.usage.output} out` : "no usage recorded"}`,
    ...(a.work?.reviews
      ? [
          `- Reviewer: ${a.work.reviews.requests} requests, ${a.work.reviews.input_tokens} tokens in, ${a.work.reviews.output_tokens} out`,
        ]
      : []),
    `- Files: ${folder}`,
  );
  return md.join("\n") + "\n";
}

// The one to talk about when only the task is named: waiting for you, else handed over, else the last try.
const pick = (mine: Attempt[]) =>
  mine.filter((a) => a.state === "ready" && !a.decision).at(-1) ??
  mine.filter((a) => a.state === "ready").at(-1) ??
  mine.at(-1);
export function overview(tasks: Task[], past: Attempt[]): string {
  const rows = tasks.map((t) => {
    const mine = past.filter((a) => a.id === t.id);
    const last = pick(mine);
    return [last ? name(last) : t.id, last ? status(last) : "to do", t.title];
  });
  const wide = [0, 1].map((i) => Math.max(...rows.map((r) => r[i].length), 0));
  const made = past.filter((a) => a.state === "ready");
  const decided = made.filter((a) => a.decision);
  const tried = past.filter((a) => a.state !== "blocked");
  return [
    ...rows.map(
      ([id, state, title]) => `${id.padEnd(wide[0])}  ${state.padEnd(wide[1])}  ${title}`,
    ),
    "",
    `Accepted ${decided.filter((a) => a.decision!.accepted).length} of the ${decided.length} changes you decided on. ${made.length - decided.length} waiting for you.`,
    `Handed over ${made.length} of ${tried.length} tries.`,
  ].join("\n");
}
function find(store: Store, wanted: string): Attempt {
  const past = attempts(store);
  const found =
    past.find((a) => `${a.id}-${a.number}` === wanted) ?? pick(past.filter((a) => a.id === wanted));
  if (!found) throw Error(`nothing has been done for ${wanted} yet`);
  return found;
}
export async function decide(
  cwd: string,
  id: string,
  accepted: boolean,
  reason: string,
): Promise<Attempt> {
  const { store } = await open(cwd);
  const a = find(store, id);
  if (a.state !== "ready")
    throw Error(`${name(a)} was not handed over, so there is nothing to decide`);
  a.decision = { accepted, reason, at: new Date().toISOString() };
  save(store, a);
  const folder = folderOf(store, a);
  fs.writeFileSync(path.join(folder, "report.md"), report(a, folder), { mode: 0o600 });
  return a;
}

async function main(argv: string[]) {
  const words: string[] = [];
  const o: Options = {};
  let yes = false,
    diff = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith("-")) throw Error(arg + " needs a value\n" + USAGE);
      return v;
    };
    if (arg === "-h" || arg === "--help") return console.log(USAGE);
    if (arg === "--yes") yes = true;
    else if (arg === "--diff") diff = true;
    else if (arg === "--from") o.from = value();
    else if (arg === "--profile") o.profile = value();
    else if (arg === "--count") {
      o.count = Number(value());
      if (!Number.isSafeInteger(o.count) || o.count < 1)
        throw Error("--count needs a whole number from 1");
    } else if (arg.startsWith("-")) throw Error("unknown option " + arg + "\n" + USAGE);
    else words.push(arg);
  }
  const [what = "run", id, ...rest] = words;
  if (!COMMANDS.includes(what) || (rest.length && what !== "reject") || (id && what === "list"))
    throw Error(USAGE);
  if (what !== "run" && (yes || o.from || o.profile || o.count))
    throw Error("those options go with run");
  if (diff && what !== "show") throw Error("--diff goes with show");
  if (!id && ["show", "accept", "reject"].includes(what))
    throw Error(`${what} needs the name of a task`);
  const { root, store } = await open(process.cwd());
  if (what === "list")
    return console.log(
      visible(overview(readTasks(path.join(root, "improve/tasks.json")).tasks, attempts(store))),
    );
  if (what === "show") {
    const folder = folderOf(store, find(store, id));
    const patch = path.join(folder, "change.patch");
    console.log(readable(fs.readFileSync(path.join(folder, "report.md"), "utf8")));
    if (diff)
      console.log(
        fs.existsSync(patch) ? readable(fs.readFileSync(patch, "utf8")) : "No files were changed.",
      );
    return;
  }
  if (what === "accept" || what === "reject") {
    const reason = rest.join(" ").trim();
    if (what === "reject" && !reason)
      throw Error('say why, so the next try can do better: npm run improve -- reject ID "why"');
    const a = await decide(process.cwd(), id, what === "accept", reason);
    if (what === "accept")
      console.log(
        `Noted. Nothing is merged yet. To merge it into the branch you are on:\n\n  git merge ${a.branch}`,
      );
    else
      console.log(
        `Noted. The branch ${a.branch} is still there. To try again with your reason: npm run improve -- run ${a.id}`,
      );
    return;
  }
  if (id && o.count) throw Error("use a task or --count, not both");
  if (!canSandbox())
    throw Error(
      "this needs the macOS sandbox. Nobody is there to approve commands, so it won't run them without limits",
    );
  // Your Mac would otherwise fall asleep halfway.
  spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
    .on("error", () => {})
    .unref();
  if (!o.from) {
    const behind = Number(
      (await git(root, ["rev-list", "--count", "HEAD..@{upstream}"], undefined, [0, 128])).trim() ||
        0,
    );
    if (behind)
      console.error(
        `This branch is ${behind} commits behind the one it follows. Pull first, or use --from, if the tasks need them.`,
      );
  }
  const stop = new AbortController();
  // A closed terminal can't be written to, and that must not cut the cleaning up short.
  for (const out of [process.stdout, process.stderr])
    out.on("error", () => stop.abort(new Halt("cancelled")));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(s, () => {
      if (stop.signal.aborted) return;
      stop.abort(new Halt("cancelled"));
      console.error("\nStopping.");
    });
  const tty = !!process.stderr.isTTY && !process.env.NO_COLOR;
  try {
    const done = await improve({
      ...o,
      id,
      signal: stop.signal,
      say: (text) => console.error(text),
      show: (text) => process.stderr.write(tty ? `\x1b[2m${text}\x1b[0m` : text),
      async agree(text) {
        console.error(text);
        if (yes) return true;
        if (!process.stdin.isTTY)
          throw Error("agree to this first: start it in a terminal, or add --yes");
        const ask = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return /^y(es)?$/i.test(
            (await ask.question("Start? [y/n] ", { signal: stop.signal })).trim(),
          );
        } finally {
          ask.close();
        }
      },
    });
    if (done.length)
      process.exitCode =
        done.at(-1)!.state === "blocked"
          ? PLEASE_RETRY
          : done.some((a) => a.state === "ready")
            ? 0
            : 1;
  } catch (e) {
    if (!stop.signal.aborted) throw e;
    process.exitCode = 130;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  // npm starts scripts in Keel's folder. The tasks belong to the folder the person is in.
  if (process.env.npm_lifecycle_event === "improve" && process.env.INIT_CWD)
    process.chdir(process.env.INIT_CWD);
  main(process.argv.slice(2)).catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 2;
  });
}
