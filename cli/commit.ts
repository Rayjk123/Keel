// Commit what Keel changed, and nothing else you have in progress.
import fs from "node:fs";
import path from "node:path";
import { command } from "../subprocess.ts";
import type { Snapshots } from "./snapshots.ts";
import type { Change } from "./store.ts";

export type Plan = { files: string[]; mixed: string[]; hooks: string[] };

// A name with a * in it means only itself. The GIT_LITERAL_PATHSPECS variable would say so too, but hooks would inherit it.
const exact = (files: string[]) => files.map((f) => ":(literal)" + f);
async function git(
  root: string,
  args: string[],
  ok = [0],
  from: NodeJS.ProcessEnv = process.env,
  input?: string,
) {
  const r = await command(
    ["git", "-C", root, "--no-pager", "-c", "core.quotePath=false", ...args],
    600_000,
    undefined,
    input,
    {
      env: from,
    },
  );
  if (r.error || !ok.includes(r.status ?? -1))
    throw Error((r.error?.message ?? (r.stderr.trim() || r.stdout.trim())).slice(0, 2000));
  return r.stdout;
}
const split = (z: string) => z.split("\0").filter(Boolean);

// Files Keel changed that still differ from the last commit. Mixed ones also hold uncommitted edits of yours, from before or after.
export async function plan(root: string, snapshots: Snapshots, changes: Change[]): Promise<Plan> {
  const first = new Map<string, string>();
  for (const change of changes)
    for (const file of await snapshots.changed(change.before, change.after))
      if (!first.has(file)) first.set(file, change.before);
  if (!first.size) return { files: [], mixed: [], hooks: [] };
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], [0, 1]).then((s) =>
    s.trim(),
  );
  const now = await snapshots.take();
  const base = head || (await snapshots.empty());
  const differs = new Set(await snapshots.changed(base, now));
  const wanted = [...first.keys()].filter((f) => differs.has(f)).sort();
  // A new file that is ignored by now is not for committing.
  const ignored = new Set(
    wanted.length
      ? split(
          await git(
            root,
            ["check-ignore", "-z", "--stdin"],
            [0, 1],
            process.env,
            wanted.map((f) => "./" + f + "\0").join(""),
          ),
        ).map((f) => f.slice(2))
      : [],
  );
  const files = wanted.filter((f) => !ignored.has(f));
  const mixed = new Set<string>();
  const add = (list: string[]) =>
    list.filter((f) => files.includes(f)).forEach((f) => mixed.add(f));
  // What changed while Keel was not working is yours.
  for (const [i, change] of changes.entries())
    add(await snapshots.changed(change.after, changes[i + 1]?.before ?? now));
  for (const before of new Set(first.values())) {
    const dirty = new Set(await snapshots.changed(base, before));
    add(files.filter((f) => first.get(f) === before && dirty.has(f)));
  }
  // A file staged in the index (index ≠ HEAD) holds the developer's own work, even if the working tree was later changed back.
  if (files.length && head) {
    const staged = new Set(
      split(await git(root, ["diff", "--name-only", "--cached", "-z"], [0, 1])),
    );
    files.filter((f) => staged.has(f)).forEach((f) => mixed.add(f));
  }
  // A new file at a path HEAD tracks as a directory will cause git commit --only to silently
  // delete every tracked file under that path. Mark it mixed so the developer sees the side-effect.
  if (head) {
    for (const f of files) {
      if (mixed.has(f)) continue;
      const under = split(
        await git(root, ["ls-tree", "-r", "--name-only", "-z", head, "--", f + "/"]),
      );
      if (under.some((p) => !files.includes(p))) mixed.add(f);
    }
  }
  return { files, mixed: [...mixed].sort(), hooks: await hooks(root) };
}

// Programs Git starts for a commit. They run without Keel's limits, and may call files the model can change.
async function hooks(root: string): Promise<string[]> {
  const folder = path.resolve(
    root,
    (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])).trim(),
  );
  return ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"].filter((name) => {
    try {
      fs.accessSync(path.join(folder, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export async function commit(
  root: string,
  files: string[],
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  // Guard against the race where a file is replaced by a directory between the plan and the commit.
  // git add would recursively stage everything inside, committing files the user never approved.
  for (const f of files) {
    if (fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })?.isDirectory())
      throw Error(
        `${f} is now a directory; commit aborted to avoid staging unlisted files inside it`,
      );
  }
  const known = new Set(split(await git(root, ["ls-files", "-z", "--", ...exact(files)])));
  const added = files.filter(
    (f) => !known.has(f) && fs.lstatSync(path.join(root, f), { throwIfNoEntry: false }),
  );
  // Git only commits paths it knows, so a new file has to be staged first.
  try {
    if (added.length) await git(root, ["add", "--", ...exact(added)]);
    await git(root, ["commit", "--only", "-m", message, "--", ...exact(files)], [0], env);
  } catch (e) {
    if (added.length)
      await git(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...exact(added)]).catch(
        () => {},
      );
    throw e;
  }
  const summary = (await git(root, ["log", "-1", "--format=%h %s"])).trim();
  // Report any files a hook committed that the developer did not approve.
  const parentLine = (await git(root, ["log", "-1", "--format=%P"])).trim();
  const parent = parentLine.split(/\s+/)[0];
  if (parent) {
    const committed = split(await git(root, ["diff", "--name-only", "-z", parent, "HEAD"]));
    const extra = committed.filter((f) => !files.includes(f));
    if (extra.length) return summary + "; your hooks also committed: " + extra.join(", ");
  }
  return summary;
}
