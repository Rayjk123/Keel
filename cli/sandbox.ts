// Limits for the commands the model runs. On macOS the system sandbox enforces them; elsewhere every command is asked about instead.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { home } from "./store.ts";

export type Limits = { network?: boolean; read?: string[]; write?: string[] };

// Tools and caches a build may need to read. The rest of your home folder stays private.
const TOOLCHAINS = [
  ".nvm",
  ".fnm",
  ".volta",
  ".asdf",
  ".mise",
  ".bun",
  ".deno",
  ".npm",
  ".yarn",
  ".pnpm-store",
  ".node-gyp",
  ".pyenv",
  ".rye",
  ".conda",
  "miniconda3",
  "anaconda3",
  "miniforge3",
  ".rbenv",
  ".rvm",
  ".gem",
  ".bundle/cache",
  ".rustup",
  ".cargo/bin",
  ".cargo/registry",
  ".cargo/git",
  ".cargo/env",
  ".cargo/config.toml",
  "go",
  ".sdkman",
  ".jenv",
  ".gradle/caches",
  ".gradle/wrapper",
  ".m2/repository",
  ".m2/wrapper",
  ".local/bin",
  ".local/lib",
  ".local/share/uv",
  ".local/share/mise",
  ".local/share/fnm",
  ".local/share/pnpm",
  ".local/pipx",
  ".cache",
  ".config/git",
  ".gitconfig",
  ".gitignore",
  ".gitignore_global",
  "Library/Caches",
  "Library/pnpm",
  "Library/Python",
  "Library/Developer",
  "Library/Java",
];
// Never readable or writable by a limited command, wherever the project is.
const PRIVATE = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".claude",
  ".claude.json",
  ".codex",
  ".config/gcloud",
  ".config/gh",
  ".netrc",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".git-credentials",
  ".config/git/credentials",
  ".bundle/config",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".gem/credentials",
  ".m2/settings.xml",
  ".gradle/gradle.properties",
  ".cache/huggingface/token",
  ".password-store",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Messages",
  "Library/Mail",
];
// The same names the guard asks about. Packages ship certificates and test keys of their own, so those stay readable.
const anyCase = (s: string) => s.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const SECRETS = [
  "\\.env(\\.[^/]+)?",
  "\\.envrc",
  "\\.npmrc",
  "\\.pypirc",
  "\\.netrc",
  "credentials(\\.json)?",
  "id_(rsa|dsa|ecdsa|ed25519)",
  "[^/]+\\.(pem|key|p12|pfx|keystore|jks)",
]
  .map(anyCase)
  .join("|");
const EXEC = [
  "/usr/bin/security",
  "/bin/launchctl",
  "/usr/bin/osascript",
  "/usr/bin/open",
  "/usr/bin/at",
  "/usr/bin/crontab",
];

const quote = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function real(file: string): string {
  // The file may not exist yet, so resolve the deepest folder that does.
  let at = path.resolve(file);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), ...rest);
    } catch {
      try {
        // A dangling link still points somewhere, and writing would follow it.
        if (fs.lstatSync(at).isSymbolicLink())
          return path.join(real(path.resolve(path.dirname(at), fs.readlinkSync(at))), ...rest);
      } catch {}
      if (path.dirname(at) === at) return path.join(at, ...rest);
      rest.unshift(path.basename(at));
      at = path.dirname(at);
    }
  }
}
export const within = (file: string, folder: string) =>
  file === folder || file.startsWith(folder.endsWith("/") ? folder : folder + "/");

// What Git keeps in its own folder and acts on. A worktree can be inside that folder, next to these.
const GIT_FILES = [
  "HEAD",
  "commondir",
  "config(\\.worktree)?",
  "hooks",
  "index",
  "info",
  "logs",
  "modules",
  "objects",
  "packed-refs",
  "refs",
  "reftable",
  "shallow",
  "worktrees",
]
  .map(anyCase)
  .join("|");

// The project's secret files and nested repositories, to a fixed depth of work.
const NAMES = new RegExp(`^(${SECRETS})$`);
export function survey(root: string) {
  const secrets: string[] = [],
    repositories: string[] = [];
  const queue = [root];
  let left = 50_000;
  for (const dir of queue) {
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    for (const item of items) {
      if (--left < 0) return { secrets, repositories, partial: true };
      const at = path.join(dir, item.name);
      if (item.name.toLowerCase() === ".git") {
        if (dir !== root) repositories.push(path.relative(root, dir));
      } else if (item.isDirectory()) {
        if (!["node_modules", "site-packages"].includes(item.name)) queue.push(at);
      } else if (NAMES.test(item.name)) secrets.push(at);
    }
  }
  return { secrets, repositories, partial: false };
}

let supported: boolean | undefined;
export function canSandbox() {
  return (supported ??=
    process.platform === "darwin" &&
    spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])
      .status === 0);
}

// Linked worktrees and projects inside a larger repository keep Git's files elsewhere.
function gitFolders(root: string): string[] {
  // One question at a time, because a folder's name can hold a line break. A bare repository has no top level.
  return ["--git-dir", "--git-common-dir", "--show-toplevel"]
    .map((what) =>
      spawnSync("git", ["rev-parse", "--path-format=absolute", what], {
        cwd: root,
        encoding: "utf8",
      }),
    )
    .map((r) => (r.status === 0 ? r.stdout.replace(/\n$/, "") : ""))
    .filter((p) => path.isAbsolute(p))
    .map(real);
}

export function sandboxProfile(root: string, scratch: string, limits: Limits = {}): string {
  const user = real(os.homedir());
  const at = (p: string) =>
    real(p.startsWith("~/") ? path.join(user, p.slice(2)) : path.resolve(root, p));
  const inHome = (p: string) => path.join(user, p);
  const paths = (list: string[]) =>
    [...new Set(list)].map((p) => `(subpath ${quote(p)})`).join(" ");
  // Other projects, other people and shared temporary folders are private too.
  const closed = [
    user,
    "/Users",
    "/Volumes",
    "/private/tmp",
    "/private/var/tmp",
    real(os.tmpdir()),
  ];
  const tools = (process.env.PATH ?? "")
    .split(":")
    .filter((p) => path.isAbsolute(p))
    .map(real)
    .filter((p) => closed.some((c) => within(p, c) && p !== c && path.dirname(p) !== c));
  const write = [root, scratch, ...(limits.write ?? []).map(at)];
  // A project in a larger repository may read the rest of it, but not its secrets, and not a home folder kept in Git.
  const [gitDir, commonDir, top] = gitFolders(root);
  const around = top && !within(user, top) ? top : root;
  const below = (folder: string) => `^${literal(folder).replace(/"/g, ".")}(/.*)?/`;
  const under = below(root);
  const opened = [...(limits.read ?? []), ...(limits.write ?? [])]
    .map(at)
    .filter((p) => p !== root);
  // Moving a folder would take the secrets and repositories in it out of reach of the rules above.
  const { secrets, repositories, partial } = survey(root);
  const fixed = new Set<string>();
  for (const file of [...secrets, ...repositories.map((r) => path.join(root, r, ".git"))])
    for (let dir = path.dirname(file); within(dir, root) && dir !== root; dir = path.dirname(dir))
      fixed.add(dir);
  const secret = [...PRIVATE.map(inHome), home()];
  // Moved elsewhere, the project would no longer be covered by the rules above. Its parent folders can be writable too.
  // Keel runs Git outside the sandbox, so its settings stay closed even where a write permission covers them.
  const settings = [gitDir, commonDir].filter(Boolean);
  const pinned = [root, scratch];
  for (const from of [root, ...settings])
    for (
      let dir = path.dirname(from);
      write.some((w) => within(dir, w)) && path.dirname(dir) !== dir;
      dir = path.dirname(dir)
    )
      pinned.push(dir);
  return `(version 1)
(allow default)
(deny file-read-data ${paths(closed)})
(allow file-read-data ${paths([...TOOLCHAINS.map(inHome), ...tools, ...[gitDir, commonDir].filter(Boolean), around, ...(limits.read ?? []).map(at), ...write])})
(deny file-write*)
(allow file-write* ${paths(write)} (subpath "/dev/fd") ${["/dev/null", "/dev/zero", "/dev/tty", "/dev/stdout", "/dev/stderr", "/dev/ptmx"].map((p) => `(literal "${p}")`).join(" ")} (regex #"^/dev/ttys[0-9]+$"))
(deny file-write* (regex #"${under}\\.[gG][iI][tT](/|$)"))
${settings.map((d) => (within(root, d) ? `(deny file-write* (regex #"^${literal(d).replace(/"/g, ".")}/(${GIT_FILES})(\\.lock)?(/|$)"))` : `(deny file-write* ${paths([d])})`)).join("\n")}
(deny file-read-data (regex #"${below(around)}(${SECRETS})$"))
(deny file-write* (regex #"${under}(${SECRETS})$"))
(allow file-read-data (regex #"${below(around)}(node_modules|site-packages)/.*\\.(pem|key)$") (regex #"${below(around)}\\.env\\.(example|sample|template|dist)$"))
(deny file-write-unlink ${pinned.map((p) => `(literal ${quote(p)})`).join(" ")})
${fixed.size ? `(deny file-write-unlink ${[...fixed].map((p) => `(literal ${quote(p)})`).join(" ")})` : ""}
${opened.length ? `(allow file-read-data ${paths(opened)})` : ""}
(deny file-read-data file-write* ${paths(secret)})
; Commands on your PATH still have to start.
${tools.some((p) => !within(p, home())) ? `(allow file-read-data ${paths(tools.filter((p) => !within(p, home())))})` : ""}
; PATH dirs inside the project are allowed above, but their secret files must stay closed.
${tools.some((p) => within(p, around)) ? `(deny file-read-data (regex #"${below(around)}(${SECRETS})$"))` : ""}
(allow file-read-data file-write* ${paths([scratch])})
${partial ? `(deny file-read-data (regex #"^${literal(scratch).replace(/"/g, ".")}(/.*)?/(${SECRETS})$"))` : ""}
${
  limits.network
    ? ""
    : `(deny network*)
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(allow network-bind network-inbound network-outbound ${paths([root, scratch])})`
}
(deny signal)
(allow signal (target same-sandbox))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny sysctl-read (sysctl-name-prefix "kern.procargs2"))
(deny appleevent-send)
(deny lsopen)
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny process-exec ${EXEC.map((p) => `(literal "${p}")`).join(" ")})
`;
}
