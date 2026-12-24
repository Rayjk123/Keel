// Configurable before/after tool hooks: user-defined commands that run around native tool calls.
// Before-tool hooks block the call when they exit non-zero or crash/time out.
// After-tool hooks report a problem to the model when they exit non-zero.
// ALL hooks run inside the macOS sandbox by default (opt out with unsandboxed: true in the def).
// GLOBAL hooks (settings.json) don't require an approval step — they live in the user store.
// PROJECT hooks (a path in profile.json → hookDefs) need approval because the model can edit them.
// The model cannot approve its own hook changes: approval requires a user-run "keel setup --hooks".
// Note: a "files" hook on write/edit/patch tools does NOT stop "bash" from writing the same path.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolCallPart } from "../messages.ts";
import { parseHookDefs, type HookDef, type ToolHookRunner } from "../config.ts";
import { readJson } from "../config.ts";
import { command } from "../subprocess.ts";
import { canSandbox, sandboxProfile } from "./sandbox.ts";
import { writePrivate, type Store } from "./store.ts";

export type { HookDef };

// Keel's own native tool names. Used to warn when a hook's tools list contains unknown names.
export const KEEL_NATIVE_TOOLS = new Set(["bash", "read", "write", "edit", "patch", "*"]);

// Resolve all file args in a command that fall inside the project root.
// Used both for hashing (include file contents) and sandbox decisions.
export function projectFilesInCommand(argv: string[], root: string): string[] {
  const files: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) continue;
    const resolved = path.isAbsolute(arg) ? arg : path.resolve(root, arg);
    if (resolved.startsWith(root + path.sep) || resolved === root) {
      try {
        if (fs.statSync(resolved).isFile()) files.push(resolved);
      } catch {}
    }
  }
  return files;
}

// SHA-256 hash of hook definitions + contents of any project files they reference.
// When root is given, the hash covers file contents so edits to referenced scripts are detected.
export function hookConfigHash(hooks: HookDef[], root?: string): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(hooks));
  if (root) {
    for (const def of hooks) {
      for (const file of projectFilesInCommand(def.command, root)) {
        try {
          h.update(fs.readFileSync(file));
        } catch {}
      }
    }
  }
  return h.digest("hex");
}

export function approvedHooks(store: Store, hooks: HookDef[], root?: string): boolean {
  try {
    return fs.readFileSync(store.file("approved-hooks"), "utf8") === hookConfigHash(hooks, root);
  } catch {
    return false;
  }
}

export function approveHooks(
  store: Store,
  hooks: HookDef[],
  root?: string,
  opts?: { allowUnsandboxed?: boolean },
) {
  const unsandboxed = hooks.filter((h) => h.unsandboxed);
  if (unsandboxed.length && !opts?.allowUnsandboxed) {
    throw new Error(
      `${unsandboxed.length} hook(s) have "unsandboxed: true". Their transitive imports are not ` +
        `covered by the approval hash.\n` +
        `To approve these hooks, re-run: keel setup --hooks <file> --allow-unsandboxed`,
    );
  }
  writePrivate(store.file("approved-hooks"), hookConfigHash(hooks, root));
}

// Expand {file} placeholders in an argv array using the primary file from the tool call.
// If no file arg is present and the command contains {file}, returns undefined (skip the hook).
// The file is always resolved to an absolute path so it can't be misread as a flag.
export function expandPlaceholders(argv: string[], call: ToolCallPart): string[] | undefined {
  if (!argv.some((a) => a === "{file}")) return argv;
  const a = (call.args ?? {}) as Record<string, unknown>;
  let file: string | undefined;
  if (typeof a.path === "string") file = a.path;
  if (!file) return undefined; // no file to expand; skip the hook
  // Resolve to absolute path so the hook can't interpret it as a flag (absolute paths never start with -)
  const resolved = path.isAbsolute(file) ? file : path.resolve(file);
  return argv.map((arg) => (arg === "{file}" ? resolved : arg));
}

// Load and validate a hooks file from a project path, throwing on parse errors.
export function loadProjectHookDefs(hookFile: string): HookDef[] {
  return parseHookDefs(readJson(hookFile));
}

// Glob match: * matches non-/ chars, ** matches anything including /.
// Case-insensitive on macOS (case-insensitive FS), case-sensitive on Linux.
function matchesGlob(pattern: string, filePath: string): boolean {
  const re = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\x00/g, ".*");
  const flags = process.platform === "darwin" ? "i" : "";
  return new RegExp(`^${re}$`, flags).test(filePath);
}

// Resolve symlinks following the nearest existing ancestor, so a symlink to prod/
// is resolved even when the target file doesn't exist yet.
function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p; // reached fs root
    return path.join(safeRealpath(parent), path.basename(p));
  }
}

// Return all file paths from a tool call, optionally resolved to root-relative paths.
// Handles write/read/edit (args.path) and patch (all Update/Add/Delete/Move-to paths).
// When root is given, paths are resolved (following symlinks via nearest existing ancestor)
// and filtered to only those that fall inside the project root.
export function fileArgs(call: ToolCallPart, root?: string): string[] {
  const a = (call.args ?? {}) as Record<string, unknown>;
  const raw: string[] = [];
  if (typeof a.path === "string") {
    raw.push(a.path);
  } else if (call.name === "patch" && typeof a.patch === "string") {
    const re = /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s*Move\s+to:\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(a.patch)) !== null) raw.push((m[1] ?? m[2]).trim());
  }
  if (!root) return raw;
  return raw.flatMap((p) => {
    const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p);
    const resolved = safeRealpath(abs);
    const rel = path.relative(root, resolved);
    return rel.startsWith("..") || rel === "" ? [] : [rel];
  });
}

function matchesDef(def: HookDef, call: ToolCallPart, root?: string): boolean {
  if (def.tools && !def.tools.includes(call.name) && !def.tools.includes("*")) return false;
  if (def.files) {
    const r = root ?? process.cwd();
    const insideFiles = fileArgs(call, r);
    if (!insideFiles.length) {
      // No paths inside root. If there are file args at all (outside root), run the hook
      // rather than silently skipping it — a blocking hook must never be bypassed this way.
      if (!fileArgs(call).length) return false;
      return true;
    }
    if (!insideFiles.some((f) => matchesGlob(def.files!, f))) return false;
  }
  return true;
}

type HookResult = { blocked: boolean; message: string };

// Uses the same async command() as bash/check tool calls: separate process group,
// SIGKILL on timeout or Stop, non-blocking so other sessions keep running.
async function runHook(
  argv: string[],
  timeoutMs: number,
  stdin: string,
  signal?: AbortSignal,
  scratch?: string,
): Promise<HookResult> {
  const result = await command(argv, timeoutMs, signal, stdin, scratch ? { cwd: scratch } : {});
  if (result.error) {
    const msg =
      result.error.code === "ETIMEDOUT"
        ? `hook timed out after ${Math.round(timeoutMs / 1000)}s`
        : `hook failed to start: ${result.error.message}`;
    return { blocked: true, message: msg };
  }
  if (result.signal) return { blocked: true, message: `hook killed by signal ${result.signal}` };
  const output = [result.stdout, result.stderr].filter(Boolean).join("").trim();
  if (result.status !== 0)
    return { blocked: true, message: output || `hook exited ${result.status}` };
  return { blocked: false, message: output };
}

export interface HookRunnerOptions {
  root?: string; // project root; enables per-run file-content checks and sandboxing
  approvalPath?: string; // path to approved-hooks file; enables per-run approval checks
  scratch?: string; // temp dir for sandbox env vars (defaults to os.tmpdir())
  sandboxed?: boolean; // whether to run project hooks inside sandbox-exec (default: canSandbox())
}

export class HookRunner implements ToolHookRunner {
  private globalHooks: HookDef[];
  private projectHooks: HookDef[];
  private root: string | undefined;
  private approvalPath: string | undefined;
  private scratch: string;
  private useSandbox: boolean;

  constructor(globalHooks: HookDef[], projectHooks: HookDef[], options: HookRunnerOptions = {}) {
    this.globalHooks = globalHooks;
    this.projectHooks = projectHooks;
    this.root = options.root;
    this.approvalPath = options.approvalPath;
    this.scratch = options.scratch ?? os.tmpdir();
    this.useSandbox = options.sandboxed ?? canSandbox();
  }

  // Check whether the project hooks' file contents still match the stored approval.
  // Returns an error string if approval has lapsed, undefined if still valid.
  private checkApproval(): string | undefined {
    if (!this.root || !this.approvalPath || !this.projectHooks.length) return undefined;
    let stored: string;
    try {
      stored = fs.readFileSync(this.approvalPath, "utf8");
    } catch {
      return "project hooks are not approved. Run: keel setup --hooks <file>";
    }
    if (stored !== hookConfigHash(this.projectHooks, this.root)) {
      return "a file referenced by your hooks changed since you approved it. Run: keel setup --hooks <file>";
    }
    return undefined;
  }

  // Returns the argv to use when running a hook, wrapping in sandbox-exec unless the def opts out.
  // All hooks run in the sandbox by default so a hook loading project code (e.g. prettier.config.js)
  // cannot write outside the project root even if the model edits that config file.
  private launchArgs(def: HookDef, _isProject: boolean): string[] {
    const root = this.root;
    if (this.useSandbox && root && !def.unsandboxed) {
      return ["/usr/bin/sandbox-exec", "-p", sandboxProfile(root, this.scratch), ...def.command];
    }
    return def.command;
  }

  async before(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return "call blocked: session was stopped";
    // Check project-hook approval before running any project hook that matches.
    if (
      this.projectHooks.some(
        (def) => def.event === "before_tool" && matchesDef(def, call, this.root),
      )
    ) {
      const err = this.checkApproval();
      if (err) return err;
    }
    for (const [def, isProject] of [
      ...this.projectHooks.map((d) => [d, true] as const),
      ...this.globalHooks.map((d) => [d, false] as const),
    ]) {
      if (def.event !== "before_tool" || !matchesDef(def, call, this.root)) continue;
      const expanded = expandPlaceholders(def.command, call);
      if (!expanded) continue; // {file} in command but no file arg — skip this hook
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {} });
      const argv = this.launchArgs({ ...def, command: expanded }, isProject);
      try {
        const { blocked, message } = await runHook(argv, (def.timeout ?? 10) * 1000, stdin, signal);
        if (blocked) return message || "blocked by hook";
      } catch {
        // signal was aborted (Stop) — the hook's process group was killed; block the call
        return "call blocked: session was stopped";
      }
    }
    return undefined;
  }

  async after(
    call: ToolCallPart,
    output: string,
    isError: boolean,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    // Check project-hook approval before running any project hook that matches.
    if (
      this.projectHooks.some(
        (def) => def.event === "after_tool" && matchesDef(def, call, this.root),
      )
    ) {
      const err = this.checkApproval();
      if (err) return err;
    }
    for (const [def, isProject] of [
      ...this.projectHooks.map((d) => [d, true] as const),
      ...this.globalHooks.map((d) => [d, false] as const),
    ]) {
      if (def.event !== "after_tool" || !matchesDef(def, call, this.root)) continue;
      const expanded = expandPlaceholders(def.command, call);
      if (!expanded) continue; // {file} in command but no file arg — skip this hook
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {}, output, isError });
      const argv = this.launchArgs({ ...def, command: expanded }, isProject);
      try {
        const { blocked: problem, message } = await runHook(
          argv,
          (def.timeout ?? 10) * 1000,
          stdin,
          signal,
        );
        if (problem) return message;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

// Shared factory used by both cli/keel.ts (terminal) and cli/server.ts (web UI).
// Avoids duplicating the construction logic so the two can't drift apart.
// Returns undefined when there are no hooks to run.
export function makeHookRunner(
  globalHooks: HookDef[],
  projectHooks: HookDef[],
  opts: { root: string; approvalPath: string | undefined; scratch: string; sandboxed: boolean },
): HookRunner | undefined {
  if (!globalHooks.length && !projectHooks.length) return undefined;
  return new HookRunner(globalHooks, projectHooks, {
    root: opts.root,
    approvalPath: opts.approvalPath,
    scratch: opts.scratch,
    sandboxed: opts.sandboxed,
  });
}

// A human-readable summary of hook definitions for setup output.
// Shows the full command (not just the binary name) and flags unsandboxed hooks.
export function hookSummary(hooks: HookDef[]): string {
  if (!hooks.length) return "none";
  return hooks
    .map((h) => {
      const tools = h.tools?.join(", ") ?? "all tools";
      const filter = h.files ? ` on ${h.files}` : "";
      const unsandboxed = h.unsandboxed ? " [UNSANDBOXED — transitive imports not hashed]" : "";
      const cmd = h.command.join(" ");
      return `${h.event} ${tools}${filter}${unsandboxed}: ${cmd}`;
    })
    .join("\n  ");
}
