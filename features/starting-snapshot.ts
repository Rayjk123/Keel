import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const TOOLS = [
  "python3",
  "python",
  "node",
  "npm",
  "npx",
  "git",
  "make",
  "gcc",
  "g++",
  "clang",
  "java",
  "javac",
  "go",
  "cargo",
  "rustc",
  "ruby",
  "php",
  "curl",
  "wget",
  "jq",
];
const MAX_BYTES = 1200;
const MAX_LS_LINES = 40;

function lsDir(): { lines: string[]; total: number } {
  try {
    const entries = readdirSync(".", { withFileTypes: true });
    const total = entries.length;
    // Sort: directories first, then files, alphabetically within each group
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1,
        bd = b.isDirectory() ? 0 : 1;
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
    });
    const lines = entries.slice(0, MAX_LS_LINES).map((e) => {
      const type = e.isDirectory() ? "d" : e.isSymbolicLink() ? "l" : "-";
      let size = "";
      try {
        size = e.isFile() ? String(statSync(join(".", e.name)).size).padStart(8) : "       -";
      } catch {
        size = "       ?";
      }
      return `${type} ${size}  ${e.name}`;
    });
    return { lines, total };
  } catch {
    return { lines: [], total: 0 };
  }
}

function findOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    try {
      const full = join(dir, name);
      statSync(full);
      return full;
    } catch {
      // not found in this dir
    }
  }
  return undefined;
}

export function captureStartingSnapshot(): string {
  try {
    const { lines, total } = lsDir();
    const omitted = total - lines.length;
    const omitSuffix = omitted > 0 ? `\n... (${omitted} more entries omitted)` : "";
    const ls = lines.join("\n") + omitSuffix;

    const found: string[] = [];
    for (const tool of TOOLS) {
      const p = findOnPath(tool);
      if (p) found.push(p);
    }
    const tools = found.length
      ? "Available tools:\n" + found.join("\n")
      : "No common tools found on PATH.";
    const full = `Working directory:\n${ls}\n\n${tools}`;
    if (Buffer.byteLength(full) <= MAX_BYTES) return full;
    // Trim ls lines to fit
    const toolBytes = Buffer.byteLength("\n\n" + tools);
    let kept = "";
    let keptCount = 0;
    for (const line of lines) {
      const next = kept + line + "\n";
      if (Buffer.byteLength("Working directory:\n" + next) + toolBytes > MAX_BYTES) {
        const remaining = lines.length - keptCount;
        kept += `... (${remaining + omitted} entries omitted due to size limit)\n`;
        break;
      }
      kept = next;
      keptCount++;
    }
    return `Working directory:\n${kept.trimEnd()}\n\n${tools}`;
  } catch {
    return "Working directory: (snapshot unavailable)";
  }
}
