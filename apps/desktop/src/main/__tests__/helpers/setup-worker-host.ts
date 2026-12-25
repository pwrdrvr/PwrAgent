import { vi } from "vitest";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactorySetupGrant, FactorySetupPlan, FactorySpendingApproval } from "@pwragent/shared/setup-proposal";
import { createDesktopBackendRegistry } from "../../app-server/backend-registry-wiring";
import { DesktopAssignedAgents } from "../../assigned-agents/desktop-assigned-agents";
import { desktopSetupProposals } from "../../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../../state/overlay-store-sqlite";
import { StateDb } from "../../state/state-db";
import { MockBackendClient, nonRepositoryCwd } from "./backend-registry-fixture";

export const setupProject = "directory:" + canonicalizeNavigationPath(nonRepositoryCwd);

/**
 * What the provider keeps across a PwrAgent restart. Measured against Codex
 * App Server 0.180.0: a thread that never ran a turn is readable by id and
 * absent from every active listing. `thread/read` carries no archived field.
 */
export function setupProvider(...workers: string[]) {
  return {
    workers: new Set(workers), archived: new Set<string>(), names: new Map<string, string>(),
    started: [] as string[], cwd: nonRepositoryCwd,
    readError: undefined as Error | undefined, startError: undefined as Error | undefined,
    renameError: undefined as Error | undefined,
  };
}
export type SetupProvider = ReturnType<typeof setupProvider>;

/** The two exact reads Codex answers for a worker, listed or not. */
export function setupWorkerReads(provider: SetupProvider) {
  return {
    async readThreadSummary(id: string): Promise<AppServerThreadSummary> {
      if (provider.readError) throw provider.readError;
      if (!provider.workers.has(id)) throw new Error("json-rpc error (-32600): thread not loaded: " + id);
      return {
        id, source: "codex", title: provider.names.get(id) ?? "Untitled thread",
        titleSource: provider.names.has(id) ? "explicit" : "fallback", projectKey: provider.cwd,
        linkedDirectories: [{ id: "directory:" + provider.cwd, label: "local", kind: "local", path: provider.cwd }],
      };
    },
    async readArchivedThreadMembership(ids: ReadonlySet<string>): Promise<{
      threadIds: ReadonlySet<string>; coveredThreadIds?: ReadonlySet<string>; isCurrent: () => boolean;
    } | undefined> {
      return { threadIds: new Set([...ids].filter(id => provider.archived.has(id))), coveredThreadIds: ids, isCurrent: () => true };
    },
  };
}

export function setupPlan(): FactorySetupPlan {
  return {
    instanceId: "instance", projectKey: setupProject, revision: "revision", head: "head",
    requiredGrants: ["track_project"], prerequisites: [],
    changes: [{ grant: "track_project", setting: "tracked", before: false, after: true }],
  };
}

/** One PwrAgent process over a profile database. Only origin threads are in its navigation cache. */
export function setupHost(
  path: string, provider: SetupProvider,
  { plan = setupPlan, instanceId = "instance" }: { plan?: () => FactorySetupPlan; instanceId?: string } = {},
) {
  const db = StateDb.open(path);
  const store = new SetupProposalStore(db);
  const overlay = new SqliteOverlayStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const client = Object.assign(new MockBackendClient({ threads: [], archivedThreads: [] }), setupWorkerReads(provider));
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: overlay, threadTitleGenerationService: null });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  const start = vi.spyOn(client, "startThread").mockImplementation(async () => {
    const threadId = "worker-" + (provider.started.length + 1);
    provider.started.push(threadId);
    provider.workers.add(threadId);
    if (provider.startError) throw provider.startError;
    return { threadId };
  });
  const rename = vi.spyOn(client, "renameThread").mockImplementation(async ({ threadId, name }) => {
    if (provider.renameError) throw provider.renameError;
    provider.names.set(threadId, name);
    return { threadId };
  });
  const list = vi.spyOn(client, "listThreads");
  vi.spyOn(registry, "deliverOwnerWakeup").mockResolvedValue(undefined);
  const cached = registry.getCachedNavigationThread.bind(registry);
  vi.spyOn(registry, "getCachedNavigationThread").mockImplementation(thread =>
    thread.threadId.startsWith("worker") ? cached(thread) : {
      source: thread.backend, id: thread.threadId, title: "Ordinary thread", titleSource: "fallback",
      linkedDirectories: [{ id: setupProject, label: "local", kind: "local", path: nonRepositoryCwd }],
    });
  const saves: { grants: FactorySetupGrant[]; spending?: FactorySpendingApproval }[] = [];
  const { requester, operator } = desktopSetupProposals(registry, store, overlay, {
    plan: async () => plan(),
    apply: async (_, grants, authorize, spending) => {
      await authorize();
      saves.push({ grants: [...grants], ...(spending ? { spending } : {}) });
      return { status: "applied", readback: [{ setting: "tracked", value: true }], remaining: [] };
    },
  }, () => ({ machineId: "machine", instanceId }));
  const caller = (threadId: string) => ({ backend: "codex" as const, threadId });
  return {
    client, db, store, roles, start, rename, list, saves, registry, overlay, operator, requester,
    request: (threadId: string) => requester.request(caller(threadId), setupProject),
    discover: (threadId: string) => requester.discover(caller(threadId), setupProject),
    async close() { await registry.close(); db.close(); },
  };
}
