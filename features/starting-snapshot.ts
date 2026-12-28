import { spawnSync } from "node:child_process";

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

function run(cmd: string): string {
  const r = spawnSync("bash", ["-c", cmd], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return (r.stdout ?? "") + (r.stderr ?? "");
}

export function captureStartingSnapshot(): string {
  const ls = run("ls -la 2>&1 | head -40").trimEnd();
  const found: string[] = [];
  for (const tool of TOOLS) {
    const r = spawnSync("which", [tool], { encoding: "utf8", timeout: 2000 });
    if (!r.status) found.push(r.stdout.trim());
  }
  const tools = found.length
    ? "Available tools:\n" + found.join("\n")
    : "No common tools found on PATH.";
  const full = `Working directory:\n${ls}\n\n${tools}`;
  if (Buffer.byteLength(full) <= MAX_BYTES) return full;
  // Trim ls output to fit
  const toolBytes = Buffer.byteLength("\n\n" + tools);
  const lsLines = ls.split("\n");
  let kept = "";
  for (const line of lsLines) {
    const next = kept + line + "\n";
    if (Buffer.byteLength("Working directory:\n" + next) + toolBytes > MAX_BYTES) {
      kept += "[truncated]\n";
      break;
    }
    kept = next;
  }
  return `Working directory:\n${kept.trimEnd()}\n\n${tools}`;
}
