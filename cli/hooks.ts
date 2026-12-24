// Configurable before/after tool hooks: user-defined commands that run around native tool calls.
// Before-tool hooks block the call when they exit non-zero or crash/time out.
// After-tool hooks report a problem to the model when they exit non-zero.
// Hooks run outside the sandbox (like commit hooks) because they are user-configured scripts
// that may need full filesystem and network access, e.g. a formatter or a linter.
// The model cannot approve its own hook changes: approval requires a user-run "keel setup --hooks".
// Note: scripts referenced inside a hooks file (e.g. ["node", "scripts/check.js"]) are not part of
// the approval hash. The model can edit those scripts. Document this and treat it as a known gap.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolCallPart } from "../messages.ts";
import { parseHookDefs, type HookDef, type ToolHookRunner } from "../config.ts";
import { readJson } from "../config.ts";
import { command } from "../subprocess.ts";
import { writePrivate, type Store } from "./store.ts";

export type { HookDef };

export function hookConfigHash(hooks: HookDef[]): string {
  return createHash("sha256").update(JSON.stringify(hooks)).digest("hex");
}

export function approvedHooks(store: Store, hooks: HookDef[]): boolean {
  try {
    return fs.readFileSync(store.file("approved-hooks"), "utf8") === hookConfigHash(hooks);
  } catch {
    return false;
  }
}

export function approveHooks(store: Store, hooks: HookDef[]) {
  writePrivate(store.file("approved-hooks"), hookConfigHash(hooks));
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
async function runHook(def: HookDef, stdin: string, signal?: AbortSignal): Promise<HookResult> {
  const timeoutMs = (def.timeout ?? 10) * 1000;
  const result = await command(def.command, timeoutMs, signal, stdin);
  if (result.error) {
    const msg =
      result.error.code === "ETIMEDOUT"
        ? `hook timed out after ${def.timeout ?? 10}s`
        : `hook failed to start: ${result.error.message}`;
    return { blocked: true, message: msg };
  }
  if (result.signal) return { blocked: true, message: `hook killed by signal ${result.signal}` };
  const output = [result.stdout, result.stderr].filter(Boolean).join("").trim();
  if (result.status !== 0)
    return { blocked: true, message: output || `hook exited ${result.status}` };
  return { blocked: false, message: output };
}

export class HookRunner implements ToolHookRunner {
  private hooks: HookDef[];
  constructor(hooks: HookDef[]) {
    this.hooks = hooks;
  }

  async before(call: ToolCallPart, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    for (const def of this.hooks) {
      if (def.event !== "before_tool" || !matchesDef(def, call)) continue;
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {} });
      try {
        const { blocked, message } = await runHook(def, stdin, signal);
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
    for (const def of this.hooks) {
      if (def.event !== "after_tool" || !matchesDef(def, call)) continue;
      const stdin = JSON.stringify({ name: call.name, args: call.args ?? {}, output, isError });
      try {
        const { blocked: problem, message } = await runHook(def, stdin, signal);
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
