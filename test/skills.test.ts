import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadSkillsFromDir, SKILL_FILE } from "../features/skills.ts";

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "keel-skills-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("loadSkillsFromDir", () => {
  test("returns empty string for non-existent directory", async () => {
    const result = await loadSkillsFromDir("/nonexistent/skills/dir");
    assert.equal(result, "");
  });

  test("returns empty string for empty directory", async () => {
    await withTmpDir(async (dir) => {
      const result = await loadSkillsFromDir(dir);
      assert.equal(result, "");
    });
  });

  test("reads multiple skills from subdirectories", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "compiler"));
      await writeFile(join(dir, "compiler", SKILL_FILE), "Use clang for compilation.");
      await mkdir(join(dir, "debugger"));
      await writeFile(join(dir, "debugger", SKILL_FILE), "Use gdb for debugging.");

      const result = await loadSkillsFromDir(dir);
      assert.ok(result.includes("# Available skills"), "should include header");
      assert.ok(result.includes("## compiler"), "should include compiler skill heading");
      assert.ok(result.includes("clang"), "should include compiler skill content");
      assert.ok(result.includes("## debugger"), "should include debugger skill heading");
      assert.ok(result.includes("gdb"), "should include debugger skill content");
    });
  });

  test("subdirectories without SKILL.md are skipped", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "good-skill"));
      await writeFile(join(dir, "good-skill", SKILL_FILE), "This skill works.");
      await mkdir(join(dir, "bad-skill")); // no SKILL.md

      const result = await loadSkillsFromDir(dir);
      assert.ok(result.includes("## good-skill"), "should include good skill");
      assert.ok(!result.includes("bad-skill"), "should skip subdir without SKILL.md");
    });
  });

  test("returns empty string when no subdirectory has a SKILL.md", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "empty-subdir"));
      const result = await loadSkillsFromDir(dir);
      assert.equal(result, "");
    });
  });

  test("skills are sorted alphabetically", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "zebra"));
      await writeFile(join(dir, "zebra", SKILL_FILE), "Zebra skill.");
      await mkdir(join(dir, "alpha"));
      await writeFile(join(dir, "alpha", SKILL_FILE), "Alpha skill.");

      const result = await loadSkillsFromDir(dir);
      const alphaPos = result.indexOf("## alpha");
      const zebraPos = result.indexOf("## zebra");
      assert.ok(alphaPos < zebraPos, "alpha should appear before zebra");
    });
  });

  test("skips SKILL.md files over 128 KB", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "big-skill"));
      await writeFile(join(dir, "big-skill", SKILL_FILE), Buffer.alloc(128 * 1024 + 1, "x"));
      await mkdir(join(dir, "small-skill"));
      await writeFile(join(dir, "small-skill", SKILL_FILE), "Small skill content.");

      const result = await loadSkillsFromDir(dir);
      assert.ok(!result.includes("big-skill"), "should skip oversized SKILL.md");
      assert.ok(result.includes("## small-skill"), "should include small skill");
    });
  });

  test("result starts with two newlines for clean appending to task", async () => {
    await withTmpDir(async (dir) => {
      await mkdir(join(dir, "my-skill"));
      await writeFile(join(dir, "my-skill", SKILL_FILE), "Some skill.");
      const result = await loadSkillsFromDir(dir);
      assert.ok(result.startsWith("\n\n"), "should start with two newlines");
    });
  });
});

describe("parseFeatures with skills_support", () => {
  test("skills_support is off by default", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("");
    assert.equal(features.skills_support, false);
  });

  test("skills_support can be enabled with +skills_support", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("+skills_support");
    assert.equal(features.skills_support, true);
  });

  test("skills_support stays off when other features are toggled", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("+native_tools,-streaming");
    assert.equal(features.skills_support, false);
  });
});
