import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssignedAgent, TaskEdge } from "@pwragent/shared/assigned-agents";
import type { PersonaPromptOption } from "@pwragent/shared/persona-directory";
import { AssignedAgentStore, type AssignedDispatchRecord } from "@pwragent/sqlite-storage/assigned-agent-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { describeTasks, resolveRoleInstructions } from "../assigned-agents/persona-directory";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

describe("Chief of Staff scaling audit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses partial indexes for reconcileDispatches and pendingDeliveries instead of full table scans", () => {
    const { dbPath, tempDir } = createTempStateDb("cos-scale-sql-");
    const db = StateDb.open(dbPath);
    try {
      const store = new AssignedAgentStore(db, () => true);
      const role = store.upsert({
        name: "Chief of Staff",
        slug: "chief-of-staff",
        description: "Standing triage",
        mode: "singleton",
        scope: "project",
        projectKey: "directory:/work/alpha",
        defaultBackend: "codex",
        defaultModel: "gpt-5.5",
        defaultReasoningEffort: "medium",
        toolAllowlist: [],
      });

      // Seed 400 terminal historical dispatches so SQLite's planner sees realistic table cardinality.
      for (let i = 0; i < 400; i++) {
        store.beginDispatch({
          requestId: `req-hist-${i}`,
          roleId: role.id,
          roleSlug: role.slug,
          roleName: role.name,
          projectKey: "directory:/work/alpha",
          origin: { backend: "codex", threadId: "origin-1" },
          worker: { backend: "codex", threadId: "worker-1", turnId: `turn-${i}` },
          title: `Historical task ${i}`,
          status: "completed",
          deliveryState: "delivered",
        });
      }

      const activeOwnerPlan = db.raw.prepare(`
        EXPLAIN QUERY PLAN
        SELECT DISTINCT owner_pid FROM assigned_dispatches
        WHERE status IN ('queued', 'submitting', 'running')
      `).all() as Array<{ detail: string }>;

      const submittingDeliveryPlan = db.raw.prepare(`
        EXPLAIN QUERY PLAN
        SELECT request_id, owner_pid, delivery_claim FROM assigned_dispatches
        WHERE delivery_state = 'submitting'
      `).all() as Array<{ detail: string }>;

      const pendingDeliveryPlan = db.raw.prepare(`
        EXPLAIN QUERY PLAN
        SELECT * FROM assigned_dispatches
        WHERE origin_backend IS NOT NULL
          AND origin_thread_id IS NOT NULL
          AND status IN ('completed', 'failed')
          AND delivery_state = 'pending'
          AND delivery_claim IS NULL
        ORDER BY updated_at ASC
      `).all() as Array<{ detail: string }>;

      expect(activeOwnerPlan.map((r) => r.detail).join(" | ")).toContain("USING INDEX");
      expect(submittingDeliveryPlan.map((r) => r.detail).join(" | ")).toContain("USING INDEX");
      expect(pendingDeliveryPlan.map((r) => r.detail).join(" | ")).toContain("USING INDEX");
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("projects each unattached task edge at most once in describeTasks across n, 2n, 4n edges", () => {
    const role: AssignedAgent = {
      id: "role-chief",
      name: "Chief of Staff",
      slug: "chief-of-staff",
      description: "Standing triage",
      mode: "singleton",
      scope: "project",
      projectKey: "directory:/work/alpha",
      defaultBackend: "codex",
      defaultModel: "gpt-5.5",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
      createdAt: 1,
      updatedAt: 1,
    };

    for (const n of [25, 100, 400]) {
      const recent: TaskEdge[] = [];
      for (let i = 0; i < n; i++) {
        recent.push({
          parent: { backend: "codex", threadId: "origin-1", turnId: `origin-turn-${i}` },
          child: { backend: "codex", threadId: `worker-${i}`, turnId: `worker-turn-${i}` },
          roleId: role.id,
          roleSlug: role.slug,
          roleName: role.name,
          agentMode: "isolated",
          model: "gpt-5.5",
          title: `Task ${i}`,
          startedAt: 1000 + i,
          finishedAt: 2000 + i,
          status: "completed",
        });
      }
      let excerptCalls = 0;
      const dispatches: AssignedDispatchRecord[] = [];
      const tasks = describeTasks({
        roles: [role],
        dispatches,
        recent,
        excerptForTurn: () => {
          excerptCalls += 1;
          return undefined;
        },
      });
      expect(tasks).toHaveLength(n);
      // Must be strictly <= 1 lookup per edge (pre-fix bug did 2 * n lookups).
      expect(excerptCalls).toBeLessThanOrEqual(n);
    }
  });

  it("deduplicates template reads and previews in resolveRoleInstructions when many roles share templates", async () => {
    const { tempDir } = createTempStateDb("cos-scale-prompts-");
    try {
      const alphaPath = path.join(tempDir, "alpha");
      await mkdir(alphaPath, { recursive: true });
      const promptService = new PromptTemplateService(tempDir);
      await promptService.upsert({
        name: "shared-triage",
        body: "Triage {{repo.name}} and return decisions.",
        description: "Shared triage template",
      });
      await promptService.upsert({
        name: "shared-review",
        body: "Review PRs in {{repo.name}}.",
        description: "Shared review template",
      });

      const getSpy = vi.spyOn(PromptTemplateService.prototype, "get");
      const previewSpy = vi.spyOn(PromptTemplateService.prototype, "preview");

      const roles: AssignedAgent[] = [];
      for (let i = 0; i < 40; i++) {
        roles.push({
          id: `role-${i}`,
          name: `Role ${i}`,
          slug: `role-${i}`,
          description: "Shared template role",
          mode: "isolated",
          scope: "project",
          projectKey: `directory:${alphaPath}`,
          defaultBackend: "codex",
          defaultModel: "gpt-5.5",
          defaultReasoningEffort: "medium",
          instructionsTemplateId: i % 2 === 0 ? "shared-triage" : "shared-review",
          toolAllowlist: [],
          createdAt: 1,
          updatedAt: 1,
        });
      }

      const emptyMap = new Map<string, PersonaPromptOption>();
      const resolved = await resolveRoleInstructions(tempDir, roles, emptyMap);
      expect(Object.keys(resolved)).toHaveLength(40);
      expect(resolved["role-0"]?.rendered).toBe("Triage alpha and return decisions.");
      expect(resolved["role-1"]?.rendered).toBe("Review PRs in alpha.");
      // Only 2 distinct (projectPath, templateId) pairs — must NOT do 40 disk gets + 40 previews!
      expect(getSpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(previewSpy.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      removeTempStateDbDir(tempDir);
    }
  });
});
