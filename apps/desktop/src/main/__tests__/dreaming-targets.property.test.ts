import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { correctionTargets } from "@pwragent/shared/dreaming-corrections";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { runGitCommand } from "../app-server/git-executable";
import { correctionCards, guidanceHeadroom, safeTarget, validSkill } from "../workflows/dreaming-targets";

it("enforces byte limits on every guidance chain, counting overrides in place of sibling files", () => {
  fc.assert(fc.property(fc.integer({ min: -5, max: 5 }), delta => {
    const sizes = { "AGENTS.md": 24000, "src/AGENTS.md": 1, "src/AGENTS.override.md": 8768 + delta };
    expect(guidanceHeadroom(sizes) >= 0).toBe(delta <= 0);
    expect(guidanceHeadroom({ "AGENTS.md": 24576 + delta }) >= 0).toBe(delta <= 0);
    expect(guidanceHeadroom({ "apps/desktop/AGENTS.md": 16384 + delta }) >= 0).toBe(delta <= 0);
  }));
});

it("computes the root patch budget for every chain, including a shadowed root", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 24576 }), fc.integer({ min: 0, max: 32768 }),
    fc.integer({ min: 0, max: 1024 }), fc.boolean(), (root, child, extra, override) => {
      const sizes = { "AGENTS.md": root, "src/AGENTS.md": child, "src/sub/AGENTS.md": 100,
        ...(override ? { "AGENTS.override.md": 1234 } : {}) };
      const fits = root + extra <= 24576 && (override ? 1234 : root + extra) + child + 100 <= 32768;
      expect(extra <= guidanceHeadroom(sizes)).toBe(fits);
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

vi.mock("../app-server/git-executable", () => ({ runGitCommand: vi.fn(async () => ({ stdout: "AGENTS.md\0" })) }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

it("reads each linked guidance file and Agent metadata once while preserving link order", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dreaming-links-"));
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "t" };
  const metadata = vi.fn(async () => ({}));
  const host = {
    getCachedThreadSummary: () => ({ linkedDirectories: [{ path: root }] }),
    getThreadAgentMetadata: metadata,
  } as unknown as DesktopBackendRegistry;
  const proposals = ["repo_doc", "agent_instructions", "repo_doc", "agent_instructions"].map((choice, i) => ({
    source: "correction", choice, key: "correction-" + String(i).repeat(64), repo: i !== 1, runs: i === 1 ? 3 : 2,
    ...(i === 1 ? { projectCount: 2, projectRuns: [2, 1] } : {}),
    rule: { action: "run", subject: i < 2 ? "lint before build" : "lint", policy: "require" },
    citations: ["a", "b"].map(threadId => ({ backend: "codex", threadId })),
  }));
  try {
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, "AGENTS.md"), "[lint](docs/lint.md) [build](docs/build.md)");
    writeFileSync(path.join(root, "docs/lint.md"), "");
    vi.mocked(readFile).mockClear();
    const cards = await correctionCards({ proposals }, host, actor, new AbortController().signal);
    expect(cards.map(card => card.key)).toEqual(proposals.map(p => p.key));
    expect(cards[0]!.detail).toContain("+++ b/docs/lint.md");
    expect(cards[1]!.detail.split("\n")[0]).toContain("by project A 2, B 1");
    expect.soft(readFile).toHaveBeenCalledTimes(1);
    expect(metadata).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("lists guidance once per repo per batch and checks each patch against the current byte budget", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dreaming-budget-"));
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "t" };
  const other = path.join(root, "other");
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
      linkedDirectories: [{ path: threadId.startsWith("other") ? other : root }],
    }),
  } as unknown as DesktopBackendRegistry;
  const proposals = ["lint before pushing", "tests before pushing", "lint", "lint"].map((subject, i) => ({
    source: "correction", choice: "repo_guidance", key: "correction-" + String(i).repeat(64),
    rule: { action: "run", subject, policy: "require" }, repo: true, runs: 2,
    citations: ["a", "b"].map(id => ({ backend: "codex", threadId: (i === 2 ? "other" : "") + id })),
  }));
  const batch = () => correctionCards({ proposals }, host, actor, new AbortController().signal);
  try {
    mkdirSync(other);
    const file = path.join(root, "AGENTS.md");
    writeFileSync(file, "x".repeat(24576 - Buffer.byteLength("- Before pushing, run lint.\n")));
    vi.mocked(runGitCommand).mockClear();
    const cards = await batch();
    expect(cards.map(card => card.key)).toEqual([proposals[0]!.key, proposals[2]!.key, proposals[3]!.key]);
    expect.soft(runGitCommand).toHaveBeenCalledTimes(2);
    writeFileSync(file, "x".repeat(24575));
    expect((await batch()).map(card => card.key)).toEqual([proposals[2]!.key]);
    expect(runGitCommand).toHaveBeenCalledTimes(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
