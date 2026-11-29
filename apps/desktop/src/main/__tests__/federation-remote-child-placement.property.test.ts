import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { sortSubthreadSummaries } from "@pwragent/shared/subthreads";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { createSubthreadTrays } from "../../renderer/src/features/navigation/subthread-trays";

const LOCAL_INSTANCE = "pwr_local";
const PEER_INSTANCE = "pwr_peer";

type RemotePlacementCommand =
  | { kind: "local_child"; parentIndex: number; backend: "codex" | "claude" }
  | { kind: "mount_remote_child"; parentIndex: number; backend: "codex" | "claude" }
  | { kind: "remount_remote_child"; remoteIndex: number }
  | { kind: "refresh_remote_snapshot"; remoteIndex: number }
  | { kind: "unpin_remote_child"; remoteIndex: number }
  | { kind: "repin_remote_child"; remoteIndex: number }
  | { kind: "reparent_remote_child"; remoteIndex: number; parentIndex: number }
  | { kind: "move_child"; parentIndex: number; fromIndex: number; anchorIndex: number; placement: "before" | "after" };

const backendArb = fc.constantFrom("codex" as const, "claude" as const);

const commandArb: fc.Arbitrary<RemotePlacementCommand> = fc.oneof(
  fc.record({ kind: fc.constant("local_child" as const), parentIndex: fc.integer({ min: 0, max: 1 }), backend: backendArb }),
  fc.record({ kind: fc.constant("mount_remote_child" as const), parentIndex: fc.integer({ min: 0, max: 1 }), backend: backendArb }),
  fc.record({ kind: fc.constant("remount_remote_child" as const), remoteIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({ kind: fc.constant("refresh_remote_snapshot" as const), remoteIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({ kind: fc.constant("unpin_remote_child" as const), remoteIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({ kind: fc.constant("repin_remote_child" as const), remoteIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({
    kind: fc.constant("reparent_remote_child" as const),
    remoteIndex: fc.integer({ min: 0, max: 5 }),
    parentIndex: fc.integer({ min: 0, max: 1 }),
  }),
  fc.record({
    kind: fc.constant("move_child" as const),
    parentIndex: fc.integer({ min: 0, max: 1 }),
    fromIndex: fc.integer({ min: 0, max: 4 }),
    anchorIndex: fc.integer({ min: 0, max: 4 }),
    placement: fc.constantFrom("before" as const, "after" as const),
  }),
);

type Scenario = {
  seedLegacyUnrankedRemote: boolean;
  commands: RemotePlacementCommand[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  seedLegacyUnrankedRemote: fc.boolean(),
  commands: fc.array(commandArb, { minLength: 1, maxLength: 14, size: "max" }),
});

type RemoteRecord = {
  id: string;
  backend: "codex" | "claude";
  parentId: string;
  createdAt: number;
  mounted: boolean;
};

async function replayRemotePlacement(scenario: Scenario) {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const localProviders = new Map<string, AppServerThreadSummary>();
  const localRoots: Array<{ id: string; backend: AppServerBackendKind }> = [
    { id: "root-0", backend: "codex" },
    { id: "root-1", backend: "claude" },
  ];
  const backendOf = new Map<string, AppServerBackendKind>();
  let nextCreatedAt = 10;
  let nextLocalId = 0;
  let nextRemoteId = 0;

  const modelChildren = new Map<string, string[]>(localRoots.map(({ id }) => [id, []]));
  const remotes: RemoteRecord[] = [];

  for (const root of localRoots) {
    const createdAt = nextCreatedAt++;
    backendOf.set(root.id, root.backend);
    localProviders.set(root.id, {
      id: root.id,
      source: root.backend,
      title: root.id,
      titleSource: "explicit",
      createdAt,
      updatedAt: createdAt,
      linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
      threadStatus: "idle",
    });
  }

  const buildRemoteSummary = (remote: RemoteRecord, title = remote.id): NavigationThreadSummary => ({
    id: remote.id,
    source: remote.backend,
    title,
    titleSource: "explicit",
    createdAt: remote.createdAt,
    updatedAt: remote.createdAt,
    linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
    inbox: { inInbox: false },
    parentThreadId: remote.parentId,
    parentThreadBackend: backendOf.get(remote.parentId)!,
    parentThreadInstanceId: LOCAL_INSTANCE,
  });

  if (scenario.seedLegacyUnrankedRemote) {
    // Seed a remote child that was mounted before remote-child ranking existed
    // (live pin in remote_thread_pins, absent from root-0.subthreadOrder).
    const remote: RemoteRecord = {
      id: "legacy-remote",
      backend: "codex",
      parentId: "root-0",
      createdAt: nextCreatedAt++,
      mounted: true,
    };
    remotes.push(remote);
    await store.addRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: remote.backend, instanceId: PEER_INSTANCE, threadId: remote.id }),
      instanceLabel: "Peer Mac",
      pinnedVia: "child",
      summary: buildRemoteSummary(remote),
    });
    modelChildren.set("root-0", [remote.id]);
  }

  const projectRows = (threads: AppServerThreadSummary[]): NavigationThreadSummary[] =>
    store.readNavigationQueryThreads({ backend: "all", threads }).threads;
  const directories = (threads: NavigationThreadSummary[]) => ({
    directories: buildDirectorySummaries({ threads, launchpadsByKey: {} }),
  });

  const live = new LiveNavigationIndex({
    backend: "all",
    version: () => "0:0",
    changedKeys: () => [],
    sqlite: async (known) => structuredClone([...localProviders.values()].filter((row) => known.some((old) => old.id === row.id))),
    list: async () => ({ rows: structuredClone([...localProviders.values()]), coverage: { state: "complete" } }),
    join: async (inputRows, coverage) => {
      const threads = projectRows(inputRows);
      return { threads, coverage, ...directories(threads) };
    },
    cached: (_, id) => localProviders.get(id),
    projectRows: async (inputRows) => projectRows(inputRows),
    directories: async (threads) => directories(threads),
    inputKeys: () => new Set<string>(),
    retentionChanged: () => {},
    notify: vi.fn(),
    failed: (error) => { throw error; },
  });

  const emit = (backend: AppServerBackendKind, notification: AgentEvent["notification"]) => {
    live.event({ backend, notification });
  };

  const settle = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const index = await live.read();
      if (live.isCurrent(index)) return index;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error("LiveNavigationIndex did not settle");
  };

  const readViewerIndex = async () => {
    const base = await settle();
    const pins = await store.listRemoteThreadPins();
    const mountedPins: NavigationThreadSummary[] = pins.flatMap((pin) => {
      if (!pin.summary) return [];
      return [{
        ...pin.summary,
        federation: { ref: pin.ref, instanceLabel: pin.instanceLabel },
      }];
    });
    return appendViewerNavigationPins({ ...base, localInstanceId: LOCAL_INSTANCE }, mountedPins);
  };

  const readSidebarChildren = (index: Awaited<ReturnType<typeof readViewerIndex>>, parentId: string): string[] => {
    const parentRef = { backend: backendOf.get(parentId)!, threadId: parentId };
    const page = projectNavigationQuery({
      index,
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "children", parent: parentRef }, pageSize: 100 },
    });
    return page.entries.map((entry) => entry.row.id);
  };

  const readTrayOrder = (index: Awaited<ReturnType<typeof readViewerIndex>>, parentId: string): string[] => {
    const parentRow = index.threads.find((row) => row.id === parentId && !row.federation);
    if (!parentRow) return [];
    const byParent = new Map<string, NavigationThreadSummary[]>();
    for (const row of index.threads) {
      if (!row.parentThreadId) continue;
      if (row.parentThreadInstanceId && row.parentThreadInstanceId !== LOCAL_INSTANCE) continue;
      const key = buildThreadIdentityKey(row.parentThreadBackend ?? row.source, row.parentThreadId);
      byParent.set(key, [...(byParent.get(key) ?? []), row]);
    }
    const trays = createSubthreadTrays(byParent, [parentRow]);
    const parentKey = buildThreadIdentityKey(backendOf.get(parentId)!, parentId);
    return trays.directChildKeys(parentKey).map((key) => key.slice(key.lastIndexOf(":") + 1));
  };

  const readStoreOrder = async (parentId: string): Promise<string[]> => {
    const parentBackend = backendOf.get(parentId)!;
    const parentOverlay = await store.getThreadOverlayState({ backend: parentBackend, threadId: parentId });
    const children: Array<{ id: string; createdAt?: number }> = [];
    for (const row of localProviders.values()) {
      if (row.id === parentId) continue;
      const overlay = await store.getThreadOverlayState({ backend: row.source, threadId: row.id });
      if (overlay?.parentThreadId === parentId && (overlay.parentThreadBackend ?? row.source) === parentBackend) {
        children.push({ id: row.id, createdAt: row.createdAt });
      }
    }
    for (const pin of await store.listRemoteThreadPins()) {
      const summary = pin.summary;
      if (
        summary?.parentThreadId === parentId
        && (summary.parentThreadBackend ?? summary.source) === parentBackend
        && summary.parentThreadInstanceId === LOCAL_INSTANCE
      ) {
        children.push({ id: summary.id, createdAt: summary.createdAt });
      }
    }
    return sortSubthreadSummaries(parentOverlay ?? {}, children).map((child) => child.id);
  };

  const checkAll = async (label: string) => {
    const index = await readViewerIndex();
    for (const root of localRoots) {
      const expected = modelChildren.get(root.id) ?? [];
      expect({
        label,
        parentId: root.id,
        store: await readStoreOrder(root.id),
        liveQuery: readSidebarChildren(index, root.id),
        tray: readTrayOrder(index, root.id),
      }).toEqual({
        label,
        parentId: root.id,
        store: expected,
        liveQuery: expected,
        tray: expected,
      });
    }
  };

  const mountRemote = async (remote: RemoteRecord, title?: string) => {
    const updatedParents: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
    await store.addRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: remote.backend, instanceId: PEER_INSTANCE, threadId: remote.id }),
      instanceLabel: "Peer Mac",
      pinnedVia: "child",
      summary: buildRemoteSummary(remote, title),
      localInstanceId: LOCAL_INSTANCE,
      onLocalParentSubthreadOrderUpdated: (parent) => updatedParents.push(parent),
    });
    for (const parent of updatedParents) {
      emit(parent.backend, { method: "thread/subthreadOrder/updated", params: { parentThreadId: parent.parentThreadId } });
    }
    emit(remote.backend, {
      method: "navigation/remoteThreadPins/changed",
      params: { instanceId: PEER_INSTANCE, threadId: remote.id, pinned: true },
    });
  };

  try {
    await settle();
    await checkAll("initial");

    for (const [step, cmd] of scenario.commands.entries()) {
      if (cmd.kind === "local_child") {
        const root = localRoots[cmd.parentIndex % localRoots.length]!;
        const childId = `local-${nextLocalId++}`;
        const createdAt = nextCreatedAt++;
        backendOf.set(childId, cmd.backend);
        localProviders.set(childId, {
          id: childId,
          source: cmd.backend,
          title: childId,
          titleSource: "explicit",
          createdAt,
          updatedAt: createdAt,
          linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
          threadStatus: "idle",
        });
        await store.setThreadParent({
          backend: cmd.backend,
          threadId: childId,
          parentThreadId: root.id,
          parentThreadBackend: root.backend,
        });
        emit(cmd.backend, {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: root.id, parentThreadBackend: root.backend },
        });
        emit(cmd.backend, { method: "thread/started", params: { threadId: childId } });
        modelChildren.set(root.id, [childId, ...(modelChildren.get(root.id) ?? [])]);
        await checkAll(`${step}:local_child(${childId}->${root.id})`);
      } else if (cmd.kind === "mount_remote_child") {
        const root = localRoots[cmd.parentIndex % localRoots.length]!;
        const remote: RemoteRecord = {
          id: `remote-${nextRemoteId++}`,
          backend: cmd.backend,
          parentId: root.id,
          createdAt: nextCreatedAt++,
          mounted: true,
        };
        remotes.push(remote);
        await mountRemote(remote);
        modelChildren.set(root.id, [remote.id, ...(modelChildren.get(root.id) ?? [])]);
        await checkAll(`${step}:mount_remote_child(${remote.id}->${root.id})`);
      } else if (cmd.kind === "remount_remote_child") {
        const liveRemotes = remotes.filter((remote) => remote.mounted);
        if (!liveRemotes.length) continue;
        const remote = liveRemotes[cmd.remoteIndex % liveRemotes.length]!;
        await mountRemote(remote, `${remote.id}-remounted`);
        // Idempotent re-mount of an already-live pin under the same local parent
        // must preserve its existing position (even if unranked).
        await checkAll(`${step}:remount_remote_child(${remote.id})`);
      } else if (cmd.kind === "refresh_remote_snapshot") {
        const liveRemotes = remotes.filter((remote) => remote.mounted);
        if (!liveRemotes.length) continue;
        const remote = liveRemotes[cmd.remoteIndex % liveRemotes.length]!;
        await store.updateRemoteThreadPinSnapshots([{
          ref: buildFederatedThreadRef({ backend: remote.backend, instanceId: PEER_INSTANCE, threadId: remote.id }),
          instanceLabel: "Peer Mac",
          summary: buildRemoteSummary(remote, `${remote.id}-refreshed`),
        }]);
        emit(remote.backend, {
          method: "navigation/remoteThreadPins/changed",
          params: { instanceId: PEER_INSTANCE },
        });
        await checkAll(`${step}:refresh_remote_snapshot(${remote.id})`);
      } else if (cmd.kind === "unpin_remote_child") {
        const liveRemotes = remotes.filter((remote) => remote.mounted);
        if (!liveRemotes.length) continue;
        const remote = liveRemotes[cmd.remoteIndex % liveRemotes.length]!;
        await store.removeRemoteThreadPin({
          ref: buildFederatedThreadRef({ backend: remote.backend, instanceId: PEER_INSTANCE, threadId: remote.id }),
        });
        remote.mounted = false;
        emit(remote.backend, {
          method: "navigation/remoteThreadPins/changed",
          params: { instanceId: PEER_INSTANCE, threadId: remote.id, pinned: false },
        });
        modelChildren.set(remote.parentId, (modelChildren.get(remote.parentId) ?? []).filter((id) => id !== remote.id));
        await checkAll(`${step}:unpin_remote_child(${remote.id})`);
      } else if (cmd.kind === "repin_remote_child") {
        const unpinnedRemotes = remotes.filter((remote) => !remote.mounted);
        if (!unpinnedRemotes.length) continue;
        const remote = unpinnedRemotes[cmd.remoteIndex % unpinnedRemotes.length]!;
        remote.mounted = true;
        await mountRemote(remote);
        modelChildren.set(
          remote.parentId,
          [remote.id, ...(modelChildren.get(remote.parentId) ?? []).filter((id) => id !== remote.id)],
        );
        await checkAll(`${step}:repin_remote_child(${remote.id})`);
      } else if (cmd.kind === "reparent_remote_child") {
        const liveRemotes = remotes.filter((remote) => remote.mounted);
        if (!liveRemotes.length) continue;
        const remote = liveRemotes[cmd.remoteIndex % liveRemotes.length]!;
        const targetRoot = localRoots[cmd.parentIndex % localRoots.length]!;
        if (remote.parentId === targetRoot.id) continue;
        const oldParentId = remote.parentId;
        remote.parentId = targetRoot.id;
        await mountRemote(remote);
        modelChildren.set(oldParentId, (modelChildren.get(oldParentId) ?? []).filter((id) => id !== remote.id));
        modelChildren.set(
          targetRoot.id,
          [remote.id, ...(modelChildren.get(targetRoot.id) ?? []).filter((id) => id !== remote.id)],
        );
        await checkAll(`${step}:reparent_remote_child(${remote.id}:${oldParentId}->${targetRoot.id})`);
      } else if (cmd.kind === "move_child") {
        const parentsWithMultiple = localRoots.filter((root) => (modelChildren.get(root.id)?.length ?? 0) >= 2);
        if (!parentsWithMultiple.length) continue;
        const root = parentsWithMultiple[cmd.parentIndex % parentsWithMultiple.length]!;
        const siblings = modelChildren.get(root.id)!;
        const fromId = siblings[cmd.fromIndex % siblings.length]!;
        const anchorId = siblings[cmd.anchorIndex % siblings.length]!;
        if (fromId === anchorId) continue;
        const liveSiblings = siblings.map((id) => {
          const remote = remotes.find((entry) => entry.id === id);
          if (remote) {
            return { backend: remote.backend, id: remote.id, createdAt: remote.createdAt, ownerInstanceId: PEER_INSTANCE };
          }
          const local = localProviders.get(id)!;
          return { backend: local.source, id: local.id, createdAt: local.createdAt };
        });
        await store.updateSubthreadOrder({
          backend: root.backend,
          parentThreadId: root.id,
          children: liveSiblings,
          move: { threadId: fromId, anchorThreadId: anchorId, placement: cmd.placement },
        });
        emit(root.backend, { method: "thread/subthreadOrder/updated", params: { parentThreadId: root.id } });
        const next = siblings.filter((id) => id !== fromId);
        const anchorAt = next.indexOf(anchorId);
        next.splice(anchorAt + Number(cmd.placement === "after"), 0, fromId);
        modelChildren.set(root.id, next);
        await checkAll(`${step}:move_child(${fromId} ${cmd.placement} ${anchorId} in ${root.id})`);
      }
    }
  } finally {
    live.close();
    db.close();
  }
}

// Reported follow-up bug: mounting a new remote peer child under a local parent
// that already has ranked local siblings previously left the remote child
// unranked so it sorted at the bottom of the tray.
it("places a newly mounted remote peer child at the top above ranked local siblings", async () => {
  await replayRemotePlacement({
    seedLegacyUnrankedRemote: false,
    commands: [
      { kind: "local_child", parentIndex: 0, backend: "codex" },
      { kind: "local_child", parentIndex: 0, backend: "codex" },
      { kind: "mount_remote_child", parentIndex: 0, backend: "claude" },
    ],
  });
});

// Idempotency invariant: re-mounting an already-live unranked remote child
// under the same local parent must not yank it ahead of newer ranked siblings.
it("keeps an already-mounted unranked remote child in place on idempotent re-mount", async () => {
  await replayRemotePlacement({
    seedLegacyUnrankedRemote: true,
    commands: [
      { kind: "local_child", parentIndex: 0, backend: "codex" },
      { kind: "remount_remote_child", remoteIndex: 0 },
    ],
  });
});

// Reparent + unpin/repin invariant: re-pinning a revoked remote child places
// it at the top, and reparenting a remote child between local parents cleans
// the old parent and prepends into the new parent.
it("handles unpin/repin and reparenting a remote peer child between local parents", async () => {
  await replayRemotePlacement({
    seedLegacyUnrankedRemote: false,
    commands: [
      { kind: "mount_remote_child", parentIndex: 0, backend: "codex" },
      { kind: "local_child", parentIndex: 0, backend: "codex" },
      { kind: "unpin_remote_child", remoteIndex: 0 },
      { kind: "repin_remote_child", remoteIndex: 0 },
      { kind: "local_child", parentIndex: 1, backend: "claude" },
      { kind: "reparent_remote_child", remoteIndex: 0, parentIndex: 1 },
    ],
  });
});

it("keeps remote peer child placement consistent across mounts, refreshes, reorders, and reparents", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replayRemotePlacement), {
    numRuns: 5,
  });
});

// Scaling audit: mounting a remote peer child under a local parent (or an
// unrelated remote pin) must evict only the modified parent key from
// `navigationOverlayCache`, not trigger an O(N) full-table cache rebuild.
it("evicts only the affected local parent row from navigationOverlayCache regardless of profile size", async () => {
  const measureOverlayReloads = async (profileSize: number) => {
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    try {
      const threads: AppServerThreadSummary[] = Array.from({ length: profileSize }, (_, index) => ({
        id: `thread-${index}`,
        source: "codex",
        title: `Thread ${index}`,
        titleSource: "explicit",
        createdAt: index + 1,
        updatedAt: index + 1,
        linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
        threadStatus: "idle",
      }));
      await store.setThreadParent({ backend: "codex", threadId: "thread-1", parentThreadId: "thread-0" });
      // Warm navigationOverlayCache with all N rows.
      store.readNavigationQueryThreads({ backend: "all", threads });
      const cache = (store as unknown as {
        navigationOverlayCache?: { rows: Map<string, string | null> };
      }).navigationOverlayCache;
      expect(cache?.rows.size).toBe(profileSize);

      // 1) Mounting an unrelated remote pin must touch 0 cached rows and emit 0 parent updates.
      const unrelatedParentUpdates: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
      await store.addRemoteThreadPin({
        ref: buildFederatedThreadRef({ backend: "codex", instanceId: PEER_INSTANCE, threadId: "remote-unrelated" }),
        instanceLabel: "Peer Mac",
        pinnedVia: "explicit",
        localInstanceId: LOCAL_INSTANCE,
        onLocalParentSubthreadOrderUpdated: (parent) => unrelatedParentUpdates.push(parent),
        summary: {
          id: "remote-unrelated",
          source: "codex",
          title: "Unrelated",
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
          parentThreadId: "other-peer-parent",
          parentThreadBackend: "codex",
          parentThreadInstanceId: PEER_INSTANCE,
        },
      });
      expect(unrelatedParentUpdates).toEqual([]);
      expect(cache?.rows.size).toBe(profileSize);

      // 2) Mounting a remote child under local thread-0 must evict ONLY thread-0
      // (leaving N - 1 cached rows warm, instead of wiping all N rows).
      const parentUpdates: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
      await store.addRemoteThreadPin({
        ref: buildFederatedThreadRef({ backend: "claude", instanceId: PEER_INSTANCE, threadId: "remote-child" }),
        instanceLabel: "Peer Mac",
        pinnedVia: "child",
        localInstanceId: LOCAL_INSTANCE,
        onLocalParentSubthreadOrderUpdated: (parent) => parentUpdates.push(parent),
        summary: {
          id: "remote-child",
          source: "claude",
          title: "Remote child",
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
          parentThreadId: "thread-0",
          parentThreadBackend: "codex",
          parentThreadInstanceId: LOCAL_INSTANCE,
        },
      });
      expect(parentUpdates).toEqual([{ backend: "codex", parentThreadId: "thread-0" }]);
      const evictedOnMount = profileSize - (cache?.rows.size ?? 0);
      // Next navigation read must reuse the N - 1 warm rows (same cache instance,
      // not a full-table wipe/rebuild) and reload only thread-0.
      const projected = store.readNavigationQueryThreads({ backend: "all", threads }).threads;
      const cacheAfterRead = (store as unknown as {
        navigationOverlayCache?: { rows: Map<string, string | null> };
      }).navigationOverlayCache;
      expect(cacheAfterRead).toBe(cache);
      expect(projected.find((row) => row.id === "thread-0")?.subthreadOrder)
        .toEqual(["remote-child", "thread-1"]);
      expect(cache?.rows.size).toBe(profileSize);
      return evictedOnMount;
    } finally {
      db.close();
    }
  };

  expect(await measureOverlayReloads(200)).toBe(1);
  expect(await measureOverlayReloads(800)).toBe(1);
});
