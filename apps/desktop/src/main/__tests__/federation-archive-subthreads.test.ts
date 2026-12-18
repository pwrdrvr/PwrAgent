import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  NavigationQueryPage,
  NavigationThreadSummary,
  RemoteThreadPin,
  UpdateSubthreadOrderRequest,
  UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { DesktopFederationRuntime, initializeDesktopFederationRuntime, disposeDesktopFederationRuntime, getDesktopFederationRuntime } from "../federation/federation-runtime";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { setDesktopOverlayStoreForTests, resetDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV, type SqliteWriteDelta } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createSubthreadTrays } from "../../renderer/src/features/navigation/subthread-trays";
import { changesOperatorQueueMounts } from "../operator-requests/operator-request-mount-change";

const providerRegistry = vi.hoisted(() => ({ archiveThread: vi.fn(), threadArchiveBusy: vi.fn(() => undefined), publishLocalEvent: vi.fn(async () => {}), listThreadSearchCandidates: vi.fn() }));
vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => providerRegistry,
}));

vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

describe("Federation nested archive placement", () => {
  const stores = new Map<string, SqliteOverlayStore>();
  const databases: StateDb[] = [];
  const directories: string[] = [];
  const owners = new Map([
    ["root", "root-owner"], ["before", "root-owner"], ["after", "root-owner"],
    ["middle", "middle-owner"], ["child-b", "child-owner"],
    ["child-a", "fourth-owner"], ["deeper", "fourth-owner"],
  ]);
  const fixtureIds = new Set(owners.keys());
  const creationTimes = new Map<string, number>();
  let runtime: DesktopFederationRuntime;
  type OwnerUpdate = (owner: string, request: UpdateSubthreadOrderRequest) => Promise<UpdateSubthreadOrderResponse>;
  let remoteUpdate: Mock<OwnerUpdate>;

  const summary = async (id: string): Promise<NavigationThreadSummary> => {
    const overlay = await stores.get(owners.get(id)!)!.getThreadOverlayState({ backend: "codex", threadId: id });
    return { ...overlay, archivedAt: overlay?.archiveRetentionStartedAt,
      id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [],
      createdAt: creationTimes.get(id) ?? 0, inbox: { inInbox: false } };
  };
  const ancestorPage = (owner: string, row?: NavigationThreadSummary): NavigationQueryPage => ({
    protocol: 2, queryKey: "ancestor", generation: "fixture", ownerEpoch: owner, countsRevision: "fixture",
    complete: true, coverage: { state: "complete" }, counts: { total: row ? 1 : 0, active: 0, unread: 0, review: 0 },
    entries: row && row.archivedAt === undefined ? [{
      row: { ...row, ref: { backend: row.source, threadId: row.id, ownerInstanceId: owner }, rowRevision: "fixture",
        ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready" },
      orderKey: row.id, placement: { kind: "root" },
    }] : [],
  });
  const mount = async (viewer: string, id: string) => {
    await stores.get(viewer)!.addRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: owners.get(id)! }),
      summary: await summary(id), instanceLabel: owners.get(id)!, pinnedVia: "child",
    });
  };
  const link = async (id: string, parent: string) => {
    const owner = owners.get(id)!;
    const parentOwner = owners.get(parent)!;
    await stores.get(owner)!.setThreadParent({ backend: "codex", threadId: id, parentThreadId: parent,
      parentThreadBackend: "codex", ...(owner === parentOwner ? {} : { parentThreadInstanceId: parentOwner }) });
    if (owner !== parentOwner) await mount(parentOwner, id);
  };
  const tray = async () => {
    const rows = await Promise.all([...owners.keys()].map(summary));
    const buckets = new Map<string, NavigationThreadSummary[]>();
    for (const row of rows) {
      if (!row.parentThreadId || row.archivedAt !== undefined) continue;
      const key = `codex:${row.parentThreadId}`;
      buckets.set(key, [...(buckets.get(key) ?? []), row]);
    }
    return createSubthreadTrays(buckets, [rows.find((row) => row.id === "root")!])
      .subtree("codex:root").map((row) => row.id);
  };

  beforeEach(async () => {
    initializeDesktopFederationRuntime();
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    for (const owner of new Set(owners.values())) {
      const temp = createTempStateDb("federation-archive-");
      directories.push(temp.tempDir);
      const db = StateDb.open(temp.dbPath);
      databases.push(db);
      stores.set(owner, new SqliteOverlayStore(db));
    }
    setDesktopOverlayStoreForTests(stores.get("middle-owner")!);
    await link("before", "root");
    await link("middle", "root");
    await link("after", "root");
    await link("child-b", "middle");
    await link("child-a", "middle");
    await link("deeper", "child-b");
    await stores.get("root-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "root",
      threadIds: ["before", "middle", "after"] });
    await stores.get("middle-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "middle",
      threadIds: ["child-b", "child-a"] });
    await mount("middle-owner", "root");
    runtime = new DesktopFederationRuntime();
    vi.spyOn(runtime, "health").mockResolvedValue({ instanceId: "middle-owner" } as never);
    // No peer is connected by default: pins resolve to their saved snapshots.
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([]);
    vi.spyOn(runtime, "assertRemoteNavigationQueryProtocol").mockImplementation(() => {});
    vi.spyOn(runtime, "remoteTargetSupportsCapability").mockReturnValue(true);
    vi.spyOn(runtime, "remoteNavigationQueryPage").mockImplementation(async (target, request) => {
      if (request.query.kind !== "exact") throw new Error("Expected an exact ancestor read.");
      const identity = request.query.identities[0]!;
      const row = owners.get(identity.threadId) === target.instanceId ? await summary(identity.threadId) : undefined;
      return ancestorPage(target.instanceId, row);
    });
    remoteUpdate = vi.fn<OwnerUpdate>(async (owner, request) => {
      const store = stores.get(owner)!;
      // Exercise the same atomic store boundary as the receiving owner.
      const threadIds = request.archivePromotion
        ? store.applyArchiveSubthreadPromotion(request.archivePromotion, owner).threadIds
        : await store.updateSubthreadOrder({ ...request, backend: request.backend ?? "codex" });
      return { backend: "codex", parentThreadId: request.parentThreadId, threadIds };
    });
    vi.spyOn(runtime, "remoteBackend").mockImplementation((target) => ({
      lookupArchivedThreads: async (request: { threadIds: string[]; includeParent?: true }) => {
        const threads = (await Promise.all(request.threadIds.filter((id) => owners.get(id) === target.instanceId).map(summary)))
          .filter((row) => row.archivedAt !== undefined);
        return { threads, ...(request.includeParent ? { parentLinks: threads.map((row) => ({
          backend: row.source, threadId: row.id, parentThreadId: row.parentThreadId,
          parentThreadBackend: row.parentThreadBackend, parentThreadInstanceId: row.parentThreadInstanceId,
        })) } : {}) };
      },
      setThreadParent: (request: Parameters<SqliteOverlayStore["setThreadParent"]>[0]) =>
        stores.get(target.instanceId)!.setThreadParent(request),
      updateSubthreadOrder: (request: UpdateSubthreadOrderRequest) => remoteUpdate(target.instanceId, request),
    }) as never);
  });
  afterEach(async () => {
    await disposeDesktopFederationRuntime();
    resetDesktopOverlayStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    databases.splice(0).forEach((db) => db.close());
    directories.splice(0).forEach(removeTempStateDbDir);
    stores.clear();
    creationTimes.clear();
    for (const id of [...owners.keys()]) if (!fixtureIds.has(id)) owners.delete(id);
  });

  it("replaces only the intermediate row across four owners in exact flattened order", async () => {
    expect(await tray()).toEqual(["before", "middle", "child-b", "deeper", "child-a", "after"]);
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "after"]);
    for (const id of ["child-b", "child-a"]) {
      expect(await summary(id)).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "root-owner" });
      for (const viewer of ["root-owner", "middle-owner"]) {
        const pin = (await stores.get(viewer)!.listRemoteThreadPins()).find((entry) => entry.ref.threadId === id);
        expect(pin?.summary).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "root-owner" });
      }
      expect(await stores.get("middle-owner")!.getThreadOverlayState({ backend: "codex", threadId: id })).toBeUndefined();
    }
    expect(await summary("deeper")).toMatchObject({ parentThreadId: "child-b", parentThreadInstanceId: "child-owner" });
    expect((await summary("middle")).subthreadOrder).toEqual([]);
  });

  it("finishes owner and viewer promotion before invoking the provider archive", async () => {
    vi.spyOn(getDesktopFederationRuntime(), "ungroupRemoteChildrenOfArchivedThread")
      .mockImplementation((request) => runtime.ungroupRemoteChildrenOfArchivedThread(request));
    const archive = vi.spyOn(getDesktopBackendRegistry(), "archiveThread").mockImplementation(async (request) => {
      expect(await summary("child-b")).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "root-owner" });
      expect((await summary("root")).subthreadOrder).toEqual(["before", "child-b", "child-a", "after"]);
      await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: request.threadId }], 1000, { promoteSubthreads: true });
      return { backend: "codex", threadId: request.threadId, archivedAt: 1000, cleanup: [] };
    });
    await runtime.localBackend().archiveThread({ backend: "codex", threadId: "middle" });
    expect(archive).toHaveBeenCalledOnce();
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "after"]);
  });

  it("invalidates the ancestor's queue once when promotion mounts remote children", async () => {
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    const request = remoteUpdate.mock.calls.find(([owner, entry]) => owner === "root-owner" && entry.archivePromotion?.dryRun)![1];
    const ancestor = stores.get("root-owner")!;
    for (const id of ["child-b", "child-a"]) {
      await ancestor.removeRemoteThreadPin({ ref: buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: owners.get(id)! }) });
    }
    await ancestor.updateSubthreadOrder({ backend: "codex", parentThreadId: "root", threadIds: ["before", "middle", "after"] });
    setDesktopOverlayStoreForTests(ancestor);
    vi.spyOn(getDesktopFederationRuntime(), "health").mockResolvedValue({ instanceId: "root-owner" } as never);
    const publish = vi.mocked(getDesktopBackendRegistry().publishLocalEvent);
    publish.mockClear();
    const invalidations = () => publish.mock.calls.filter(([event]) => changesOperatorQueueMounts(event));

    await runtime.localBackend().updateSubthreadOrder(request);
    expect(invalidations()).toHaveLength(0);
    const commit: UpdateSubthreadOrderRequest = {
      backend: request.backend, parentThreadId: request.parentThreadId,
      archivePromotion: { ...request.archivePromotion!, dryRun: false },
    };
    await runtime.localBackend().updateSubthreadOrder(commit);
    expect((await ancestor.listRemoteThreadPins()).map(({ ref }) => ref.threadId))
      .toEqual(expect.arrayContaining(["child-b", "child-a"]));
    expect(invalidations()).toHaveLength(1);
    await runtime.localBackend().updateSubthreadOrder(commit);
    expect(invalidations()).toHaveLength(1);
  });

  it("archives a remote-parent leaf without a parent pin or peer access", async () => {
    owners.set("leaf", "middle-owner");
    await link("leaf", "root");
    await stores.get("middle-owner")!.removeRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: "codex", threadId: "root", instanceId: "root-owner" }),
    });
    vi.mocked(runtime.assertRemoteNavigationQueryProtocol).mockImplementation(() => { throw new Error("offline"); });
    vi.spyOn(getDesktopFederationRuntime(), "ungroupRemoteChildrenOfArchivedThread")
      .mockImplementation((request) => runtime.ungroupRemoteChildrenOfArchivedThread(request));
    const archive = vi.spyOn(getDesktopBackendRegistry(), "archiveThread").mockResolvedValue({
      backend: "codex", threadId: "leaf", archivedAt: 1000, cleanup: [],
    });
    const { writes } = await measureSqliteWrites(() => runtime.localBackend().archiveThread({ backend: "codex", threadId: "leaf" }));
    expect(archive).toHaveBeenCalledWith({ backend: "codex", threadId: "leaf", refuseBusy: true });
    expect(runtime.remoteNavigationQueryPage).not.toHaveBeenCalled();
    expect(remoteUpdate).not.toHaveBeenCalled();
    expectSqliteWriteBudget({ scenario: "federation-archive-leaf-preparation", writes,
      note: "A leaf with an uncached remote parent needs no promotion, peer access, or SQLite writes; 0 MB/day." });
  });

  it("reads missing ancestor membership from its owner without inventing a local overlay", async () => {
    await stores.get("middle-owner")!.removeRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: "codex", threadId: "root", instanceId: "root-owner" }),
    });
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    expect(runtime.remoteNavigationQueryPage).toHaveBeenCalledWith({ scope: "remote", instanceId: "root-owner" },
      expect.objectContaining({ query: { kind: "exact", includeAncestry: false,
        identities: [{ backend: "codex", threadId: "root", ownerInstanceId: "root-owner" }] } }), expect.anything());
    expect((await summary("root")).subthreadOrder).toEqual(["before", "child-b", "child-a", "after"]);
    expect(await stores.get("middle-owner")!.getThreadOverlayState({ backend: "codex", threadId: "root" })).toBeUndefined();
  });

  it.each(["offline", "denied", "incomplete", "missing"])("keeps promotion unchanged when uncached ancestry is %s", async (failure) => {
    await stores.get("middle-owner")!.removeRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: "codex", threadId: "root", instanceId: "root-owner" }),
    });
    if (failure === "offline" || failure === "denied") {
      vi.mocked(runtime.remoteNavigationQueryPage).mockRejectedValue(new Error(failure));
    } else vi.mocked(runtime.remoteNavigationQueryPage).mockResolvedValue({
      ...ancestorPage("root-owner"), complete: failure !== "incomplete",
    });
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" })).rejects.toThrow();
    expect(remoteUpdate).not.toHaveBeenCalled();
    expect((await summary("child-b")).parentThreadId).toBe("middle");
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
  });

  it("serves archived parent links from the owning overlay in a bounded lookup", async () => {
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000);
    providerRegistry.listThreadSearchCandidates.mockResolvedValue([await summary("middle")]);
    const response = await runtime.localBackend().lookupArchivedThreads!({ backend: "codex", threadIds: ["middle"], includeParent: true });
    expect(response.parentLinks).toEqual([{ backend: "codex", threadId: "middle", parentThreadId: "root",
      parentThreadBackend: "codex", parentThreadInstanceId: "root-owner" }]);
  });

  it("does not treat omitted archived parent links from an older owner as a root", async () => {
    await stores.get("root-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "root" }], 1000);
    vi.mocked(runtime.remoteBackend).mockReturnValue({
      lookupArchivedThreads: async () => ({ threads: [await summary("root")] }),
    } as never);
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }))
      .rejects.toThrow("Upgrade the ancestor owner");
    expect((await summary("child-b")).parentThreadId).toBe("middle");
    expect(remoteUpdate).not.toHaveBeenCalled();
  });

  it("does not start promotion or provider archive with a stale expected parent", async () => {
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle",
      expectedParent: { backend: "codex", threadId: "elsewhere", instanceId: "root-owner" } })).rejects.toThrow("grouping changed");
    expect(remoteUpdate).not.toHaveBeenCalled();
    expect(await summary("child-b")).toMatchObject({ parentThreadId: "middle" });
  });

  it("preserves viewer pin labels, provenance, and curated ranks", async () => {
    const store = stores.get("middle-owner")!;
    for (const id of ["root", "child-b"]) {
      const ref = buildFederatedThreadRef({ backend: "codex", threadId: id, instanceId: owners.get(id)! });
      await store.addRemoteThreadPin({ ref, summary: await summary(id), instanceLabel: `Display ${id}`, pinnedVia: "explicit" });
      await store.setRemoteThreadLocalPin({ ref, pinnedRank: "8192" });
    }
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    const pins = await store.listRemoteThreadPins();
    for (const id of ["root", "child-b"]) expect(pins.find((pin) => pin.ref.threadId === id)).toMatchObject({
      instanceLabel: `Display ${id}`, pinnedVia: "explicit", localPinnedRank: "8192",
    });
  });

  it("promotes local survivors through a remote ancestor without remote-owner overlays", async () => {
    owners.set("local-survivor", "middle-owner");
    owners.set("ancestor-owned-survivor", "root-owner");
    await link("local-survivor", "middle");
    await link("ancestor-owned-survivor", "middle");
    await stores.get("middle-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "middle",
      threadIds: ["child-b", "local-survivor", "ancestor-owned-survivor", "child-a"] });
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "local-survivor", "ancestor-owned-survivor", "child-a", "after"]);
    expect(await summary("local-survivor")).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "root-owner" });
    expect((await summary("ancestor-owned-survivor")).parentThreadInstanceId).toBeUndefined();
    expect(await stores.get("middle-owner")!.getThreadOverlayState({ backend: "codex", threadId: "root" })).toBeUndefined();
    expect(await stores.get("root-owner")!.getThreadOverlayState({ backend: "codex", threadId: "local-survivor" })).toBeUndefined();
    expect((await stores.get("middle-owner")!.listRemoteThreadPins()).find((pin) => pin.ref.threadId === "root")?.summary?.subthreadOrder)
      .toEqual(["before", "child-b", "local-survivor", "ancestor-owned-survivor", "child-a", "after"]);
  });

  it("invalidates the archiving owner's queue when promotion mounts the surviving parent", async () => {
    owners.set("local-survivor", "middle-owner");
    await link("local-survivor", "middle");
    await stores.get("middle-owner")!.removeRemoteThreadPin({
      ref: buildFederatedThreadRef({ backend: "codex", threadId: "root", instanceId: "root-owner" }),
    });
    const publish = vi.mocked(getDesktopBackendRegistry().publishLocalEvent);
    publish.mockClear();
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    expect((await stores.get("middle-owner")!.listRemoteThreadPins()).map(({ ref }) => ref.threadId)).toContain("root");
    expect(publish.mock.calls.filter(([event]) => changesOperatorQueueMounts(event))).toHaveLength(1);
  });

  it.each([false, true])("retries a transport failure after one owner commits (viewer refreshed: %s)", async (refresh) => {
    if (refresh) {
      creationTimes.set("child-b", 20);
      creationTimes.set("child-a", 10);
      await mount("middle-owner", "child-b");
      await mount("middle-owner", "child-a");
      await stores.get("middle-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "middle", threadIds: [] });
    }
    const apply = remoteUpdate.getMockImplementation()!;
    let fail = true;
    remoteUpdate.mockImplementation(async (owner: string, request: UpdateSubthreadOrderRequest) => {
      if (owner === "fourth-owner" && !request.archivePromotion?.dryRun && fail) {
        fail = false;
        throw new Error("transport interrupted");
      }
      const result = await apply(owner, request);
      if (refresh && owner === "child-owner" && !request.archivePromotion?.dryRun) {
        await stores.get("middle-owner")!.updateRemoteThreadPinSnapshots([{
          ref: buildFederatedThreadRef({ backend: "codex", threadId: "child-b", instanceId: owner }),
          summary: await summary("child-b"), instanceLabel: owner,
        }]);
      }
      return result;
    });
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" })).rejects.toThrow("transport interrupted");
    expect((await summary("middle")).archivedAt).toBeUndefined();
    expect((await summary("child-b")).parentThreadId).toBe("root");
    expect((await summary("child-a")).parentThreadId).toBe("middle");
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "after"]);
    const rootPins = await stores.get("root-owner")!.listRemoteThreadPins();
    for (const id of ["child-b", "child-a"]) expect(rootPins.some((pin) => pin.ref.threadId === id)).toBe(true);
  });

  it.each(["lost ancestor response", "failed source commit"])("retains committed ancestor placement after %s", async (failure) => {
    const apply = remoteUpdate.getMockImplementation()!;
    let ancestorCommits = 0;
    let replayWrites: SqliteWriteDelta | undefined;
    remoteUpdate.mockImplementation(async (owner, request) => {
      if (owner !== "root-owner" || request.archivePromotion?.dryRun) return await apply(owner, request);
      ancestorCommits++;
      if (ancestorCommits > 1) {
        const measured = await measureSqliteWrites(() => apply(owner, request));
        replayWrites = measured.writes;
        return measured.result;
      }
      const response = await apply(owner, request);
      if (failure === "lost ancestor response") throw new Error(failure);
      return response;
    });
    if (failure === "failed source commit") {
      const source = stores.get("middle-owner")!;
      const applySource = source.applyArchiveSubthreadPromotion.bind(source);
      let fail = true;
      vi.spyOn(source, "applyArchiveSubthreadPromotion").mockImplementation((promotion, instanceId) => {
        if (!promotion.dryRun && fail) { fail = false; throw new Error(failure); }
        return applySource(promotion, instanceId);
      });
    }
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" })).rejects.toThrow(failure);
    expect((await summary("root")).subthreadOrder).toEqual(["before", "child-b", "child-a", "after"]);
    // A manual move after the commit is newer than the replayed request.
    await stores.get("root-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "root",
      threadIds: ["before", "child-a", "child-b", "after"] });
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    expect((await summary("root")).subthreadOrder).toEqual(["before", "child-a", "child-b", "after"]);
    expect(replayWrites).toBeDefined();
    expectSqliteWriteBudget({ scenario: "federation-archive-ancestor-promotion-repeat", writes: replayWrites!,
      note: "Replay after a committed ancestor promotion preserves placement and newer manual ranks with zero SQLite writes; 0 MB/day." });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-a", "child-b", "deeper", "after"]);
  });

  it("accepts owner events refreshing viewer membership before the final local commit", async () => {
    const apply = remoteUpdate.getMockImplementation()!;
    remoteUpdate.mockImplementation(async (owner, request) => {
      const result = await apply(owner, request);
      if (request.archivePromotion && !request.archivePromotion.dryRun) {
        const entries = await Promise.all(request.archivePromotion.children
          .filter(({ ref }) => ref.target.scope === "remote" && ref.target.instanceId === owner)
          .map(async ({ ref, instanceLabel }) => ({ ref, instanceLabel, summary: await summary(ref.threadId) })));
        await stores.get("middle-owner")!.updateRemoteThreadPinSnapshots(entries);
      }
      return result;
    });
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "after"]);
  });

  it("skips an older remote archive and replaces its slot under the nearest live ancestor", async () => {
    owners.set("older-archive", "root-owner");
    await link("older-archive", "root");
    await link("middle", "older-archive");
    await stores.get("root-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "root",
      threadIds: ["before", "older-archive", "after"] });
    await stores.get("root-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "older-archive" }], 500);
    await mount("middle-owner", "older-archive");
    await mount("middle-owner", "root");
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "after"]);
  });

  it("retains unranked remote siblings in their visible creation order", async () => {
    owners.set("unranked-remote", "fourth-owner");
    creationTimes.set("unranked-remote", 10);
    await link("unranked-remote", "root");
    await stores.get("root-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "root", threadIds: ["before", "middle"] });
    await mount("middle-owner", "root");
    expect(await tray()).toEqual(["before", "middle", "child-b", "deeper", "child-a", "unranked-remote", "after"]);
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    await stores.get("middle-owner")!.observeArchivedThreads([{ backend: "codex", threadId: "middle" }], 1000, { promoteSubthreads: true });
    expect(await tray()).toEqual(["before", "child-b", "deeper", "child-a", "unranked-remote", "after"]);
  });

  it("rolls back all relationships and cached membership on a failed owner transaction", async () => {
    const request = await (async () => {
      await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
      return remoteUpdate.mock.calls.find(([owner, entry]) => owner === "root-owner" && entry.archivePromotion?.dryRun === false)![1];
    })();
    // Restore only the root owner's cache/order to the pre-boundary snapshot.
    await stores.get("root-owner")!.removeRemoteThreadPin({ ref: buildFederatedThreadRef({ backend: "codex", threadId: "child-b", instanceId: "child-owner" }) });
    await stores.get("root-owner")!.removeRemoteThreadPin({ ref: buildFederatedThreadRef({ backend: "codex", threadId: "child-a", instanceId: "fourth-owner" }) });
    await stores.get("root-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "root", threadIds: ["before", "middle", "after"] });
    databases[0]!.raw.exec(`CREATE TRIGGER fail_promotion BEFORE INSERT ON remote_thread_pins
      WHEN NEW.thread_id = 'child-a' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
    expect(() => stores.get("root-owner")!.applyArchiveSubthreadPromotion(request.archivePromotion!, "root-owner")).toThrow("fixture failure");
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
    expect((await stores.get("root-owner")!.listRemoteThreadPins()).some((pin) => pin.ref.threadId === "child-b")).toBe(false);
  });

  it("rejects a child reparented after discovery without overwriting its owner or viewer", async () => {
    let moved = false;
    remoteUpdate.mockImplementation(async (owner: string, request: UpdateSubthreadOrderRequest) => {
      if (!moved && request.archivePromotion?.dryRun) {
        moved = true;
        await stores.get("child-owner")!.setThreadParent({ backend: "codex", threadId: "child-b", parentThreadId: "elsewhere" });
      }
      const { threadIds } = stores.get(owner)!.applyArchiveSubthreadPromotion(request.archivePromotion!, owner);
      return { backend: "codex", parentThreadId: request.parentThreadId, threadIds };
    });
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" })).rejects.toThrow("parent changed");
    expect(await summary("child-b")).toMatchObject({ parentThreadId: "elsewhere" });
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
    expect((await stores.get("middle-owner")!.listRemoteThreadPins()).find((pin) => pin.ref.threadId === "child-b")?.summary?.parentThreadId).toBe("middle");
  });

  // The peer moved child-b before this archive. Only the viewer's saved pin
  // snapshot still names the archived parent.
  const moveChildOnPeerOnly = () =>
    stores.get("child-owner")!.setThreadParent({ backend: "codex", threadId: "child-b", parentThreadId: "elsewhere" });
  const promotedIds = () => new Set(remoteUpdate.mock.calls.flatMap(([, request]) =>
    request.archivePromotion?.children.map(({ ref }) => ref.threadId) ?? []));

  it("rejects a child its disconnected peer already moved without overwriting the peer's parent", async () => {
    await moveChildOnPeerOnly();
    // No peer is connected, so the saved snapshot is all this viewer can see.
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }))
      .rejects.toThrow("Thread parent changed");
    expect(promotedIds().has("child-b")).toBe(true);
    expect(remoteUpdate.mock.calls.every(([, request]) => request.archivePromotion?.dryRun)).toBe(true);
    expect(await summary("child-b")).toMatchObject({ parentThreadId: "elsewhere" });
    expect(await summary("child-a")).toMatchObject({ parentThreadId: "middle", parentThreadInstanceId: "middle-owner" });
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
  });

  it("promotes from the live peer view when the saved snapshot still names the archived parent", async () => {
    await moveChildOnPeerOnly();
    // Every pinned peer is reachable and serves its owner's current row.
    vi.spyOn(runtime, "remoteThreadSummaries").mockReturnValue({
      resolvePinnedThreads: async (pins: readonly RemoteThreadPin[]) => {
        const served = await Promise.all(pins.map(async (pin) => ({ pin, row: await summary(pin.ref.threadId) })));
        return {
          threads: served.map(({ pin, row }) => ({ ...row,
            federation: { ref: pin.ref, instanceLabel: pin.instanceLabel, peerStatus: "connected" } })),
          refreshed: served.map(({ pin, row }) => ({ ref: pin.ref, summary: row, instanceLabel: pin.instanceLabel })),
          archived: [],
        };
      },
    } as never);
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    expect(promotedIds()).toEqual(new Set(["child-a"]));
    expect(await summary("child-b")).toMatchObject({ parentThreadId: "elsewhere" });
    expect(await summary("child-a")).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "root-owner" });
    expect((await summary("root")).subthreadOrder).toEqual(["before", "child-a", "after"]);
    const viewerPin = (await stores.get("middle-owner")!.listRemoteThreadPins()).find((pin) => pin.ref.threadId === "child-b");
    expect(viewerPin?.summary?.parentThreadId).toBe("elsewhere");
    // The promotion cached child-a's new parent itself; the next live read
    // replaces that copy with the owner's row once.
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    const { writes } = await measureSqliteWrites(() =>
      runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }));
    expectSqliteWriteBudget({ scenario: "federation-archive-live-peer-view-repeat", writes,
      note: "Archive promotion repeated once the viewer's pin snapshots match the live peer view: zero commits; a pin is written only when its peer's summary changed. 0 MB/day." });
  });

  it("falls back to saved snapshots when the live pin view cannot be read", async () => {
    vi.spyOn(runtime, "remoteThreadSummaries").mockReturnValue({
      resolvePinnedThreads: async () => { throw new Error("pin over budget"); },
    } as never);
    await runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" });
    expect(promotedIds()).toEqual(new Set(["child-b", "child-a"]));
    expect((await summary("root")).subthreadOrder).toEqual(["before", "child-b", "child-a", "after"]);
  });

  it.each(["membership", "order"])("rejects concurrent source %s changes before committing any promotion", async (change) => {
    const apply = remoteUpdate.getMockImplementation()!;
    let changed = false;
    remoteUpdate.mockImplementation(async (owner, request) => {
      if (!changed && request.archivePromotion?.dryRun) {
        changed = true;
        if (change === "membership") {
          owners.set("late-child", "middle-owner");
          await link("late-child", "middle");
        } else await stores.get("middle-owner")!.updateSubthreadOrder({ backend: "codex", parentThreadId: "middle",
          threadIds: ["child-a", "child-b"] });
      }
      return await apply(owner, request);
    });
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }))
      .rejects.toThrow("children changed before archive");
    expect((await summary("child-b")).parentThreadId).toBe("middle");
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
    expect(remoteUpdate.mock.calls.every(([, request]) => request.archivePromotion?.dryRun)).toBe(true);
  });

  it("batches 100 children by owner with no writes on repeat", async () => {
    for (let index = 0; index < 98; index++) {
      const id = `extra-${index}`;
      owners.set(id, "child-owner");
      await link(id, "middle");
    }
    const { writes } = await measureSqliteWrites(() => runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }));
    expectSqliteWriteBudget({ scenario: "federation-archive-subthread-promotion", writes,
      note: "100 direct children (98 unranked) across four owners: 6 boundary commits including recovery slots and viewer cache (~0.255 MB WAL); 10 such archives/day cost ~2.55 MB/day. No per-child commits; idle cost 0 MB/day." });
    const repeated = await measureSqliteWrites(() => runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" }));
    expectSqliteWriteBudget({ scenario: "federation-archive-subthread-promotion-repeat", writes: repeated.writes,
      note: "Repeated completed archive promotion: zero commits, 0 MB/day." });
    for (let index = 0; index < 98; index++) owners.delete(`extra-${index}`);
  });

  it.each(["offline", "denied", "upgrade"])("keeps relationships and caches intact when the last participant is %s", async (reason) => {
    if (reason === "offline") vi.mocked(runtime.assertRemoteNavigationQueryProtocol).mockImplementation((target) => {
      if (target.instanceId === "root-owner") throw new Error("offline");
    });
    else vi.mocked(runtime.remoteTargetSupportsCapability).mockImplementation((target, capability) =>
      target.instanceId !== "root-owner" || capability !== (reason === "denied" ? "thread_grouping" : "archive_subthread_promotion_v1"));
    await expect(runtime.ungroupRemoteChildrenOfArchivedThread({ backend: "codex", parentThreadId: "middle" })).rejects.toThrow();
    expect(await summary("child-b")).toMatchObject({ parentThreadId: "middle", parentThreadInstanceId: "middle-owner" });
    expect((await summary("root")).subthreadOrder).toEqual(["before", "middle", "after"]);
    expect(remoteUpdate).not.toHaveBeenCalled();
  });
});
