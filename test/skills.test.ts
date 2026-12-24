import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadSkillsFromDir, SKILL_FILE } from "../features/skills.ts";

let tmpDir = "";

async function setup(): Promise<string> {
  tmpDir = await mkdtemp(join(tmpdir(), "keel-skills-test-"));
  return tmpDir;
}

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

describe("loadSkillsFromDir", () => {
  test("returns empty string for non-existent directory", async () => {
    const result = await loadSkillsFromDir("/nonexistent/skills/dir");
    assert.equal(result, "");
  });

  test("returns empty string for empty directory", async () => {
    const dir = await setup();
    const result = await loadSkillsFromDir(dir);
    assert.equal(result, "");
  });

  test("reads single SKILL.md at root", async () => {
    const dir = tmpDir || (await setup());
    await writeFile(join(dir, SKILL_FILE), "Use the foo tool to solve foo problems.");
    const result = await loadSkillsFromDir(dir);
    assert.ok(result.includes("# Available skills"), "should include header");
    assert.ok(result.includes("foo tool"), "should include skill content");
  });

  test("reads multiple skills from subdirectories", async () => {
    const dir = tmpDir || (await setup());
    // Clear any previous files
    const freshDir = await mkdtemp(join(tmpdir(), "keel-skills-multi-"));
    try {
      await mkdir(join(freshDir, "compiler"));
      await writeFile(join(freshDir, "compiler", SKILL_FILE), "Use clang for compilation.");
      await mkdir(join(freshDir, "debugger"));
      await writeFile(join(freshDir, "debugger", SKILL_FILE), "Use gdb for debugging.");

      const result = await loadSkillsFromDir(freshDir);
      assert.ok(result.includes("# Available skills"), "should include header");
      assert.ok(result.includes("## compiler"), "should include compiler skill heading");
      assert.ok(result.includes("clang"), "should include compiler skill content");
      assert.ok(result.includes("## debugger"), "should include debugger skill heading");
      assert.ok(result.includes("gdb"), "should include debugger skill content");
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });

  test("subdirectories without SKILL.md are skipped", async () => {
    const freshDir = await mkdtemp(join(tmpdir(), "keel-skills-partial-"));
    try {
      await mkdir(join(freshDir, "good-skill"));
      await writeFile(join(freshDir, "good-skill", SKILL_FILE), "This skill works.");
      await mkdir(join(freshDir, "bad-skill")); // no SKILL.md

      const result = await loadSkillsFromDir(freshDir);
      assert.ok(result.includes("## good-skill"), "should include good skill");
      assert.ok(!result.includes("bad-skill"), "should skip subdir without SKILL.md");
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });

  test("skills are sorted alphabetically", async () => {
    const freshDir = await mkdtemp(join(tmpdir(), "keel-skills-sort-"));
    try {
      await mkdir(join(freshDir, "zebra"));
      await writeFile(join(freshDir, "zebra", SKILL_FILE), "Zebra skill.");
      await mkdir(join(freshDir, "alpha"));
      await writeFile(join(freshDir, "alpha", SKILL_FILE), "Alpha skill.");

      const result = await loadSkillsFromDir(freshDir);
      const alphaPos = result.indexOf("## alpha");
      const zebraPos = result.indexOf("## zebra");
      assert.ok(alphaPos < zebraPos, "alpha should appear before zebra");
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });

  test("result starts with newlines before the header", async () => {
    const freshDir = await mkdtemp(join(tmpdir(), "keel-skills-fmt-"));
    try {
      await writeFile(join(freshDir, SKILL_FILE), "Some skill.");
      const result = await loadSkillsFromDir(freshDir);
      assert.ok(result.startsWith("\n\n"), "should start with two newlines for clean appending");
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });
});

describe("parseFeatures with skills_support", () => {
  test("skills_support is on by default (follows the all-on convention)", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("");
    assert.equal(features.skills_support, true);
  });

  test("skills_support can be disabled with -skills_support", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("-skills_support");
    assert.equal(features.skills_support, false);
  });

  test("skills_support stays on when other features are toggled", async () => {
    const { parseFeatures } = await import("../features/index.ts");
    const features = parseFeatures("+native_tools,-streaming");
    assert.equal(features.skills_support, true);
  });
});
