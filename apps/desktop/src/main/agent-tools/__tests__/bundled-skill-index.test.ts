import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPwrAgentMcpInstructions } from "../agent-tool-mcp-server";
import { materializeBundledSkillPlugin } from "../bundled-skill-root";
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
      expect(listing).toContain(`- ${skill.native.name}: ${skill.entry.frontmatter.description} (${path.join(root, skill.native.name, "SKILL.md")})`);
    }
    // Sent once per agent session; keep it a compact index, not a guide.
    expect(listing.length).toBeLessThan(2_500);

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

  it("writes a Claude Code plugin whose manifest points at the shared skill folder", async () => {
    const pluginRoot = path.join(mkdtempSync(path.join(tmpdir(), "bundled-skill-plugin-")), "skills");
    roots.push(path.dirname(pluginRoot));
    // An earlier release wrote skills under their plain names.
    mkdirSync(path.join(pluginRoot, "bundled", "outpost-security-research"), { recursive: true });
    writeFileSync(path.join(pluginRoot, "bundled", "outpost-security-research", "SKILL.md"), "old");
    await expect(materializeBundledSkillPlugin(pluginRoot)).resolves.toBe(pluginRoot);
    expect(existsSync(path.join(pluginRoot, "bundled", "outpost-security-research"))).toBe(false);
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: "pwragent", skills: "./bundled" });
    for (const skill of PWRAGENT_NATIVE_SKILLS) {
      expect(readFileSync(path.join(pluginRoot, "bundled", skill.native.name, "SKILL.md"), "utf8")).toBe(skill.native.files[0].text);
    }
  });
});
