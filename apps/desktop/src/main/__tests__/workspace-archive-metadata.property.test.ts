import { createOverlayStoreMock, flushAsync } from "./helpers/backend-registry-fixture";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";

function createOwner() {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const handoff = vi.fn(async () => { throw new Error("fixture stopped at Git handoff"); });
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    messagingStore: null,
    overlayStore: createOverlayStoreMock(),
    gitWorkspaceHandoffService: { handoff } as never,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  });
  return { client, registry, handoff };
}

async function checkWorkspaceReads(activePages: number, archivePages: number, entries: ("cwd" | "primary")[]) {
  const { client, registry } = createOwner();
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [
        ...Array.from({ length: activePages * 50 - 1 }, (_, i) => ({ id: `active-${i}`, cwd: "/fixture/project" })),
        { id: "target", cwd: "/fixture/target" },
      ],
      archived: Array.from({ length: archivePages * 50 }, (_, i) => ({ id: `archived-${i}`, cwd: "/fixture/archive" })),
    };
    const read = (entry: typeof entries[number]) => entry === "cwd"
      ? registry.resolveThreadWorkspaceCwd("codex", "target")
      : registry.resolveThreadPrimaryDirectory("codex", "target").then((directory) => directory?.path);
    transport.holdNextListing(false);
    const reads = entries.map(read);
    await transport.whenListing(false);
    transport.releaseListings(false);
    expect(await Promise.all(reads)).toEqual(entries.map(() => "/fixture/target"));
    await flushAsync();
    // Every lookup can use the same active evidence. A display walk started
    // by these lookups cannot contribute to the first usable workspace.
    expect(transport.listings.filter(({ archived }) => !archived)).toHaveLength(activePages + 1);
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(0);
    await Promise.all(entries.map(read));
    expect(transport.listings).toHaveLength(activePages + 1);
  } finally {
    await registry.close();
  }
}

it("does not walk a cold archive to resolve one thread's CWD", async () => {
  await checkWorkspaceReads(1, 1, ["cwd"]);
});

it("shares active pages for overlapping workspace and primary directory lookups", async () => {
  await checkWorkspaceReads(2, 2, ["cwd", "primary", "cwd"]);
});

it("resolves managed MCP roots for a cold thread without an archive walk", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "workspace-mcp-roots-"));
  const { client, registry } = createOwner();
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "target", cwd }],
      archived: [{ id: "archived", cwd }],
    };
    const roots = await registryModules(registry).threadMcpConnections.resolveThreadMcpRootDirectories({
      backend: "codex", threadId: "target",
    });
    expect(roots.map((root) => path.normalize(root.path))).toContain(path.normalize(cwd));
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(0);
  } finally {
    await registry.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("keeps the exact workspace result and provider page budget across inventory sizes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }),
    fc.array(fc.constantFrom("cwd" as const, "primary" as const), { minLength: 1, maxLength: 4 }),
    checkWorkspaceReads,
  ), { numRuns: 5 });
});

it("preserves cached same-ID workspace fields when the archive title wins", async () => {
  const { client, registry } = createOwner();
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    const active = { id: "target", cwd: "/fixture/active", preview: "Active preview", gitInfo: { branch: "current" } };
    const archived = { id: "target", cwd: "/fixture/cached", name: "Archive title" };
    const cold = { ...active, id: "cold-after-restore" };
    let archivedRows = [archived, { ...archived, id: cold.id }];
    let activeRows = [active];
    transport.listReply = ({ archived, sourceKinds }) => ({ result: {
      data: sourceKinds?.includes("subAgentThreadSpawn") ? [] : archived ? archivedRows : activeRows,
      nextCursor: null,
    } });
    await client.listThreads({ archived: true, enrichDirectories: false });
    expect(await registry.resolveThreadWorkspaceCwd("codex", "target")).toBe("/fixture/cached");
    expect(await registry.resolveThreadPrimaryDirectory("codex", "target")).toMatchObject({ path: "/fixture/cached" });

    archivedRows = [];
    activeRows = [active, cold];
    const restored = Promise.withResolvers<void>();
    const unsubscribe = registry.onEvent(({ notification }) => {
      if (notification.method === "thread/unarchived") restored.resolve();
    });
    try {
      transport.emitNotification({ method: "thread/unarchived", params: { threadId: cold.id } });
      await restored.promise;
      expect(await registry.resolveThreadWorkspaceCwd("codex", cold.id)).toBe("/fixture/active");
      await flushAsync();
      expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  } finally {
    await registry.close();
  }
});

it.each([false, true])("uses the listed workspace for handoff without scheduling archive display (cached=%s)", async (cached) => {
  const { client, handoff, registry } = createOwner();
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.listReply = ({ archived, sourceKinds }) => ({ result: {
      data: sourceKinds?.includes("subAgentThreadSpawn") ? [] : archived
        ? [{ id: "target", name: "Archive title", cwd: "/fixture/old", updatedAt: 2 }]
        : [{ id: "target", name: "Active title", cwd: "/fixture/source", updatedAt: 1 }],
      nextCursor: null,
    } });
    if (cached) await client.listThreads({ archived: true, enrichDirectories: false });
    const source = cached ? "/fixture/old" : "/fixture/source";
    await expect(registry.handoffThreadWorkspace({
      backend: "codex", threadId: "target", direction: "local-to-worktree", baseRef: "main",
    })).rejects.toThrow("fixture stopped at Git handoff");
    expect(handoff).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: source, repositoryPath: source,
    }));
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(cached ? 1 : 0);
  } finally {
    await registry.close();
  }
});

it("lets a display reuse the handoff inventory and refresh metadata after native-worker discovery fails", async () => {
  const { client, registry } = createOwner();
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "target", cwd: "/fixture/source" }],
      archived: [{ id: "archived", cwd: "/fixture/old" }],
    };
    vi.spyOn(client, "listNativeSubAgentThreads").mockRejectedValueOnce(new Error("Fixture native-worker lookup failed"));
    await expect(registry.handoffThreadWorkspace({
      backend: "codex", threadId: "target", direction: "local-to-worktree", baseRef: "main",
    })).rejects.toThrow("fixture stopped at Git handoff");
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(0);

    const rows = await registry.listThreads({ backend: "codex", callerReason: "federation-navigation-query" });
    expect(rows.map(({ id }) => id)).toEqual(["target"]);
    expect(registry.isIncompleteThreadList(rows)).toBe(true);
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => !archived)).toHaveLength(1);
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(1);
  } finally {
    await registry.close();
  }
});

it("refreshes display metadata when the shared workspace read discovers an added active thread", async () => {
  const { client, registry } = createOwner();
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  const handoff = (threadId: string) => registry.handoffThreadWorkspace({
    backend: "codex", threadId, direction: "local-to-worktree", baseRef: "main",
  });
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "target", cwd: "/fixture/source" }],
      archived: [{ id: "archived", cwd: "/fixture/old" }],
    };
    await expect(handoff("target")).rejects.toThrow("fixture stopped at Git handoff");
    // A new native row appears after the existing active list's reuse window.
    clock.mockReturnValue(started + 301_000);
    transport.rows.active.push({ id: "new-target", cwd: "/fixture/added" });
    await expect(handoff("new-target")).rejects.toThrow("fixture stopped at Git handoff");
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(0);

    const rows = await registry.listThreads({ backend: "codex", callerReason: "federation-navigation-query" });
    expect(rows.map(({ id }) => id)).toEqual(["target", "new-target"]);
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => !archived)).toHaveLength(4);
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(1);
  } finally {
    clock.mockRestore();
    await registry.close();
  }
});

it("leaves metadata refresh to the next display when a restore overtakes the shared active read", async () => {
  const { client, registry } = createOwner();
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  const restored = Promise.withResolvers<void>();
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method === "thread/unarchived") restored.resolve();
  });
  const display = () => registry.listThreads({ backend: "codex", callerReason: "federation-navigation-query" });
  try {
    transport.rows = {
      active: [{ id: "target", cwd: "/fixture/source" }],
      archived: [{ id: "archived", cwd: "/fixture/old" }],
    };
    transport.holdNextListing(false);
    const workspace = registry.resolveThreadWorkspaceCwd("codex", "target");
    await transport.whenListing(false);
    const oldDisplay = display();
    await flushAsync();
    transport.emitNotification({ method: "thread/unarchived", params: { threadId: "other-thread" } });
    await restored.promise;

    transport.releaseListings(false);
    expect(await workspace).toBe("/fixture/source");
    expect((await oldDisplay).map(({ id }) => id)).toEqual(["target"]);
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(0);

    expect((await display()).map(({ id }) => id)).toEqual(["target"]);
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(1);
  } finally {
    unsubscribe();
    transport.releaseListings();
    await registry.close();
  }
});

const archiveSchedule = fc.oneof(
  fc.shuffledSubarray(["display", "active", "workers", "restore"] as const, { minLength: 4, maxLength: 4 })
    .filter((steps) => steps.indexOf("active") < steps.indexOf("workers") && steps.indexOf("display") < steps.indexOf("restore")),
  fc.shuffledSubarray(["display", "active", "workers"] as const, { minLength: 3, maxLength: 3 })
    .filter((steps) => steps.indexOf("active") < steps.indexOf("workers")),
);

async function checkArchiveSchedule(steps: readonly ("display" | "active" | "workers" | "restore")[]) {
  const { client, registry } = createOwner();
  const transport = ArchiveCleanupTransport.latest;
  const discoveredMembership = !steps.includes("restore");
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  const restoreSeen = Promise.withResolvers<void>();
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method === "thread/unarchived") restoreSeen.resolve();
  });
  const handoff = (threadId: string) => expect(registry.handoffThreadWorkspace({
    backend: "codex", threadId, direction: "local-to-worktree", baseRef: "main",
  })).rejects.toThrow("fixture stopped at Git handoff");
  const display = () => registry.listThreads({ backend: "codex", callerReason: "federation-navigation-query" });
  try {
    await client.getInitializeResult();
    const target = { id: "target", name: "Active title", cwd: "/fixture/source", updatedAt: 1 };
    const existing = { ...target, id: "existing" };
    const activeRows = discoveredMembership ? [existing] : [target];
    const activeRequested = Promise.withResolvers<void>();
    const workerRequested = Promise.withResolvers<void>();
    const archiveRequests: string[] = [];
    let archiveTitle = "Prior archive title";
    let holdWorker = false;
    transport.listReply = ({ archived, sourceKinds }) => {
      if (archived) {
        archiveRequests.push(archiveTitle);
        if (archiveTitle === "Prior archive title") transport.holdNextListing(true);
        return { result: { data: [{ ...target, name: archiveTitle, updatedAt: 2 }], nextCursor: null } };
      }
      if (sourceKinds?.includes("subAgentThreadSpawn")) {
        if (holdWorker) {
          holdWorker = false;
          transport.holdNextListing(false);
          workerRequested.resolve();
        }
        return { result: { data: [], nextCursor: null } };
      }
      if (holdWorker) activeRequested.resolve();
      return { result: { data: activeRows, nextCursor: null } };
    };
    if (discoveredMembership) {
      await handoff(existing.id);
      // The next workspace read adds an ID to the last complete inventory.
      clock.mockReturnValue(started + 301_000);
      activeRows.push(target);
    }
    holdWorker = true;
    transport.holdNextListing(false);
    const workspace = handoff(target.id);
    await activeRequested.promise;
    let pendingDisplay: ReturnType<typeof display> | undefined;
    for (const step of steps) {
      if (step === "display") pendingDisplay = display();
      if (step === "active") {
        transport.releaseListings(false);
        await workerRequested.promise;
      }
      if (step === "workers") {
        // The provider already has the new membership when it releases the
        // workers. A replacement walk can beat the caller's workspace result.
        if (discoveredMembership) archiveTitle = "Current archive title";
        transport.releaseListings(false);
        await workspace;
      }
      if (step === "restore") {
        archiveTitle = "Current archive title";
        transport.emitNotification({ method: "thread/unarchived", params: { threadId: "other-thread" } });
        await restoreSeen.promise;
      }
      await flushAsync();
      await flushAsync();
    }
    expect((await pendingDisplay)?.some(({ id }) => id === target.id)).toBe(true);

    // Both demand and active pages must arrive before the generation changes
    // to start the old walk. The old response is held through that change.
    const fence = steps.indexOf(discoveredMembership ? "workers" : "restore");
    const startsOldWalk = Math.max(steps.indexOf("active"), steps.indexOf("display")) < fence;
    const startsCurrentWalk = discoveredMembership;
    const initialRequests = [
      ...(startsOldWalk ? ["Prior archive title"] : []),
      ...(startsCurrentWalk ? ["Current archive title"] : []),
    ];
    expect(archiveRequests).toEqual(initialRequests);
    transport.releaseListings(true);
    await flushAsync();
    const cachedTitle = async () => (await client.listThreads({
      enrichDirectories: false, cacheOnlyArchivedMetadata: true,
    })).find(({ id }) => id === target.id)?.title;
    expect(await cachedTitle()).toBe(startsCurrentWalk ? "Current archive title" : target.name);

    await display();
    await flushAsync();
    expect(await cachedTitle()).toBe("Current archive title");
    expect(archiveRequests).toEqual([
      ...(startsOldWalk ? ["Prior archive title"] : []), "Current archive title",
    ]);
  } finally {
    clock.mockRestore();
    unsubscribe();
    transport.releaseListings();
    await registry.close();
  }
}

it("replaces an in-flight display walk when its own listing adds active membership", async () => {
  await checkArchiveSchedule(["display", "active", "workers"]);
});

it("publishes archive metadata only from the current generation across display and Codex reply orderings", async () => {
  await fc.assert(fc.asyncProperty(archiveSchedule, checkArchiveSchedule), { numRuns: 5 });
});
