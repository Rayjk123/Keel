import fs from "node:fs";
import path from "node:path";
import type { ToolCallPart } from "./messages.ts";

// Resolve symlinks following the nearest existing ancestor, so a symlink to prod/
// is resolved even when the target file doesn't exist yet.
export function safeRealpath(p: string): string {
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
