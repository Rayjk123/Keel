// Permissions: what the model may do on its own, what you are asked about first, and what its commands can see.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolCallPart } from "../messages.ts";
import { parsePatch, type ToolDef } from "../tools.ts";
import { isSecretFile } from "../features/workspace.ts";
import { canSandbox, real, sandboxProfile, survey, within, type Limits } from "./sandbox.ts";
import { home } from "./store.ts";

export { isSecretFile };
export type Permissions = Limits & {
  sandbox?: boolean; // false asks about every command instead
  allow?: string[]; // commands never asked about, exact or ending in " *"
  passEnv?: string[]; // variables commands may see although they look secret
  trustTests?: boolean; // run the project's checks without limits
};
export type Answer = { allow: true; always?: boolean } | { allow: false; message?: string };
export type Question = { title: string; detail: string; why: string };
export type Ask = (question: Question, signal?: AbortSignal) => Promise<Answer>;
export type Launch = { argv: string[]; env: NodeJS.ProcessEnv };

const SECRET_NAME =
  /key|token|secret|passw|credential|auth(?!ors?(?:_|$))|cookie|private|_pat$|^pat$|dsn$|webhook|connection_?string/i;
const SECRET_VALUE =
  /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza)[\w-]{8,}|-----BEGIN [^-]*PRIVATE KEY|:\/\/[^/\s:@]*:[^/\s@]+@/;

// Keel's own settings. A project may give these names another meaning.
export const KEEL_ENV = [
  "MODEL",
  "BASE_URL",
  "API_KEY",
  "EFFORT",
  "PROVIDER",
  "FEATURES",
  "MAX_STEPS",
  "CONTEXT_WINDOW",
  "TRACE",
  "TRACE_DIR",
  "USAGE_FILE",
  "KEEL_HOME",
];
export function commandEnv(from: NodeJS.ProcessEnv, pass: string[] = []): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(from).filter(
      ([name, value]) =>
        pass.includes(name) || !(SECRET_NAME.test(name) || SECRET_VALUE.test(value ?? "")),
    ),
  );
}

// The system's mktemp ignores TMPDIR, so limited commands get one that doesn't.
const MKTEMP = `#!/bin/sh
o= p=tmp want=
for a in "$@"; do
  if [ "$want" ]; then p=$a want=; continue; fi
  case "$a" in
    -d|-q|-u|-dq|-qd|-du|-ud|--directory|--quiet|--dry-run) o="$o $a" ;;
    -t) want=1 ;;
    -dt) o="$o -d" want=1 ;;
    *) exec /usr/bin/mktemp "$@" ;;
  esac
done
exec /usr/bin/mktemp $o "$TMPDIR/$p.XXXXXXXXXX"
`;

// Apple's /usr/bin/git and friends look up the real program each time, and fill the output with errors when they can't save
// what they found in the shared temporary folder. Limited commands start the real one. Your own versions come first as usual.
function appleTools(PATH = ""): [string, string][] {
  const found = (name: string) =>
    PATH.split(":").find((dir) => dir && fs.existsSync(path.join(dir, name)));
  const names = ["git", "make", "python3"].filter((name) => found(name) === "/usr/bin");
  if (!names.length) return [];
  const folder = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).stdout?.trim();
  return names
    .map((name): [string, string] => [name, path.join(folder || "/", "usr/bin", name)])
    .filter(([, at]) => folder && fs.existsSync(at));
}

const show = (c: string) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0");
// For replies and diffs: Windows line ends and joined letters or emoji are ordinary text there.
export const readable = (s: string) =>
  s.replace(/\r\n|[\u200c\u200d]|[^]/g, (c) =>
    c.length > 1 || c === "\u200c" || c === "\u200d" ? c : visible(c),
  );
// Show hidden characters, so what you approve is what runs.
export const visible = (s: string) =>
  s.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    show,
  );

const READ_GIT = [
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "rev-list",
  "describe",
  "shortlog",
  "cat-file",
  "merge-base",
  "check-ignore",
  "version",
  "help",
];
const NETWORK =
  /^(?:curl|wget|ssh|scp|sftp|rsync|ftp|nc|telnet|gh|glab|docker|podman|kubectl|helm|terraform|aws|gcloud|az|brew|vercel|netlify|fly|heroku)$/;
const INSTALL: Record<string, RegExp> = {
  npm: /^(?:i|install|ci|add|update|up|uninstall|remove|rm|publish|login|link|exec|audit|create|init|version)$/,
  pnpm: /^(?:i|install|add|update|up|remove|rm|publish|dlx|link|create)$/,
  yarn: /^(?:install|add|upgrade|up|remove|publish|dlx|link|create)$/,
  bun: /^(?:i|install|add|update|remove|rm|publish|x|link|create)$/,
  pip: /^(?:install|uninstall|download)$/,
  pip3: /^(?:install|uninstall|download)$/,
  uv: /^(?:add|remove|sync|lock|pip|tool|publish|python)$/,
  poetry: /^(?:install|add|remove|update|lock|publish)$/,
  cargo: /^(?:install|add|update|fetch|publish|login|uninstall)$/,
  go: /^(?:get|install)$/,
  gem: /^(?:install|uninstall|update|push)$/,
  bundle: /^(?:install|update|add)$/,
  composer: /^(?:install|update|require|remove)$/,
};
const PREFIX = /^(?:sudo|env|time|nice|nohup|command|exec|xargs|then|do|else|\{|\(|!)$/;

// Why a command should be asked about before it runs. This spots the common cases early; the sandbox holds for the rest.
export function risk(command: string): string | undefined {
  if (
    /(?:^|[\s/'"=<:])\.env(?!\.(?:example|sample|template|dist)\b)(?:\.[\w-]+)?(?=$|[\s'";|&)>])/.test(
      command,
    )
  )
    return "it uses a file that may hold secrets";
  for (const part of command.split(/&&|\|\||[;|&\n`]|\$\(/)) {
    const words = part
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/^['"(]+|['")]+$/g, ""))
      .filter(Boolean);
    if (words.includes("sudo") && words.findIndex((w) => w === "sudo") <= 2)
      return "it asks for administrator rights";
    while (words.length && (PREFIX.test(words[0]) || /^\w+=/.test(words[0]))) words.shift();
    if (!words.length) continue;
    const name = path.basename(words[0]);
    const rest = words.slice(1);
    if (name === "git") {
      let i = 0;
      while (rest[i]?.startsWith("-"))
        i += ["-C", "-c", "--git-dir", "--work-tree"].includes(rest[i]) ? 2 : 1;
      const sub = rest[i];
      // Git keeps its own copy of a file, which the sandbox can't tell apart.
      if (rest.slice(i + 1).some((w) => isSecretFile(w.slice(w.lastIndexOf(":") + 1))))
        return "it uses a file that may hold secrets";
      if (
        sub === "branch" ||
        sub === "remote" ||
        sub === "tag" ||
        sub === "stash" ||
        sub === "worktree" ||
        sub === "config"
      ) {
        const after = rest.slice(i + 1);
        // "list" without dashes creates a branch or tag named "list"; only stash, worktree, and remote treat it as a subcommand.
        const listOk = sub !== "branch" && sub !== "tag";
        if (
          after.every(
            (w) =>
              [
                "-a",
                "-r",
                "-v",
                "-vv",
                "--all",
                "--list",
                "-l",
                "--show-current",
                "--get",
                "show",
                ...(listOk ? ["list"] : []),
              ].includes(w) ||
              (sub === "config" && after[0]?.startsWith("--get")),
          ) &&
          !(sub === "stash" && !after.length)
        )
          continue;
        return "it changes the Git repository";
      }
      if (sub && !READ_GIT.includes(sub))
        return ["push", "pull", "fetch", "clone"].includes(sub)
          ? "it contacts a remote repository"
          : "it changes the Git repository";
      continue;
    }
    if (NETWORK.test(name)) return "it reaches outside this computer or project";
    // Skip option=value pairs (like --prefix dir) so the actual subcommand is found.
    const args = [...rest];
    for (let i = args.length - 2; i >= 0; i--) {
      if (/^--(?:prefix|workspace|filter|scope|cwd)$/.test(args[i]) || args[i] === "-w")
        args.splice(i, 2);
    }
    const sub = args.find((w) => !w.startsWith("-"));
    if (sub && INSTALL[name]?.test(sub)) return "it installs or publishes packages";
    if ((name === "python" || name === "python3") && rest[0] === "-m" && rest[1] === "pip")
      return "it installs or publishes packages";
    if (name === "npx" && rest.some((w) => w === "-y" || w === "--yes"))
      return "it downloads and runs a package";
    if (
      name === "rm" &&
      rest.some((w) => /^-\w*[rR]|^--recursive/.test(w)) &&
      rest.some((w) => !w.startsWith("-"))
    )
      return "it deletes a whole folder";
    if (name === "find" && rest.includes("-delete")) return "it deletes files in bulk";
    if (
      /^(?:kill|killall|pkill|shutdown|reboot|dd|diskutil|mkfs|launchctl|osascript|open|security|crontab)$/.test(
        name,
      )
    )
      return "it acts on this computer, not the project";
  }
}

export class Guard {
  readonly root: string;
  readonly sandboxed: boolean;
  private settings: Permissions;
  private env: NodeJS.ProcessEnv;
  private scratch: string;
  private ask?: Ask;
  private approved = new Set<string>();
  private free = new WeakSet<object>();
  private repositories: Set<string>;

  // Without ask, anything that needs a yes is refused.
  constructor(
    root: string,
    settings: Permissions,
    env: NodeJS.ProcessEnv,
    scratch: string,
    ask?: Ask,
  ) {
    this.root = real(root);
    this.settings = settings;
    this.scratch = real(scratch);
    this.ask = ask;
    this.sandboxed = settings.sandbox !== false && canSandbox();
    this.env = commandEnv(env, settings.passEnv);
    this.repositories = new Set(this.sandboxed ? survey(this.root).repositories : []);
    if (this.sandboxed) {
      const bin = path.join(this.scratch, "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "mktemp"), MKTEMP, { mode: 0o755 });
      for (const [name, at] of appleTools(this.env.PATH))
        fs.writeFileSync(
          path.join(bin, name),
          `#!/bin/sh\nexec '${at.replace(/'/g, "'\\''")}' "$@"\n`,
          { mode: 0o755 },
        );
    }
  }
  describe(tools: ToolDef[]): ToolDef[] {
    if (!this.sandboxed) return tools;
    const sandboxNote =
      " Commands can change files only in the project and $TMPDIR" +
      (this.settings.network ? "" : ", can't use the network beyond localhost") +
      ", and can't write to .git. Set unrestricted when a command needs more, such as installing packages or committing. The developer is asked first.";
    const unrestrictedProp = {
      unrestricted: {
        type: "boolean",
        description: "Ask the developer to run this command without those limits",
      },
    };
    return tools.map((tool) => {
      if (tool.name !== "bash" && tool.name !== "bash_background") return tool;
      const parameters = tool.parameters as { properties: object };
      return {
        ...tool,
        description: tool.description + sandboxNote,
        parameters: {
          ...parameters,
          properties: {
            ...parameters.properties,
            ...unrestrictedProp,
          },
        },
      };
    });
  }
  private allowed(command: string) {
    return (this.settings.allow ?? []).some((rule) =>
      rule.endsWith(" *")
        ? (command + " ").startsWith(rule.slice(0, -1)) && !/[;&|`$<>\n\\()]/.test(command)
        : rule === command,
    );
  }
  clearApprovals() {
    this.approved.clear();
  }
  async question(key: string, q: Question, signal?: AbortSignal): Promise<string | undefined> {
    if (this.approved.has(key)) return;
    if (!this.ask)
      return `Not run, because ${q.why} and nobody is here to approve it. Finish without it, or say in your answer what still needs doing.`;
    const answer = await this.ask(
      { ...q, title: visible(q.title), detail: visible(q.detail) },
      signal,
    );
    signal?.throwIfAborted();
    if (answer.allow) {
      if (answer.always) this.approved.add(key);
      return;
    }
    return (
      "The developer declined this. Don't try it again or reach the same result another way." +
      (answer.message ? " They said: " + answer.message : "")
    );
  }
  // Undefined lets the call run. Text is the reason it did not.
  async check(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined> {
    const a = (call.args ?? {}) as Record<string, unknown>;
    if (call.name === "bash" || call.name === "bash_background") {
      if (typeof a.command !== "string") return;
      const command = a.command;
      if (this.allowed(command)) return void this.free.add(call);
      const wanted = a.unrestricted === true || a.unrestricted === "true";
      const why =
        risk(command) ??
        (wanted
          ? "the model says it needs to run without limits"
          : this.sandboxed
            ? undefined
            : "commands are not limited on this computer");
      if (!why) return;
      const refused = await this.question(
        "bash " + command,
        { title: "Run this command without limits?", detail: command, why },
        signal,
      );
      if (refused) return refused;
      this.free.add(call);
      return;
    }
    if (!["read", "write", "edit", "patch", "view_image"].includes(call.name)) return;
    const fileNames = call.name === "view_image" ? ["path"] : undefined;
    for (const file of this.paths(call.name, a, fileNames)) {
      const action = call.name === "read" || call.name === "view_image" ? "read" : "change";
      const refused = await this.file(action, file, signal);
      if (refused) return refused;
    }
  }
  private paths(name: string, a: Record<string, unknown>, fields?: string[]): string[] {
    if (name === "patch") {
      if (typeof a.patch !== "string") return [];
      try {
        return parsePatch(a.patch).flatMap((op) => [
          op.path,
          ...(op.kind === "move" ? [op.to] : op.kind === "update" && op.moveTo ? [op.moveTo] : []),
        ]);
      } catch {
        return []; // The tool rejects the same patch before it touches a file.
      }
    }
    const keys = fields ?? ["path"];
    return keys.flatMap((k) => (typeof a[k] === "string" ? [a[k] as string] : []));
  }
  private async file(action: "read" | "change", file: string, signal?: AbortSignal) {
    const at = real(path.resolve(this.root, file));
    if (within(at, this.scratch)) return;
    if (within(at, real(home()))) return "Keel's own settings and sessions are off limits.";
    const parts = path.relative(this.root, at).split(path.sep);
    let why: string | undefined;
    if (!within(at, this.root)) why = "it is outside the project";
    else if (action === "change" && parts.some((p) => p.toLowerCase() === ".git"))
      why = "it is part of the Git repository's own files";
    else if (isSecretFile(at) || isSecretFile(path.resolve(this.root, file)))
      why = "it may hold secrets";
    else if (
      action === "change" &&
      (fs.statSync(at, { throwIfNoEntry: false })?.nlink ?? 1) > 1 &&
      fs.statSync(at).isFile()
    )
      why = "the same file also exists somewhere else";
    if (!why) return;
    return this.question(
      action + " " + at,
      { title: `Let Keel ${action} this file?`, detail: at, why },
      signal,
    );
  }
  isFree(call: object): boolean {
    return this.free.has(call);
  }
  secret(file: string) {
    return isSecretFile(file);
  }
  // The model can change what the checks run, so without limits they need a yes like any command.
  async checks(argv: string[], signal?: AbortSignal): Promise<string | undefined> {
    if (this.sandboxed || this.settings.trustTests) return;
    const command = argv[0] === "bash" && argv[1] === "-c" ? argv[2] : argv.join(" ");
    if (this.allowed(command)) return;
    return this.question(
      "checks " + command,
      {
        title: "Run the project's checks?",
        detail: command,
        why: "commands are not limited on this computer",
      },
      signal,
    );
  }
  get commandEnv() {
    return { ...this.env };
  }
  // How an approved or limited command starts.
  launch(argv: string[], call?: object): Launch {
    const free = call ? this.free.has(call) : this.settings.trustTests;
    if (free || !this.sandboxed) return { argv, env: this.env };
    const cache = path.join(this.scratch, "cache");
    return {
      argv: [
        "/usr/bin/sandbox-exec",
        "-p",
        sandboxProfile(this.root, this.scratch, this.settings),
        ...argv,
      ],
      env: {
        ...this.env,
        PATH: path.join(this.scratch, "bin") + ":" + (this.env.PATH ?? ""),
        TMPDIR: this.scratch,
        TMP: this.scratch,
        TEMP: this.scratch,
        GOCACHE: path.join(cache, "go"),
        npm_config_cache: path.join(cache, "npm"),
      },
    };
  }
  // Tell the model when a limit, and not its command, is the likely cause of a failure.
  explain(call: object, output: string) {
    if (this.sandboxed) {
      const now = survey(this.root).repositories;
      const added = now.filter((r) => !this.repositories.has(r));
      this.repositories = new Set(now);
      if (added.length && !this.free.has(call))
        console.error(
          `A command added a Git repository in ${visible(added.join(", "))}. Its settings can start programs when you use Git there, so check it first.`,
        );
    }
    if (!this.sandboxed || this.free.has(call) || !/\[exit code: (?!0\])/.test(output))
      return output;
    if (
      !/Operation not permitted|EPERM|Could not resolve host|ENOTFOUND|EAI_AGAIN|nodename nor servname|Network is unreachable|Read-only file system/i.test(
        output,
      )
    )
      return output;
    return (
      output +
      "\n[This ran with limits, which may be why it failed. If it needs the network or files outside the project, call bash again with unrestricted set to true.]"
    );
  }
}

// Remembers what the model's commands started, so that a server one left running ends with the work.
export class TrackingGuard extends Guard {
  groups = ""; // Out of reach of those commands, which could otherwise name any process here.
  launch(argv: string[], call?: object) {
    const run = super.launch(argv, call);
    this.prune();
    return {
      ...run,
      argv: ["/bin/sh", "-c", 'echo $$ >> "$0"; exec "$@"', this.groups, ...run.argv],
    };
  }
  private alive() {
    const ids = fs.existsSync(this.groups)
      ? fs
          .readFileSync(this.groups, "utf8")
          .split("\n")
          .map(Number)
          .filter((n) => n > 1)
      : [];
    return ids.filter((id) => {
      try {
        return process.kill(-id, 0);
      } catch {
        return false;
      }
    });
  }
  // Forget finished ones, so that their numbers are never mistaken for someone else's.
  private prune() {
    fs.writeFileSync(
      this.groups,
      this.alive()
        .map((id) => id + "\n")
        .join(""),
    );
  }
  stop() {
    for (const id of this.alive())
      try {
        process.kill(-id, "SIGKILL");
      } catch {}
  }
}
