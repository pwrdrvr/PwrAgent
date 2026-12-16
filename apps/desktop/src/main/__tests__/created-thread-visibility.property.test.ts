import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTestDesktopBackendRegistry as createDesktopBackendRegistry, createDeferred, expectedDir, MockBackendClient, rememberCollapsedDirectoryWithPinnedThread } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

async function assertWorktreePlacement(options: {
  cachedFold: boolean | undefined;
  finalFold: boolean;
  ordinaryRank: number;
  peerFirst?: boolean;
  operatorRank?: string;
  groupedCheckout?: boolean;
}): Promise<void> {
  const temp = createTempStateDb("pwragent-worktree-visibility-");
  const db = StateDb.open(temp.dbPath);
  const viewerDb = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const viewer = new SqliteOverlayStore(viewerDb);
  const directoryPath = expectedDir(path.join(os.tmpdir(), "example-project"));
  const directoryKey = `directory:${directoryPath}`;
  const repositoryPath = options.groupedCheckout
    ? expectedDir(path.join(os.tmpdir(), "secondary-checkout"))
    : directoryPath;
  const checkout = expectedDir(path.join(os.tmpdir(), "example-worktrees", "new-checkout"));
  const backend = "codex";
  const threadId = "new-worktree-thread";
  const keptRank = "-1099511627776";
  const client = new MockBackendClient({ threads: [] });
  const submitted = createDeferred<void>();
  const accepted = createDeferred<{ threadId: string }>();
  vi.spyOn(client, "startThread").mockImplementation(() => {
    submitted.resolve();
    return accepted.promise;
  });
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    overlayStore: store,
    gitDirectoryService: {
      prepareLaunchpadWorkspace: async () => ({
        cwd: checkout,
        repositoryPath,
        workMode: "worktree",
      }),
    } as never,
  });
  try {
    await store.setThreadPin({ backend, threadId: "keep-at-top", pinnedRank: keptRank });
    await store.setThreadPin({ backend, threadId: "thread-pinned", pinnedRank: "1024" });
    if (options.groupedCheckout) {
      store.setProjectCheckoutGroup({
        projectPath: directoryPath, previousPaths: [],
        group: { preferredPath: directoryPath, paths: [directoryPath, repositoryPath], repositoryKey: "github.com/example/project" },
      });
    }
    if (options.cachedFold !== undefined) {
      await store.setDirectoryThreadsCollapsed({ directoryKey, collapsed: options.cachedFold });
      rememberCollapsedDirectoryWithPinnedThread({
        registry, directoryKey, directoryPath, collapsed: options.cachedFold,
        unpinnedThreadIds: ["existing-unpinned"],
      });
    }

    // Clean, ungrouped local handoffs use this start path without a directory key.
    const creation = registry.startThread({ backend, cwd: repositoryPath, workMode: "worktree" });
    await Promise.race([submitted.promise, creation]);
    // A different process can commit either change while provider acceptance
    // is pending, before this owner receives a fresh navigation projection.
    await viewer.setDirectoryThreadsCollapsed({ directoryKey, collapsed: options.finalFold });
    await viewer.setThreadPin({ backend, threadId: "thread-pinned", pinnedRank: String(options.ordinaryRank) });
    const peerRank = options.ordinaryRank - 2048;
    if (options.peerFirst) {
      const ref = buildFederatedThreadRef({ backend, instanceId: "another-instance", threadId: "peer-pin" });
      await viewer.addRemoteThreadPin({ ref, instanceLabel: "Another instance" });
      await viewer.setRemoteThreadLocalPin({ ref, pinnedRank: String(peerRank) });
    }
    if (options.operatorRank) {
      await viewer.setThreadPin({ backend, threadId, pinnedRank: options.operatorRank });
    }
    accepted.resolve({ threadId });

    const result = await creation;
    const stored = await store.getThreadOverlayState({ backend, threadId });
    expect(result.pinnedRank).toBe(stored?.pinnedRank);
    if (options.operatorRank) {
      expect(stored?.pinnedRank).toBe(options.operatorRank);
    } else if (options.finalFold) {
      expect(stored?.pinnedRank).toBeDefined();
      expect(Number(stored?.pinnedRank)).toBeGreaterThan(Number(keptRank));
      expect(Number(stored?.pinnedRank)).toBeLessThan(options.peerFirst ? peerRank : options.ordinaryRank);
    } else {
      expect(stored?.pinnedRank).toBeUndefined();
    }
  } finally {
    accepted.resolve({ threadId });
    await registry.close();
    viewerDb.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}

it("pins a clean handoff into a collapsed project before any navigation snapshot has arrived", async () => {
  await assertWorktreePlacement({ cachedFold: undefined, finalFold: true, ordinaryRank: -1024 });
});

it("reads the preferred checkout's fold for a cold handoff from a secondary checkout", async () => {
  await assertWorktreePlacement({ cachedFold: undefined, finalFold: true, ordinaryRank: 0, groupedCheckout: true });
});

it("prepends against a pin order changed while the new worktree thread starts", async () => {
  await assertWorktreePlacement({ cachedFold: true, finalFold: true, ordinaryRank: -1024 });
});

it("keeps the rank of a thread explicitly pinned before creation finalizes", async () => {
  await assertWorktreePlacement({ cachedFold: true, finalFold: true, ordinaryRank: -1024, operatorRank: "2048" });
});

it("places worktree roots according to the saved fold and pin order at acceptance", async () => {
  await fc.assert(fc.asyncProperty(
    fc.option(fc.boolean(), { nil: undefined }),
    fc.boolean(),
    fc.integer({ min: -100_000, max: 100_000 }),
    fc.boolean(),
    fc.boolean(),
    (cachedFold, finalFold, ordinaryRank, peerFirst, groupedCheckout) =>
      assertWorktreePlacement({ cachedFold, finalFold, ordinaryRank, peerFirst, groupedCheckout }),
  ), { numRuns: 8 });
});

async function assertChildPlacement(options: {
  parentLocation: "same" | "elsewhere" | "unknown";
  staleProject: boolean;
  syntheticKey: boolean;
  directoryCollapsed?: boolean;
  hasPinnedRoot?: boolean;
  nestedParent?: boolean;
}): Promise<void> {
  const directoryCollapsed = options.directoryCollapsed ?? true;
  const hasPinnedRoot = options.hasPinnedRoot ?? true;
  const nestedParent = options.nestedParent ?? false;
  const temp = createTempStateDb("pwragent-child-visibility-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const directoryPath = expectedDir(path.join(os.tmpdir(), "example-child-project"));
  const directoryKey = `directory:${directoryPath}`;
  const otherPath = expectedDir(path.join(os.tmpdir(), "unrelated-project"));
  const parentPath = options.parentLocation === "same" ? directoryPath : otherPath;
  const pinned: AppServerThreadSummary = {
    id: "existing-root", source: "codex", title: "Existing root", titleSource: "explicit",
    linkedDirectories: [{ id: directoryPath, kind: "local", label: "project", path: directoryPath }],
  };
  const grandparent: AppServerThreadSummary = {
    ...pinned, id: "grandparent", title: "Grandparent",
    linkedDirectories: [{ id: parentPath, kind: "local", label: "parent project", path: parentPath }],
  };
  const parent: AppServerThreadSummary = {
    ...pinned, id: "parent", title: "Parent",
    ...(nestedParent ? { parentThreadId: grandparent.id, parentThreadBackend: "codex" as const } : {}),
    linkedDirectories: [{ id: parentPath, kind: "local", label: "parent project", path: parentPath }],
  };
  const knownParent = options.parentLocation !== "unknown";
  const allThreads = knownParent
    ? (nestedParent ? [pinned, grandparent, parent] : [pinned, parent])
    : [pinned];
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: allThreads }),
    overlayStore: store,
  });
  try {
    if (!options.staleProject && hasPinnedRoot) {
      await store.setThreadPin({ backend: "codex", threadId: pinned.id, pinnedRank: "1024" });
    }
    if (knownParent && nestedParent) {
      await store.setThreadParent({ backend: "codex", threadId: parent.id, parentThreadId: grandparent.id, parentThreadBackend: "codex" });
      await store.addLinkedDirectory({ backend: "codex", threadId: grandparent.id, directory: grandparent.linkedDirectories[0]! });
    }
    // An index can predate both the first pin and the arrival of a parent.
    const listed = knownParent && !options.staleProject ? allThreads : [pinned];
    registry.rememberNavigationVisibilityIndex(store.readNavigationQueryIndex({ backend: "all", threads: listed }));
    if (hasPinnedRoot) {
      await store.setThreadPin({ backend: "codex", threadId: pinned.id, pinnedRank: "1024" });
    }
    await store.setDirectoryThreadsCollapsed({ directoryKey, collapsed: directoryCollapsed });
    // An attachment alone cannot prove that an unobserved parent's primary
    // checkout is in another project.
    await store.addLinkedDirectory({ backend: "codex", threadId: parent.id, directory: parent.linkedDirectories[0]! });
    if (knownParent) {
      await store.setSubthreadsCollapsed({ backend: "codex", parentThreadId: parent.id, collapsed: true });
      if (nestedParent) {
        await store.setSubthreadsCollapsed({ backend: "codex", parentThreadId: grandparent.id, collapsed: true });
      }
    }
    if (options.parentLocation === "elsewhere") {
      // A provider observation can establish the parent's primary checkout
      // before the next sidebar projection arrives.
      await registry.listThreads({ backend: "codex" });
    }
    const result = await registry.startThread({
      backend: "codex", cwd: directoryPath, parentThreadId: parent.id,
      ...(options.syntheticKey ? { directoryKey: "subthread:codex:parent:same-worktree" } : {}),
    });
    const child = await store.getThreadOverlayState({ backend: "codex", threadId: result.threadId });
    const parentOverlay = await store.getThreadOverlayState({ backend: "codex", threadId: parent.id });
    const grandparentOverlay = nestedParent
      ? await store.getThreadOverlayState({ backend: "codex", threadId: grandparent.id })
      : undefined;
    const current = store.readNavigationQueryIndex({ backend: "all", threads: allThreads });
    const parentRendersHere = current.directories.find((directory) => directory.key === directoryKey)
      ?.threadKeys.includes("codex:parent");
    expect(child?.parentThreadId).toBe(parent.id);
    if (directoryCollapsed) {
      expect(Boolean(child?.pinnedRank)).toBe(knownParent && !parentRendersHere);
      const topOverlay = nestedParent ? grandparentOverlay : parentOverlay;
      expect(Boolean(topOverlay?.pinnedRank)).toBe(Boolean(parentRendersHere));
    } else {
      // A child whose parent is known to live elsewhere renders as a root here.
      // The only other root in that case is the fixture's existing-root. If
      // the directory index saw it pinned, the empty Unpinned section is hidden.
      const implicitFold = options.parentLocation === "elsewhere" && hasPinnedRoot && !options.staleProject;
      expect(child?.pinnedRank !== undefined).toBe(implicitFold);
      expect(parentOverlay?.pinnedRank).toBeUndefined();
      expect(grandparentOverlay?.pinnedRank).toBeUndefined();
    }
    if (parentRendersHere) {
      expect(parentOverlay?.subthreadsCollapsed).toBe(false);
      if (nestedParent) expect(grandparentOverlay?.subthreadsCollapsed).toBe(false);
    }
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}

it("resolves a synthetic sub-thread launchpad key to the parent project", async () => {
  await assertChildPlacement({ parentLocation: "same", staleProject: false, syntheticKey: true });
});

it("reveals a newly observed parent without pinning its nested child", async () => {
  await assertChildPlacement({ parentLocation: "same", staleProject: true, syntheticKey: false });
});

it("uncollapses a collapsed parent tray when a child starts in an expanded directory", async () => {
  await assertChildPlacement({
    parentLocation: "same", staleProject: false, syntheticKey: false, directoryCollapsed: false, hasPinnedRoot: true,
  });
});

it("uncollapses a collapsed parent tray in an expanded directory with no pinned roots", async () => {
  await assertChildPlacement({
    parentLocation: "same", staleProject: false, syntheticKey: false, directoryCollapsed: false, hasPinnedRoot: false,
  });
});

it("uncollapses a collapsed intermediate parent when a grandchild starts", async () => {
  await assertChildPlacement({
    parentLocation: "same", staleProject: false, syntheticKey: false, directoryCollapsed: false, hasPinnedRoot: true, nestedParent: true,
  });
});

it("pins a cross-project child when the only indexed root is pinned and Unpinned is empty", async () => {
  await assertChildPlacement({
    parentLocation: "elsewhere", staleProject: false, syntheticKey: false, directoryCollapsed: false, hasPinnedRoot: true,
  });
});

it("pins a child only when the owner can establish it renders outside its parent's project", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("same" as const, "elsewhere" as const, "unknown" as const), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
    (parentLocation, staleProject, syntheticKey, directoryCollapsed, hasPinnedRoot) =>
      assertChildPlacement({ parentLocation, staleProject, syntheticKey, directoryCollapsed, hasPinnedRoot }),
  ), { numRuns: 8 });
});

/**
 * A peer agent's `create_instance_thread` names its own thread as the
 * grouping parent. That parent renders in this owner's list only as a remote
 * pin; without one, the child is a top-level row here and follows the root
 * rule, or it disappears into a collapsed Unpinned section (PWR-568 M4 Quinn
 * Timer Lab, Scratch, on the M4).
 */
async function assertPeerParentPlacement(parentPinnedHere: boolean): Promise<void> {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-peer-parent-visibility-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const directoryPath = expectedDir(path.join(os.tmpdir(), "example-peer-child-project"));
  const directoryKey = `directory:${directoryPath}`;
  const peerParent = { backend: "codex" as const, instanceId: "peer-instance", threadId: "peer-parent" };
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore: store,
  });
  try {
    await store.setThreadPin({ backend: "codex", threadId: "existing-pin", pinnedRank: "1024" });
    await store.setDirectoryThreadsCollapsed({ directoryKey, collapsed: true });
    if (parentPinnedHere) {
      await store.addRemoteThreadPin({ ref: buildFederatedThreadRef(peerParent), instanceLabel: "Peer" });
    }
    const { result, writes } = await measureSqliteWrites(() => registry.startThread({
      backend: "codex", cwd: directoryPath,
      parentThreadId: peerParent.threadId, parentThreadBackend: "codex", parentThreadInstanceId: peerParent.instanceId,
    }));
    if (!parentPinnedHere) {
      expectSqliteWriteBudget({
        scenario: "peer-parent-collapsed-project-thread-creation",
        note: "A peer agent's new thread into a collapsed project, with its parent link and automatic pin. At 100 starts/day, about 7 MB/day. No idle writes.",
        writes,
      });
    }
    const child = await store.getThreadOverlayState({ backend: "codex", threadId: result.threadId });
    expect(child?.parentThreadInstanceId).toBe(peerParent.instanceId);
    expect(Boolean(child?.pinnedRank)).toBe(!parentPinnedHere);
    expect(result.pinnedRank).toBe(child?.pinnedRank);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  }
}

it("pins a child of a peer's thread into a collapsed project when that parent does not render here", async () => {
  await assertPeerParentPlacement(false);
});

it("leaves a child of a peer's thread unpinned when this owner renders the parent", async () => {
  await assertPeerParentPlacement(true);
});

it("treats a parent named by this owner's own instance id as local", async () => {
  const temp = createTempStateDb("pwragent-own-instance-parent-visibility-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const directoryPath = expectedDir(path.join(os.tmpdir(), "example-own-instance-project"));
  const directoryKey = `directory:${directoryPath}`;
  const linkedDirectories = [{ id: directoryPath, kind: "local" as const, label: "project", path: directoryPath }];
  const threads: AppServerThreadSummary[] = ["existing-root", "parent"].map((id) => ({
    id, source: "codex", title: id, titleSource: "explicit", linkedDirectories,
  }));
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads }),
    overlayStore: store,
  });
  registry.setLocalFederationInstanceId(() => "this-instance");
  try {
    await store.setThreadPin({ backend: "codex", threadId: "existing-root", pinnedRank: "1024" });
    registry.rememberNavigationVisibilityIndex(store.readNavigationQueryIndex({ backend: "all", threads }));
    await store.setDirectoryThreadsCollapsed({ directoryKey, collapsed: true });
    const result = await registry.startThread({
      backend: "codex", cwd: directoryPath,
      parentThreadId: "parent", parentThreadBackend: "codex", parentThreadInstanceId: "this-instance",
    });
    const child = await store.getThreadOverlayState({ backend: "codex", threadId: result.threadId });
    const parent = await store.getThreadOverlayState({ backend: "codex", threadId: "parent" });
    // The parent renders here, so its group is revealed and the nested child
    // never takes a pin it has no control to remove.
    expect({ childPin: child?.pinnedRank, parentPinned: Boolean(parent?.pinnedRank) })
      .toEqual({ childPin: undefined, parentPinned: true });
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

async function checkCreationWithHiddenRoot(mode: "child-of-settled" | "wake-before-acceptance") {
  const temp = createTempStateDb("pwragent-hidden-root-creation-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const cwd = expectedDir(path.join(os.tmpdir(), "pwragent-hidden-root-creation"));
  const directoryKey = `directory:${cwd}`;
  const backend = "codex";
  const hidden = { backend, threadId: "hidden-root" } as const;
  const created = { threadId: "new-thread" };
  const now = Date.now();
  const threads: AppServerThreadSummary[] = ["existing-pin", hidden.threadId].map((id) => ({
    id, source: backend, title: id, titleSource: "explicit",
    linkedDirectories: [{ id: directoryKey, kind: "local", label: "Project", path: cwd }],
  }));
  const client = new MockBackendClient({ threads });
  const submitted = createDeferred<void>();
  const accepted = createDeferred<typeof created>();
  vi.spyOn(client, "startThread").mockImplementation(() => {
    submitted.resolve();
    return accepted.promise;
  });
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store });
  try {
    await store.setThreadPin({ backend, threadId: "existing-pin", pinnedRank: "1024" });
    await store.setDirectoryThreadsCollapsed({ directoryKey, collapsed: false });
    if (mode === "child-of-settled") {
      store.setThreadsSettled({ threads: [hidden], settled: true, at: now });
    } else {
      store.setThreadsSnoozed({ threads: [hidden], snoozedUntil: now + 60_000, at: now });
    }
    registry.rememberNavigationVisibilityIndex(store.readNavigationQueryIndex({ backend: "all", threads }));

    const creation = registry.startThread({ backend, cwd,
      ...(mode === "child-of-settled" ? { parentThreadId: hidden.threadId } : {}),
    });
    await Promise.race([submitted.promise, creation]);
    if (mode === "wake-before-acceptance") {
      // The placement is durable before acceptance while the last sidebar
      // observation still describes the root as Snoozed.
      store.setThreadsSnoozed({ threads: [hidden], at: now + 1 });
    }
    accepted.resolve(created);

    const result = await creation;
    const parent = await store.getThreadOverlayState(hidden);
    const child = await store.getThreadOverlayState({ backend, threadId: result.threadId });
    expect({ returnedPin: result.pinnedRank, newThreadPin: child?.pinnedRank, parentPin: parent?.pinnedRank,
      settledAt: parent?.settledAt, snoozedUntil: parent?.snoozedUntil, parentThreadId: child?.parentThreadId })
      .toEqual({ returnedPin: undefined, newThreadPin: undefined, parentPin: undefined, snoozedUntil: undefined,
        settledAt: mode === "child-of-settled" ? now : undefined,
        parentThreadId: mode === "child-of-settled" ? hidden.threadId : undefined });
  } finally {
    accepted.resolve(created);
    await registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}

it("keeps a settled root settled when a child joins its tray under an implicit fold", async () => {
  await checkCreationWithHiddenRoot("child-of-settled");
});

it("checks a root that wakes during creation before the sidebar refreshes", async () => {
  await checkCreationWithHiddenRoot("wake-before-acceptance");
});

it("budgets a cold start into a project with a saved collapsed fold", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-cold-creation-visibility-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const cwd = expectedDir(path.join(os.tmpdir(), "example-cold-project"));
  const registry = createDesktopBackendRegistry({ codexClient: new MockBackendClient({ threads: [] }), overlayStore: store });
  try {
    await store.setThreadPin({ backend: "codex", threadId: "existing-pin", pinnedRank: "1024" });
    await store.setDirectoryThreadsCollapsed({ directoryKey: `directory:${cwd}`, collapsed: true });
    const { result, writes } = await measureSqliteWrites(() => registry.startThread({ backend: "codex", cwd }));
    expect(result.pinnedRank).toBe("0");
    expectSqliteWriteBudget({
      scenario: "cold-collapsed-project-thread-creation",
      note: "One new thread, including its automatic pin with no navigation snapshot. At 100 starts/day, about 5.4 MB/day. No idle writes.",
      writes,
    });
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  }
});
