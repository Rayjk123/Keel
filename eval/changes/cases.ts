// Loads real changes to Keel, each in a good and a bad version, and lays them out as a project to review or work in.
import {
  cpSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "../../subprocess.ts";
import { grade } from "../targeted/sandbox.ts";
import { readTree, type Files } from "../targeted/tasks.ts";

export const variants = ["good", "bad"] as const;
export type Variant = (typeof variants)[number];
export type Case = {
  id: string;
  commit: string;
  split: "compare" | "held";
  request: string;
  bug: string;
  source: string;
  mayChange: string[];
  tests: string[];
  good: string;
  bad: string;
  check: string;
};
const ROOT = new URL("./cases/", import.meta.url).pathname;
const REPO = new URL("../../", import.meta.url).pathname;
const LEFT_OUT = ["runs", "docs", "trial1", "trial2", "trial3", "eval/results"];

async function git(cwd: string, args: string[], input?: string) {
  const plain = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Keel",
    "-c",
    "user.email=keel@example.com",
  ];
  const r = await command(["git", ...plain, ...args], 120_000, undefined, input, { cwd });
  if (r.error || r.status !== 0)
    throw Error(`git ${args[0]} failed: ` + (r.error?.message ?? r.stderr.trim()));
  return r.stdout;
}

export const touched = (patch: string) =>
  [...patch.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]).sort();

export function loadCase(id: string, root = ROOT): Case {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error("Invalid case name " + id);
  const read = (name: string) => readFileSync(join(root, id, name), "utf8");
  const meta = JSON.parse(read("case.json"));
  const keys = ["commit", "split", "request", "bug", "source", "mayChange", "tests"];
  if (Object.keys(meta).some((k) => !keys.includes(k)) || keys.some((k) => !(k in meta)))
    throw Error(`${id}: case.json needs exactly ${keys.join(", ")}`);
  if (!/^[0-9a-f]{40}$/.test(meta.commit)) throw Error(id + ": commit must be a full Git commit");
  if (!["compare", "held"].includes(meta.split)) throw Error(id + ": invalid split");
  for (const k of ["request", "bug", "source"])
    if (typeof meta[k] !== "string" || !meta[k].trim()) throw Error(`${id}: missing ${k}`);
  for (const k of ["mayChange", "tests"])
    if (
      !Array.isArray(meta[k]) ||
      !meta[k].length ||
      meta[k].some((f: unknown) => typeof f !== "string")
    )
      throw Error(`${id}: ${k} must list files`);
  const c: Case = {
    id,
    ...meta,
    good: read("good.patch"),
    bad: read("bad.patch"),
    check: read("check.mjs"),
  };
  for (const v of variants)
    for (const f of touched(c[v]))
      if (!c.mayChange.includes(f)) throw Error(`${id}: ${f} is not in mayChange`);
  return c;
}

export const caseNames = (root = ROOT) =>
  readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

export class Projects {
  private folders = new Map<string, Promise<string>>();
  private temp(name: string) {
    return realpathSync(mkdtempSync(join(tmpdir(), name)));
  }
  private at(commit: string) {
    let folder = this.folders.get(commit);
    if (!folder) {
      folder = (async () => {
        const dir = this.temp("keel-base-");
        const tar = join(dir, "..", dir.split("/").at(-1) + ".tar");
        try {
          await git(REPO, [
            "archive",
            "--format=tar",
            "-o",
            tar,
            commit,
            "--",
            ".",
            ...LEFT_OUT.map((p) => ":(exclude)" + p),
          ]);
          const r = await command(["tar", "-xf", tar, "-C", dir], 120_000);
          if (r.error || r.status !== 0) throw Error("Could not unpack " + commit);
        } finally {
          rmSync(tar, { force: true });
        }
        return dir;
      })();
      this.folders.set(commit, folder);
    }
    return folder;
  }
  async open(c: Case, variant?: Variant) {
    const base = await this.at(c.commit);
    const dir = this.temp("project-");
    cpSync(base, dir, { recursive: true });
    await git(dir, ["init", "-q", "-b", "main"]);
    await git(dir, ["add", "-A", "-f"]);
    await git(dir, ["commit", "-q", "-m", "Start"]);
    if (variant) await git(dir, ["apply", "-"], c[variant]);
    return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
  }
  async listed(dir: string): Promise<Files> {
    const names = (await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
      .split("\0")
      .filter(Boolean);
    const here = [...new Set(names)]
      .sort()
      .filter(
        (f) =>
          !f.startsWith("node_modules/") &&
          lstatSync(join(dir, f), { throwIfNoEntry: false })?.isFile(),
      );
    return Object.fromEntries(here.map((f) => [f, readFileSync(join(dir, f)).toString("base64")]));
  }
  async files(c: Case, variant?: Variant): Promise<Files> {
    const { dir, remove } = await this.open(c, variant);
    try {
      rmSync(join(dir, ".git"), { recursive: true });
      return readTree(dir);
    } finally {
      remove();
    }
  }
  async close() {
    for (const f of await Promise.allSettled(this.folders.values()))
      if (f.status === "fulfilled") rmSync(f.value, { recursive: true, force: true });
  }
}

const encode = (text: string) => Buffer.from(text).toString("base64");
const TESTS = (files: string[]) => `
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, ["--test", ...${JSON.stringify(files)}], { encoding: "utf8", timeout: 55000, maxBuffer: 1e8 });
if (r.status !== 0) { console.log(r.stdout.slice(-3000)); process.exit(1); }
console.log("checks passed " + process.argv[2]);
`;
export const checkHidden = (c: Case, files: Files) =>
  grade({ hidden: { "check.mjs": encode(c.check) } }, files);
export const checkTests = (c: Case, files: Files) =>
  grade({ hidden: { "check.mjs": encode(TESTS(c.tests)) } }, files);

export async function checkCase(c: Case, projects: Projects) {
  const problems: string[] = [];
  const expect = async (what: string, want: boolean, run: ReturnType<typeof grade>) => {
    const r = await run;
    if (r.broken) problems.push(`${c.id}: ${what} could not be checked: ${r.broken}`);
    else if (r.passed !== want)
      problems.push(`${c.id}: ${what} should ${want ? "pass" : "fail"}\n${r.detail}`);
  };
  await expect("the starting project", false, checkHidden(c, await projects.files(c)));
  for (const v of variants) {
    const files = await projects.files(c, v);
    await expect(`the ${v} change`, v === "good", checkHidden(c, files));
    await expect(`the project's own tests on the ${v} change`, true, checkTests(c, files));
  }
  return problems;
}
