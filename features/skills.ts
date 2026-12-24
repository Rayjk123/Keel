import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Harbor places skill definitions as SKILL.md files inside each named skill subdirectory. */
export const SKILL_FILE = "SKILL.md";

/**
 * Read skills from a skills directory and return a string to append to the system prompt.
 *
 * The directory may contain:
 * - A single SKILL.md at the root (one skill).
 * - Subdirectories each containing a SKILL.md (multiple named skills).
 *
 * Returns an empty string when the directory is missing, empty, or unreadable.
 */
export async function loadSkillsFromDir(skillsDir: string): Promise<string> {
  let entries: Awaited<ReturnType<typeof readdir>>;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return "";
  }

  // Single skill at root
  if (entries.some((e) => e.isFile() && e.name === SKILL_FILE)) {
    try {
      const content = await readFile(join(skillsDir, SKILL_FILE), "utf-8");
      return formatSkillsBlock([{ name: null, content: content.trim() }]);
    } catch {
      return "";
    }
  }

  // Multiple named skills in subdirectories
  const subdirs = entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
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

  return skills.length > 0 ? formatSkillsBlock(skills) : "";
}

function formatSkillsBlock(
  skills: { name: string | null; content: string }[],
): string {
  const sections = skills.map(({ name, content }) =>
    name ? `## ${name}\n\n${content}` : content,
  );
  return `\n\n# Available skills\n\n${sections.join("\n\n")}`;
}
