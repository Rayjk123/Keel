// Configurable before/after tool hooks: user-defined commands that run around native tool calls.
// Before-tool hooks block the call when they exit non-zero or crash/time out.
// After-tool hooks report a problem to the model when they exit non-zero.
// PROJECT hooks run inside the macOS sandbox and their command's file contents are included in the
// approval hash. GLOBAL hooks (settings.json) run outside the sandbox unless any command arg names
// a file inside the project, in which case the same sandbox rules apply.
// The model cannot approve its own hook changes: approval requires a user-run "keel setup --hooks".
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

export function approveHooks(store: Store, hooks: HookDef[], root?: string) {
  writePrivate(store.file("approved-hooks"), hookConfigHash(hooks, root));
}

// Load and validate a hooks file from a project path, throwing on parse errors.
export function loadProjectHookDefs(hookFile: string): HookDef[] {
  return parseHookDefs(readJson(hookFile));
}

// Glob match: * matches non-/ chars, ** matches anything including /.
function matchesGlob(pattern: string, filePath: string): boolean {
  const re = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\x00/g, ".*");
  return new RegExp(`^${re}$`).test(filePath);
}

function fileArg(call: ToolCallPart): string | undefined {
  const a = (call.args ?? {}) as Record<string, unknown>;
  if (typeof a.path === "string") return a.path;
  if (call.name === "patch" && typeof a.patch === "string") {
    const m = /^\*\*\*\s*(?:Update|Add|Delete|Move)\s+File:\s*(.+)$/m.exec(a.patch);
    return m?.[1];
  }
  return undefined;
}

function matchesDef(def: HookDef, call: ToolCallPart): boolean {
  if (def.tools && !def.tools.includes(call.name) && !def.tools.includes("*")) return false;
  if (def.files) {
    const file = fileArg(call);
    if (!file || !matchesGlob(def.files, file)) return false;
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

  // Returns the argv to use when running a hook, wrapping in sandbox-exec for project-level hooks.
  private launchArgs(def: HookDef, isProject: boolean): string[] {
    const root = this.root;
    const needsSandboxing =
      isProject || (root !== undefined && projectFilesInCommand(def.command, root).length > 0);
    if (this.useSandbox && needsSandboxing && root) {
      return [
        "/usr/bin/sandbox-exec",
        "-p",
        sandboxProfile(root, this.scratch),
        ...def.command,
      ];
    }
    return def.command;
  }

  async before(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    // Check project-hook approval before running any project hook that matches.
    if (this.projectHooks.some((def) => def.event === "before_tool" && matchesDef(def, call))) {
      const err = this.checkApproval();
      if (err) return err;
    }
    for (const [def, isProject] of [
      ...this.projectHooks.map((d) => [d, true] as const),
      ...this.globalHooks.map((d) => [d, false] as const),
    ]) {
      if (def.event !== "before_tool" || !matchesDef(def, call)) continue;
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {} });
      const argv = this.launchArgs(def, isProject);
      try {
        const { blocked, message } = await runHook(
          argv,
          (def.timeout ?? 10) * 1000,
          stdin,
          signal,
        );
        if (blocked) return message || "blocked by hook";
      } catch {
        // signal was aborted (Stop) — the hook's process group was killed; treat as not blocked
        return undefined;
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
    if (this.projectHooks.some((def) => def.event === "after_tool" && matchesDef(def, call))) {
      const err = this.checkApproval();
      if (err) return err;
    }
    for (const [def, isProject] of [
      ...this.projectHooks.map((d) => [d, true] as const),
      ...this.globalHooks.map((d) => [d, false] as const),
    ]) {
      if (def.event !== "after_tool" || !matchesDef(def, call)) continue;
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {}, output, isError });
      const argv = this.launchArgs(def, isProject);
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

// A file-pattern summary for setup output.
export function hookSummary(hooks: HookDef[]): string {
  if (!hooks.length) return "none";
  return hooks
    .map((h) => {
      const tools = h.tools?.join(", ") ?? "all tools";
      const filter = h.files ? ` on ${h.files}` : "";
      return `${h.event} ${tools}${filter}: ${path.basename(h.command[0])}`;
    })
    .join(", ");
}
