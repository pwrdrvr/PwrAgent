import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import type { AgentDefinition } from "@pwragent/shared/assigned-agents";
import { describeWorkers, roleChange } from "../assigned-agents/persona-directory";
import { factoryWorkerGrants } from "../factory/factory-worker-grants";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const definition: AgentDefinition = {
  name: "Chief of Staff", slug: "chief", description: "", mode: "singleton", scope: "profile",
  defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "medium", toolAllowlist: [],
};
const worker = { backend: "codex", threadId: "worker" } as const;

it("requires actual Agent metadata, full execution and a live tool ceiling independently of role names", async () => {
  for (const agent of [false, true]) for (const full of [false, true]) for (const paused of [false, true]) {
    for (const tools of [undefined, [], ["configure_factory_project_workflow"]]) {
      const grants = await factoryWorkerGrants({
        getThreadAgentMetadata: async () => agent ? { name: definition.name } : undefined,
        resolveAgentCallerExecutionMode: async () => full ? "full-access" : "default",
        assignedAgents: { store: { tools: () => paused ? [] : tools } },
      }, worker);
      expect(grants.length).toBe(Number(agent && full && !paused && tools?.length !== 0));
    }
  }
});

it("does one worker lookup per identity across repeated tasks and automation links", () => {
  for (const n of [32, 64, 128]) {
    let reads = 0;
    const refs = Array.from({ length: n }, (_, i) => ({ ...worker, threadId: String(i) }));
    const { workers } = describeWorkers({
      roles: [], agents: refs.map(ref => ({ key: "codex:" + ref.threadId, name: "same" })), recent: [],
      automations: refs.concat(refs).map(ref => ({ ...ref, name: "Check", status: "paused" })),
      summary: () => { reads++; return undefined; },
    });
    expect([workers.length, reads]).toEqual([n, n]);
  }
});

it("rejects forged tool access, discards caller bindings and preserves stale peers' changes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("persona-directory-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const forged = { ...definition, activeSingletonThreadRef: worker, toolAllowlist: ["configure_factory_project_workflow"] };
    expect(() => roleChange({ action: "create", definition: forged }, [], [])).toThrow();
    const create = roleChange({ action: "create", definition: { ...forged, toolAllowlist: [] } }, [], []);
    store.changeRole(create.definition);
    const role = store.directory().roles[0]!;
    expect(role.activeSingletonThreadRef).toBeUndefined();
    expect(() => store.changeRole(create.definition)).toThrow("Role changed");
    const pause = roleChange({ action: "pause", id: role.id, updatedAt: role.updatedAt }, [role], []);
    const { writes } = await measureSqliteWrites(async () => { store.changeRole(pause.definition, role); });
    expectSqliteWriteBudget({ scenario: "persona-pause", note: "Pause one idle assigned role", writes });
    expect(() => store.changeRole(role, role, true)).toThrow("Role changed");
    expect(store.get(role.slug)?.paused).toBe(true);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});
