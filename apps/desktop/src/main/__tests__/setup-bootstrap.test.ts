import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const project = "directory:" + nonRepositoryCwd;
const worker = { backend: "codex", threadId: "worker" } as const;
const approve = (p: SetupProposal) => ({ id: p.id, version: p.version, action: "approve" as const, grants: p.plan.requiredGrants });

function host(path: string) {
  const db = StateDb.open(path);
  const store = new SetupProposalStore(db);
  const overlay = new SqliteOverlayStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const codexClient = new MockBackendClient({ threads: [] });
  const registry = createDesktopBackendRegistry({ codexClient, overlayStore: overlay, threadTitleGenerationService: null });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  const start = vi.spyOn(codexClient, "startThread").mockResolvedValue({ threadId: worker.threadId });
  vi.spyOn(registry, "deliverOwnerWakeup").mockResolvedValue(undefined);
  vi.spyOn(registry, "getCachedNavigationThread").mockImplementation(thread => ({
    source: thread.backend, id: thread.threadId, title: "Setup Agent", titleSource: "fallback",
    linkedDirectories: [{ id: project, label: "local", kind: "local", path: nonRepositoryCwd }],
  }));
  const save = vi.fn();
  const { requester, operator } = desktopSetupProposals(registry, store, overlay, {
    plan: async () => ({
      instanceId: "instance", projectKey: project, revision: "revision", head: "head",
      requiredGrants: ["track_project"], prerequisites: [],
      changes: [{ grant: "track_project", setting: "tracked", before: false, after: true }],
    }),
    apply: async (_, grants, authorize) => {
      await authorize();
      save(grants);
      return { status: "applied", readback: [{ setting: "tracked", value: true }], remaining: [] };
    },
  }, () => ({ machineId: "machine", instanceId: "instance" }));
  return {
    store, roles, start, save, registry, overlay, operator,
    request: (threadId: string) => requester.request({ backend: "codex", threadId }, project),
    async close() { await registry.close(); db.close(); },
  };
}

it.each(["ambiguous", "ceiling", "metadata"] as const)("does not repeat creation after a crash at %s", async cut => {
  const { dbPath, tempDir } = createTempStateDb("setup-cut-");
  let h = host(dbPath);
  try {
    if (cut === "ambiguous") h.start.mockRejectedValueOnce(new Error("lost provider acknowledgement"));
    if (cut === "ceiling") vi.spyOn(h.roles, "restrict").mockImplementationOnce(() => { throw new Error("disk full"); });
    if (cut === "metadata") vi.spyOn(h.overlay, "setThreadAgent").mockRejectedValueOnce(new Error("disk full"));
    const p = await h.request("one");
    const first = await h.operator.decide(approve(p));
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.save).not.toHaveBeenCalled();
    await h.close();
    h = host(dbPath);
    const next = await h.request("two");
    await h.operator.decide(approve(next));
    expect(h.start).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(first.bootstrapUncertain).toBe(true);
    expect(next.bootstrapUncertain).toBe(true);
    expect(next.status).toBe("failed");
    const retry = await h.operator.decide({ action: "retry", id: first.id, version: first.version });
    expect(retry.bootstrapUncertain).toBe(true);
    expect(retry.version).toBeGreaterThan(first.version);
    expect(h.roles.tools(worker)).toEqual(cut === "metadata" ? [] : undefined);
    expect(h.store.isolated(worker)).toBe(cut === "metadata" ? "setup-agent" : undefined);
  } finally {
    await h.close();
    removeTempStateDbDir(tempDir);
  }
});

it("refuses an expired receipt inside workspace admission before invoking the provider", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-expiry-");
  const now = vi.spyOn(Date, "now");
  const h = host(dbPath);
  try {
    const p = await h.request("one");
    vi.spyOn(h.registry, "withArchiveWorkspaceWrite").mockImplementationOnce(async (_paths, work) => {
      now.mockReturnValue(p.expiresAt);
      return work();
    });
    expect((await h.operator.decide(approve(p))).status).toBe("expired");
    expect(h.start).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    const next = await h.request("two");
    expect((await h.operator.decide(approve(next))).status).toBe("applied");
    expect(h.start).toHaveBeenCalledOnce();
  } finally {
    now.mockRestore();
    await h.close();
    removeTempStateDbDir(tempDir);
  }
});
