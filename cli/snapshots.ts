// Pictures of the project before and after each message, kept as Git trees outside the repository. They never touch your index, branches or history.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { command } from "../subprocess.ts";
import { within } from "./sandbox.ts";

const BIG_FILE = 20 * 1024 * 1024;
const BIG_TOTAL = 500 * 1024 * 1024;
const BULKY = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
]);
// Undefined when nothing is there, also when a file stands where a folder was.
const stat = (at: string) => {
  try {
    return fs.lstatSync(at);
  } catch {
    return undefined;
  }
};
const names = (z: string) => z.split("\0").filter(Boolean);

export class Snapshots {
  readonly root: string;
  private objects: string;
  private index: string;
  private own: string;
  private prefix: string; // where the project is in its repository
  private inner = new Set<string>(); // nested repositories, as of the last snapshot
  private rawHashes = new Map<string, Map<string, string>>(); // tree → file → sha256 of raw bytes
  private skippedInTree = new Map<string, Set<string>>(); // tree → files excluded because too big
  skipped: string[] = [];

  private constructor(root: string, store: string, own: { objects: string; prefix: string }) {
    this.root = root;
    this.prefix = own.prefix;
    this.objects = store;
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    // Commands can write to the scratch folder, and Git would follow a link they left there.
    const folder = fs.mkdtempSync(path.join(path.dirname(store), "index-"));
    process.once("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
    this.index = path.join(folder, "index");
    this.own = own.objects;
  }
  // Undefined where there is no Git work tree to compare against.
  static open(root: string, store: string): Snapshots | undefined {
    try {
      const [inside, objects, prefix] = execFileSync(
        "git",
        [
          "rev-parse",
          "--path-format=absolute",
          "--is-inside-work-tree",
          "--git-path",
          "objects",
          "--show-prefix",
        ],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: plain() },
      ).split("\n");
      return inside === "true" ? new Snapshots(root, store, { objects, prefix }) : undefined;
    } catch {
      return undefined;
    }
  }
  private async git(args: string[], input?: string, index = this.index, ok = [0]) {
    const r = await command(
      [
        "git",
        "-C",
        this.root,
        "--no-pager",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.splitIndex=false",
        "-c",
        "core.quotePath=false",
        ...args,
      ],
      120_000,
      undefined,
      input,
      {
        env: {
          ...plain(),
          GIT_INDEX_FILE: index,
          GIT_OBJECT_DIRECTORY: this.objects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: this.own,
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
    );
    if (r.error || !ok.includes(r.status ?? -1))
      throw Error("git " + args[0] + ": " + (r.error?.message ?? r.stderr.trim().slice(0, 300)));
    return r.stdout;
  }
  // Files Git tracks count even when a rule ignores them or they are big. Nested repositories stay out of the index:
  // comparing one makes Git run programs named in its settings, which a command may have written.
  private async follow() {
    const name = (l: string) => l.slice(l.indexOf("\t") + 1);
    const nested = (l: string) => l.startsWith("160000");
    const old = names(await this.git(["ls-files", "-s", "-z", "--full-name", "--", "."]));
    const gone = old.filter(nested).map(name);
    if (gone.length)
      await this.git(
        ["update-index", "-z", "--index-info"],
        gone.map((f) => `0 ${"0".repeat(40)}\t${f}\0`).join(""),
      );
    const mine = new Set(old.map(name));
    const r = await command(
      ["git", "-C", this.root, "ls-files", "-s", "-z", "--full-name", "--", "."],
      120_000,
      undefined,
      undefined,
      { env: { ...plain(), GIT_OPTIONAL_LOCKS: "0" } },
    );
    if (r.error || r.status !== 0)
      throw Error("git ls-files: " + (r.error?.message ?? r.stderr.trim().slice(0, 300)));
    const tracked = names(r.stdout);
    this.inner = new Set(tracked.filter(nested).map((l) => name(l).slice(this.prefix.length)));
    const missing = tracked.filter((l) => !nested(l) && !mine.has(name(l)));
    // A conflicted file has several versions. Any one will do, because its content is read from disk next.
    if (missing.length)
      await this.git(
        ["update-index", "-z", "--index-info"],
        missing.map((l) => l.replace(/ \d\t/, " 0\t") + "\0").join(""),
      );
    // A file that was included in an earlier snapshot (e.g. the ignore rule was removed then restored)
    // may linger in the separate index after it becomes ignored again, causing redo to see it as changed.
    const trackedNames = new Set(tracked.filter((l) => !nested(l)).map(name));
    const isUnder = (f: string) => [...this.inner].some((d) => f === d || f.startsWith(d + "/"));
    const stale = old
      .filter((l) => !nested(l) && !trackedNames.has(name(l)) && !isUnder(name(l)))
      .map(name);
    if (stale.length) {
      try {
        const nowIgnored = names(
          await this.git(
            ["check-ignore", "--no-index", "-z", "--stdin"],
            stale.map((f) => "./" + f + "\0").join(""),
            this.index,
            [0, 1],
          ),
        ).map((f) => (f.startsWith("./") ? f.slice(2) : f));
        if (nowIgnored.length)
          await this.git(
            ["update-index", "-z", "--index-info"],
            nowIgnored.map((f) => `0 ${"0".repeat(40)}\t${f}\0`).join(""),
          );
      } catch {
        // Silently skip: check-ignore can fail for paths beyond symlinks or other edge cases.
        // The stale entry stays in the index, which is safe — take() will add it back anyway.
      }
    }
  }
  // The project as it is now, without ignored files. Equal trees mean nothing changed.
  async take(): Promise<string> {
    await this.follow();
    let total = 0;
    this.skipped = [];
    const exclude: string[] = [];
    for (const file of names(
      await this.git(["ls-files", "-z", "--others", "--exclude-standard", "--", "."]),
    )) {
      // Git lists a nested repository as a folder.
      if (file.endsWith("/")) {
        this.inner.add(file.slice(0, -1));
        continue;
      }
      const size = stat(path.join(this.root, file))?.size ?? 0;
      if (size > BIG_FILE) {
        this.skipped.push(file);
        exclude.push(":(exclude,literal)" + file);
      } else total += size;
    }
    for (const folder of this.inner) exclude.push(":(exclude,literal)" + folder);
    if (total > BIG_TOTAL)
      throw Error("too many untracked files to keep a copy. Add them to .gitignore");
    await this.git(["add", "-A", "--", ".", ...exclude]);
    const tree = (await this.git(["write-tree"])).trim();
    // Record raw byte hashes so restore() can detect edits that a git clean filter would hide.
    const hashes = new Map<string, string>();
    for (const file of names(await this.git(["ls-tree", "-r", "--name-only", "-z", tree]))) {
      try {
        hashes.set(
          file,
          createHash("sha256")
            .update(fs.readFileSync(path.join(this.root, file)))
            .digest("hex"),
        );
      } catch {}
    }
    // Never overwrite: a later take() may produce the same tree SHA (e.g. a filter hides edits),
    // but the raw hashes from the first take() are the ones restore() needs to compare against.
    if (!this.rawHashes.has(tree)) this.rawHashes.set(tree, hashes);
    this.skippedInTree.set(tree, new Set(this.skipped));
    return tree;
  }
  async empty(): Promise<string> {
    return (await this.git(["mktree"], "")).trim();
  }
  // Snapshots live only until this store is cleared, so an old session may refer to one that is gone.
  async has(tree: string) {
    return this.git(["cat-file", "-e", tree + "^{tree}"]).then(
      () => true,
      () => false,
    );
  }
  async changed(before: string, after: string): Promise<string[]> {
    return names(
      await this.git([
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        "--relative",
        before,
        after,
        "--",
        ".",
      ]),
    );
  }
  diff(before: string, after: string, summary = false): Promise<string> {
    return this.git([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--relative",
      ...(summary ? ["--stat=100"] : []),
      before,
      after,
      "--",
      ".",
    ]);
  }
  // Every path in a tree, with whether it is a nested repository.
  private async list(tree: string): Promise<Map<string, boolean>> {
    return new Map(
      names(await this.git(["ls-tree", "-r", "-z", tree])).map((l) => [
        l.slice(l.indexOf("\t") + 1),
        l.startsWith("160000"),
      ]),
    );
  }
  // Whether something of yours is where an old file has to go. Everything Keel left there is in the after tree, and is about to leave.
  private occupied(file: string, leaving: (file: string) => boolean): boolean {
    const parts = file.split("/");
    for (let n = 1; n < parts.length; n++) {
      const above = parts.slice(0, n).join("/");
      const st = stat(path.join(this.root, above));
      if (!st) return false;
      if (!st.isDirectory()) return !leaving(above);
    }
    const look = (at: string): boolean => {
      const st = stat(path.join(this.root, at));
      if (!st) return false;
      if (!st.isDirectory()) return !leaving(at);
      return fs.readdirSync(path.join(this.root, at)).some((name) => look(at + "/" + name));
    };
    return look(file);
  }
  // Put back the files that changed between two trees. Refuses, and changes nothing, if any was edited since.
  // Kept files were ignored by Git before, so they may be your own.
  async restore(
    before: string,
    after: string,
  ): Promise<{ files: string[]; edited: string[]; kept: string[] }> {
    const [had, has] = [await this.list(before), await this.list(after)];
    const files = (await this.changed(before, after)).filter((f) => !had.get(f) && !has.get(f));
    const since = new Set(await this.changed(after, await this.take()));
    const changed = new Set(files);
    const back = files.filter((f) => had.has(f));
    const extra = files.filter((f) => !had.has(f));
    const leaving = (f: string) => (changed.has(f) && has.has(f)) || this.sameFile(f, extra);
    // A git clean filter can make two different files look identical to git, hiding developer
    // edits from changed(). Compare raw bytes on disk against what was recorded at after-time.
    const afterHashes = this.rawHashes.get(after) ?? new Map<string, string>();
    const rawEdited = (f: string) => {
      const recorded = afterHashes.get(f);
      if (recorded === undefined) return false;
      try {
        return (
          createHash("sha256")
            .update(fs.readFileSync(path.join(this.root, f)))
            .digest("hex") !== recorded
        );
      } catch {
        return false;
      }
    };
    // A file in the target tree (had) that is on disk and matches the target's raw hash is safe to
    // restore without overwriting developer work (e.g. a preserved-ignored file on a redo pass).
    const beforeHashes = this.rawHashes.get(before) ?? new Map<string, string>();
    const rawMatchesTarget = (f: string) => {
      const target = beforeHashes.get(f);
      if (target === undefined) return false;
      try {
        const at = path.join(this.root, f);
        // A symlink is a developer change: the snapshot recorded a regular file, not a symlink.
        if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
        return createHash("sha256").update(fs.readFileSync(at)).digest("hex") === target;
      } catch {
        return false;
      }
    };
    const edited = files.filter(
      (f) =>
        since.has(f) ||
        rawEdited(f) ||
        (had.has(f) && this.occupied(f, leaving) && !rawMatchesTarget(f)),
    );
    if (edited.length || !files.length) return { files, edited, kept: [] };
    const isRule = (f: string) => path.posix.basename(f) === ".gitignore";
    // A file that differs only in case would remove what was just put back, so it goes first. So do rules that were not there before.
    const old = new Set(back.map((f) => f.toLowerCase()));
    const first = extra.filter((f) => old.has(f.toLowerCase()) || isRule(f));
    try {
      for (const file of first) this.remove(file);
      await this.checkout(before, back);
      const rest = extra.filter((f) => !first.includes(f));
      const beforeSkipped = this.skippedInTree.get(before) ?? new Set<string>();
      const ignoredFiles = files.some(isRule) && rest.length ? await this.ignored(rest) : [];
      // A file skipped for size in the before snapshot was never saved; deleting it now would
      // lose content we can't restore, so keep it in place and name it for the user.
      const kept = [...new Set([...ignoredFiles, ...rest.filter((f) => beforeSkipped.has(f))])];
      const keep = new Set(kept);
      for (const file of rest) if (!keep.has(file)) this.remove(file);
      return { files: files.filter((f) => !keep.has(f)), edited, kept };
    } catch (e) {
      // Go back to how it was, so that trying again starts from the same place.
      for (const file of back.filter((f) => !has.has(f))) this.remove(file);
      await this.checkout(
        after,
        files.filter((f) => has.has(f)),
      ).catch(() => {});
      throw e;
    }
  }
  // On a disk that ignores case, two names can be one file.
  private sameFile(file: string, others: string[]) {
    const id = (f: string) => stat(path.join(this.root, f));
    const mine = id(file);
    return (
      !!mine &&
      others.some((o) => o.toLowerCase() === file.toLowerCase() && id(o)?.ino === mine.ino)
    );
  }
  private async checkout(tree: string, files: string[]) {
    if (!files.length) return;
    const index = this.index + "-restore";
    fs.rmSync(index, { force: true });
    try {
      await this.git(["read-tree", tree], undefined, index);
      await this.git(["checkout-index", "-f", "-z", "--stdin"], files.join("\0") + "\0", index);
    } finally {
      fs.rmSync(index, { force: true });
    }
  }
  private async ignored(files: string[]) {
    // Git says 1 when none are.
    return names(
      await this.git(
        ["check-ignore", "--no-index", "-z", "--stdin"],
        files.map((f) => "./" + f + "\0").join(""),
        this.index,
        [0, 1],
      ),
    ).map((f) => f.slice(2));
  }
  // A mark that changes when files in a nested repository do, because snapshots leave them out.
  async nested(): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const folder of this.inner) {
      const hash = createHash("sha256");
      let left = 50_000;
      const walk = (dir: string) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          if (BULKY.has(item.name) || --left < 0) continue;
          const at = path.join(dir, item.name);
          if (item.isDirectory()) walk(at);
          else {
            const st = stat(at);
            if (st) hash.update(`${at}\0${st.size}\0${st.mtimeMs}\0${st.mode}\0`);
          }
        }
      };
      try {
        walk(path.join(this.root, folder));
      } catch {}
      found.set(folder, hash.digest("hex"));
    }
    return found;
  }
  private remove(file: string) {
    const at = path.join(this.root, file);
    // Use the literal path (not symlink-resolved) to prevent traversal through symlinks the model placed.
    if (!within(at, this.root)) return;
    // Refuse to remove files through any symlinked parent directory.
    for (
      let dir = path.dirname(at);
      within(dir, this.root) && dir !== this.root;
      dir = path.dirname(dir)
    ) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    }
    const st = stat(at);
    if (!st || st.isDirectory()) return;
    fs.rmSync(at, { force: true });
    for (
      let dir = path.dirname(at);
      within(dir, this.root) && dir !== this.root;
      dir = path.dirname(dir)
    ) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
  }
}

function plain(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
}
