import { expect, it, vi } from "vitest";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { emitCompletedTurn, MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { setupProvider, setupWorkerReads } from "./helpers/setup-worker-host";
import { rmSync } from "node:fs";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";

it("binds the ceiling before publishing a real Agent, then reuses it with no inherited authority", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-worker-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = StateDb.open(dbPath);
  const overlay = new SqliteOverlayStore(db);
  const store = new SetupProposalStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const codexClient = new MockBackendClient({
    threads: [], startTurnResults: ["first", "second"].map(turnId => ({ threadId: "origin", turnId })),
  });
  const registry = createDesktopBackendRegistry({ codexClient, overlayStore: overlay, threadTitleGenerationService: null });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  Object.assign(codexClient, setupWorkerReads(setupProvider("setup")));
  const start = vi.spyOn(codexClient, "startThread").mockResolvedValueOnce({ threadId: "origin" })
    .mockResolvedValue({ threadId: "setup" });
  const wake = vi.spyOn(registry, "deliverOwnerWakeup").mockResolvedValue(undefined);
  const worker = { backend: "codex", threadId: "setup" } as const;
  const caller = { backend: "codex", threadId: "origin", turnId: "t" } as const;
  const recorded: (string[] | undefined)[] = [];
  const persist = overlay.setThreadAgent.bind(overlay);
  vi.spyOn(overlay, "setThreadAgent").mockImplementation(async input => {
    recorded.push(roles.tools(input));
    return persist(input);
  });
  const projectKey = "directory:" + canonicalizeNavigationPath(nonRepositoryCwd);
  try {
    await registry.startThread({ backend: "codex", cwd: nonRepositoryCwd });
    const { turnId } = await registry.startTurn({
      ...caller, input: [{ type: "text", text: "Configure PwrAgnt on this machine once." }],
    });
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: { threadId: caller.threadId, turnId, turn: { id: turnId } } },
    });
    const applied: string[][] = [];
    const { requester, operator } = desktopSetupProposals(registry, store, overlay, {
      plan: async () => ({
        projectKey, instanceId: "local", revision: "r", head: "abc", prerequisites: [],
        requiredGrants: ["track_project"], changes: [{ grant: "track_project", setting: "tracked", before: false, after: true }],
      }),
      apply: async (_, grants, authorize) => {
        await authorize();
        applied.push([...grants]);
        return { status: "applied", readback: [{ setting: "tracked", value: true }], remaining: [] };
      },
    }, () => ({ machineId: "machine", instanceId: "local" }));
    const p = await requester.request({ ...caller, turnId }, projectKey);
    expect(p.agent).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    const decision = { id: p.id, version: p.version, action: "approve" as const, grants: p.plan.requiredGrants };
    const { result: done, writes } = await measureSqliteWrites(() => operator.decide(decision));
    expect(recorded).toEqual([[]]);
    expect(done).toMatchObject({ status: "applied", agent: { ...worker, name: "Setup Agent" } });
    expect(roles.tools(worker, { liveAssignment: true })).toEqual([]);
    expect(store.agents()).toEqual([worker]);
    expect((await requester.discover({ ...caller, turnId }, projectKey)).agent).toEqual(done.agent);
    await operator.decide(decision);
    expect(start).toHaveBeenCalledTimes(2);
    expect(applied).toEqual([["track_project"]]);
    expect(wake).toHaveBeenCalledOnce();
    expect(wake.mock.calls[0][0]).toMatchObject({ threadId: "origin", backend: "codex" });
    expect(await registry.getThreadAgentMetadata(caller)).toBeUndefined();
    expect(await registry.resolveAgentCallerExecutionMode(worker)).toBe("default");
    await emitCompletedTurn(registry, "codex", caller.threadId, turnId);
    await registry.startTurn({ ...caller, input: [{ type: "text", text: "Check setup again." }] });
    await registry.publishLocalEvent({
      backend: "codex", notification: { method: "turn/started", params: {
        threadId: caller.threadId, turnId: "second", turn: { id: "second" },
      } },
    });
    const next = await requester.request({ ...caller, turnId: "second" }, projectKey);
    expect(next.id).not.toBe(done.id);
    expect(next.agent).toEqual(done.agent);
    expect(next.approvedGrants).toEqual([]);
    expect((await operator.decide({ ...decision, id: next.id })).status).toBe("applied");
    expect(start).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(roles.tools(worker, { liveAssignment: true })).toEqual([]);
    expectSqliteWriteBudget({ scenario: "setup-worker", note: "Approve once, including registry creation, lineage and tool ceiling.", writes });
  } finally {
    await registry.close();
    db.close();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
