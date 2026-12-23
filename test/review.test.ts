// Show, undo, redo and commit what one message changed, without touching anything else in the repository.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commit, plan } from "../cli/commit.ts";
import { Snapshots } from "../cli/snapshots.ts";
import { GitTools } from "../features/workspace.ts";

let dir: string, root: string, scratch: string, snaps: Snapshots;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const put = (name: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
};
const get = (name: string) =>
  fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), "utf8") : undefined;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-review-")));
  root = path.join(dir, "project");
  scratch = path.join(dir, "scratch");
  fs.mkdirSync(root);
  fs.mkdirSync(scratch);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  put(".gitignore", "ignored\n");
  put("a.txt", "a\n");
  put("dir/b.txt", "b\n");
  put("mine.txt", "mine\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  snaps = Snapshots.open(root, path.join(dir, "store"))!;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("undo and redo restore edits, new files, deletions, modes and links", async () => {
  put("staged.txt", "s\n");
  git("add", "staged.txt");
  put("mine.txt", "my edit\n");
  put("ignored", "1");
  const status = git("status", "--porcelain");
  const before = await snaps.take();
  put("a.txt", "changed\n");
  put("new/deep/é file\n.txt", "n\n");
  fs.rmSync(path.join(root, "dir"), { recursive: true });
  put("dir", "now a file\n");
  fs.symlinkSync("a.txt", path.join(root, "link"));
  fs.chmodSync(path.join(root, "staged.txt"), 0o755);
  put("ignored", "2");
  const after = await snaps.take();
  assert.deepEqual(
    (await snaps.changed(before, after)).sort(),
    ["a.txt", "dir", "dir/b.txt", "link", "new/deep/é file\n.txt", "staged.txt"].sort(),
  );
  assert.match(await snaps.diff(before, after), /-a\n\+changed/);
  assert.deepEqual((await snaps.restore(before, after)).edited, []);
  assert.equal(get("a.txt"), "a\n");
  assert.equal(get("dir/b.txt"), "b\n");
  assert.equal(fs.existsSync(path.join(root, "new")), false);
  assert.equal(fs.existsSync(path.join(root, "link")), false);
  assert.equal(fs.statSync(path.join(root, "staged.txt")).mode & 0o111, 0);
  assert.equal(get("ignored"), "2");
  assert.equal(git("status", "--porcelain"), status);
  assert.equal(await snaps.take(), before);
  await snaps.restore(after, before);
  assert.equal(await snaps.take(), after);
  assert.equal(git("fsck", "--no-dangling"), "");
});

test("undo changes nothing when a file was edited since", async () => {
  const before = await snaps.take();
  put("a.txt", "keel\n");
  put("c.txt", "keel\n");
  const after = await snaps.take();
  put("a.txt", "keel and me\n");
  put("mine.txt", "unrelated\n");
  assert.deepEqual((await snaps.restore(before, after)).edited, ["a.txt"]);
  assert.equal(get("c.txt"), "keel\n");
  put("a.txt", "keel\n");
  assert.deepEqual((await snaps.restore(before, after)).edited, []);
  assert.equal(get("mine.txt"), "unrelated\n");
});

test("undo never follows a link out of the project", async () => {
  const before = await snaps.take();
  put("sub/x.txt", "x\n");
  const after = await snaps.take();
  fs.mkdirSync(path.join(dir, "other"));
  fs.writeFileSync(path.join(dir, "other", "x.txt"), "x\n");
  fs.rmSync(path.join(root, "sub"), { recursive: true });
  fs.symlinkSync(path.join(dir, "other"), path.join(root, "sub"));
  await snaps.restore(before, after);
  assert.equal(fs.readFileSync(path.join(dir, "other", "x.txt"), "utf8"), "x\n");
});

test("a huge new file is skipped and named", async () => {
  put("big.bin", Buffer.alloc(21 * 1024 * 1024));
  const before = await snaps.take();
  assert.deepEqual(snaps.skipped, ["big.bin"]);
  put("a.txt", "x\n");
  assert.deepEqual(await snaps.changed(before, await snaps.take()), ["a.txt"]);
});

test("commit takes Keel's files, leaves yours, and points out shared ones", async () => {
  put("mine.txt", "my edit\n");
  put("staged.txt", "s\n");
  git("add", "staged.txt");
  put("a.txt", "my own start\n");
  const before = await snaps.take();
  put("a.txt", "my own start\nkeel\n");
  put("[new].txt", "n\n");
  fs.rmSync(path.join(root, "dir/b.txt"));
  const change = { before, after: await snaps.take(), request: "do it" };
  const p = await plan(root, snaps, [change]);
  assert.deepEqual(p, { files: ["[new].txt", "a.txt", "dir/b.txt"], mixed: ["a.txt"], hooks: [] });
  assert.match(await commit(root, p.files, 'Do "it"'), /Do "it"$/);
  assert.equal(
    git("show", "--name-status", "--format=", "HEAD"),
    "A\t[new].txt\nM\ta.txt\nD\tdir/b.txt",
  );
  assert.equal(git("status", "--porcelain"), "M mine.txt\nA  staged.txt");
  assert.deepEqual((await plan(root, snaps, [change])).files, []);
});

test("a refused commit leaves the index as it was", async () => {
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "pre-commit"),
    "#!/bin/sh\necho no way >&2\nexit 1\n",
    { mode: 0o755 },
  );
  put("n.txt", "n\n");
  await assert.rejects(commit(root, ["n.txt"], "x"), /no way/);
  assert.equal(git("status", "--porcelain"), "?? n.txt");
});

test("the first commit of a new repository and a project in a subfolder work", async () => {
  const fresh = path.join(dir, "fresh");
  fs.mkdirSync(path.join(fresh, "app"), { recursive: true });
  execFileSync("git", ["init", "-q", fresh]);
  root = path.join(fresh, "app");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(fresh, "outside.txt"), "o");
  const s = Snapshots.open(root, path.join(dir, "store2"))!;
  const before = await s.take();
  put("x.txt", "x\n");
  const change = { before, after: await s.take(), request: "" };
  const p = await plan(root, s, [change]);
  assert.deepEqual(p.files, ["x.txt"]);
  await commit(root, p.files, "one");
  assert.equal(git("show", "--name-only", "--format=", "HEAD"), "app/x.txt");
  assert.equal(git("status", "--porcelain"), "?? outside.txt");
  assert.deepEqual((await plan(root, s, [change])).files, []);
});

test("undo never deletes files that Git used to ignore", async () => {
  put("ignored", "yours\n");
  const before = await snaps.take();
  put(".gitignore", "other\n");
  put("new.txt", "keel\n");
  const after = await snaps.take();
  const r = await snaps.restore(before, after);
  assert.deepEqual(r.kept, ["ignored"]);
  assert.equal(get("ignored"), "yours\n");
  assert.equal(get("new.txt"), undefined);
  assert.equal(get(".gitignore"), "ignored\n");
});

test("undo refuses to replace something of yours in an old file's place", async () => {
  const before = await snaps.take();
  fs.rmSync(path.join(root, "a.txt"));
  const after = await snaps.take();
  put("a.txt/ignored", "yours\n");
  assert.deepEqual((await snaps.restore(before, after)).edited, ["a.txt"]);
  assert.equal(get("a.txt/ignored"), "yours\n");
});

test("an undo that fails puts everything back, and works later", async () => {
  put("ro/old", "old\n");
  const before = await snaps.take();
  put("ro/old", "keel\n");
  put("added", "keel\n");
  fs.rmSync(path.join(root, "a.txt"));
  const after = await snaps.take();
  fs.chmodSync(path.join(root, "ro"), 0o555);
  await assert.rejects(snaps.restore(before, after));
  assert.equal(await snaps.take(), after);
  fs.chmodSync(path.join(root, "ro"), 0o755);
  assert.deepEqual((await snaps.restore(before, after)).edited, []);
  assert.equal(await snaps.take(), before);
});

test("undo handles a rename that changes only case", async () => {
  const before = await snaps.take();
  fs.renameSync(path.join(root, "a.txt"), path.join(root, "tmp-name"));
  fs.renameSync(path.join(root, "tmp-name"), path.join(root, "A.txt"));
  const after = await snaps.take();
  const r = await snaps.restore(before, after);
  assert.deepEqual(r.edited, []);
  assert.ok(fs.readdirSync(root).includes(r.files.length ? "a.txt" : "A.txt"));
  assert.equal(get("a.txt"), "a\n");
});

test("tracked files count even when ignored or big, and nested repositories are noticed", async () => {
  put("ignored", "1\n");
  git("add", "-f", "ignored");
  put("big.bin", Buffer.alloc(21 * 1024 * 1024));
  git("add", "big.bin");
  execFileSync("git", ["init", "-q", path.join(root, "sub")]);
  put("sub/y", "1\n");
  execFileSync("git", ["-C", path.join(root, "sub"), "add", "."]);
  execFileSync("git", [
    "-C",
    path.join(root, "sub"),
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-qm",
    "x",
  ]);
  const before = await snaps.take();
  const nested = await snaps.nested();
  put("ignored", "2\n");
  put("big.bin", "small\n");
  put("sub/y", "22\n");
  assert.deepEqual(snaps.skipped, []);
  assert.deepEqual(await snaps.changed(before, await snaps.take()), ["big.bin", "ignored"]);
  assert.notEqual((await snaps.nested()).get("sub"), nested.get("sub"));
});

test("a nested repository never runs its programs, breaks undo or gets committed", async () => {
  const sub = path.join(root, "sub");
  const inner = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      sub,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      ...args,
    ]);
  const before = await snaps.take();
  fs.mkdirSync(sub);
  inner("init", "-q");
  put("a.txt", "keel\n");
  put("sub/y", "1\n");
  // Without a commit, Git refuses to add the folder.
  await snaps.take();
  put("sub/.gitattributes", "* filter=x\n");
  inner("add", ".");
  inner("commit", "-qm", "x");
  // The project knows the folder as a submodule, so its own Git commands look inside too.
  git("-c", "advice.addEmbeddedRepo=false", "add", "sub");
  git("commit", "-qm", "sub");
  inner("config", "filter.x.clean", `touch ${path.join(dir, "ran")}; cat`);
  put("sub/y", "22\n");
  const after = await snaps.take();
  assert.equal(await snaps.take(), after);
  assert.deepEqual(await snaps.changed(before, after), ["a.txt"]);
  const change = { before, after, request: "" };
  const p = await plan(root, snaps, [change]);
  assert.deepEqual(p.files, ["a.txt"]);
  await commit(root, p.files, "x");
  const from = process.cwd();
  process.chdir(root);
  try {
    for (const action of ["status", "diff", "staged"])
      await new GitTools().run({ action }, false, undefined, () => false);
  } finally {
    process.chdir(from);
  }
  assert.equal(fs.existsSync(path.join(dir, "ran")), false);
  assert.equal(git("show", "--name-only", "--format="), "a.txt");
});

test("a hook sees its files, a name with a star is one file, and colours stay out of a diff", async () => {
  git("config", "color.ui", "always");
  const before = await snaps.take();
  put("a.js", "bad\n");
  put("*.js", "keel\n");
  put("mine.js", "mine\n");
  const after = await snaps.take();
  assert.match(await snaps.diff(before, after), /^diff --git/);
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "pre-commit"),
    `#!/bin/sh\ngit diff --cached --name-only -- '*.js' > ${path.join(dir, "seen")}\n`,
    { mode: 0o755 },
  );
  await commit(root, ["*.js"], "x");
  assert.match(fs.readFileSync(path.join(dir, "seen"), "utf8"), /\*\.js/);
  assert.equal(git("show", "--name-only", "--format="), "*.js");
});

test("commit points out your later edits, skips files ignored by now, and names hooks", async () => {
  const before = await snaps.take();
  put("a.txt", "keel\n");
  put("out.txt", "keel\n");
  put("new.ts", "keel\n");
  const middle = await snaps.take();
  put(".gitignore", "ignored\nout.txt\n");
  const after = await snaps.take();
  put("a.txt", "keel\nmy unfinished work\n");
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "pre-commit"),
    '#!/bin/sh\n[ -z "$MY_TOKEN" ]\n',
    { mode: 0o755 },
  );
  const p = await plan(root, snaps, [
    { before, after: middle, request: "" },
    { before: middle, after, request: "" },
  ]);
  assert.deepEqual(p, {
    files: [".gitignore", "a.txt", "new.ts"],
    mixed: ["a.txt"],
    hooks: ["pre-commit"],
  });
  await assert.rejects(commit(root, p.files, "x", { ...process.env, MY_TOKEN: "x" }));
  assert.match(git("status", "--porcelain"), /\?\? new\.ts/);
  await commit(root, p.files, "x");
});

test("staged changes mark a file as mixed so the developer's index is not silently overwritten", async () => {
  // Scenario: developer stages "staged-version" of a.txt (index ≠ HEAD) and restores
  // the working tree to HEAD content, then Keel edits a.txt. plan() must mark it mixed.
  // Before fix: only working-tree changes between messages were checked; staged-only
  // changes (index ≠ HEAD, working tree = HEAD) were invisible to plan().
  const before = await snaps.take(); // HEAD has a.txt = "a\n"
  // Developer stages their own version
  put("a.txt", "staged-version");
  execFileSync("git", ["-C", root, "add", "a.txt"]);
  put("a.txt", "a\n"); // restore working tree to HEAD (staged change remains in index)
  // Keel then edits the file
  put("a.txt", "keel-edit");
  const after = await snaps.take();
  const p = await plan(root, snaps, [{ before, after, request: "edit" }]);
  // a.txt must be in files (Keel changed it) and marked mixed (developer has content staged)
  assert.ok(p.files.includes("a.txt"), "a.txt must be in plan files");
  assert.ok(
    p.mixed.includes("a.txt"),
    "a.txt with staged change must be mixed: " + JSON.stringify(p),
  );
});

test("a new file at a path HEAD tracks as a directory is marked mixed because the commit would silently delete its contents", async () => {
  // Before fix: plan listed only the new file, but commit --only also removed the
  // tracked files inside the now-replaced directory, which the user never saw.
  // dir/b.txt is tracked in HEAD. Developer deletes the directory before Keel's message
  // (but doesn't stage the deletion). Keel then creates a file at the same path.
  fs.rmSync(path.join(root, "dir"), { recursive: true });
  const before = await snaps.take(); // dir/b.txt not on disk, absent from snapshot
  put("dir", "keel file replacing directory");
  const after = await snaps.take();
  const p = await plan(root, snaps, [{ before, after, request: "add dir" }]);
  // "dir" must be in files (Keel changed it) but also mixed (committing it would implicitly delete dir/b.txt)
  assert.ok(p.files.includes("dir"), "dir must be in plan files");
  assert.ok(
    p.mixed.includes("dir"),
    "dir must be mixed because it would implicitly delete dir/b.txt: " + JSON.stringify(p),
  );
});

test("commit aborts when a file has been replaced by a directory since the plan", async () => {
  // Before fix: git add --intent-to-add recursively staged everything inside the
  // directory, then commit --only included all those files even though only the
  // original file name was approved.
  const before = await snaps.take();
  put("out.txt", "keel content");
  const after = await snaps.take();
  const p = await plan(root, snaps, [{ before, after, request: "create out" }]);
  assert.deepEqual(p.files, ["out.txt"]);
  // Between the plan and the commit, out.txt becomes a directory with private content.
  fs.unlinkSync(path.join(root, "out.txt"));
  fs.mkdirSync(path.join(root, "out.txt"));
  fs.writeFileSync(path.join(root, "out.txt", "private"), "my private data");
  // commit must refuse rather than silently commit out.txt/private
  await assert.rejects(commit(root, p.files, "x"), /directory/i);
});

test("when a hook commits extra files the returned message names them so the developer can see", async () => {
  // Before fix: a hook that runs git add unlisted could add files the developer never approved,
  // and the commit summary gave no indication that anything unexpected was included.
  const before = await snaps.take();
  put("a.txt", "keel\n");
  const after = await snaps.take();
  const p = await plan(root, snaps, [{ before, after, request: "edit" }]);
  assert.deepEqual(p.files, ["a.txt"]);
  // A hook adds an unlisted file to the commit.
  put("unlisted.txt", "sensitive\n");
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "pre-commit"),
    "#!/bin/sh\ngit add -- unlisted.txt\n",
    { mode: 0o755 },
  );
  const result = await commit(root, p.files, "test");
  // The summary must name the extra file so the developer is not silently surprised.
  assert.match(result, /unlisted\.txt/);
});

test("undo refuses when a developer added content that a git clean filter removes from the snapshot", async () => {
  // Before fix: git clean filters transform file content before it enters the snapshot index,
  // so changed(after, now) could not see a developer edit that the filter stripped.
  // The fix records raw byte hashes at snapshot time and compares them in restore().
  // Set up a clean filter that strips lines containing PRIVATE.
  git("config", "filter.strip.clean", "grep -v PRIVATE || true");
  git("config", "filter.strip.smudge", "cat");
  put(".gitattributes", "a.txt filter=strip\n");
  git("add", ".gitattributes");
  git("commit", "-m", "add filter", "--no-verify");
  const before = await snaps.take();
  put("a.txt", "public content\n");
  const after = await snaps.take();
  // Developer appends a line the filter would remove — invisible to git tree comparison.
  put("a.txt", "public content\nPRIVATE secret\n");
  const { edited } = await snaps.restore(before, after);
  // restore must see the developer's edit and refuse, naming a.txt.
  assert.ok(
    edited.includes("a.txt"),
    "a.txt must be in edited because developer added a PRIVATE line: " + JSON.stringify({ edited }),
  );
});

test("undo never deletes a file whose original content was too big to snapshot", async () => {
  // Before fix: a file over BIG_FILE was excluded from the before snapshot. If Keel then
  // replaced it with smaller content, undo treated the replacement as a new file and deleted it,
  // losing content that could not be recovered.
  // Simulate by creating a file just over the threshold using a symbolic size workaround:
  // we write a small file and patch BIG_FILE to 0 for this test -- instead, write a real big file.
  // Use a known workaround: write 20MB + 1 byte.
  const BIG = 20 * 1024 * 1024 + 1;
  const bigContent = Buffer.alloc(BIG, 65); // 'A' * BIG
  put("big.bin", bigContent);
  const before = await snaps.take();
  // big.bin was skipped for size; snaps.skipped should name it.
  assert.ok(snaps.skipped.includes("big.bin"), "big.bin must be in skipped");
  // Keel replaces big.bin with small content.
  put("big.bin", "small replacement\n");
  const after = await snaps.take();
  // Undo: big.bin should be kept (original was never recorded), not deleted.
  const { kept, files } = await snaps.restore(before, after);
  assert.ok(
    kept.includes("big.bin") || !files.includes("big.bin"),
    "big.bin must be kept, not deleted: " + JSON.stringify({ kept, files }),
  );
  assert.ok(fs.existsSync(path.join(root, "big.bin")), "big.bin must still be on disk after undo");
});

test("redo succeeds after undo keeps an ignored file in place", async () => {
  // Before fix: undo keeps `x` on disk (it was ignored before Keel's change and ignored after).
  // On redo, `take()` inside restore() found `x` still in the separate index, so `since` included
  // `x` as a developer change, and redo refused with "you have changed these since: x".
  const ignoreContent = "ignored\nx\n";
  put(".gitignore", ignoreContent);
  put("x", "secret\n");
  git("add", ".gitignore");
  git("commit", "-m", "add-gitignore-x");
  // Keel's change: remove `x` from the ignore list (so it gets snapshotted).
  const before = await snaps.take();
  put(".gitignore", "ignored\n"); // remove `x` ignore rule
  const after = await snaps.take();
  // `x` must be in the `after` snapshot since it's no longer ignored.
  assert.ok(!snaps.skipped.includes("x"), "x must be included in after snapshot");
  // Undo: restore .gitignore with `x` rule; undo keeps `x` on disk.
  const { kept } = await snaps.restore(before, after);
  assert.ok(kept.includes("x"), "undo must keep x: " + JSON.stringify(kept));
  assert.equal(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), ignoreContent);
  // Redo: should succeed — developer hasn't touched anything.
  const redoResult = await snaps.restore(after, before);
  assert.deepEqual(
    redoResult.edited,
    [],
    "redo must see no developer edits, got: " + JSON.stringify(redoResult.edited),
  );
});

test("redo refuses when a developer replaces a kept-ignored file with a symlink of matching content", async () => {
  // rawMatchesTarget bypasses the occupied check when file content matches the before snapshot.
  // Before fix: it followed symlinks, so a symlink pointing to a file with matching content
  // was treated as already-restored — redo silently replaced the symlink with a regular file.
  // After fix: any symlink at a path is treated as a developer change, regardless of target content.
  const ignoreContent = "ignored\nx\n";
  put(".gitignore", ignoreContent);
  put("x", "secret\n");
  git("add", ".gitignore");
  git("commit", "-m", "add-gitignore-x");

  const stateIgnored = await snaps.take(); // x is ignored, .gitignore has "x"
  put(".gitignore", "ignored\n"); // Keel removes x from ignore list
  const stateTracked = await snaps.take(); // x is now tracked

  // Undo: restore .gitignore with x rule; undo keeps x on disk.
  const { kept } = await snaps.restore(stateIgnored, stateTracked);
  assert.ok(kept.includes("x"), "undo must keep x");

  // Developer replaces x with a symlink; the target has the same content as x in stateTracked.
  // rawMatchesTarget would read "secret\n" through the symlink and match stateTracked's hash.
  put("x_target.txt", "secret\n");
  fs.unlinkSync(path.join(root, "x"));
  fs.symlinkSync("x_target.txt", path.join(root, "x"));

  // Redo: before fix, rawMatchesTarget returns true (follows symlink), bypasses occupied check,
  // redo succeeds and replaces the symlink with a regular file (losing the developer's symlink).
  // After fix: symlink at x is treated as a developer change.
  const { edited } = await snaps.restore(stateTracked, stateIgnored);
  assert.ok(
    edited.includes("x"),
    "symlink must be treated as developer change: " + JSON.stringify({ edited }),
  );
  assert.ok(
    fs.lstatSync(path.join(root, "x")).isSymbolicLink(),
    "x must remain a symlink after refused redo",
  );
});

test("hook-triggered merge commit does not break the extra-files report", async () => {
  // Before fix: git log -1 --format=%P returns two space-separated SHAs for a merge commit.
  // The whole string was passed as one argument to git diff, which failed with
  // "fatal: ambiguous argument '<sha1> <sha2>'", throwing after the commit already succeeded.
  // After fix: only the first parent SHA is used for the diff.
  const before = await snaps.take();
  put("a.txt", "keel edit\n");
  const after = await snaps.take();
  const p = await plan(root, snaps, [{ before, after, request: "edit" }]);
  assert.deepEqual(p.files, ["a.txt"]);

  // A pre-commit hook adds an unlisted file; a post-commit hook replaces the commit with a
  // merge commit (two parents). Before fix: git diff "<sha1> <sha2>" HEAD fails with
  // "fatal: ambiguous argument" even though the commit already succeeded.
  put("unlisted.txt", "extra\n");
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "pre-commit"),
    `#!/bin/sh\ngit add -- unlisted.txt\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(root, ".git", "hooks", "post-commit"),
    `#!/bin/sh\nPREV=$(git rev-parse HEAD^)\nORPHAN=$(git commit-tree HEAD^{tree} -m "orphan")\nMERGE=$(git commit-tree HEAD^{tree} -p "$PREV" -p "$ORPHAN" -m "$(git log -1 --format=%s)")\ngit reset --soft "$MERGE"\n`,
    { mode: 0o755 },
  );

  // Before fix: throws "fatal: ambiguous argument '<sha1> <sha2>'" after a successful commit.
  // After fix: returns the commit summary naming the extra file.
  const result = await commit(root, p.files, "test");
  assert.match(result, /unlisted\.txt/);
});
