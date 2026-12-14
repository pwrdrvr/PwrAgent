import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  ARCHIVE_SETTLED_MAX_ROOTS,
  discoverArchiveSettledPlan,
  selectArchiveSettledCandidates,
  type ArchiveSettledAgeOption,
} from "../archive-settled";

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 4, 30, 12, 0, 0, 0).getTime();

function makeThread(id: string, overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: NOW - 40 * DAY_MS,
    updatedAt: NOW - 20 * DAY_MS,
    threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [],
    ...overrides,
  };
}

function optionById(id: ArchiveSettledAgeOption["id"]): ArchiveSettledAgeOption {
  return ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === id)!;
}

describe("selectArchiveSettledCandidates", () => {
  it("filters settled roots by age cutoff, excludes non-settled/pinned/snoozed, and orders descendants before parents", () => {
    const oldSettled = makeThread("old", { settledAt: NOW - 20 * DAY_MS });
    const oldChild = makeThread("old-child", { parentThreadId: "old", parentThreadBackend: "codex" });
    const oldGrandchild = makeThread("old-grandchild", { parentThreadId: "old-child", parentThreadBackend: "codex" });
    const recentSettled = makeThread("recent", { settledAt: NOW - 2 * DAY_MS });
    const unpinned = makeThread("unpinned");
    const pinned = makeThread("pinned", { pinnedRank: "1024", settledAt: NOW - 30 * DAY_MS });
    const snoozed = makeThread("snoozed", { snoozedUntil: NOW + DAY_MS, snoozedAt: NOW - DAY_MS });
    const busySettled = makeThread("busy", { settledAt: NOW - 25 * DAY_MS, threadStatus: "active" });
    const unarchivable = makeThread("unarchivable", { settledAt: NOW - 25 * DAY_MS });

    const allRoots = [oldSettled, recentSettled, unpinned, pinned, snoozed, busySettled, unarchivable];
    const descendantsOf = (root: NavigationThreadSummary) =>
      root.id === "old" ? [oldGrandchild, oldChild] : [];

    const olderThan7 = selectArchiveSettledCandidates({
      roots: allRoots,
      now: NOW,
      option: optionById("7d"),
      canArchive: (thread) => thread.id !== "unarchivable",
      descendantsOf,
    });
    expect(olderThan7.matchedRoots.map((entry) => entry.root.id)).toEqual(["old"]);
    expect(olderThan7.archiveOrder.map((thread) => thread.id)).toEqual([
      "old-grandchild",
      "old-child",
      "old",
    ]);
    expect(olderThan7.totalCount).toBe(3);
    expect(olderThan7.descendantCount).toBe(2);
    expect(olderThan7.skippedCount).toBe(2); // busySettled + unarchivable

    const allSettled = selectArchiveSettledCandidates({
      roots: allRoots,
      now: NOW,
      option: optionById("all"),
      canArchive: (thread) => thread.id !== "unarchivable",
      descendantsOf,
    });
    expect(allSettled.matchedRoots.map((entry) => entry.root.id)).toEqual(["old", "recent"]);
    expect(allSettled.archiveOrder.map((thread) => thread.id)).toEqual([
      "old-grandchild",
      "old-child",
      "old",
      "recent",
    ]);
    expect(allSettled.skippedCount).toBe(2);
  });

  it("matches each age option exactly at its day threshold", () => {
    const ages = [0.5, 1, 2, 3, 5, 7, 20, 30, 45];
    const roots = ages.map((days) => makeThread(`settled-${days}d`, { settledAt: NOW - days * DAY_MS }));
    const matchedIds = (id: ArchiveSettledAgeOption["id"]) =>
      selectArchiveSettledCandidates({
        roots,
        now: NOW,
        option: optionById(id),
        canArchive: () => true,
      }).matchedRoots.map((entry) => entry.root.id).sort();
    const idsAtLeast = (days: number) =>
      ages.filter((age) => age >= days).map((age) => `settled-${age}d`).sort();

    expect(ARCHIVE_SETTLED_AGE_OPTIONS.map((option) => option.id)).toEqual(["1d", "3d", "7d", "30d", "all"]);
    expect(matchedIds("1d")).toEqual(idsAtLeast(1));
    expect(matchedIds("3d")).toEqual(idsAtLeast(3));
    expect(matchedIds("7d")).toEqual(idsAtLeast(7));
    expect(matchedIds("30d")).toEqual(idsAtLeast(30));
    expect(matchedIds("all")).toEqual(idsAtLeast(0));
  });

  it("skips a settled root when any descendant in its tray is busy or unarchivable", () => {
    const parent = makeThread("p", { settledAt: NOW - 15 * DAY_MS });
    const workingChild = makeThread("c", { parentThreadId: "p", threadStatus: "active" });

    const result = selectArchiveSettledCandidates({
      roots: [parent],
      now: NOW,
      option: optionById("all"),
      canArchive: () => true,
      descendantsOf: () => [workingChild],
    });
    expect(result.archiveOrder).toEqual([]);
    expect(result.matchedRoots).toEqual([]);
    expect(result.skippedCount).toBe(1);
  });

  it("satisfies candidate-set invariants across arbitrary projects and age options", () => {
    const rowArb = fc.record({
      settledDaysAgo: fc.option(fc.integer({ min: 0, max: 60 }), { nil: undefined }),
      pinned: fc.boolean(),
      snoozed: fc.boolean(),
      archived: fc.boolean(),
      nativeSubAgent: fc.boolean(),
      working: fc.boolean(),
      canArchive: fc.boolean(),
      childCount: fc.integer({ min: 0, max: 2 }),
      childBlocked: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.array(rowArb, { minLength: 0, maxLength: 10 }),
        fc.constantFrom(...ARCHIVE_SETTLED_AGE_OPTIONS),
        (rows, option) => {
          const roots: NavigationThreadSummary[] = [];
          const childrenByRootId = new Map<string, NavigationThreadSummary[]>();
          const canArchiveIds = new Set<string>();

          rows.forEach((row, index) => {
            const id = `r${index}`;
            const settledAt = row.settledDaysAgo !== undefined ? NOW - row.settledDaysAgo * DAY_MS : undefined;
            const thread = makeThread(id, {
              ...(settledAt !== undefined ? { settledAt } : {}),
              ...(row.pinned ? { pinnedRank: String((index + 1) * 1024) } : {}),
              ...(row.snoozed ? { snoozedAt: NOW - 1000, snoozedUntil: NOW + DAY_MS } : {}),
              ...(row.archived ? { archivedAt: NOW - 1000 } : {}),
              ...(row.nativeSubAgent ? { codexNativeSubAgent: { parentThreadId: "other" } } : {}),
              threadStatus: row.working ? "active" : "idle",
            });
            roots.push(thread);
            if (row.canArchive) canArchiveIds.add(id);

            const children: NavigationThreadSummary[] = [];
            for (let c = 0; c < row.childCount; c += 1) {
              const cid = `${id}-c${c}`;
              const blocked = row.childBlocked && c === 0;
              children.push(makeThread(cid, {
                parentThreadId: id,
                parentThreadBackend: "codex",
                threadStatus: blocked ? "active" : "idle",
              }));
              canArchiveIds.add(cid);
            }
            childrenByRootId.set(id, children);
          });

          const selection = selectArchiveSettledCandidates({
            roots,
            now: NOW,
            option,
            canArchive: (thread) => canArchiveIds.has(thread.id),
            descendantsOf: (root) => childrenByRootId.get(root.id) ?? [],
          });

          // Reference oracle
          const expectedRootIds: string[] = [];
          let expectedSkipped = 0;
          rows.forEach((row, index) => {
            const id = `r${index}`;
            if (row.nativeSubAgent || row.archived || row.pinned || row.settledDaysAgo === undefined) return;
            const settledAt = NOW - row.settledDaysAgo * DAY_MS;
            if (option.minAgeMs !== undefined && NOW - settledAt < option.minAgeMs) return;
            const blocked = row.working || !row.canArchive || (row.childCount > 0 && row.childBlocked);
            if (blocked) {
              expectedSkipped += 1;
              return;
            }
            expectedRootIds.push(id);
          });

          const gotRootIds = selection.matchedRoots.map((entry) => entry.root.id);
          expect([...gotRootIds].sort()).toEqual([...expectedRootIds].sort());
          expect(selection.skippedCount).toBe(expectedSkipped);

          // Oldest settled first among matched roots.
          for (let i = 1; i < selection.matchedRoots.length; i += 1) {
            const prev = selection.matchedRoots[i - 1]!.root;
            const next = selection.matchedRoots[i]!.root;
            expect(prev.settledAt!).toBeLessThanOrEqual(next.settledAt!);
          }

          // Every child appears strictly before its parent in archiveOrder, and no duplicates.
          const positions = new Map(selection.archiveOrder.map((thread, idx) => [thread.id, idx]));
          expect(positions.size).toBe(selection.archiveOrder.length);
          expect(selection.totalCount).toBe(selection.archiveOrder.length);
          for (const { root } of selection.matchedRoots) {
            const parentPos = positions.get(root.id)!;
            for (const child of childrenByRootId.get(root.id) ?? []) {
              const childPos = positions.get(child.id)!;
              expect(childPos).toBeLessThan(parentPos);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("discoverArchiveSettledPlan (paged discovery)", () => {
  const PROJECT_PATH = "/projects/alpha";
  const PROJECT_KEY = `directory:${PROJECT_PATH}`;
  const LINKED = [{ id: "dir-alpha", label: "alpha", path: PROJECT_PATH, kind: "local" as const }];
  const PROJECT_DIR = {
    key: PROJECT_KEY,
    kind: "directory" as const,
    label: "alpha",
    path: PROJECT_PATH,
    threadKeys: [] as string[],
    needsAttentionCount: 0,
    latestUpdatedAt: NOW,
  };

  const remoteCapable = (thread: NavigationThreadSummary): boolean =>
    !thread.federation
    || (thread.federation.peerStatus === "connected"
      && thread.federation.capabilities?.includes("turn_control") === true);

  // The viewer may still list a child after its owner disconnects. A tray is
  // indivisible, but its failure must not veto unrelated settled roots.
  const peerId = "pwr_00000000-0000-4000-8000-000000000001";
  type Owner = "connected" | "offline" | "lost" | "gateway" | "wrappedGateway" | "otherGateway" | "denied" | "busy" | "rootQueued" | "missing" | "broken";
  async function replay(owners: Owner[]) {
    const root = (id: string, index: number) => makeThread(id, {
      linkedDirectories: LINKED, settledAt: NOW - (30 - index) * DAY_MS,
    });
    const local = [...owners.map((_, index) => root(`root-${index}`, index)), root("independent", owners.length)];
    const children = owners.map((owner, index) => makeThread(`child-${index}`, {
      parentThreadId: local[index]!.id, parentThreadBackend: "codex", parentThreadInstanceId: "local-id",
      settledAt: NOW - (30 - index) * DAY_MS,
      linkedDirectories: LINKED,
      federation: {
        instanceLabel: "Studio", peerStatus: owner === "offline" ? "disconnected" : "connected",
        capabilities: owner === "denied" ? [] : ["turn_control"],
        ref: { backend: "codex", threadId: `child-${index}`, target: { scope: "remote", instanceId: peerId } },
      },
    }));
    const opened = new Set<string>();
    const released: string[] = [];
    const getNavigationQueryPage = async (request: NavigationQueryRequest, token?: string) => {
      if (token) opened.add(token);
      const query = request.query;
      const remote = request.federationTarget?.scope === "remote";
      const owner = remote && query.kind === "group-members"
        ? owners[children.findIndex((child) => child.id === query.roots[0]?.threadId)] : undefined;
      if (owner === "offline") throw new Error(`Federation peer ${peerId} is not connected.`);
      if (owner === "lost") throw new Error(`Error invoking remote method 'navigation:get-query-page': FederationPeerUnavailableError: Federation peer ${peerId} disconnected.`);
      const gateway = "target_unavailable: Target federation peer is not connected.";
      if (owner === "gateway") throw new Error(gateway);
      if (owner === "wrappedGateway") throw new Error(`Error invoking remote method 'navigation:get-query-page': Error: ${gateway}`);
      if (owner === "otherGateway") throw new Error("target_unavailable: Unknown target.");
      if (owner === "broken") throw new Error(`Invalid page quoting Federation peer ${peerId} is not connected.`);
      const threads = request.inventory === "viewer" ? [...local, ...children]
        : !remote ? local : owner === "missing" ? [] : children;
      const page = navigationQueryFixture(request, { directories: [PROJECT_DIR], threads }, { now: NOW, localInstanceId: "local-id" });
      if (query.kind === "directory") return {
        ...page, entries: page.entries.map((entry) => entry.row.id.startsWith("root-")
          ? { ...entry, row: { ...entry.row, viewerChildCount: 1 } } : entry),
      };
      if (!remote && request.inventory === "owner") return {
        ...page, entries: page.entries.map((entry) =>
          owners[local.findIndex((row) => row.id === entry.row.id)] === "rootQueued"
            ? { ...entry, row: { ...entry.row, queueCount: 1 } } : entry),
      };
      if (owner === "busy") return { ...page, entries: page.entries.map((entry) => ({
        ...entry, row: { ...entry.row, queueCount: 1 },
      })) };
      return page;
    };
    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage,
        releaseNavigationQuery: async (token) => { released.push(token); },
        readFederationHealth: async () => ({
          health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] },
        }),
      },
      directoryKey: PROJECT_KEY, option: optionById("7d"), now: NOW, loadedThreads: [], canArchive: remoteCapable,
    });
    expect(plan.archiveOrder.map((row) => row.id)).toEqual([
      ...owners.flatMap((owner, index) => owner === "connected" ? [`child-${index}`, `root-${index}`] : []),
      "independent",
    ]);
    expect(plan.skippedCount).toBe(owners.filter((owner) => owner === "busy" || owner === "denied" || owner === "rootQueued").length);
    expect(new Set(released)).toEqual(opened);
  }

  it("honors a new queue on the owner root after directory discovery", () => replay(["rootQueued"]));
  it("silently omits a disconnected tray and keeps the rest of the project", () => replay(["offline"]));
  it("keeps independent roots when an owner disconnects during group discovery", () => replay(["lost"]));
  it("keeps independent trays after a gateway loses the target", () => replay(["gateway", "connected"]));
  it("recognizes a relayed disconnect across Electron IPC", () => replay(["wrappedGateway"]));
  it("preserves unrelated gateway errors", async () => {
    await expect(replay(["otherGateway"])).rejects.toThrow("Unknown target");
  });
  it("leaves a tray without turn control in Settled", () => replay(["denied"]));
  it("never archives a parent with a missing owner row for its child", () => replay(["missing"]));
  it("preserves unexpected errors quoting an offline message", async () => {
    await expect(replay(["broken"])).rejects.toThrow("Invalid page");
  });
  it("only offers complete controllable idle trays across changing owner responses", async () => {
    await fc.assert(fc.asyncProperty(fc.array(
      fc.constantFrom<Owner>("connected", "offline", "lost", "gateway", "wrappedGateway", "denied", "busy", "rootQueued", "missing"),
      { minLength: 1, maxLength: 6, size: "max" },
    ), replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  it("keeps connected trays after a tray loses permission", () => replay(["denied", "connected"]));

  it("treats a typed offline directory read as an empty search", async () => {
    const plan = await discoverArchiveSettledPlan({
      api: { getNavigationQueryPage: async () => {
        throw Object.assign(new Error("Connection closed."), { code: "FEDERATION_PEER_UNAVAILABLE", instanceId: peerId });
      } },
      directoryKey: PROJECT_KEY, option: optionById("3d"), now: NOW, loadedThreads: [], canArchive: remoteCapable,
    });
    expect(plan).toMatchObject({ totalCount: 0, skippedCount: 0 });
  });

  it("does not report offline roots as busy", () => {
    const root = makeThread("remote", {
      settledAt: NOW - 20 * DAY_MS,
      federation: {
        instanceLabel: "Studio", peerStatus: "disconnected",
        ref: { backend: "codex", threadId: "remote", target: { scope: "remote", instanceId: peerId } },
      },
    });
    const plan = selectArchiveSettledCandidates({ roots: [root], now: NOW, option: optionById("3d"), canArchive: remoteCapable });
    expect(plan).toMatchObject({ totalCount: 0, skippedCount: 0 });
  });

  it("preserves unloaded tray descendant running/queued status and remote federation capabilities", async () => {
    const idleParent = makeThread("idle-parent", {
      settledAt: NOW - 20 * DAY_MS,
      linkedDirectories: LINKED,
    });
    const unloadedRemoteChild = makeThread("remote-child", {
      parentThreadId: "idle-parent",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "local-id",
      settledAt: NOW - 20 * DAY_MS,
      linkedDirectories: LINKED,
      federation: {
        instanceLabel: "Peer A",
        peerStatus: "connected",
        capabilities: ["turn_control"],
        ref: {
          backend: "codex",
          threadId: "remote-child",
          target: { scope: "remote", instanceId: "peer-a" },
        },
      },
    });
    const busyTrayParent = makeThread("busy-tray-parent", {
      settledAt: NOW - 25 * DAY_MS,
      linkedDirectories: LINKED,
    });
    const unloadedActiveChild = makeThread("active-child", {
      parentThreadId: "busy-tray-parent",
      parentThreadBackend: "codex",
      settledAt: NOW - 25 * DAY_MS,
      threadStatus: "active",
      linkedDirectories: LINKED,
    });
    const queuedTrayParent = makeThread("queued-tray-parent", {
      settledAt: NOW - 30 * DAY_MS,
      linkedDirectories: LINKED,
    });
    const unloadedQueuedChild = makeThread("queued-child", {
      parentThreadId: "queued-tray-parent",
      parentThreadBackend: "codex",
      settledAt: NOW - 30 * DAY_MS,
      queuedTurns: [{
        queueEntryId: "q1",
        origin: "manual",
        displayText: "do not leak prompt text",
        createdAt: NOW,
        position: 0,
      }],
      linkedDirectories: LINKED,
    });

    const viewerThreads = [
      idleParent,
      unloadedRemoteChild,
      busyTrayParent,
      unloadedActiveChild,
      queuedTrayParent,
      unloadedQueuedChild,
    ];
    const localOwnerThreads = [
      idleParent,
      busyTrayParent,
      unloadedActiveChild,
      queuedTrayParent,
      unloadedQueuedChild,
    ];
    const remoteOwnerThreads = [unloadedRemoteChild];

    const getNavigationQueryPage = vi.fn(async (request: NavigationQueryRequest) => {
      if (request.query.kind === "directory") {
        expect(request.inventory).toBe("viewer");
        expect(request.query.roots).toBe("unpinned");
        expect(request.query.settled).toBe("only");
        const page = navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: viewerThreads }, { now: NOW, localInstanceId: "local-id" });
        // Simulate viewer-mounted remote child count when local owner has no ordinary children.
        return {
          ...page,
          entries: page.entries.map((entry) =>
            entry.row.id === "idle-parent"
              ? { ...entry, row: { ...entry.row, ordinaryChildCount: 0, viewerChildCount: 1 } }
              : entry,
          ),
        };
      }
      const threads = request.inventory === "viewer"
        ? viewerThreads
        : request.federationTarget?.scope === "remote"
          ? remoteOwnerThreads
          : localOwnerThreads;
      const page = navigationQueryFixture(request, { directories: [PROJECT_DIR], threads }, { now: NOW, localInstanceId: "local-id" });
      // Production `projectNavigationQuery` projects `queueCount` (omitting `queuedTurns`).
      return {
        ...page,
        entries: page.entries.map((entry) =>
          entry.row.id === "queued-child"
            ? { ...entry, row: { ...entry.row, queueCount: 1, queueState: "ready" as const } }
            : entry,
        ),
      };
    });
    const releaseNavigationQuery = vi.fn(async () => undefined);

    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage,
        releaseNavigationQuery,
        readFederationHealth: async () => ({
          health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] },
        }),
      },
      directoryKey: PROJECT_KEY,
      option: optionById("7d"),
      now: NOW,
      // Simulate collapsed Settled / collapsed trays: none of the descendants are loaded.
      loadedThreads: [],
      canArchive: remoteCapable,
    });

    expect(plan.matchedRoots.map((entry) => entry.root.id)).toEqual(["idle-parent"]);
    expect(plan.archiveOrder.map((thread) => thread.id)).toEqual(["remote-child", "idle-parent"]);
    expect(plan.prerequisiteKeysByThreadKey.get("codex:idle-parent")).toEqual([
      "remote:peer-a:codex:remote-child",
    ]);
    // Both busy-tray-parent (unloaded active child) and queued-tray-parent (unloaded queued child) are skipped.
    expect(plan.skippedCount).toBe(2);
    expect(releaseNavigationQuery).toHaveBeenCalled();
  });

  it("never archives an unsettled child detached from a settled parent", async () => {
    const settledParent = makeThread("settled-parent", {
      settledAt: NOW - 20 * DAY_MS,
      linkedDirectories: LINKED,
    });
    const settledChild = makeThread("settled-child", {
      parentThreadId: "settled-parent",
      parentThreadBackend: "codex",
      settledAt: NOW - 20 * DAY_MS,
      linkedDirectories: LINKED,
    });
    const unsettledChild = makeThread("unsettled-child", {
      parentThreadId: "settled-parent",
      parentThreadBackend: "codex",
      linkedDirectories: LINKED,
    });
    const allThreads = [settledParent, settledChild, unsettledChild];
    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage: async (request) =>
          navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: allThreads }, { now: NOW }),
        releaseNavigationQuery: async () => undefined,
        readFederationHealth: async () => ({
          health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] },
        }),
      },
      directoryKey: PROJECT_KEY,
      option: optionById("7d"),
      now: NOW,
      loadedThreads: [],
      canArchive: () => true,
    });
    expect(plan.archiveOrder.map((thread) => thread.id)).toEqual(["settled-child", "settled-parent"]);
  });

  it("never archives loaded unsettled remote children when all children are detached from a remote settled root", async () => {
    const remoteFederation = (threadId: string) => ({
      instanceLabel: "Peer A",
      peerStatus: "connected" as const,
      capabilities: ["turn_control" as const],
      ref: {
        backend: "codex" as const,
        threadId,
        target: { scope: "remote" as const, instanceId: "peer-a" },
      },
    });
    const remoteSettledParent = makeThread("remote-settled-parent", {
      settledAt: NOW - 20 * DAY_MS,
      linkedDirectories: LINKED,
      federation: remoteFederation("remote-settled-parent"),
    });
    const remoteUnsettledChild = makeThread("remote-unsettled-child", {
      parentThreadId: "remote-settled-parent",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "peer-a",
      linkedDirectories: LINKED,
      federation: remoteFederation("remote-unsettled-child"),
    });
    const allThreads = [remoteSettledParent, remoteUnsettledChild];
    const plan = await discoverArchiveSettledPlan({
      api: {
        getNavigationQueryPage: async (request) =>
          navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: allThreads }, { now: NOW }),
        releaseNavigationQuery: async () => undefined,
        readFederationHealth: async () => ({
          health: { instanceId: "local-id", enabled: true, role: "gateway", status: "connected", peers: [] },
        }),
      },
      directoryKey: PROJECT_KEY,
      option: optionById("7d"),
      now: NOW,
      // Both rows are loaded in the sidebar (e.g., the unsettled child sits in Unpinned).
      loadedThreads: allThreads,
      canArchive: remoteCapable,
    });
    expect(plan.archiveOrder.map((thread) => thread.id)).toEqual(["remote-settled-parent"]);
  });

  it("uses owner inventory in remote windows and viewer inventory in local windows", async () => {
    const remoteSettled = makeThread("remote-settled", {
      settledAt: NOW - 15 * DAY_MS,
      linkedDirectories: LINKED,
      federation: {
        instanceLabel: "Peer A",
        peerStatus: "connected",
        capabilities: ["turn_control"],
        ref: {
          backend: "codex",
          threadId: "remote-settled",
          target: { scope: "remote", instanceId: "peer-a" },
        },
      },
    });
    const requests: NavigationQueryRequest[] = [];
    const getNavigationQueryPage = vi.fn(async (request: NavigationQueryRequest) => {
      requests.push(request);
      return navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: [remoteSettled] }, { now: NOW });
    });

    // Local window -> viewer inventory
    const localPlan = await discoverArchiveSettledPlan({
      api: { getNavigationQueryPage, releaseNavigationQuery: async () => undefined },
      directoryKey: PROJECT_KEY,
      option: optionById("all"),
      now: NOW,
      loadedThreads: [],
      canArchive: remoteCapable,
    });
    expect(requests[0]?.inventory).toBe("viewer");
    expect(localPlan.matchedRoots.map((entry) => entry.root.id)).toEqual(["remote-settled"]);

    // Remote window -> owner inventory
    requests.length = 0;
    const remoteTarget = { scope: "remote" as const, instanceId: "peer-a" };
    await discoverArchiveSettledPlan({
      api: { getNavigationQueryPage, releaseNavigationQuery: async () => undefined },
      directoryKey: PROJECT_KEY,
      option: optionById("all"),
      now: NOW,
      windowTarget: remoteTarget,
      loadedThreads: [],
      canArchive: remoteCapable,
    });
    expect(requests[0]?.inventory).toBe("owner");
    expect(requests[0]?.federationTarget).toEqual(remoteTarget);
  });

  it("rejects incomplete scans and >1000-root truncated scans instead of silently dropping older roots", async () => {
    const releaseIncomplete = vi.fn(async () => undefined);
    const root = makeThread("r1", { settledAt: NOW - 20 * DAY_MS, linkedDirectories: LINKED });
    await expect(
      discoverArchiveSettledPlan({
        api: {
          getNavigationQueryPage: async (request) => ({
            ...navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: [root] }, { now: NOW }),
            complete: false,
            nextCursor: undefined,
          }),
          releaseNavigationQuery: releaseIncomplete,
        },
        directoryKey: PROJECT_KEY,
        option: optionById("all"),
        now: NOW,
        loadedThreads: [],
        canArchive: () => true,
      }),
    ).rejects.toThrow("Settled thread list is incomplete. No threads were archived.");
    expect(releaseIncomplete).toHaveBeenCalledTimes(1);

    // 1,001 settled roots across 11 pages -> must reject rather than silently drop the oldest root.
    const releaseOverflow = vi.fn(async () => undefined);
    const manyThreads = Array.from({ length: ARCHIVE_SETTLED_MAX_ROOTS + 1 }, (_, index) =>
      makeThread(`r-${index}`, {
        settledAt: NOW - (index + 1) * DAY_MS,
        updatedAt: NOW - (index + 1) * DAY_MS,
        linkedDirectories: LINKED,
      }),
    );
    await expect(
      discoverArchiveSettledPlan({
        api: {
          getNavigationQueryPage: async (request) =>
            navigationQueryFixture(request, { directories: [PROJECT_DIR], threads: manyThreads }, { now: NOW }),
          releaseNavigationQuery: releaseOverflow,
        },
        directoryKey: PROJECT_KEY,
        option: optionById("30d"),
        now: NOW,
        loadedThreads: [],
        canArchive: () => true,
      }),
    ).rejects.toThrow(/more than 1,000 settled threads/i);
    expect(releaseOverflow).toHaveBeenCalledTimes(1);
  });
});
