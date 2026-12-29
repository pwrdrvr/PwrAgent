import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { runGitCommand } from "../app-server/git-executable";
import { dreamingReflection, validateDreamingReflection } from "../workflows/dreaming-reflection";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

vi.mock("../app-server/git-executable", () => ({
  runGitCommand: vi.fn(async () => ({ stdout: "AGENTS.md\0" })),
}));

it("joins exact assigned turns and dispatches, without writing, exposing content or crossing projects", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("reflection-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const defaults = { name: "PRIVATE", description: "PRIVATE", defaultBackend: "codex",
      mode: "singleton", defaultModel: "test", defaultReasoningEffort: "low" } as const;
    const build = store.upsert({ ...defaults, scope: "project", projectKey, slug: "build" });
    const review = store.upsert({ ...defaults, scope: "profile", slug: "review" });
    const other = store.upsert({ ...defaults, scope: "project", projectKey: "directory:/other", slug: "qa" });
    for (const [i, role] of [build, build, review, review, other].entries()) {
      const child = { backend: "codex" as const, threadId: "worker-" + role.slug, turnId: String(i) };
      const parent = { ...child, threadId: "PRIVATE parent" };
      store.start({ parent, child, roleSlug: role.slug, roleId: role.id,
        title: "PRIVATE request", startedAt: Date.now() - 100, status: "running" });
      store.finish(child, "failed", "context");
      if (role === review || i === 0) {
        store.beginDispatch({ requestId: "PRIVATE" + i, roleId: role.id, roleSlug: role.slug,
          roleName: role.name, worker: child, status: "failed", title: "PRIVATE", error: "PRIVATE",
          projectKey: i === 3 ? "directory:/other" : projectKey });
      }
    }
    const paragraph = "PRIVATE guidance 雪 ".repeat(15).trim() + "\r\n";
    const skill = "---\nname: explain\ndescription: Explain changes\n---\nRead https://example.org for token usage.\n\n" + paragraph;
    const folder = path.join(tempDir, ".agents/skills/explain");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), skill + paragraph);
    writeFileSync(path.join(tempDir, "AGENTS.md"), "# Project\n");
    if (process.platform !== "win32") symlinkSync(folder, path.join(tempDir, ".agents/skills/linked"));
    const isRegistered = (key: string) => key === projectKey;
    mkdirSync(path.join(tempDir, ".git"));
    const prepare = vi.spyOn(db.raw, "prepare");
    const { writes, result } = await measureSqliteWrites(async () => {
      const rows = store.reflectionOutcomes(projectKey, Date.now());
      const proposals = await dreamingReflection(projectKey, { isRegistered, store });
      return { rows, proposals };
    });
    expectSqliteWriteBudget({ scenario: "dreaming-reflection", note: "Scan assigned outcomes and preview project guidance", writes });
    const reads = prepare.mock.calls.filter(([sql]) => sql.includes("FROM task_edges"));
    prepare.mockRestore();
    expect(reads).toHaveLength(2);
    const plan = db.raw.prepare("EXPLAIN QUERY PLAN " + reads[0]![0])
      .all({ project: projectKey, since: 0, now: Date.now() }) as { detail: string }[];
    // A role-only index lookup per edge rescans every dispatch of a busy singleton.
    expect(plan.map(step => step.detail).join("\n")).not.toMatch(/role_id=\?\) LEFT-JOIN|SCAN d LEFT-JOIN/);
    expect(result.rows.map(row => row.role).sort()).toEqual(["build", "build", "review"]);
    expect(result.proposals).toMatchObject([{
      file: "AGENTS.md", failures: 3, runs: 3, plan: expect.stringContaining("line ranges"),
    }, {
      file: ".agents/skills/explain/SKILL.md", beforeBytes: Buffer.byteLength(skill + paragraph),
      afterBytes: Buffer.byteLength(skill), status: "new",
    }]);
    expect(runGitCommand).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.proposals)).not.toContain("PRIVATE");
    const card = result.proposals[1]!;
    const options = { store, isRegistered };
    expect(readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe(skill + paragraph);
    const tampered = { ...card, plan: "unsafe replacement" };
    expect(await validateDreamingReflection(projectKey, tampered, options)).toEqual(card);
    writeFileSync(path.join(folder, "SKILL.md"), skill);
    expect(await validateDreamingReflection(projectKey, card, options)).toBeUndefined();
    expect(await dreamingReflection(projectKey, { store, isRegistered: () => false })).toEqual([]);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("isolates malformed templates and reports only the current project's matching, readable sources", async () => {
  const { tempDir } = createTempStateDb("reflection-template-");
  try {
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const dir = path.join(tempDir, ".agents/prompts");
    mkdirSync(dir, { recursive: true });
    const repeated = "PRIVATE role instruction ".repeat(12) + "\n";
    writeFileSync(path.join(dir, "broken.md"), "---\nvariables: [\n---\n" + repeated.repeat(2));
    writeFileSync(path.join(dir, "useful.md"), repeated.repeat(2));
    writeFileSync(path.join(dir, "unbound.md"), repeated.repeat(2));
    const now = Date.now();
    const store = {
      reflectionOutcomes: () => ["broken", "useful"].map(template => ({
        id: template, template, backend: "codex", threadId: "worker", turnId: template, role: "qa", roleId: "qa", startedAt: now, finishedAt: now, status: "completed",
      })),
    };
    const proposals = await dreamingReflection(projectKey, { store, now, isRegistered: key => key === projectKey });
    expect(proposals.map(p => p.file)).toEqual([".agents/prompts/useful.md"]);
    expect(JSON.stringify(proposals)).not.toContain("PRIVATE");
  } finally {
    removeTempStateDbDir(tempDir);
  }
});
