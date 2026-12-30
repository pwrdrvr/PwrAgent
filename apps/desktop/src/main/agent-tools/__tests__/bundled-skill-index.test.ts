import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { buildPwrAgentMcpInstructions } from "../agent-tool-mcp-server";
import {
  BUNDLED_SKILL_SET_RETENTION_MS,
  bundledSkillPluginRoot,
  bundledSkillRoot,
  materializeBundledSkillSet,
} from "../bundled-skill-root";
import { buildPwrAgentCapabilityOrientation } from "../pwragent-capability-orientation";
import { PWRAGENT_TOOL_GUIDE } from "../pwragent-tool-guide";
import {
  buildPwrAgentSkillListing,
  loadsPwrAgentSkillsNatively,
  PWRAGENT_NATIVE_SKILLS,
  PWRAGENT_NATIVE_SKILLS_LINE,
  PWRAGENT_WORKFLOW_SKILLS,
} from "../pwragent-workflow-skills";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const ROUTES = ["codex", "codexDirect", "claude", "acp", "acpDirect"] as const;
const TOOLS = ["read_tool_guide", "handoff_task", "create_monitor_delegation", "file_outline",
  "watch_thread_pull_request", "manage_thread_dependencies", "schedule_follow_up"];

/** Every `skill://<name>/<path>` a text points at. */
function skillReferences(text: string): Array<{ name: string; file: string }> {
  return [...text.matchAll(/skill:\/\/([a-z0-9-]+)\/([^\s)`'",]+[^\s)`'",.])/gu)]
    .map(([, name, file]) => ({ name, file }));
}

describe("bundled skill index", () => {
  it("gives every bundled skill a description with when and not-when routing that every harness accepts", () => {
    for (const skill of PWRAGENT_WORKFLOW_SKILLS) {
      const { description } = skill.entry.frontmatter;
      expect(description, skill.name).toMatch(/(?:^|\. )Use when \S/u);
      expect(description, skill.name).toMatch(/\. Not when \S/u);
      // Codex and OpenCode refuse a skill whose description is longer.
      expect(description.length, skill.name).toBeLessThanOrEqual(1024);
      expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    }
  });

  it("names only bundled skills and files they ship, wherever PwrAgent points an agent at one", () => {
    const texts = [
      PWRAGENT_TOOL_GUIDE,
      ...PWRAGENT_WORKFLOW_SKILLS.map((skill) => skill.body),
      ...[false, true].map((oriented) => buildPwrAgentMcpInstructions(TOOLS, oriented)),
      ...ROUTES.map((route) => buildPwrAgentCapabilityOrientation((name) => TOOLS.includes(name), route) ?? ""),
      buildPwrAgentSkillListing("/srv/pwragent/skills/sets/0/skills"),
    ];
    const references = texts.flatMap(skillReferences);
    expect(references.length).toBeGreaterThan(0);
    for (const { name, file } of references) {
      const skill = PWRAGENT_WORKFLOW_SKILLS.find((candidate) => candidate.name === name);
      expect(skill, `skill://${name}`).toBeDefined();
      if (file.includes("<")) continue;
      expect(skill!.files.map((entry) => entry.path), `skill://${name}/${file}`).toContain(file);
    }
    const listing = buildPwrAgentSkillListing("/srv/pwragent/skills/bundled");
    const listed = [...listing.matchAll(/^- ([a-z0-9-]+): /gmu)].map(([, name]) => name);
    expect(listed).toEqual(PWRAGENT_NATIVE_SKILLS.map((skill) => skill.native.name));
  });

  it("delivers every bundled skill natively and lists each one's SKILL.md where a harness cannot", () => {
    expect(PWRAGENT_NATIVE_SKILLS.map((skill) => skill.name)).toEqual(PWRAGENT_WORKFLOW_SKILLS.map((skill) => skill.name));
    const root = path.join(path.sep, "srv", "pwragent", "skills", "bundled");
    const listing = buildPwrAgentSkillListing(root);
    for (const skill of PWRAGENT_NATIVE_SKILLS) {
      expect(listing).toContain(`- ${skill.native.name}: ${skill.entry.frontmatter.description} (${path.join(root, skill.native.name, "SKILL.md")}; skill://${skill.name}/SKILL.md)`);
    }
    // Sent once per agent session; keep it a compact index, not a guide.
    // Each entry stays short, and five skills came to about 2.5 KB.
    for (const line of listing.split("\n")) expect(line.length, line.slice(0, 40)).toBeLessThan(700);
    expect(listing.length).toBeLessThan(3_500);

    expect(["codex", "claude", "acp:opencode"].every(loadsPwrAgentSkillsNatively)).toBe(true);
    expect(["acp:gemini", "acp:antigravity", "acp:grok", "acp:kimi", "acp:qwen"].some(loadsPwrAgentSkillsNatively)).toBe(false);
  });

  // Harnesses key skills by name across every folder they scan. OpenCode
  // 1.19.6 keeps a config path's copy over the operator's ~/.agents/skills
  // or ~/.claude/skills one, so a bundled skill must not take a name the
  // operator might use for their own.
  it("loads every bundled skill under a pwragent- name, changing only the name line", () => {
    const names = PWRAGENT_NATIVE_SKILLS.map((skill) => skill.native.name);
    expect(new Set(names).size).toBe(names.length);
    for (const skill of PWRAGENT_NATIVE_SKILLS) {
      expect(skill.native.name).toMatch(/^pwragent-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      const [native, ...supporting] = skill.native.files;
      expect(native.path).toBe("SKILL.md");
      expect(native.text.startsWith(`---\nname: ${skill.native.name}\ndescription: ${skill.entry.frontmatter.description}\n---\n`)).toBe(true);
      expect(native.text.replace(`name: ${skill.native.name}\n`, `name: ${skill.name}\n`)).toBe(skill.files[0].text);
      expect(supporting).toEqual(skill.files.slice(1));
    }
  });

  it.each(ROUTES)("adds the skill index to the %s orientation only with the workflow tools", (route) => {
    const withGuide = buildPwrAgentCapabilityOrientation((name) => TOOLS.includes(name), route, PWRAGENT_NATIVE_SKILLS_LINE)!;
    const baseline = buildPwrAgentCapabilityOrientation((name) => TOOLS.includes(name), route)!;
    expect(withGuide).toBe(`${baseline} ${PWRAGENT_NATIVE_SKILLS_LINE}`);
    const withoutGuide = buildPwrAgentCapabilityOrientation((name) => name === "handoff_task", route, PWRAGENT_NATIVE_SKILLS_LINE);
    expect(withoutGuide).not.toContain(PWRAGENT_NATIVE_SKILLS_LINE);
  });

  it.each(ROUTES)("points to the design contract before edits on %s only where handoffs are available", (route) => {
    const required = ["read_tool_guide", "setup_discover", "handoff_task"];
    for (let mask = 0; mask < 8; mask++) {
      const available = required.filter((_, i) => (mask & (1 << i)) !== 0);
      const hint = buildPwrAgentCapabilityOrientation(name => available.includes(name), route, PWRAGENT_NATIVE_SKILLS_LINE);
      const planning = mask === 7;
      for (const phrase of ["Before PR Late UI or workflow edits", "pwragent-factory-project-setup", "skill://factory-project-setup/SKILL.md"]) {
        expect(hint?.includes(phrase) ?? false).toBe(planning);
      }
    }
  });

  it("writes this build's skill set as a Claude Code plugin and leaves the older layout alone", async () => {
    const pwragentRoot = mkdtempSync(path.join(tmpdir(), "bundled-skill-set-"));
    roots.push(pwragentRoot);
    // A release before skill sets wrote here, and may still be running.
    const legacy = path.join(pwragentRoot, "skills", "bundled", "outpost-security-research", "SKILL.md");
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "old");
    const { pluginRoot, skillRoot } = await materializeBundledSkillSet(pwragentRoot);
    expect(pluginRoot).toBe(bundledSkillPluginRoot(pwragentRoot));
    expect(skillRoot).toBe(bundledSkillRoot(pwragentRoot));
    expect(skillRoot).toBe(path.join(pluginRoot, "skills"));
    expect(readFileSync(legacy, "utf8")).toBe("old");
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: "pwragent", skills: "./skills" });
    for (const skill of PWRAGENT_NATIVE_SKILLS) {
      expect(readFileSync(path.join(skillRoot, skill.native.name, "SKILL.md"), "utf8")).toBe(skill.native.files[0].text);
    }
  });

  // Profiles share the PwrAgent root, so builds with different skill sets can
  // run at once. A build must never remove the files of a set another build
  // used within the retention window, and an idle set goes away.
  it("keeps every skill set a build used within the retention window", async () => {
    const builds = [PWRAGENT_NATIVE_SKILLS, PWRAGENT_NATIVE_SKILLS.slice(0, 2), PWRAGENT_NATIVE_SKILLS.slice(1)];
    const day = 24 * 60 * 60 * 1000;
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ build: fc.integer({ min: 0, max: builds.length - 1 }), gap: fc.integer({ min: 0, max: 10 * day }) }), { minLength: 1, maxLength: 6 }),
      async (steps) => {
        const pwragentRoot = mkdtempSync(path.join(tmpdir(), "bundled-skill-sets-"));
        roots.push(pwragentRoot);
        const lastUse = new Map<number, number>();
        let now = Date.now();
        for (const { build, gap } of steps) {
          now += gap;
          await materializeBundledSkillSet(pwragentRoot, builds[build], now);
          lastUse.set(build, now);
          for (const [other, usedAt] of lastUse) {
            // The filesystem may round a set's mtime; skip the boundary itself.
            if (Math.abs(now - usedAt - BUNDLED_SKILL_SET_RETENTION_MS) < 1_000) continue;
            const root = bundledSkillRoot(pwragentRoot, builds[other]);
            const present = builds[other].every((skill) => existsSync(path.join(root, skill.native.name, "SKILL.md")));
            if (now - usedAt <= BUNDLED_SKILL_SET_RETENTION_MS) expect(present).toBe(true);
            else expect(existsSync(bundledSkillPluginRoot(pwragentRoot, builds[other]))).toBe(false);
          }
        }
      },
    ), { numRuns: 25 });
  });
});
