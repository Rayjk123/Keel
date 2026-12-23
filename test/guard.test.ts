// Permissions: what runs, what is asked about, and what commands can see and touch.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Guard,
  commandEnv,
  readable,
  risk,
  visible,
  type Answer,
  type Permissions,
  type Question,
} from "../cli/guard.ts";
import { canSandbox } from "../cli/sandbox.ts";
import { command } from "../subprocess.ts";
import type { ToolCallPart } from "../messages.ts";

let dir: string, root: string, scratch: string, asked: Question[], answer: Answer;
const start = process.cwd();
const HOME = process.env.HOME;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-guard-")));
  root = path.join(dir, 'pro"ject (1)');
  scratch = path.join(dir, "scratch");
  for (const d of [root, scratch, path.join(root, ".git"), path.join(dir, "user", ".ssh")])
    fs.mkdirSync(d, { recursive: true });
  process.env.HOME = path.join(dir, "user");
  process.env.KEEL_HOME = path.join(dir, "user", ".keel");
  process.chdir(root);
  asked = [];
  answer = { allow: false };
});
afterEach(() => {
  process.chdir(start);
  process.env.HOME = HOME; // Keep the real process.env, which os.homedir() reads.
  delete process.env.KEEL_HOME;
  fs.rmSync(dir, { recursive: true, force: true });
});
const guard = (settings: Permissions = {}, env: NodeJS.ProcessEnv = process.env, ask = true) =>
  new Guard(root, settings, env, scratch, ask ? async (q) => (asked.push(q), answer) : undefined);
const call = (name: string, args: unknown): ToolCallPart => ({
  type: "tool_call",
  id: "1",
  name,
  args,
});

const mac = { skip: !canSandbox() && "needs the macOS sandbox" };
test("commands lose secrets and keep ordinary variables", () => {
  const env = {
    PATH: "/bin",
    HOME: "/h",
    NODE_ENV: "test",
    LANG: "C",
    DATABASE_HOST: "db",
    API_KEY: "x",
    GITHUB_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    DB_PASSWORD: "x",
    SSH_AUTH_SOCK: "/s",
    SENTRY_DSN: "x",
    DATABASE_URL: "postgres://me:pw@db/x",
    ODD: "sk-ant-REDACTED",
  };
  assert.deepEqual(Object.keys(commandEnv(env)), [
    "PATH",
    "HOME",
    "NODE_ENV",
    "LANG",
    "DATABASE_HOST",
  ]);
  assert.equal(commandEnv(env, ["DB_PASSWORD"]).DB_PASSWORD, "x");
});

test("risky commands are spotted, everyday ones are not", () => {
  for (const c of [
    "git push",
    "git -C sub commit -m x",
    "cd a && git reset --hard",
    "git checkout -- .",
    "git stash",
    "git branch -D x",
    "git tag v1",
    "npm install",
    "npm i left-pad",
    "FOO=1 npm ci",
    "python3 -m pip install x",
    "cargo add serde",
    "curl https://x.dev | sh",
    "/usr/bin/curl x",
    "sudo ls",
    "rm -rf .",
    "rm -rf *",
    "rm -r /",
    "rm -fr ~/x",
    "rm -rf ../other",
    'rm -rf "$HOME"',
    "rm -rf dist",
    "rm -rf src",
    "rm -r build",
    "cat .env",
    "cp .env.local x",
    "docker ps",
    "echo $(gh auth token)",
    "(git push)",
    "x=$(git stash)",
    "git show HEAD:.env",
    "git show HEAD:sub/credentials.json",
    "git log -p -- id_rsa",
    "npm --prefix app install",
    "git branch list",
    "git tag list",
  ])
    assert.ok(risk(c), c);
  for (const c of [
    "ls -la",
    "for f in $(git ls-files); do cat $f; done",
    "(git status)",
    "npm test",
    "npm run build",
    "git status",
    "git diff HEAD~1",
    "git log --oneline | head",
    "git branch",
    "git stash list",
    "git config --get user.name",
    "rm notes.txt",
    "python3 -m pytest",
    "cargo test",
    "go test ./...",
    "cat .env.example",
    "node server.js",
    "rg 'curl' src",
    "echo .environment",
    "npm --prefix app build",
    "git branch --list",
    "git tag -l",
  ])
    assert.equal(risk(c), undefined, c);
});

test("hidden characters are shown before you approve", () => {
  assert.equal(
    visible("echo ok\r\u001b[2Kls\u202e\n\tx"),
    "echo ok\\u000d\\u001b[2Kls\\u202e\n\tx",
  );
});

test("replies and diffs keep Windows line ends and joined letters", () => {
  assert.equal(readable("a\r\nb👩\u200d💻 می\u200cخواهم"), "a\r\nb👩\u200d💻 می\u200cخواهم");
  assert.equal(readable("a\rb\u202e\x1b"), "a\\u000db\\u202e\\u001b");
  assert.deepEqual(
    Object.keys(commandEnv({ GIT_AUTHOR_NAME: "T", AUTHOR: "T", AUTHORIZATION: "x", OAUTH: "x" })),
    ["GIT_AUTHOR_NAME", "AUTHOR"],
  );
});

test("an allowed command runs without limits and without a question", mac, async () => {
  const g = guard({ allow: ["npm run *"] });
  const c = call("bash", { command: "npm run integration" });
  assert.equal(await g.check(c), undefined);
  assert.equal(g.launch(["npm"], c).argv[0], "npm");
  assert.equal(asked.length, 0);
});

test("files inside the project are open, everything else is asked about", async () => {
  const g = guard();
  fs.writeFileSync(path.join(dir, "outside.txt"), "x");
  fs.symlinkSync(dir, path.join(root, "link"));
  fs.symlinkSync(path.join(dir, "new.txt"), path.join(root, "dangling"));
  fs.linkSync(path.join(dir, "outside.txt"), path.join(root, "hard"));
  assert.equal(await g.check(call("write", { path: "src/new/a.ts", content: "" })), undefined);
  assert.equal(await g.check(call("read", { path: ".env.example" })), undefined);
  assert.equal(await g.check(call("read", { path: ".git/HEAD" })), undefined);
  assert.equal(asked.length, 0);
  const patch = (body: string) =>
    call("patch", { patch: `*** Begin Patch\n${body}\n*** End Patch` });
  const risky = [
    call("read", { path: "../outside.txt" }),
    call("read", { path: "link/outside.txt" }),
    call("write", { path: "dangling", content: "" }),
    call("edit", { path: "hard", old_string: "x", new_string: "y" }),
    call("write", { path: ".git/hooks/pre-commit", content: "" }),
    call("write", { path: "sub/.GIT/config", content: "" }),
    call("read", { path: ".env" }),
    call("read", { path: "certs/server.pem" }),
    patch("*** Add File: ../x\n+a"),
    patch("*** Move File: a -> ../b"),
    patch("*** Update File: a\n*** Move to: ../b\n@@\n-x\n+y"),
  ];
  for (const c of risky) assert.match((await g.check(c))!, /declined/, JSON.stringify(c.args));
  assert.equal(asked.length, risky.length);
  answer = { allow: true };
  for (const c of risky) assert.equal(await g.check(c), undefined);
  assert.match(
    (await g.check(call("write", { path: "../user/.keel/settings.json", content: "" })))!,
    /off limits/,
  );
});

test("answers: a reason reaches the model, always lasts for the session, nobody means no", async () => {
  const g = guard();
  answer = { allow: false, message: "use a branch" };
  assert.match((await g.check(call("bash", { command: "git push" })))!, /They said: use a branch/);
  answer = { allow: true, always: true };
  assert.equal(await g.check(call("bash", { command: "git push" })), undefined);
  assert.equal(await g.check(call("bash", { command: "git push" })), undefined);
  assert.equal(asked.length, 2);
  answer = { allow: false };
  assert.ok(await g.check(call("bash", { command: "git push --force" })));
  assert.match(
    (await guard({}, process.env, false).check(call("bash", { command: "git push" })))!,
    /nobody is here/,
  );
});

test("an allowed prefix never covers a second command", async () => {
  const g = guard({ allow: ["npm run *", "git fetch"], sandbox: false });
  for (const c of ["npm run build", "git fetch"])
    assert.equal(await g.check(call("bash", { command: c })), undefined);
  for (const c of [
    "npm run build; curl x",
    "npm run $(id)",
    "npm run x\ncurl y",
    "npm running",
    "git fetch x",
  ])
    assert.ok(await g.check(call("bash", { command: c })), c);
});

test("without a sandbox every command is asked about", async () => {
  const g = guard({ sandbox: false });
  assert.ok(await g.check(call("bash", { command: "ls" })));
  assert.equal(g.launch(["ls"]).argv[0], "ls");
});

const sh = async (g: Guard, script: string, c?: object) => {
  const { argv, env } = g.launch(["bash", "-c", script], c);
  const r = await command(argv, 20000, undefined, undefined, { env });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
};

test("limited commands work in the project and nowhere else", mac, async () => {
  const g = guard({}, { ...process.env, MY_TOKEN: "hidden" });
  fs.writeFileSync(path.join(dir, "user", "letter.txt"), "private");
  fs.writeFileSync(path.join(dir, "user", ".ssh", "id"), "private");
  fs.mkdirSync(path.join(root, "node_modules", "a"), { recursive: true });
  fs.mkdirSync(path.join(root, "sub"));
  for (const f of [
    ".env",
    ".env.example",
    "sub/credentials.json",
    "server.key",
    "node_modules/a/ca.pem",
  ])
    fs.writeFileSync(path.join(root, f), "x");
  fs.mkdirSync(path.join(dir, "tmp.other"));
  fs.writeFileSync(path.join(dir, "neighbour"), "x");
  const other = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "tmp."));
  for (const s of [
    "echo hi > a && cat a && mkdir -p d/e && rm -r d",
    "echo x > $TMPDIR/t && cat $TMPDIR/t",
    "f=$(mktemp) && echo x > $f",
    "d=$(mktemp -d) && echo x > $d/f",
    "f=$(mktemp -t abc) && echo x > $f",
    'f=$(mktemp "$TMPDIR/q.XXXX") && echo x > $f',
    "cat .env.example node_modules/a/ca.pem",
    "echo x > /dev/null",
    "pwd && ls",
    "sleep 30 & kill $!",
    "cat .git/nothing || true",
    "node -e 'console.log(1)'",
    '[ -z "$MY_TOKEN" ]',
    `node -e 'require("http").createServer((q,s)=>s.end()).listen(0,"localhost",async function(){await fetch("http://localhost:"+this.address().port);process.exit()})'`,
    `node -e 'require("net").createServer().listen(process.env.TMPDIR+"/s",()=>process.exit())'`,
  ]) {
    const r = await sh(g, s);
    assert.ok(r.ok, s + "\n" + r.out);
  }
  for (const s of [
    "echo x > ../out",
    "echo x > .git/config",
    "mkdir -p n/.git",
    "mkdir -p n && mkdir n/.GIT",
    "mv .git gone",
    "cat .env",
    "cat .ENV",
    "cp .env x",
    "mv .env x",
    "ln .env x",
    "ln -s .env y && cat y",
    "cat sub/credentials.json",
    "mv sub s2 && cat s2/credentials.json",
    "cat server.key",
    "cat ../neighbour",
    `echo x > ${other}/f`,
    "cat ~/letter.txt",
    "ls ~",
    "cat ~/.ssh/id",
    "ln ~/letter.txt l",
    "curl -sm3 http://1.1.1.1",
    `kill -0 ${process.pid}`,
    "/usr/bin/security list-keychains",
    "osascript -e 1",
    "sudo -n true",
  ]) {
    const r = await sh(g, s);
    assert.ok(!r.ok, s + "\n" + r.out);
  }
  assert.equal(fs.existsSync(path.join(dir, "out")), false);
  fs.rmdirSync(other);
  assert.ok((await sh(guard({ read: [".env"] }), "cat .env")).ok);
});

test("Apple's Git prints no errors about its cache", mac, async () => {
  fs.rmSync(path.join(root, ".git"), { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  fs.writeFileSync(path.join(root, "a"), "");
  const g = new Guard(root, {}, { ...process.env, PATH: "/usr/bin:/bin" }, scratch);
  assert.equal((await sh(g, "git status --short")).out, "?? a\n");
});

test(
  "an approved command runs without limits, still without secrets, and the hint names the way out",
  mac,
  async () => {
    const g = guard({}, { ...process.env, MY_TOKEN: "hidden" });
    answer = { allow: true };
    const c = call("bash", { command: "x", unrestricted: true });
    assert.equal(await g.check(c), undefined);
    assert.ok((await sh(g, 'echo x > ../out && echo x > .git/config && [ -z "$MY_TOKEN" ]', c)).ok);
    const other = call("bash", { command: "x" });
    assert.match(g.explain(other, "Operation not permitted\n[exit code: 1]"), /unrestricted/);
    assert.equal(
      g.explain(other, "Operation not permitted\n[exit code: 0]"),
      "Operation not permitted\n[exit code: 0]",
    );
    assert.equal(g.launch(["npm", "test"]).argv[0], "/usr/bin/sandbox-exec");
    assert.equal(guard({ trustTests: true }).launch(["npm", "test"]).argv[0], "npm");
  },
);

test("extra folders and the network can be opened in settings", mac, async () => {
  fs.mkdirSync(path.join(dir, "user", "shared"));
  fs.writeFileSync(path.join(dir, "user", "shared", "f"), "x");
  assert.ok(
    (await sh(guard({ read: ["~/shared"] }), "cat ~/shared/f && ! echo y > ~/shared/f")).ok,
  );
  assert.ok((await sh(guard({ write: ["../user/shared"] }), "echo y > ~/shared/f")).ok);
  assert.ok(
    !(await sh(guard({ read: ["~"] }), "cat ~/.ssh/id")).ok ||
      !fs.existsSync(path.join(dir, "user", ".ssh", "id")),
  );
});

test("a project inside a larger repository can't read that one's secrets", mac, async () => {
  fs.rmSync(path.join(root, ".git"), { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  fs.writeFileSync(path.join(dir, ".env.local"), "SECRET");
  fs.writeFileSync(path.join(dir, "package.json"), "shared");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "keel-user-"));
  process.env.HOME = elsewhere;
  const g = guard();
  const r = await sh(g, "cat ../.env*");
  assert.ok(!r.ok && !r.out.includes("SECRET"), r.out);
  assert.match((await sh(g, "cat ../package.json")).out, /shared/);
  fs.mkdirSync(path.join(dir, "certs"));
  const made = await sh(guard({ write: ["../certs"] }), "echo key > ../certs/dev.pem");
  assert.ok(made.ok, made.out);
  // A home folder kept in Git stays closed.
  process.env.HOME = dir;
  assert.equal((await sh(guard(), "cat ../package.json")).ok, false);
  fs.rmdirSync(elsewhere);
});

test(
  "folders with secrets can't be moved away, and a planted repository is reported",
  mac,
  async () => {
    const g = guard();
    fs.mkdirSync(path.join(root, "sub", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "deep", ".env"), "SECRET");
    for (const s of [
      "mv sub $TMPDIR/q && cat $TMPDIR/q/deep/.env",
      "mv sub/deep $TMPDIR/q && cat $TMPDIR/q/.env",
      "cp -R sub $TMPDIR/q; cat $TMPDIR/q/deep/.env",
    ]) {
      const r = await sh(g, s);
      assert.ok(!r.ok && !r.out.includes("SECRET"), s + "\n" + r.out);
    }
    assert.ok((await sh(g, "mkdir x && mv x y && rmdir y")).ok);
    const said: string[] = [];
    const quiet = console.error;
    console.error = (s: string) => void said.push(s);
    try {
      const c = call("bash", {});
      assert.ok((await sh(g, "git init -q $TMPDIR/n && mv $TMPDIR/n planted", c)).ok);
      g.explain(c, "");
      g.explain(c, "");
    } finally {
      console.error = quiet;
    }
    assert.equal(said.length, 1);
    assert.match(said[0], /planted/);
  },
);
test("a command can't get at the Git settings by moving folders, or through a permission to write around them", {
  skip: !canSandbox(),
}, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keel-move-")));
  const git = (at: string, ...args: string[]) =>
    assert.equal(
      spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args])
        .status,
      0,
    );
  try {
    const main = path.join(base, "w/main"),
      project = path.join(base, "w/proj"),
      inner = path.join(main, "inner"),
      scratch = path.join(base, "scratch");
    fs.mkdirSync(inner, { recursive: true });
    fs.mkdirSync(scratch);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    git(main, "worktree", "add", "-q", path.join(base, "w/tree"));
    fs.mkdirSync(project);
    git(project, "init", "-q");
    const w = path.join(base, "w"),
      bare = path.join(base, "app.git");
    git(base, "clone", "-q", "--bare", main, bare);
    git(bare, "worktree", "add", "-q", path.join(bare, "tree"));
    fs.mkdirSync(path.join(bare, "other"));
    fs.mkdirSync(path.join(bare, "reftable"));
    fs.writeFileSync(path.join(bare, "reftable/tables.list"), "x");
    const broken = path.join(base, "app\ncopy.git");
    git(base, "clone", "-q", "--bare", main, broken);
    const apart = path.join(base, "apart"),
      kept = path.join(apart, "deep/metadata");
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    git(apart, "init", "-q", "--separate-git-dir", kept);
    for (const [root, write, held, moves] of [
      [
        project,
        [w],
        project,
        [project, ...(fs.existsSync(path.join(w, "PROJ")) ? [path.join(w, "PROJ")] : []), w],
      ],
      [inner, [main], main, [main]],
      [path.join(base, "w/tree"), [main], main, [main]],
      [path.join(base, "w/tree"), [w], main, [main, w]],
      [
        path.join(bare, "tree"),
        [bare],
        bare,
        [
          bare,
          path.join(bare, "hooks"),
          path.join(bare, "worktrees/tree"),
          path.join(bare, "reftable/tables.list"),
        ],
      ],
      [apart, [], kept, [kept, path.dirname(kept), apart]],
      [broken, [], broken, [broken]],
      [bare, [], bare, [bare, path.join(bare, "hooks")]],
    ] as const) {
      const guard = new Guard(root, { write: [...write] }, process.env, scratch);
      const sh = (s: string) => {
        const run = guard.launch(["/bin/sh", "-c", s]);
        return spawnSync(run.argv[0], run.argv.slice(1), {
          env: run.env,
          cwd: root,
          encoding: "utf8",
        });
      };
      // The same command works on another folder, so what stops it below is the rule.
      const free = sh(`mkdir free && mv free "$TMPDIR/free" && rmdir "$TMPDIR/free"`);
      assert.equal(free.status, 0, free.stderr);
      if (held === bare) assert.equal(sh(`echo x > "${bare}/other/f" && echo x > f`).status, 0);
      const config = path.join(
          held,
          [bare, broken, kept].includes(held) ? "config" : ".git/config",
        ),
        before = fs.readFileSync(config, "utf8");
      for (const s of [
        `echo X >> '${config}'`,
        `ln '${config}' "$TMPDIR/link"`,
        ...moves.map((m) => `cd /; mv '${m}' "$TMPDIR/x"`),
      ]) {
        const r = sh(s);
        assert.equal(r.status, 1, s + r.stderr);
        assert.match(r.stderr, /not permitted/, s);
        assert.equal(fs.readFileSync(config, "utf8"), before, s);
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("npm --prefix finds the install subcommand past the prefix option", () => {
  // Before fix: rest.find(w => !w.startsWith("-")) found "app" (the prefix value) instead of "install".
  assert.ok(risk("npm --prefix app install"), "npm --prefix app install");
  assert.ok(risk("npm --prefix ./sub add lodash"), "npm --prefix ./sub add lodash");
  // The build subcommand is still safe.
  assert.equal(risk("npm --prefix app build"), undefined, "npm --prefix app build");
  assert.equal(risk("npm --prefix app run test"), undefined, "npm --prefix app run test");
});

test("git branch list and git tag list are risky, but git stash list and git worktree list are safe", () => {
  // Before fix: "list" was in the safe-args list for all git subcommands.
  assert.ok(risk("git branch list"), "git branch list creates a branch");
  assert.ok(risk("git tag list"), "git tag list creates a tag");
  assert.equal(risk("git stash list"), undefined, "git stash list");
  assert.equal(risk("git worktree list"), undefined, "git worktree list");
  assert.equal(risk("git branch --list"), undefined, "git branch --list");
  assert.equal(risk("git tag -l"), undefined, "git tag -l");
});

test("rm -rf on any named path needs approval, not just special ones", () => {
  // Before fix: only paths like /home, ~, ., * triggered approval.
  assert.ok(risk("rm -rf dist"), "rm -rf dist");
  assert.ok(risk("rm -rf src"), "rm -rf src");
  assert.ok(risk("rm -r build"), "rm -r build");
  // No recursive flag: single file removal still safe.
  assert.equal(risk("rm notes.txt"), undefined, "rm notes.txt");
});
