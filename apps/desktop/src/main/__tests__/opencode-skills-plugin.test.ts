import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  OPENCODE_SKILLS_PLUGIN_FILENAME,
  stageOpenCodeRuntimeConfig,
} from "../acp/opencode-provider-config";

type SkillsConfig = { skills?: { paths?: string[]; urls?: string[] } };

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

describe("OpenCode skills plugin", () => {
  // OpenCode replaces an array from a later config layer, so a `skills.paths`
  // in the staged config would hide the operator's own skill folders. The
  // staged plugin's config hook must append PwrAgent's folders and keep every
  // folder already configured, once each.
  it("appends PwrAgent's skill folders and keeps every folder already configured", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-opencode-skills-test-"));
    tempDirs.push(tempRoot);
    const skillRoot = path.join(tempRoot, "pwragent", "skills", "bundled");
    const staged = await stageOpenCodeRuntimeConfig(undefined, { tempRoot, skillRoots: [skillRoot] });
    expect(staged).toBeDefined();
    const config = JSON.parse(await readFile(staged!.configPath, "utf8")) as SkillsConfig & { plugin?: string[] };
    const pluginPath = path.join(staged!.directory, OPENCODE_SKILLS_PLUGIN_FILENAME);
    expect(config.plugin).toEqual([pathToFileURL(pluginPath).href]);
    expect(config.skills).toBeUndefined();
    expect(staged!.env).toEqual({ OPENCODE_CONFIG: staged!.configPath });

    const { PwrAgentSkills } = await import(/* @vite-ignore */ pathToFileURL(pluginPath).href) as {
      PwrAgentSkills: () => Promise<{ config: (config: SkillsConfig) => Promise<void> }>;
    };
    const hooks = await PwrAgentSkills();
    await fc.assert(fc.asyncProperty(
      fc.option(fc.record({
        paths: fc.option(fc.array(fc.oneof(fc.constant(skillRoot), fc.string({ minLength: 1 })), { maxLength: 6 }), { nil: undefined }),
        urls: fc.option(fc.array(fc.webUrl(), { maxLength: 2 }), { nil: undefined }),
      }, { requiredKeys: [] }), { nil: undefined }),
      async (skills) => {
        const configured = skills?.paths ?? [];
        const document: SkillsConfig = { skills: skills && structuredClone(skills) };
        await hooks.config(document);
        expect(document.skills?.paths).toEqual(configured.includes(skillRoot) ? configured : [...configured, skillRoot]);
        expect(document.skills?.urls).toEqual(skills?.urls);
      },
    ), { numRuns: 100 });
  });

  it("stages nothing when there is nothing to add", async () => {
    await expect(stageOpenCodeRuntimeConfig(undefined, { skillRoots: [] })).resolves.toBeUndefined();
  });
});
