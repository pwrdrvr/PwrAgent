import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { dreamingReflection } from "../workflows/dreaming-reflection";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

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
      const child = { backend: "codex" as const, threadId: "PRIVATE", turnId: String(i) };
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
    const skill = "---\nname: explain\ndescription: Explain changes\n---\n" + paragraph;
    const folder = path.join(tempDir, ".agents/skills/explain");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), skill + paragraph);
    writeFileSync(path.join(tempDir, "AGENTS.md"), "# Project\n");
    if (process.platform !== "win32") symlinkSync(folder, path.join(tempDir, ".agents/skills/linked"));
    const isRegistered = (key: string) => key === projectKey;
    const { writes, result } = await measureSqliteWrites(async () => {
      const rows = store.reflectionOutcomes(projectKey, Date.now());
      const proposals = await dreamingReflection(projectKey, { isRegistered, store });
      return { rows, proposals };
    });
    expectSqliteWriteBudget({ scenario: "dreaming-reflection", note: "Scan assigned outcomes and preview project guidance", writes });
    expect(result.rows.map(row => row.role).sort()).toEqual(["build", "build", "review"]);
    expect(result.proposals).toMatchObject([{
      file: ".agents/skills/explain/SKILL.md", beforeBytes: Buffer.byteLength(skill + paragraph),
      afterBytes: Buffer.byteLength(skill), status: "new",
    }]);
    expect(JSON.stringify(result.proposals)).not.toContain("PRIVATE");
    expect(readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe(skill + paragraph);
    expect(await dreamingReflection(projectKey, { store, isRegistered: () => false })).toEqual([]);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});
