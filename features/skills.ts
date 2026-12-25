import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_SKILL_BYTES = 128 * 1024; // 128 KB per skill file

/** Harbor places skill definitions as SKILL.md files inside each named skill subdirectory. */
export const SKILL_FILE = "SKILL.md";

/**
 * Read skills from a skills directory and return a string to append to the task message.
 *
 * Follows Harbor's convention: each skill is a subdirectory containing a SKILL.md file.
 * Subdirectories are sorted alphabetically. Subdirectories without a SKILL.md are skipped.
 *
 * SKILLS_DIR is a container-absolute path that the agent process can read directly — it is
 * the same container where the task runs. Other files a skill ships alongside its SKILL.md
 * (scripts, reference data) are also accessible via the agent's bash/read tools at that path.
 *
 * Errors are logged to stderr so that a broken skills directory is visible in the trace and
 * does not look identical to a task that provides no skills.
 */
export async function loadSkillsFromDir(skillsDir: string): Promise<string> {
  let entries: Dirent<string>[];
  try {
    entries = await readdir(skillsDir, { withFileTypes: true, encoding: "utf8" });
  } catch (err) {
    process.stderr.write(`skills: cannot read skills directory ${skillsDir}: ${err}\n`);
    return "";
  }

  const subdirs = entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const skills: { name: string; content: string }[] = [];
  for (const subdir of subdirs) {
    const skillFile = join(skillsDir, subdir.name, SKILL_FILE);
    try {
      const buf = await readFile(skillFile);
      if (buf.byteLength > MAX_SKILL_BYTES) {
        process.stderr.write(
          `skills: skipping ${skillFile}: ${buf.byteLength} bytes exceeds ${MAX_SKILL_BYTES} byte limit\n`,
        );
        continue;
      }
      const content = buf.toString("utf-8");
      skills.push({ name: subdir.name, content: content.trim() });
    } catch (err) {
      process.stderr.write(`skills: cannot read ${skillFile}: ${err}\n`);
    }
  }

  if (skills.length === 0) {
    process.stderr.write(`skills: no skills loaded from ${skillsDir}\n`);
    return "";
  }

  process.stderr.write(
    `skills: loaded ${skills.map((s) => s.name).join(", ")} from ${skillsDir}\n`,
  );
  const sections = skills.map(({ name, content }) => `## ${name}\n\n${content}`);
  return `\n\n# Available skills\n\n${sections.join("\n\n")}`;
}
