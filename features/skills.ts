import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Harbor places skill definitions as SKILL.md files inside each named skill subdirectory. */
export const SKILL_FILE = "SKILL.md";

/**
 * Read skills from a skills directory and return a string to append to the task message.
 *
 * Follows Harbor's convention: each skill is a subdirectory containing a SKILL.md file.
 * Subdirectories are sorted alphabetically. Subdirectories without a SKILL.md are skipped.
 * Returns an empty string when the directory is missing, empty, or no skills can be read.
 */
export async function loadSkillsFromDir(skillsDir: string): Promise<string> {
  let entries: Awaited<ReturnType<typeof readdir>>;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return "";
  }

  const subdirs = entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const skills: { name: string; content: string }[] = [];
  for (const subdir of subdirs) {
    const skillFile = join(skillsDir, subdir.name, SKILL_FILE);
    try {
      const content = await readFile(skillFile, "utf-8");
      skills.push({ name: subdir.name, content: content.trim() });
    } catch {
      // Skip skills whose SKILL.md cannot be read
    }
  }

  if (skills.length === 0) return "";

  const sections = skills.map(({ name, content }) => `## ${name}\n\n${content}`);
  return `\n\n# Available skills\n\n${sections.join("\n\n")}`;
}
