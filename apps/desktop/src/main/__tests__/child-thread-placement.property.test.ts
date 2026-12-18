import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { insertSubthreadIdAfter, sortSubthreadSummaries } from "@pwragent/shared/subthreads";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { ProviderThreadSnapshotStore } from "../storage/provider-thread-snapshot-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { interleaveStartingSubthreads } from "../../renderer/src/features/navigation/StartingThreadRow";
import { createSubthreadTrays } from "../../renderer/src/features/navigation/subthread-trays";
import type { PendingLaunchpadCreation } from "../../renderer/src/lib/useThreadNavigation";

type PlacementCommand =
  | { kind: "todo_subthread"; parentIndex: number; backend: "codex" | "claude" }
  | { kind: "todo_sibling"; sourceIndex: number; backend: "codex" | "claude" }
  | { kind: "handoff_child"; parentIndex: number; backend: "codex" | "claude" }
  | { kind: "launchpad_insert_after"; sourceIndex: number }
  | { kind: "attach_parent"; childIndex: number; parentIndex: number }
  | { kind: "detach_parent"; childIndex: number }
  | { kind: "move_child"; parentIndex: number; fromIndex: number; anchorIndex: number; placement: "before" | "after" }
  | { kind: "archive_promote"; targetIndex: number };

const backendArb = fc.constantFrom("codex" as const, "claude" as const);

const commandArb: fc.Arbitrary<PlacementCommand> = fc.oneof(
  fc.record({ kind: fc.constant("todo_subthread" as const), parentIndex: fc.integer({ min: 0, max: 5 }), backend: backendArb }),
  fc.record({ kind: fc.constant("todo_sibling" as const), sourceIndex: fc.integer({ min: 0, max: 5 }), backend: backendArb }),
  fc.record({ kind: fc.constant("handoff_child" as const), parentIndex: fc.integer({ min: 0, max: 5 }), backend: backendArb }),
  fc.record({ kind: fc.constant("launchpad_insert_after" as const), sourceIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({
    kind: fc.constant("attach_parent" as const),
    childIndex: fc.integer({ min: 0, max: 5 }),
    parentIndex: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({ kind: fc.constant("detach_parent" as const), childIndex: fc.integer({ min: 0, max: 5 }) }),
  fc.record({
    kind: fc.constant("move_child" as const),
    parentIndex: fc.integer({ min: 0, max: 3 }),
    fromIndex: fc.integer({ min: 0, max: 4 }),
    anchorIndex: fc.integer({ min: 0, max: 4 }),
    placement: fc.constantFrom("before" as const, "after" as const),
  }),
  fc.record({ kind: fc.constant("archive_promote" as const), targetIndex: fc.integer({ min: 0, max: 5 }) }),
);

type Scenario = {
  seedUnrankedChildren: number;
  commands: PlacementCommand[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  seedUnrankedChildren: fc.integer({ min: 0, max: 2 }),
  commands: fc.array(commandArb, { minLength: 1, maxLength: 16, size: "max" }),
});

function makePendingRow(params: {
  id: string;
  backend: AppServerBackendKind;
  parentId: string;
  parentBackend: AppServerBackendKind;
  sourceId?: string;
  sourceBackend?: AppServerBackendKind;
}): PendingLaunchpadCreation {
  return {
    operationId: `start-${params.id}`,
    submittedAt: 1,
    selectionKey: `pending-thread-start:${params.id}`,
    setupProgressKey: `start-${params.id}`,
    directoryKey: "directory:/project",
    directoryLabel: "Project",
    launchpad: {
      backend: params.backend,
      executionMode: "default",
      directoryKey: "directory:/project",
      directoryKind: "directory",
      directoryLabel: "Project",
      directoryPath: "/project",
      prompt: "",
      workMode: "local",
      createdAt: 1,
      updatedAt: 1,
    },
    parentThreadKey: buildThreadIdentityKey(params.parentBackend, params.parentId),
    ...(params.sourceId
      ? { sourceThreadKey: buildThreadIdentityKey(params.sourceBackend ?? params.parentBackend, params.sourceId) }
      : {}),
    selectable: true,
    title: params.id,
    input: [],
  };
}

async function replayPlacement(scenario: Scenario) {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const snapshots = new ProviderThreadSnapshotStore(db);
  const providers = new Map<string, AppServerThreadSummary>();
  const archived = new Set<string>();
  const changedOverlays: string[] = [];
  let nextCreatedAt = 10;
  let nextId = 0;

  const backendOf = new Map<string, AppServerBackendKind>();
  const syncSnapshots = () => {
    for (const backend of ["codex", "claude"] as const) {
      const threads = [...providers.values()].filter((row) => row.source === backend && !archived.has(row.id));
      snapshots.replace({ backend, observedAt: nextCreatedAt, threads });
    }
  };

  const addProviderThread = (id: string, backend: AppServerBackendKind = "codex") => {
    const createdAt = nextCreatedAt++;
    backendOf.set(id, backend);
    providers.set(id, {
      id,
      source: backend,
      title: id,
      titleSource: "explicit",
      createdAt,
      updatedAt: createdAt,
      linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
      threadStatus: "idle",
    });
    syncSnapshots();
    return createdAt;
  };

  // Oracle model state
  const liveIds: string[] = [];
  const modelParent = new Map<string, string | undefined>();
  const modelChildren = new Map<string, string[]>();

  const isAncestor = (candidateAncestor: string, node: string): boolean => {
    let cursor = modelParent.get(node);
    while (cursor) {
      if (cursor === candidateAncestor) return true;
      cursor = modelParent.get(cursor);
    }
    return false;
  };

  const modelRegister = (id: string) => {
    liveIds.push(id);
    modelParent.set(id, undefined);
    modelChildren.set(id, []);
  };

  const modelAttach = (childId: string, parentId: string, insertAfterSource?: string) => {
    const oldParent = modelParent.get(childId);
    if (oldParent && oldParent !== parentId) {
      modelChildren.set(oldParent, (modelChildren.get(oldParent) ?? []).filter((id) => id !== childId));
    }
    modelParent.set(childId, parentId);
    const siblings = modelChildren.get(parentId) ?? [];
    if (insertAfterSource !== undefined) {
      modelChildren.set(parentId, insertSubthreadIdAfter(siblings, insertAfterSource, childId));
    } else if (!siblings.includes(childId)) {
      modelChildren.set(parentId, [childId, ...siblings]);
    }
  };

  const modelDetach = (childId: string) => {
    const oldParent = modelParent.get(childId);
    if (!oldParent) return;
    modelChildren.set(oldParent, (modelChildren.get(oldParent) ?? []).filter((id) => id !== childId));
    modelParent.set(childId, undefined);
  };

  // Seed two root threads
  addProviderThread("root-0", "codex");
  modelRegister("root-0");
  addProviderThread("root-1", "claude");
  modelRegister("root-1");

  // Optionally seed legacy unranked children under root-0 (parent.subthreadOrder = [])
  for (let i = 0; i < scenario.seedUnrankedChildren; i++) {
    const id = `legacy-${i}`;
    addProviderThread(id, "codex");
    modelRegister(id);
    await store.setThreadParent({ backend: "codex", threadId: id, parentThreadId: "root-0", parentThreadBackend: "codex" });
    modelAttach(id, "root-0");
  }
  if (scenario.seedUnrankedChildren > 0) {
    // Clear subthreadOrder to simulate legacy children ranked only by createdAt (newest-first).
    await store.updateSubthreadOrder({ backend: "codex", parentThreadId: "root-0", threadIds: [] });
  }

  const rows = () => [...providers.values()].filter((row) => !archived.has(row.id));
  const projectRows = (threads: AppServerThreadSummary[]): NavigationThreadSummary[] =>
    store.readNavigationQueryThreads({ backend: "all", threads }).threads;
  const directories = (threads: NavigationThreadSummary[]) => ({
    directories: buildDirectorySummaries({ threads, launchpadsByKey: {} }),
  });

  const live = new LiveNavigationIndex({
    backend: "all",
    version: () => `0:${changedOverlays.length}`,
    changedKeys: (before) => changedOverlays.slice(Number(before.split(":")[1])),
    sqlite: async (known) => structuredClone(rows().filter((row) => known.some((old) => old.id === row.id))),
    list: async () => ({ rows: structuredClone(rows()), coverage: { state: "complete" } }),
    join: async (inputRows, coverage) => {
      const threads = projectRows(inputRows);
      return { threads, coverage, ...directories(threads) };
    },
    cached: (_, id) => providers.get(id),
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

  const readSidebarChildren = (index: Awaited<ReturnType<typeof settle>>, parentId: string): string[] => {
    const parentRef = { backend: backendOf.get(parentId)!, threadId: parentId };
    const page = projectNavigationQuery({
      index,
      request: { protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "children", parent: parentRef }, pageSize: 100 },
    });
    return page.entries.map((entry) => entry.row.id);
  };

  const readTrayOrder = (index: Awaited<ReturnType<typeof settle>>, parentId: string): string[] => {
    const parentRow = index.threads.find((row) => row.id === parentId);
    if (!parentRow) return [];
    const byParent = new Map<string, NavigationThreadSummary[]>();
    for (const row of index.threads) {
      if (!row.parentThreadId) continue;
      const key = buildThreadIdentityKey(row.parentThreadBackend ?? row.source, row.parentThreadId);
      byParent.set(key, [...(byParent.get(key) ?? []), row]);
    }
    const trays = createSubthreadTrays(byParent, [parentRow]);
    const parentKey = buildThreadIdentityKey(backendOf.get(parentId)!, parentId);
    return trays.directChildKeys(parentKey).map((key) => key.slice(key.indexOf(":") + 1));
  };

  const readStoreOrder = async (parentId: string): Promise<string[]> => {
    const parentBackend = backendOf.get(parentId)!;
    const parentOverlay = await store.getThreadOverlayState({ backend: parentBackend, threadId: parentId });
    const directChildren: AppServerThreadSummary[] = [];
    for (const id of liveIds) {
      const overlay = await store.getThreadOverlayState({ backend: backendOf.get(id)!, threadId: id });
      if (overlay?.parentThreadId === parentId && (overlay.parentThreadBackend ?? backendOf.get(id)) === parentBackend) {
        directChildren.push(providers.get(id)!);
      }
    }
    return sortSubthreadSummaries(parentOverlay ?? {}, directChildren).map((row) => row.id);
  };

  const checkAll = async (label: string) => {
    const index = await settle();
    for (const parentId of liveIds) {
      const expected = modelChildren.get(parentId) ?? [];
      expect({
        label,
        parentId,
        store: await readStoreOrder(parentId),
        liveQuery: readSidebarChildren(index, parentId),
        tray: readTrayOrder(index, parentId),
      }).toEqual({
        label,
        parentId,
        store: expected,
        liveQuery: expected,
        tray: expected,
      });
    }
  };

  const checkStartingSlot = async (
    parentId: string,
    childId: string,
    childBackend: AppServerBackendKind,
    sourceId?: string,
  ) => {
    const beforeIndex = await settle();
    const beforeChildren = readTrayOrder(beforeIndex, parentId);
    const parentBackend = backendOf.get(parentId)!;
    const parentKey = buildThreadIdentityKey(parentBackend, parentId);
    const beforeSummaries = beforeChildren.map((id) => beforeIndex.threads.find((t) => t.id === id)!);
    const interleaved = interleaveStartingSubthreads({
      trayKey: parentKey,
      subtree: beforeSummaries,
      depthOf: () => 1,
      creations: [makePendingRow({
        id: childId,
        backend: childBackend,
        parentId,
        parentBackend,
        sourceId,
        sourceBackend: sourceId ? backendOf.get(sourceId) : undefined,
      })],
    });
    return interleaved.findIndex((entry) => entry.kind === "starting");
  };

  try {
    await settle();
    await checkAll("initial");

    for (const [step, cmd] of scenario.commands.entries()) {
      if (cmd.kind === "todo_subthread") {
        const parentId = liveIds[cmd.parentIndex % liveIds.length]!;
        const parentBackend = backendOf.get(parentId)!;
        const childId = `t-${nextId++}`;
        const startingIndex = await checkStartingSlot(parentId, childId, cmd.backend);
        addProviderThread(childId, cmd.backend);
        modelRegister(childId);
        await store.setThreadParent({
          backend: cmd.backend,
          threadId: childId,
          parentThreadId: parentId,
          parentThreadBackend: parentBackend,
        });
        // Deliberately do not push parentId into changedOverlays: LiveNavigationIndex
        // must refresh the parent row from thread/parent/set itself.
        emit(cmd.backend, {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: parentId, parentThreadBackend: parentBackend },
        });
        emit(cmd.backend, { method: "thread/started", params: { threadId: childId } });
        modelAttach(childId, parentId);
        await checkAll(`${step}:todo_subthread(${childId}->${parentId})`);
        const expectedLandedIndex = (modelChildren.get(parentId) ?? []).indexOf(childId);
        expect({ step, kind: cmd.kind, startingIndex, expectedLandedIndex }).toEqual({
          step, kind: cmd.kind, startingIndex: expectedLandedIndex, expectedLandedIndex,
        });
      } else if (cmd.kind === "todo_sibling") {
        const nested = liveIds.filter((id) => modelParent.get(id) !== undefined);
        if (!nested.length) continue;
        const sourceId = nested[cmd.sourceIndex % nested.length]!;
        const parentId = modelParent.get(sourceId)!;
        const parentBackend = backendOf.get(parentId)!;
        const childId = `t-${nextId++}`;
        const startingIndex = await checkStartingSlot(parentId, childId, cmd.backend);
        addProviderThread(childId, cmd.backend);
        modelRegister(childId);
        await store.setThreadParent({
          backend: cmd.backend,
          threadId: childId,
          parentThreadId: parentId,
          parentThreadBackend: parentBackend,
        });
        emit(cmd.backend, {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: parentId, parentThreadBackend: parentBackend },
        });
        emit(cmd.backend, { method: "thread/started", params: { threadId: childId } });
        modelAttach(childId, parentId);
        await checkAll(`${step}:todo_sibling(${childId}->${parentId} from ${sourceId})`);
        const expectedLandedIndex = (modelChildren.get(parentId) ?? []).indexOf(childId);
        expect({ step, kind: cmd.kind, startingIndex, expectedLandedIndex }).toEqual({
          step, kind: cmd.kind, startingIndex: expectedLandedIndex, expectedLandedIndex,
        });
      } else if (cmd.kind === "handoff_child") {
        const parentId = liveIds[cmd.parentIndex % liveIds.length]!;
        const parentBackend = backendOf.get(parentId)!;
        const childId = `t-${nextId++}`;
        const startingIndex = await checkStartingSlot(parentId, childId, cmd.backend);
        addProviderThread(childId, cmd.backend);
        modelRegister(childId);
        await store.setThreadParent({
          backend: cmd.backend,
          threadId: childId,
          parentThreadId: parentId,
          parentThreadBackend: parentBackend,
        });
        emit(cmd.backend, {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: parentId, parentThreadBackend: parentBackend },
        });
        emit(cmd.backend, { method: "thread/started", params: { threadId: childId } });
        modelAttach(childId, parentId);
        await checkAll(`${step}:handoff_child(${childId}->${parentId})`);
        const expectedLandedIndex = (modelChildren.get(parentId) ?? []).indexOf(childId);
        expect({ step, kind: cmd.kind, startingIndex, expectedLandedIndex }).toEqual({
          step, kind: cmd.kind, startingIndex: expectedLandedIndex, expectedLandedIndex,
        });
      } else if (cmd.kind === "launchpad_insert_after") {
        const sourceId = liveIds[cmd.sourceIndex % liveIds.length]!;
        const parentId = modelParent.get(sourceId) ?? sourceId;
        const parentBackend = backendOf.get(parentId)!;
        const childId = `t-${nextId++}`;
        const startingIndex = await checkStartingSlot(parentId, childId, "codex", sourceId);
        addProviderThread(childId, "codex");
        modelRegister(childId);
        await store.setThreadParent({
          backend: "codex",
          threadId: childId,
          parentThreadId: parentId,
          parentThreadBackend: parentBackend,
        });
        const liveSiblings = (modelChildren.get(parentId) ?? []).concat(childId).map((id) => ({
          backend: backendOf.get(id)!,
          id,
          createdAt: providers.get(id)!.createdAt,
        }));
        await store.updateSubthreadOrder({
          backend: parentBackend,
          parentThreadId: parentId,
          children: liveSiblings,
          insertAfter: { threadId: childId, sourceThreadId: sourceId },
        });
        emit("codex", {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: parentId, parentThreadBackend: parentBackend },
        });
        emit(parentBackend, { method: "thread/subthreadOrder/updated", params: { parentThreadId: parentId } });
        emit("codex", { method: "thread/started", params: { threadId: childId } });
        modelAttach(childId, parentId, sourceId);
        await checkAll(`${step}:launchpad_insert_after(${childId}->${parentId} after ${sourceId})`);
        const expectedLandedIndex = (modelChildren.get(parentId) ?? []).indexOf(childId);
        expect({ step, kind: cmd.kind, startingIndex, expectedLandedIndex }).toEqual({
          step, kind: cmd.kind, startingIndex: expectedLandedIndex, expectedLandedIndex,
        });
      } else if (cmd.kind === "attach_parent") {
        const childId = liveIds[cmd.childIndex % liveIds.length]!;
        const parentId = liveIds[cmd.parentIndex % liveIds.length]!;
        if (childId === parentId || isAncestor(childId, parentId)) continue;
        const childBackend = backendOf.get(childId)!;
        const parentBackend = backendOf.get(parentId)!;
        const oldParent = modelParent.get(childId);
        await store.setThreadParent({
          backend: childBackend,
          threadId: childId,
          parentThreadId: parentId,
          parentThreadBackend: parentBackend,
        });
        if (oldParent) changedOverlays.push(buildThreadIdentityKey(backendOf.get(oldParent)!, oldParent));
        emit(childBackend, {
          method: "thread/parent/set",
          params: { threadId: childId, parentThreadId: parentId, parentThreadBackend: parentBackend },
        });
        modelAttach(childId, parentId);
        await checkAll(`${step}:attach_parent(${childId}->${parentId})`);
      } else if (cmd.kind === "detach_parent") {
        const nested = liveIds.filter((id) => modelParent.get(id) !== undefined);
        if (!nested.length) continue;
        const childId = nested[cmd.childIndex % nested.length]!;
        const childBackend = backendOf.get(childId)!;
        const oldParent = modelParent.get(childId)!;
        await store.setThreadParent({ backend: childBackend, threadId: childId, parentThreadId: null });
        changedOverlays.push(buildThreadIdentityKey(backendOf.get(oldParent)!, oldParent));
        emit(childBackend, { method: "thread/parent/cleared", params: { threadId: childId } });
        modelDetach(childId);
        await checkAll(`${step}:detach_parent(${childId})`);
      } else if (cmd.kind === "move_child") {
        const parentsWithMultiple = liveIds.filter((id) => (modelChildren.get(id)?.length ?? 0) >= 2);
        if (!parentsWithMultiple.length) continue;
        const parentId = parentsWithMultiple[cmd.parentIndex % parentsWithMultiple.length]!;
        const parentBackend = backendOf.get(parentId)!;
        const siblings = modelChildren.get(parentId)!;
        const fromId = siblings[cmd.fromIndex % siblings.length]!;
        const anchorId = siblings[cmd.anchorIndex % siblings.length]!;
        if (fromId === anchorId) continue;
        const liveSiblings = siblings.map((id) => ({
          backend: backendOf.get(id)!,
          id,
          createdAt: providers.get(id)!.createdAt,
        }));
        await store.updateSubthreadOrder({
          backend: parentBackend,
          parentThreadId: parentId,
          children: liveSiblings,
          move: { threadId: fromId, anchorThreadId: anchorId, placement: cmd.placement },
        });
        emit(parentBackend, { method: "thread/subthreadOrder/updated", params: { parentThreadId: parentId } });
        const next = siblings.filter((id) => id !== fromId);
        const anchorAt = next.indexOf(anchorId);
        next.splice(anchorAt + Number(cmd.placement === "after"), 0, fromId);
        modelChildren.set(parentId, next);
        await checkAll(`${step}:move_child(${fromId} ${cmd.placement} ${anchorId} in ${parentId})`);
      } else if (cmd.kind === "archive_promote") {
        const nested = liveIds.filter((id) => modelParent.get(id) !== undefined);
        if (!nested.length) continue;
        const targetId = nested[cmd.targetIndex % nested.length]!;
        const targetBackend = backendOf.get(targetId)!;
        const grandParentId = modelParent.get(targetId)!;
        const promotedChildren = [...(modelChildren.get(targetId) ?? [])];
        await store.observeArchivedThreads([{ backend: targetBackend, threadId: targetId }], nextCreatedAt++, {
          promoteSubthreads: true,
        });
        archived.add(targetId);
        syncSnapshots();
        liveIds.splice(liveIds.indexOf(targetId), 1);
        const grandSiblings = [...(modelChildren.get(grandParentId) ?? [])];
        const targetAt = grandSiblings.indexOf(targetId);
        grandSiblings.splice(targetAt, 1, ...promotedChildren);
        modelChildren.set(grandParentId, grandSiblings);
        modelChildren.delete(targetId);
        modelParent.delete(targetId);
        for (const childId of promotedChildren) {
          modelParent.set(childId, grandParentId);
          changedOverlays.push(buildThreadIdentityKey(backendOf.get(childId)!, childId));
        }
        changedOverlays.push(
          buildThreadIdentityKey(targetBackend, targetId),
          buildThreadIdentityKey(backendOf.get(grandParentId)!, grandParentId),
        );
        emit(targetBackend, { method: "thread/archived", params: { threadId: targetId } });
        await checkAll(`${step}:archive_promote(${targetId})`);
      }
    }
  } finally {
    live.close();
    db.close();
  }
}

// Reported bug: handoff_child_thread placed new children at the top of the tray,
// while clicking a to-do card to create a sibling appended to the bottom because
// `setThreadParentState` appended to `parent.subthreadOrder`.
it("places a todo-card sibling at the top of the parent child list, matching handoff_child_thread", async () => {
  await replayPlacement({
    seedUnrankedChildren: 0,
    commands: [
      { kind: "handoff_child", parentIndex: 0, backend: "codex" },
      { kind: "handoff_child", parentIndex: 0, backend: "codex" },
      { kind: "todo_sibling", sourceIndex: 0, backend: "codex" },
    ],
  });
});

// MBT counterexample: re-linking an already-attached unranked child to its same
// parent previously prepended it ahead of newer ranked siblings.
it("keeps an already-linked unranked child in place on idempotent setThreadParent", async () => {
  await replayPlacement({
    seedUnrankedChildren: 1,
    commands: [
      { kind: "todo_subthread", parentIndex: 0, backend: "codex" },
      { kind: "attach_parent", childIndex: 2, parentIndex: 0 },
    ],
  });
});

// Event-driven invalidation: LiveNavigationIndex must refresh the parent's
// `subthreadOrder` on `thread/parent/set` even when the parent already has a
// cached `subthreadOrder`, the child runs on another provider, and no
// out-of-band SQLite changedKeys scan runs.
it("refreshes the parent order in LiveNavigationIndex on cross-provider thread/parent/set", async () => {
  await replayPlacement({
    seedUnrankedChildren: 0,
    commands: [
      { kind: "launchpad_insert_after", sourceIndex: 0 },
      { kind: "todo_sibling", sourceIndex: 0, backend: "claude" },
    ],
  });
});

it("keeps child thread placement consistent across creation, reparent, reorder, and archive", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replayPlacement), {
    numRuns: 5,
  });
});
