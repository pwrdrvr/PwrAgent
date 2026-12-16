import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { correctionTargets } from "@pwragent/shared/dreaming-corrections";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { correctionCards, fitsGuidance, safeTarget, validSkill } from "../workflows/dreaming-targets";

it("enforces byte limits on every guidance chain, counting overrides in place of sibling files", () => {
  fc.assert(fc.property(fc.integer({ min: -5, max: 5 }), delta => {
    const sizes = { "AGENTS.md": 24000, "src/AGENTS.md": 1, "src/AGENTS.override.md": 8768 + delta };
    expect(fitsGuidance(sizes)).toBe(delta <= 0);
    expect(fitsGuidance({ "AGENTS.md": 24576 + delta })).toBe(delta <= 0);
    expect(fitsGuidance({ "apps/desktop/AGENTS.md": 16384 + delta })).toBe(delta <= 0);
  }));
});

it("confines every generated target to the approved path grammar", () => {
  fc.assert(fc.property(fc.string(), value => {
    for (const bad of ["../", "/tmp/", "C:\\", "a/../../", "a\\", "%2e%2e/", ".git/", "x\n"]) {
      expect(safeTarget(bad + value + "/AGENTS.md")).toBe(false);
      expect(safeTarget(".agents/skills/" + bad + value + "/SKILL.md")).toBe(false);
    }
  }));
});

it("requires a YAML mapping, matching skill name and nonempty string description", async () => {
  for (const header of ["name: demo", "description: x", "name: other\ndescription: x",
    "name: demo\ndescription: [", "name: demo\ndescription: 9", "name: demo\ndescription: ' '"]) {
    expect(await validSkill("---\n" + header + "\n---\nDo this.", "demo")).toBe(false);
  }
  expect(await validSkill("---\nname: demo\ndescription: Test\n---\nDo this.", "demo")).toBe(true);
});

it.each(["agent.instructions", "prompts/lint.md", "~/.agents/skills/lint/SKILL.md", "~/.claude/skills/lint/SKILL.md",
  "AGENTS.md", "docs/lint.md", ".agents/skills/lint/SKILL.md"])("permits the exact target %s", target => {
  expect(safeTarget(target)).toBe(true);
  for (const suffix of ["/", ".bak", "\n", "/..", " "]) expect(safeTarget(target + suffix)).toBe(false);
  expect(safeTarget("../" + target)).toBe(false);
});

it("rejects sensitive target names and nested skills", () => {
  for (const target of ["docs/secret.md", ".agents/skills/abc/def/SKILL.md", ".claude/skills/test/SKILL.md",
    "docs/sk-abc.md", "prompts/password.md", "~/.agents/skills/a//SKILL.md", "agent.instructions.bak"]) {
    expect(safeTarget(target)).toBe(false);
  }
});

vi.mock("../app-server/git-executable", () => ({ runGitCommand: async () => ({ stdout: "AGENTS.md\0" }) }));

it("drafts all seven targets without changing guidance or copying its contents", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dreaming-targets-"));
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "t" };
  const host = {
    getCachedThreadSummary: () => ({ linkedDirectories: [{ path: root }] }),
    getThreadAgentMetadata: async () => ({ instructions: "private data" }),
  } as unknown as DesktopBackendRegistry;
  const proposals = correctionTargets.map((choice, i) => ({
    choice, source: "correction", key: "correction-" + String(i).repeat(64), runs: 2, reruns: 0, declined: 0,
    rule: { action: "run", subject: "lint before pushing", policy: "require" }, repo: true,
    citations: ["a", "b"].map(threadId => ({ backend: "codex", threadId })),
  }));
  try {
    const guidance = "private data [lint](docs/lint.md)";
    writeFileSync(path.join(root, "AGENTS.md"), guidance);
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, "docs/lint.md"), "private data");
    const before = readdirSync(root, { recursive: true });
    const cards = await correctionCards({ proposals }, host, actor, new AbortController().signal);
    expect(cards).toHaveLength(correctionTargets.length);
    for (const card of cards) {
      expect(card.detail).toContain("Before pushing, run lint.");
      expect(card.detail).not.toContain("private data");
      expect(card.action).toBeNull();
    }
    expect(readdirSync(root, { recursive: true })).toEqual(before);
    expect(readFileSync(path.join(root, "AGENTS.md"), "utf8")).toBe(guidance);
    expect(readFileSync(path.join(root, "docs/lint.md"), "utf8")).toBe("private data");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
