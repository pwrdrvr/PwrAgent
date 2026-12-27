import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { DirectoryLaunchpadOverlayState, NavigationDirectoryGitStatus, NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import {
  NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
  readNavigationReconciledDirectories,
  readNavigationReconciledRows,
} from "@pwragent/shared/navigation-query-events";
import { readNavigationReconciliationDiagnostic } from "@pwragent/shared/navigation-reconciliation-diagnostics";
import {
  compactNavigationDirectoryGitStatus,
  navigationDirectoryGitRevisions,
  navigationDirectoryRepositoryRevision,
  navigationQuerySnapshotAuxiliaryBytes,
  projectNavigationQuery,
  type NavigationQueryIndex,
} from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { NAVIGATION_RETAINED_BYTE_BUDGET } from "../app-server/navigation-index-read-pool";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  collectUnretainedLiveIndexesForTests,
  disposeLiveIndexesForTests,
  inspectLiveIndexRetentionForTests,
  loadLocalNavigationQueryIndex,
  loadSidebarNavigationQueryIndex,
  setLiveIndexRetentionForTests,
} from "../app-server/navigation-query-source";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests, type DesktopOwnerStorage } from "../storage/desktop-overlay-store";
import { navigationInvalidationForLocalEvent, projectLocalEventForFederation } from "../federation/federation-runtime";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import * as worktreeStore from "../git-info/worktree-store";
import { dstRunCount } from "./helpers/dst-kit";

const coverage = { state: "complete" as const };
const peer = { scope: "remote" as const, instanceId: "peer" };
type Mode = "owner" | "viewer" | "mounted" | "peer";
const MODES = ["owner", "viewer", "mounted", "peer"] as const satisfies readonly Mode[];

/** A peer answers in its own terms. The desktop names the owner on the way back. */
async function serve(store: NavigationQueryStore, scopeKey: string, request: NavigationQueryRequest,
  loadIndex: () => Promise<NavigationQueryIndex>) {
  const { federationTarget, ...local } = request;
  if (federationTarget?.scope !== "remote") return store.readPage({ scopeKey, incremental: true, request, loadIndex });
  const query = local.query.kind === "children" ? { ...local.query, parent: { ...local.query.parent, ownerInstanceId: undefined } }
    : local.query.kind === "exact" ? { ...local.query, identities: local.query.identities.map((ref) => ({ ...ref, ownerInstanceId: undefined })) }
    : local.query;
  const page = await store.readPage({ scopeKey, incremental: true, request: { ...local, query }, loadIndex });
  return expandNavigationRemoteOwner({ ...page, remoteOwner: { instanceId: federationTarget.instanceId, instanceLabel: "Peer" } });
}

/** A sidebar with every tray open. The owner learns of each edit only through
 * a gap, so its reconciled notice is the sidebar's one chance to refresh. */
function sidebar(mode: Mode, traysPerProject: number, pageSize?: number, scheduler?: fc.Scheduler,
  options?: { includeLenses?: boolean; omitDirectoryIndex?: boolean; legacyViewer?: boolean }) {
  // Each seam yields before and after its observation, so a value can be
  // stale by the time it lands.
  let scheduling = false;
  const seam = async <T>(label: string, observe: () => T | Promise<T>): Promise<T> => {
    if (scheduling) await scheduler?.schedule(Promise.resolve(), `${label} starts`);
    const value = await observe();
    if (scheduling) await scheduler?.schedule(Promise.resolve(), `${label} lands`);
    return value;
  };
  const threads = new Map<string, NavigationThreadSummary>();
  const git = new Map<string, NavigationDirectoryGitStatus>();
  const launchpads: Record<string, DirectoryLaunchpadOverlayState> = {};
  const demand = new Map<string, NavigationQueryRequest>();
  const target = mode === "peer" ? peer : undefined;
  const base: Omit<NavigationQueryRequest, "query"> = { protocol: 2, consumer: "main-sidebar",
    inventory: mode === "viewer" || mode === "mounted" ? "viewer" : "owner", ...(target ? { federationTarget: target } : {}), ...(pageSize ? { pageSize } : {}) };
  for (const project of [0, 1]) {
    const directoryKey = `directory:/fixture/${project}`;
    launchpads[directoryKey] = {
      directoryKey, directoryKind: "directory", directoryLabel: `Project ${project}`, directoryPath: `/fixture/${project}`,
      backend: "codex", executionMode: "default", workMode: "local", prompt: "", registeredAt: 1, createdAt: 1, updatedAt: 1,
    };
    for (let tray = 0; tray < traysPerProject; tray++) {
      const parentThreadId = `parent-${project}-${tray}`;
      const row = (id: string, updatedAt: number): NavigationThreadSummary => ({ id, source: "codex", title: id, titleSource: "explicit",
        createdAt: 1, updatedAt, threadStatus: "idle", inbox: { inInbox: false },
        linkedDirectories: [{ id: String(project), label: `Project ${project}`, kind: "local", path: `/fixture/${project}` }] });
      threads.set(parentThreadId, row(parentThreadId, 10));
      for (const child of [0, 1]) {
        const id = `child-${project}-${tray}-${child}`;
        threads.set(id, { ...row(id, 5), parentThreadId, parentThreadBackend: "codex" });
      }
      demand.set(parentThreadId, { ...base, query: { kind: "children", directoryKey,
        parent: { backend: "codex", threadId: parentThreadId, ...(target ? { ownerInstanceId: target.instanceId } : {}) } } });
    }
    demand.set(directoryKey, { ...base, query: { kind: "directory", directoryKey, roots: "unpinned" } });
  }
  demand.set("selection", { ...base, query: { kind: "exact",
    identities: [{ backend: "codex", threadId: "child-0-0-0", ...(target ? { ownerInstanceId: target.instanceId } : {}) }] } });
  if (!options?.omitDirectoryIndex) {
    demand.set("directory-index", { ...base, query: { kind: "directory-index" } });
  }
  if (options?.includeLenses) {
    demand.set("attention", { ...base, query: { kind: "lens", lens: "attention" } });
    demand.set("recents", { ...base, query: { kind: "lens", lens: "recents" } });
  }
  let reversed = false;
  const inventory = () => {
    const rows = structuredClone([...threads.values()]);
    if (reversed) rows.reverse();
    return { threads: rows, coverage, directories: buildDirectorySummaries({ threads: rows, launchpadsByKey: structuredClone(launchpads) }).map((directory) =>
      git.has(directory.key) ? { ...directory, gitStatus: git.get(directory.key) } : directory) };
  };
  let external = 0;
  const written: string[] = [];
  let notices = 0;
  const events: AgentEvent[] = [];
  const reads: string[] = [];
  let refreshed: Promise<void> | undefined;
  const store = new NavigationQueryStore();
  const names = new Map([...demand].map(([id, request]) => [JSON.stringify(request.query), id]));
  // One ordered stream carries every notice. A peer's can arrive late.
  const stream: AgentEvent[] = [];
  const deliver = () => {
    const event = stream.shift();
    if (!event) return;
    window.invalidate(undefined, [target ?? { scope: "local" }], event);
    refreshed = window.refresh(undefined, undefined, true);
  };
  const send = (event: AgentEvent) => {
    events.push(structuredClone(event));
    let delivered: AgentEvent = event;
    if (options?.legacyViewer && event.notification.method === "navigation/invalidated"
      && typeof event.notification.params.sourceMethod === "string") {
      const { reconciledDirectories: _dropped, ...rest } = event.notification.params;
      delivered = { ...event, notification: { method: "navigation/invalidated", params: { ...rest, sourceMethod: event.notification.params.sourceMethod } } };
    }
    if (target) {
      const projected = projectLocalEventForFederation(navigationInvalidationForLocalEvent(delivered) ?? delivered, target.instanceId);
      stream.push({ ...JSON.parse(JSON.stringify(projected)) as AgentEvent, federationTarget: target });
      if (scheduling) return;
    } else stream.push(delivered);
    deliver();
  };
  const live = new LiveNavigationIndex({
    backend: "all", version: () => `${external}:${written.length}`,
    changedKeys: (before) => before.startsWith(`${external}:`) ? written.slice(Number(before.split(":")[1])) : undefined,
    list: () => seam("list", () => ({ rows: inventory().threads, coverage })), sqlite: async (rows) => rows,
    cached: () => undefined, inputKeys: () => new Set(),
    join: () => seam("join", inventory),
    projectRows: (rows) => seam("project", () => rows.flatMap(({ id }) => structuredClone(threads.get(id) ?? []))),
    directories: () => seam("directories", () => ({ directories: inventory().directories })),
    notify: (row, options) => {
      notices++;
      const event: AgentEvent = { backend: "codex", notification: { method: "navigation/invalidated", params: row
        ? { sourceMethod: "navigation/threadSummary/updated", threadId: row.threadId }
        : { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, ...options?.directoryGit, ...options?.rowDelta, ...options?.directoryDelta } } };
      send(event);
    },
    failed: (error) => { throw error; },
  });
  // The peer's pinned thread files under the same project as local rows.
  const mount: NavigationThreadSummary = { ...threads.get("parent-0-0")!, id: "mount", pinnedRank: "100",
    federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: "mount", instanceId: "other" }), instanceLabel: "Other" } };
  const pins = { source: {}, appendsPins: true as const, prepare: async () => (index: NavigationQueryIndex) =>
    appendViewerNavigationPins({ ...index, localInstanceId: "viewer" }, [mount]) };
  const loadIndex = async () => {
    const index = await live.read(undefined, { federated: Boolean(target) });
    return mode === "mounted" ? live.viewer(index, pins, "1") : index;
  };
  const window = new NavigationWindowQueries({ getNavigationQueryPage: (request) => {
    reads.push(names.get(JSON.stringify(request.query))!);
    return seam("page", () => serve(store, "sidebar", request, loadIndex));
  } });
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await live.read();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await refreshed;
    }
  };
  return {
    threads, git, launchpads, reads, events, window, settle,
    notices: () => notices,
    reverse: () => { reversed = !reversed; },
    open: async () => { window.setDemand(demand); await window.refresh();
      for (const [id, request] of demand) {
        const entries = window.getSnapshot().resources.get(id)?.state.page?.entries;
        if (request.query.kind === "children") expect(entries, id).toHaveLength(Math.min(2, pageSize ?? 2));
        if (request.query.kind === "exact") expect(entries, id).toHaveLength(1);
      }
      reads.length = 0;
      events.length = 0;
      notices = 0;
    },
    interleave: () => { scheduling = true; },
    /** Another writer changed the database without an event. */
    write: () => { external++; void live.read(); },
    /** This process committed the row. Its event follows. */
    commit: (id: string) => { written.push(`codex:${id}`); void live.read(); },
    /** This process changed the row and announced it. */
    announce: (notification: AgentEvent["notification"]) => {
      const event: AgentEvent = { backend: "codex", notification };
      live.event(event);
      send(event);
    },
    deliver,
    /** Let everything land in the scheduler's order until nothing moves. */
    drain: async () => {
      let quiet = 0;
      for (let step = 0; quiet < 6; step++) {
        if (step > 4_000) throw new Error("The sidebar never settled");
        if (scheduler?.count()) { await scheduler.waitOne(); quiet = 0; }
        else if (stream.length) { deliver(); quiet = 0; }
        else { void live.read(); quiet++; }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      scheduling = false;
    },
    /** Another writer changed the database. No event names the row. */
    reconcile: async () => { external++; await settle(); },
    /** Every visible value agrees with a projection built from nothing. */
    verify: async () => {
      const fresh = new NavigationQueryStore();
      const resources = window.getSnapshot().resources;
      const index = await live.read();
      expect(index.threads.map(({ id }) => id).sort()).toEqual([...threads.keys()].sort());
      for (const [id, request] of demand) {
        const expected = await serve(fresh, "oracle", request, loadIndex);
        const visible = (page: NavigationQueryPage | undefined) => ({
          rows: page?.entries.map(({ row, placement }) => ({ row, placement })),
          directories: page?.directories,
          // An open tray draws its project from the directory index when mounted.
          ...(request.query.kind === "children" && !options?.omitDirectoryIndex ? {} : { counts: page?.counts, selectionDirectory: page?.selectionDirectory }),
        });
        expect(visible(resources.get(id)?.state.page), id).toEqual(visible(expected));
      }
    },
    close: () => { window.dispose(); live.close(); },
  };
}

const edit = fc.record({
  kind: fc.constantFrom("status", "unread", "title", "activity", "working", "pin", "settle", "parent", "remove", "git",
    "launchpad-activity", "launchpad-backend", "launchpad-internal", "launchpad-toggle", "reorder", "future"),
  project: fc.constantFrom(0, 1), tray: fc.constantFrom(0, 1), child: fc.constantFrom(undefined, 0, 1), value: fc.integer({ min: 0, max: 3 }),
});
type Edit = typeof edit extends fc.Arbitrary<infer T> ? T : never;

function apply(f: ReturnType<typeof sidebar>, { kind, project, tray, child, value }: Edit) {
  const id = child === undefined ? `parent-${project}-${tray}` : `child-${project}-${tray}-${child}`;
  const row = f.threads.get(id);
  const directoryKey = `directory:/fixture/${project}`;
  if (kind === "launchpad-activity") {
    const lp = f.launchpads[directoryKey];
    if (lp) lp.updatedAt = 50 + value;
    return;
  }
  if (kind === "launchpad-backend") {
    const lp = f.launchpads[directoryKey];
    if (lp) lp.backend = value % 2 ? "claude" : "codex";
    return;
  }
  if (kind === "launchpad-internal") {
    const lp = f.launchpads[directoryKey];
    if (lp) {
      lp.prompt = `draft-${value}`;
      lp.executionMode = value % 2 ? "full-access" : "default";
    }
    return;
  }
  if (kind === "launchpad-toggle") {
    if (value % 2 === 0) delete f.launchpads[directoryKey];
    else f.launchpads[directoryKey] = {
      directoryKey, directoryKind: "directory", directoryLabel: `Project ${project}`, directoryPath: `/fixture/${project}`,
      backend: "codex", executionMode: "default", workMode: "local", prompt: "", registeredAt: 1, createdAt: 1, updatedAt: 1,
    };
    return;
  }
  if (!row) return;
  if (kind === "status") row.threadStatus = value % 2 ? "active" : "idle";
  else if (kind === "unread") row.inbox = { inInbox: value % 2 === 1 };
  else if (kind === "title") row.title = `Title ${value}`;
  else if (kind === "activity") row.updatedAt = 20 + value;
  else if (kind === "working") row.gitWorkingState = { ahead: value, behind: 0, stagedCount: value } as unknown as NavigationThreadSummary["gitWorkingState"];
  else if (kind === "pin") row.pinnedRank = value % 2 ? "100" : undefined;
  else if (kind === "settle") row.settledAt = value % 2 ? 1 : undefined;
  else if (kind === "parent" && child !== undefined) row.parentThreadId = `parent-${project}-${value % 2}`;
  else if (kind === "remove" && child !== undefined) f.threads.delete(id);
  else if (kind === "git") f.git.set(directoryKey, { currentBranch: `branch-${value}` });
  else if (kind === "reorder") f.reverse();
  // A field this build has never classified must keep the broad refresh.
  else if (kind === "future") Object.assign(row, { linkedDirectories: [{ ...row.linkedDirectories[0]!, label: `Label ${value}` }] });
}

it("keeps every mounted page equal to a fresh projection after unannounced edits", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...MODES), fc.constantFrom(undefined, 1),
    fc.array(fc.array(edit, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 4 }), async (mode, pageSize, batches) => {
      const f = sidebar(mode, 2, pageSize);
      try {
        await f.open();
        for (const batch of batches) {
          for (const next of batch) apply(f, next);
          await f.reconcile();
          await f.verify();
        }
      } finally { f.close(); }
    }), { numRuns: dstRunCount(5) });
});

const ANNOUNCED: Partial<Record<Edit["kind"], (row: NavigationThreadSummary) => AgentEvent["notification"]>> = {
  status: (row) => ({ method: "thread/status/changed", params: { threadId: row.id, status: { type: row.threadStatus as "active" | "idle" } } }),
  unread: (row) => ({ method: "navigation/thread/seen", params: { threadId: row.id } }),
  title: (row) => ({ method: "thread/name/updated", params: { threadId: row.id, threadName: row.title } }),
  pin: (row) => row.pinnedRank ? { method: "thread/pin/added", params: { threadId: row.id, pinnedRank: row.pinnedRank } }
    : { method: "thread/pin/removed", params: { threadId: row.id } },
  settle: (row) => ({ method: "thread/settled/updated", params: { threadId: row.id, threadIds: [row.id], settledAt: row.settledAt } }),
  parent: (row) => ({ method: "thread/parent/set", params: { threadId: row.id, parentThreadId: row.parentThreadId! } }),
};
const race = fc.record({ edit, source: fc.constantFrom("event", "commit", "external", "refresh"), steps: fc.nat({ max: 6 }), deliver: fc.boolean() });
type Race = typeof race extends fc.Arbitrary<infer T> ? T : never;

/** Edits land while pages, joins and peer notices are still on their way. */
async function replayRaces(mode: Mode, pageSize: number | undefined, races: readonly Race[], scheduler: fc.Scheduler) {
  const f = sidebar(mode, 2, pageSize, scheduler);
  try {
    await f.open();
    f.interleave();
    for (const { edit: next, source, steps, deliver } of races) {
      const advance = async () => {
        for (let step = 0; step < steps; step++) {
          if (scheduler.count()) await scheduler.waitOne();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      const id = next.child === undefined ? `parent-${next.project}-${next.tray}` : `child-${next.project}-${next.tray}-${next.child}`;
      apply(f, next);
      const row = f.threads.get(id);
      const event = (source === "event" || source === "commit") && row && (next.kind !== "parent" || next.child !== undefined) ? ANNOUNCED[next.kind]?.(row) : undefined;
      if (event && source === "commit") {
        f.commit(id);
        await advance();
      }
      if (event) f.announce(event);
      else if (source === "refresh") f.announce({ method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } });
      else f.write();
      if (deliver) f.deliver();
      await advance();
    }
    await f.drain();
    await f.verify();
  } finally { f.close(); }
}

it("converges on the owner's rows when edits overtake reads, joins and peer notices", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...MODES), fc.constantFrom(undefined, 1),
    fc.array(race, { minLength: 1, maxLength: 6, size: "max" }), fc.scheduler(), replayRaces), { numRuns: dstRunCount(5) });
});

it.each(MODES)("re-reads only the open tray that holds a changed thread (%s)", async (mode) => {
  const costs: number[] = [];
  for (const trays of [2, 8]) {
    const f = sidebar(mode, trays);
    try {
      await f.open();
      const child = f.threads.get("child-0-1-0")!;
      child.threadStatus = "active";
      child.updatedAt = 30;
      await f.reconcile();
      await f.verify();
      expect(f.notices()).toBe(1);
      expect([...new Set(f.reads)].sort()).toEqual(["directory-index", "directory:/fixture/0", "parent-0-1", "selection"]);
      costs.push(f.reads.length);
    } finally { f.close(); }
  }
  // More open trays must not make one row's status dearer.
  expect(costs[1]).toBe(costs[0]);
});

it("keeps the broad refresh when a thread changes parents", async () => {
  const f = sidebar("owner", 2);
  try {
    await f.open();
    f.threads.get("child-0-0-0")!.parentThreadId = "parent-0-1";
    await f.reconcile();
    await f.verify();
    expect(new Set(f.reads).size).toBe(8);
  } finally { f.close(); }
});

it.each(MODES)("refreshes a project whose Git status changed along with another project's thread (%s)", async (mode) => {
  const f = sidebar(mode, 2);
  try {
    f.git.set("directory:/fixture/1", { currentBranch: "main" });
    await f.open();
    f.git.set("directory:/fixture/1", { currentBranch: "topic" });
    f.threads.get("child-0-1-0")!.threadStatus = "active";
    await f.reconcile();
    await f.verify();
    expect(f.reads).toContain("directory:/fixture/1");
    // Trays beside a mounted pin carry no Git proof, so they read again.
    if (mode !== "mounted") expect(f.reads).not.toContain("parent-0-0");
  } finally { f.close(); }
});

it("rejects a changed-row list that could be partial", () => {
  const rows = [{ backend: "codex", threadId: "a" }];
  const change = { key: "directory:/a", revisions: { repository: "0123456789abcdef", descriptor: "0123456789abcdef" } };
  expect(readNavigationReconciledRows({ backend: "all", rows })).toEqual({ backend: "all", rows });
  for (const value of [undefined, null, [], {}, { rows }, { backend: "future", rows }, { backend: "all" }, { backend: "all", rows: [] },
    { backend: "all", rows: [...rows, { backend: "codex" }] }, { backend: "all", rows: [{ ...rows[0], ownerInstanceId: "peer" }] },
    { backend: "all", rows: Array.from({ length: 33 }, (_, i) => ({ backend: "codex", threadId: String(i) })) },
    { backend: "all", rows, directoryGitChanges: [] }, { backend: "all", rows, directoryGitChanges: [change, change] }]) {
    expect(readNavigationReconciledRows(value), JSON.stringify(value)).toBeUndefined();
  }
});

it.each(MODES)("scopes a directory launchpad latestUpdatedAt change without re-reading unrelated trays (%s)", async (mode) => {
  const costs0: number[] = [];
  const costs1: number[] = [];
  for (const trays of [2, 8]) {
    const f = sidebar(mode, trays, undefined, undefined, { includeLenses: true });
    try {
      await f.open();
      f.launchpads["directory:/fixture/0"]!.updatedAt = 999;
      await f.reconcile();
      await f.verify();
      expect(f.notices()).toBe(1);
      expect([...new Set(f.reads)].sort()).toEqual(["directory-index", "directory:/fixture/0", "selection"]);
      costs0.push(f.reads.length);

      f.reads.length = 0;
      f.launchpads["directory:/fixture/1"]!.updatedAt = 1_000;
      await f.reconcile();
      await f.verify();
      expect(f.notices()).toBe(2);
      expect([...new Set(f.reads)].sort()).toEqual(["directory-index", "directory:/fixture/1"]);
      costs1.push(f.reads.length);
    } finally { f.close(); }
  }
  expect(costs0[1]).toBe(costs0[0]);
  expect(costs1[1]).toBe(costs1[0]);
});

it("emits no notice for internal-only launchpad edits that do not change directory projections", async () => {
  const f = sidebar("owner", 2, undefined, undefined, { includeLenses: true });
  try {
    await f.open();
    const lp = f.launchpads["directory:/fixture/0"]!;
    lp.prompt = "typing a draft";
    lp.executionMode = "full-access";
    lp.updatedAt = 8; // Still below thread updatedAt (10), so latestUpdatedAt stays 10.
    await f.reconcile();
    await f.verify();
    expect(f.notices()).toBe(0);
    expect(f.reads).toEqual([]);
  } finally { f.close(); }
});

it("keeps broad refresh for older peers that ignore reconciledDirectories", async () => {
  // Pure launchpad activity AND combined row + launchpad activity must never emit
  // top-level reconciledRows or directoryGitChanges alongside reconciledDirectories.
  for (const combineRow of [false, true]) {
    const legacy = sidebar("peer", 2, undefined, undefined, { includeLenses: true, legacyViewer: true });
    const modern = sidebar("peer", 2, undefined, undefined, { includeLenses: true });
    try {
      await legacy.open();
      await modern.open();
      for (const f of [legacy, modern]) {
        f.launchpads["directory:/fixture/1"]!.updatedAt = 999;
        if (combineRow) f.threads.get("child-0-1-0")!.threadStatus = "active";
        await f.reconcile();
        await f.verify();
      }
      const wire = modern.events.at(-1)!;
      expect(wire.notification.method).toBe("navigation/invalidated");
      const params = wire.notification.method === "navigation/invalidated" && "sourceMethod" in wire.notification.params
        ? wire.notification.params : undefined;
      expect(params?.reconciledDirectories).toEqual({
        backend: "all",
        directoryKeys: ["directory:/fixture/1"],
        ...(combineRow ? { rows: [{ backend: "codex", threadId: "child-0-1-0" }] } : {}),
      });
      expect(params?.reconciledRows).toBeUndefined();
      expect(params?.directoryGitChanges).toBeUndefined();
      // Older peer ignores reconciledDirectories and refreshes every mounted collection.
      expect(new Set(legacy.reads).size).toBe(10);
      // Modern peer skips unrelated trays and lenses.
      expect([...new Set(modern.reads)].sort()).toEqual(combineRow
        ? ["attention", "directory-index", "directory:/fixture/0", "directory:/fixture/1", "parent-0-1", "recents", "selection"]
        : ["directory-index", "directory:/fixture/1"]);
    } finally {
      legacy.close();
      modern.close();
    }
  }
});

it("refreshes matching child trays when directory-index is not mounted and skips non-matching trays", async () => {
  const f = sidebar("owner", 2, undefined, undefined, { includeLenses: true, omitDirectoryIndex: true });
  try {
    await f.open();
    f.launchpads["directory:/fixture/1"]!.updatedAt = 999;
    await f.reconcile();
    await f.verify();
    expect([...new Set(f.reads)].sort()).toEqual(["directory:/fixture/1", "parent-1-0", "parent-1-1"]);
  } finally { f.close(); }
});

it("rejects a changed-directory list that could be partial", () => {
  const keys = ["directory:/a"];
  const rows = [{ backend: "codex", threadId: "a" }];
  const revision = "a".repeat(43);
  const change = { key: "directory:/a", revisions: { version: 1 as const, repository: revision, descriptor: revision } };
  expect(readNavigationReconciledDirectories({ backend: "all", directoryKeys: keys })).toEqual({
    backend: "all", directoryKeys: new Set(keys),
  });
  expect(readNavigationReconciledDirectories({ backend: "all", directoryKeys: keys, rows, directoryGitChanges: [change] })).toEqual({
    backend: "all", directoryKeys: new Set(keys), rows,
    directoryGit: new Map([[change.key, change.revisions]]),
  });
  for (const value of [
    undefined, null, [], {}, { directoryKeys: keys }, { backend: "future", directoryKeys: keys },
    { backend: "all" }, { backend: "all", directoryKeys: [] }, { backend: "all", directoryKeys: ["directory:/a", "directory:/a"] },
    { backend: "all", directoryKeys: [""] },
    { backend: "all", directoryKeys: Array.from({ length: 101 }, (_, i) => `directory:/${i}`) },
    { backend: "all", directoryKeys: Array.from({ length: 20 }, (_, i) => `directory:/${i}/${"x".repeat(900)}`) },
    { backend: "all", directoryKeys: keys, rows: [] },
    { backend: "all", directoryKeys: keys, rows: Array.from({ length: 33 }, (_, i) => ({ backend: "codex", threadId: String(i) })) },
    { backend: "all", directoryKeys: keys, rows: [{ backend: "codex", threadId: "a", ownerInstanceId: "peer" }] },
    { backend: "all", directoryKeys: keys, directoryGitChanges: [] },
    { backend: "all", directoryKeys: keys, directoryGitChanges: [change, change] },
  ]) {
    expect(readNavigationReconciledDirectories(value), JSON.stringify(value)).toBeUndefined();
  }
});

it("falls back to broad refresh when directory activity overflows even alongside a valid Git or row change", async () => {
  for (const includeRowChange of [false, true]) {
    const dirCount = 102;
    const threads = new Map<string, NavigationThreadSummary>();
    const launchpads: Record<string, DirectoryLaunchpadOverlayState> = {};
    const git = new Map<string, NavigationDirectoryGitStatus>();
    for (let d = 0; d < dirCount; d++) {
      const directoryKey = `directory:/fixture/${d}`;
      launchpads[directoryKey] = {
        directoryKey, directoryKind: "directory", directoryLabel: `Project ${d}`, directoryPath: `/fixture/${d}`,
        backend: "codex", executionMode: "default", workMode: "local", prompt: "", registeredAt: 1, createdAt: 1, updatedAt: 1,
      };
      threads.set(`t-${d}`, {
        id: `t-${d}`, source: "codex", title: `Thread ${d}`, titleSource: "explicit",
        createdAt: 1, updatedAt: 10, threadStatus: "idle", inbox: { inInbox: false },
        linkedDirectories: [{ id: String(d), label: `Project ${d}`, kind: "local", path: `/fixture/${d}` }],
      });
    }
    git.set("directory:/fixture/0", { currentBranch: "main" });
    let version = 0;
    const events: AgentEvent[] = [];
    const reads: string[] = [];
    let refreshed: Promise<void> | undefined;
    const store = new NavigationQueryStore();
    const demand = new Map<string, NavigationQueryRequest>([
      ["directory-index", { protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "directory-index" } }],
      ["dir-0", { protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "directory", directoryKey: "directory:/fixture/0", roots: "unpinned" } }],
      ["dir-100", { protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "directory", directoryKey: "directory:/fixture/100", roots: "unpinned" } }],
      ["attention", { protocol: 2, consumer: "main-sidebar", inventory: "owner", query: { kind: "lens", lens: "attention" } }],
    ]);
    const names = new Map([...demand].map(([id, request]) => [JSON.stringify(request.query), id]));
    const build = () => {
      const rows = structuredClone([...threads.values()]);
      return {
        threads: rows,
        coverage,
        directories: buildDirectorySummaries({ threads: rows, launchpadsByKey: structuredClone(launchpads) }).map((directory) =>
          git.has(directory.key) ? { ...directory, gitStatus: git.get(directory.key) } : directory),
      };
    };
    const live = new LiveNavigationIndex({
      backend: "all",
      version: () => String(version),
      changedKeys: () => undefined,
      list: async () => ({ rows: build().threads, coverage }),
      sqlite: async (rows) => rows,
      cached: () => undefined,
      inputKeys: () => new Set(),
      join: async () => build(),
      projectRows: async (rows) => rows.flatMap(({ id }) => structuredClone(threads.get(id) ?? [])),
      directories: async () => ({ directories: build().directories }),
      notify: (_row, options) => {
        const event: AgentEvent = {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: {
              sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
              ...options?.directoryGit,
              ...options?.rowDelta,
              ...options?.directoryDelta,
            },
          },
        };
        events.push(structuredClone(event));
        window.invalidate(undefined, [{ scope: "local" }], event);
        refreshed = window.refresh(undefined, undefined, true);
      },
      failed: (error) => { throw error; },
    });
    const window = new NavigationWindowQueries({
      getNavigationQueryPage: (request) => {
        reads.push(names.get(JSON.stringify(request.query))!);
        return store.readPage({ scopeKey: "overflow", incremental: true, request, loadIndex: () => live.read() });
      },
    });
    try {
      window.setDemand(demand);
      await window.refresh();
      reads.length = 0;
      events.length = 0;

      for (let d = 0; d < dirCount; d++) launchpads[`directory:/fixture/${d}`]!.updatedAt = 999;
      git.set("directory:/fixture/0", { currentBranch: "topic" });
      if (includeRowChange) threads.get("t-0")!.threadStatus = "active";
      version += 1;
      for (let i = 0; i < 10; i++) {
        await live.read();
        await new Promise<void>((r) => setImmediate(r));
        await refreshed;
      }

      expect(events).toHaveLength(1);
      const wire = events[0]!;
      const params = wire.notification.method === "navigation/invalidated" && typeof wire.notification.params.sourceMethod === "string"
        ? wire.notification.params : undefined;
      expect(params?.reconciledDirectories).toBeUndefined();
      expect(params?.reconciledRows).toBeUndefined();
      expect(params?.directoryGitChanges).toBeUndefined();
      // Every mounted page must refresh broadly, including directory 100 whose activity changed.
      expect([...new Set(reads)].sort()).toEqual(["attention", "dir-0", "dir-100", "directory-index"]);
      expect(window.getSnapshot().resources.get("dir-100")?.state.page?.selectionDirectory?.latestUpdatedAt).toBe(999);
    } finally {
      window.dispose();
      live.close();
    }
  }
});

it("matches full rejoin latestUpdatedAt after incremental unread toggle on collapsed and single workspaces", async () => {
  // Case 1: collapsed workspace (`latestUpdatedAt: undefined`) with both undefined and explicit 0 timestamps.
  const workspaceRow: NavigationThreadSummary = {
    id: "ws-1", source: "codex", title: "Scratch", titleSource: "explicit",
    createdAt: 1, threadStatus: "idle", inbox: { inInbox: false },
    linkedDirectories: [{ id: "ws", label: "Scratch", kind: "local", path: "/workspaces-a/ws-a" }],
  };
  const workspaceRow2: NavigationThreadSummary = {
    id: "ws-2", source: "codex", title: "Scratch 2", titleSource: "explicit",
    createdAt: 2, updatedAt: 0, threadStatus: "idle", inbox: { inInbox: false },
    linkedDirectories: [{ id: "ws2", label: "Scratch 2", kind: "local", path: "/workspaces-b/ws-b" }],
  };
  const state = new Map<string, NavigationThreadSummary>([[workspaceRow.id, workspaceRow], [workspaceRow2.id, workspaceRow2]]);
  let version = 0;
  const notices: unknown[] = [];
  const build = () => {
    const rows = structuredClone([...state.values()]);
    return { threads: rows, coverage, directories: buildDirectorySummaries({ threads: rows, workspaceRoots: ["/workspaces-a", "/workspaces-b"] }) };
  };
  const live = new LiveNavigationIndex({
    backend: "all",
    version: () => String(version),
    changedKeys: () => undefined,
    list: async () => ({ rows: build().threads, coverage }),
    sqlite: async (rows) => rows,
    cached: () => undefined,
    inputKeys: () => new Set(),
    join: async () => build(),
    projectRows: async (rows) => rows.flatMap(({ id }) => structuredClone(state.get(id) ?? [])),
    directories: async () => ({ directories: build().directories }),
    notify: (_row, options) => { notices.push(options?.reconciliation); },
    failed: (error) => { throw error; },
  });
  try {
    const initial = await live.read();
    expect(initial.directories[0]!.kind).toBe("workspace");
    expect(initial.directories[0]!.latestUpdatedAt).toBeUndefined();

    state.get("ws-1")!.inbox = { inInbox: true };
    live.event({ backend: "codex", notification: { method: "navigation/thread/seen", params: { threadId: "ws-1" } } });
    expect((await live.read()).directories[0]!.latestUpdatedAt).toBeUndefined();

    // Toggling unread on a thread with explicit `updatedAt: 0` in a collapsed workspace must also preserve `undefined`.
    state.get("ws-2")!.inbox = { inInbox: true };
    live.event({ backend: "codex", notification: { method: "navigation/thread/seen", params: { threadId: "ws-2" } } });
    expect((await live.read()).directories[0]!.latestUpdatedAt).toBeUndefined();

    // A full rejoin immediately afterward must agree with incremental apply (zero directory-delta notice).
    version += 1;
    await live.read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(notices).toEqual([]);
  } finally { live.close(); }

  // Case 2: single uncollapsed workspace keeps latestUpdatedAt: 0 when timestamps drop to 0.
  const singleRow: NavigationThreadSummary = {
    id: "single-1", source: "codex", title: "Single Scratch", titleSource: "explicit",
    createdAt: 1, updatedAt: 10, threadStatus: "idle", inbox: { inInbox: false },
    linkedDirectories: [{ id: "ws", label: "Scratch", kind: "local", path: "/workspaces-a/ws-a" }],
  };
  const singleState = new Map<string, NavigationThreadSummary>([[singleRow.id, singleRow]]);
  let singleVersion = 0;
  const singleNotices: unknown[] = [];
  const buildSingle = () => {
    const rows = structuredClone([...singleState.values()]);
    return { threads: rows, coverage, directories: buildDirectorySummaries({ threads: rows, workspaceRoots: ["/workspaces-a"] }) };
  };
  const singleLive = new LiveNavigationIndex({
    backend: "all",
    version: () => String(singleVersion),
    changedKeys: () => undefined,
    list: async () => ({ rows: buildSingle().threads, coverage }),
    sqlite: async (rows) => rows,
    cached: () => undefined,
    inputKeys: () => new Set(),
    join: async () => buildSingle(),
    projectRows: async (rows) => rows.flatMap(({ id }) => structuredClone(singleState.get(id) ?? [])),
    directories: async () => ({ directories: buildSingle().directories }),
    notify: (_row, options) => { singleNotices.push(options?.reconciliation); },
    failed: (error) => { throw error; },
  });
  try {
    expect((await singleLive.read()).directories[0]!.latestUpdatedAt).toBe(10);
    singleState.get("single-1")!.updatedAt = 0;
    singleLive.event({ backend: "codex", notification: { method: "navigation/thread/seen", params: { threadId: "single-1" } } });
    let afterDrop = await singleLive.read();
    for (let i = 0; i < 10 && afterDrop.directories[0]!.latestUpdatedAt !== 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      afterDrop = await singleLive.read();
    }
    expect(afterDrop.directories[0]!.latestUpdatedAt).toBe(0);
    singleNotices.length = 0;
    singleVersion += 1;
    await singleLive.read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(singleNotices).toEqual([]);
  } finally { singleLive.close(); }
});

it("evaluates shouldSeed once per drain even if it flips while list is awaiting", async () => {
  const row: NavigationThreadSummary = {
    id: "t-seed", source: "codex", title: "Seed", titleSource: "explicit",
    createdAt: 1, updatedAt: 1, threadStatus: "idle", inbox: { inInbox: false },
    linkedDirectories: [],
  };
  let shouldSeedValue = true;
  const listSavedCalls: boolean[] = [];
  const joinModes: string[] = [];
  const live = new LiveNavigationIndex({
    backend: "all",
    version: () => "1",
    changedKeys: () => undefined,
    shouldSeed: () => shouldSeedValue,
    list: async (_scope, saved) => {
      listSavedCalls.push(saved);
      // Simulate another instance finishing startup publication while this list awaits.
      await Promise.resolve();
      shouldSeedValue = false;
      return { rows: [row], coverage: saved ? { state: "checking" } : coverage, verifyAfterSeed: saved };
    },
    sqlite: async (rows) => rows,
    cached: () => undefined,
    inputKeys: () => new Set(),
    join: async (rows, cov, mode) => {
      joinModes.push(mode);
      return { threads: rows as NavigationThreadSummary[], directories: [], coverage: cov };
    },
    projectRows: async (rows) => rows as NavigationThreadSummary[],
    directories: async () => ({ directories: [] }),
    notify: () => {},
    failed: (error) => { throw error; },
  });
  try {
    const seeded = await live.read();
    expect(seeded.coverage?.state).toBe("checking");
    expect(listSavedCalls[0]).toBe(true);
    expect(joinModes[0]).toBe("saved");
    // Follow-up verification transitions to complete cleanly.
    let settled = seeded;
    for (let i = 0; i < 10 && settled.coverage?.state !== "complete"; i++) {
      await new Promise<void>((r) => setImmediate(r));
      settled = await live.read();
    }
    expect(settled.coverage?.state).toBe("complete");
    expect(listSavedCalls).toEqual([true, false]);
    expect(joinModes).toEqual(["saved", "refresh"]);
  } finally { live.close(); }
});

it("compacts directory gitStatus without changing projected status or revision proofs", () => {
  const branchDetail = fc.record({
    name: fc.string({ minLength: 1, maxLength: 24 }),
    inUse: fc.boolean(),
    lastCommitAt: fc.option(fc.integer({ min: 0, max: 1_800_000_000 }), { nil: undefined }),
  });
  const commitSummary = fc.record({
    sha: fc.string({ minLength: 7, maxLength: 40 }),
    shortSha: fc.string({ minLength: 7, maxLength: 12 }),
    committedAt: fc.integer({ min: 0, max: 1_800_000_000 }),
    subject: fc.string({ maxLength: 60 }),
  });
  const statusArb: fc.Arbitrary<NavigationDirectoryGitStatus> = fc.record({
    currentBranch: fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
    defaultBranch: fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
    upstreamBranch: fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
    worktreeCreationAvailable: fc.option(fc.boolean(), { nil: undefined }),
    worktreeCreationUnavailableReason: fc.option(fc.string({ maxLength: 32 }), { nil: undefined }),
    ahead: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
    behind: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
    syncState: fc.option(fc.constantFrom("in-sync", "ahead", "behind", "diverged", "untracked", "status-unavailable"), { nil: undefined }),
    directoryMissing: fc.option(fc.boolean(), { nil: undefined }),
    statusUnavailableReason: fc.option(fc.string({ maxLength: 32 }), { nil: undefined }),
    originRepository: fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
    remoteRepositories: fc.option(fc.array(fc.string({ maxLength: 40 }), { maxLength: 4 }), { nil: undefined }),
    branches: fc.option(fc.array(fc.string({ minLength: 1, maxLength: 24 }), { maxLength: 10 }), { nil: undefined }),
    branchDetails: fc.option(fc.array(branchDetail, { maxLength: 6 }), { nil: undefined }),
    baseBranches: fc.option(fc.array(fc.string({ minLength: 1, maxLength: 24 }), { maxLength: 10 }), { nil: undefined }),
    baseBranchDetails: fc.option(fc.array(branchDetail, { maxLength: 6 }), { nil: undefined }),
    recentCommits: fc.option(fc.array(commitSummary, { maxLength: 6 }), { nil: undefined }),
    handoffBranches: fc.option(fc.array(fc.string({ minLength: 1, maxLength: 24 }), { maxLength: 4 }), { nil: undefined }),
  });
  fc.assert(fc.property(fc.option(statusArb, { nil: undefined }), (status) => {
    const compacted = compactNavigationDirectoryGitStatus(status);
    expect(navigationDirectoryRepositoryRevision(compacted)).toEqual(navigationDirectoryRepositoryRevision(status));
    expect(navigationDirectoryGitRevisions(compacted)).toEqual(navigationDirectoryGitRevisions(status));
    const directory = (gitStatus: NavigationDirectoryGitStatus | undefined) => ({
      key: "directory:/repo", kind: "directory" as const, label: "repo", path: "/repo",
      threadKeys: [], needsAttentionCount: 0, ...(gitStatus !== undefined ? { gitStatus } : {}),
    });
    const req: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } };
    expect(projectNavigationQuery({ index: { threads: [], directories: [directory(compacted)], coverage }, request: req }).directories)
      .toEqual(projectNavigationQuery({ index: { threads: [], directories: [directory(status)], coverage }, request: req }).directories);
  }), { numRuns: 50 });
});

type RetentionCommand =
  | { kind: "read"; backend: "all" | "codex" }
  | { kind: "expireIdle" }
  | { kind: "gc" }
  | { kind: "advance"; ms: number }
  | { kind: "setCoverage"; state: "complete" | "checking" | "degraded" }
  | { kind: "editRow"; value: number };

function createRetentionHarness(options: {
  threadCount: number;
  titlePadding?: number;
  directoryCount?: number;
  bulkyGitStatus?: boolean;
  budgetBytes?: number;
  idleReleaseMs?: number;
}) {
  // Absolute fixture paths otherwise reach real Git metadata probes during
  // verification. Their I/O can outlast any number of setImmediate turns.
  listingDiagnostics.setEnabled(true, "replay");
  const rootProbe = vi.spyOn(worktreeStore, "resolveWorktreeRepositoryDirectory").mockResolvedValue(undefined);
  const separateProbe = vi.spyOn(worktreeStore, "readSeparateGitProjectCheckout").mockResolvedValue(undefined);
  const dirCount = options.directoryCount ?? 2;
  const pad = "x".repeat(options.titlePadding ?? 512);
  const rows: NavigationThreadSummary[] = Array.from({ length: options.threadCount }, (_, i) => ({
    id: `t-${i}`,
    source: i % 2 === 0 ? "codex" : "claude",
    title: `Thread ${i} ${pad}`,
    titleSource: "explicit",
    createdAt: i + 1,
    updatedAt: i + 1,
    threadStatus: "idle",
    inbox: { inInbox: false },
    linkedDirectories: [{ id: `d-${i % dirCount}`, label: `Project ${i % dirCount}`, kind: "local", path: `/fixture/${i % dirCount}` }],
  }));
  const gitCache: Record<string, { directoryKey: string; fetchedAt: number; gitStatus: NavigationDirectoryGitStatus }> = {};
  if (options.bulkyGitStatus) {
    const branches = Array.from({ length: 80 }, (_, b) => `feature/branch-with-long-name-${b}`);
    const branchDetails = branches.map((name, b) => ({ name, inUse: b === 0, lastCommitAt: 1_700_000_000 + b }));
    const recentCommits = Array.from({ length: 20 }, (_, c) => ({
      sha: `${String(c).padStart(40, "a")}`, shortSha: `${String(c).padStart(7, "a")}`,
      committedAt: 1_700_000_000 + c, subject: `Commit subject ${c} ${"m".repeat(80)}`,
    }));
    for (let d = 0; d < dirCount; d++) {
      const directoryKey = `directory:/fixture/${d}`;
      gitCache[directoryKey] = {
        directoryKey,
        fetchedAt: 1,
        gitStatus: {
          currentBranch: "main",
          defaultBranch: "main",
          upstreamBranch: "origin/main",
          ahead: d % 3,
          behind: 0,
          syncState: d % 3 ? "ahead" : "in-sync",
          originRepository: `github.com/org/repo-${d}`,
          remoteRepositories: [`github.com/org/repo-${d}`],
          branches,
          branchDetails,
          baseBranches: branches,
          baseBranchDetails: branchDetails,
          recentCommits,
          handoffBranches: branches.slice(0, 20),
        },
      };
    }
  }
  let now = 1_000;
  let version = 0;
  let joins = 0;
  let listCalls = 0;
  let startupState: "checking" | "ready" = "ready";
  let incomplete = false;
  const listeners = new Set<(event: AgentEvent) => void>();
  const coverageNotices: AgentEvent[] = [];
  const allNotices: AgentEvent[] = [];

  const overlay = {
    readOwnerNavigationSourceVersion: () => `${version}:0`,
    readNavigationSourceVersion: () => `${version}:0`,
    readViewerNavigationSourceVersion: () => "0",
    readChangedNavigationThreadKeys: () => undefined,
    readDirectoryGitStatusCache: async () => gitCache,
    listAllActivePrStatusWatches: () => [],
    readNavigationQueryIndex: ({ threads }: { threads: NavigationThreadSummary[] }) => {
      joins += 1;
      const hydrated = threads.map((row) => ({ ...structuredClone(row), inbox: row.inbox ?? { inInbox: false } }));
      return { threads: hydrated, directories: buildDirectorySummaries({ threads: hydrated }) };
    },
    readNavigationQueryThreads: ({ threads }: { threads: NavigationThreadSummary[] }) => ({
      threads: threads.map((row) => ({ ...structuredClone(row), inbox: row.inbox ?? { inInbox: false } })),
    }),
    readNavigationQueryDirectories: (threads: NavigationThreadSummary[]) => ({ directories: buildDirectorySummaries({ threads }) }),
  } as unknown as DesktopOwnerStorage;

  setDesktopOverlayStoreForTests(overlay);
  if (options.budgetBytes !== undefined || options.idleReleaseMs !== undefined) {
    setLiveIndexRetentionForTests({
      ...(options.budgetBytes !== undefined ? { budgetBytes: options.budgetBytes } : {}),
      ...(options.idleReleaseMs !== undefined ? { idleReleaseMs: options.idleReleaseMs } : {}),
      now: () => now,
    });
  } else {
    setLiveIndexRetentionForTests({ now: () => now });
  }

  const filterRows = (backend?: "codex" | "claude" | "acp") =>
    structuredClone(backend ? rows.filter((row) => row.source === backend) : rows);

  const registry = {
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getStartupProviderRefreshStatus: () => ({ state: startupState }),
    readSavedNavigationThreads: async (backend?: "codex" | "claude" | "acp") => filterRows(backend),
    listThreads: async (params?: { backend?: "codex" | "claude" | "acp" }) => {
      listCalls += 1;
      return filterRows(params?.backend);
    },
    isIncompleteThreadList: () => incomplete,
    reconcileSqliteNavigationThreads: async (input: NavigationThreadSummary[]) => input,
    withNavigationSubAgentActivity: (input: NavigationThreadSummary[]) => input,
    withNavigationPrimaryGitRepositories: (input: NavigationThreadSummary[]) => input,
    hydrateThreadGitWorkingStates: (input: NavigationThreadSummary[]) => input,
    getNavigationInputRequestThreadKeys: () => new Set<string>(),
    getHeldQueuedTurnThreadKeys: () => new Set<string>(),
    navigationDirectoryScope: {
      checkpoint: () => 1,
      summaryCheckpoint: () => 1,
      remember: () => {},
      rememberLifecycle: () => false,
    },
    publishLocalEvent: async (event: AgentEvent) => {
      if (event.notification.method === "navigation/invalidated"
        && "sourceMethod" in event.notification.params
        && event.notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) {
        allNotices.push(event);
        const diag = readNavigationReconciliationDiagnostic(event.notification.params.reconciliationDiagnostic);
        if (diag?.reason === "coverage") {
          coverageNotices.push(event);
        }
      }
      for (const listener of listeners) listener(event);
    },
  } as unknown as DesktopBackendRegistry;

  const emit = (event: AgentEvent) => {
    for (const listener of listeners) listener(event);
  };

  const read = (backend: "all" | "codex" = "all", callerReason = "sidebar", viewerPins?: Parameters<typeof loadSidebarNavigationQueryIndex>[0]["viewerPins"]) =>
    loadSidebarNavigationQueryIndex({ registry, backend, callerReason, ...(viewerPins ? { viewerPins } : {}) });

  // Coverage (even "complete") describes the last publication. A replacement
  // can still be in flight, and real checking/degraded states can be current.
  let scheduler: fc.Scheduler | undefined;
  const ready = () => inspectLiveIndexRetentionForTests(registry).every((scope) => !scope.alive || scope.current);
  const drain = async (steps: number) => {
    for (let i = 0; i < steps && !ready(); i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      // A batch of independent leaf probes costs one turn, regardless of width.
      while (scheduler?.count()) await scheduler.waitOne();
    }
    expect(ready(), "live navigation reconciliation did not settle").toBe(true);
  };
  const settle = async (backend: "all" | "codex", viewerPins?: Parameters<typeof read>[2]) => {
    // A warm rebuild after collection awaits its probes in the foreground.
    // Start driving those probes before awaiting the read that needs them.
    const pending = read(backend, "settle", viewerPins);
    if (ready()) return pending;
    await Promise.all([pending, drain(20)]);
    return read(backend, "settled", viewerPins);
  };

  return {
    rows, registry, coverageNotices, allNotices,
    joins: () => joins,
    listCalls: () => listCalls,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    setCoverage: (state: "complete" | "checking" | "degraded") => {
      startupState = state === "checking" ? "checking" : "ready";
      incomplete = state === "degraded";
      emit({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: incomplete ? 1 : 0 } } });
    },
    editRow: (value: number) => {
      rows[0]!.title = `Edited ${value} ${pad}`;
      version += 1;
      emit({ backend: "codex", notification: { method: "thread/name/updated", params: { threadId: rows[0]!.id, threadName: rows[0]!.title } } });
    },
    read, settle, drain,
    scheduleProbes: (order: number[]) => {
      const probes = fc.schedulerFor(order);
      scheduler = probes;
      rootProbe.mockImplementation((cwd) => probes.schedule(Promise.resolve(undefined), cwd));
      return probes;
    },
    close: () => {
      disposeLiveIndexesForTests(registry);
      listingDiagnostics.setEnabled(false, "replay");
      rootProbe.mockRestore();
      separateProbe.mockRestore();
      setLiveIndexRetentionForTests(undefined);
      resetDesktopOverlayStoreForTests();
    },
  };
}

it("waits for both project probes before treating the saved inventory as verified", async () => {
  const h = createRetentionHarness({ threadCount: 8, budgetBytes: 3 * 1024 });
  try {
    const scheduler = h.scheduleProbes([2, 1]);
    expect((await h.read()).coverage?.state).toBe("checking");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(scheduler.count()).toBe(2);
    expect((await h.settle("all")).coverage?.state).toBe("complete");
  } finally { h.close(); }
});

it("publishes the edited title when a refresh overtakes the edit during project verification", async () => {
  const h = createRetentionHarness({ threadCount: 8, budgetBytes: 3 * 1024 });
  try {
    const baseline = await h.settle("all");
    expect(baseline.coverage?.state).toBe("complete");
    const originalTitle = h.rows[0]!.title;
    const scheduler = h.scheduleProbes([2, 1, 4, 3]);
    h.editRow(19);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(scheduler.count()).toBe(2);
    h.setCoverage("complete");
    const prior = await h.read();
    expect(prior.coverage?.state).toBe("complete");
    expect(prior.threads.find((row) => row.id === "t-0")?.title).toBe(originalTitle);
    const settled = await h.settle("all");
    expect(settled.coverage?.state).toBe("complete");
    expect(settled.threads.find((row) => row.id === "t-0")?.title).toBe(h.rows[0]!.title);
  } finally { h.close(); }
});

it("settles scheduled directory probes across multiple batches", async () => {
  const h = createRetentionHarness({ threadCount: 32, directoryCount: 32 });
  try {
    const scheduler = h.scheduleProbes(Array.from({ length: 32 }, (_, i) => i + 1));
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    expect(scheduler.report()).toHaveLength(32);
  } finally { h.close(); }
});

it("rebuilds an expired inventory while verification is scheduled", async () => {
  const h = createRetentionHarness({ threadCount: 8, budgetBytes: 3 * 1024 });
  try {
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    h.advance(60_001);
    expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(1);
    h.editRow(19);
    const scheduler = h.scheduleProbes([2, 1]);
    const rebuilt = await h.settle("all");
    expect(scheduler.report()).toHaveLength(2);
    expect(rebuilt.coverage?.state).toBe("complete");
    expect(rebuilt.threads.find((row) => row.id === "t-0")?.title).toBe(h.rows[0]!.title);
  } finally { h.close(); }
});

it("leaves no active idle leases after a retention replay", async () => {
  const h = createRetentionHarness({ threadCount: 8, budgetBytes: 3 * 1024 });
  try {
    await h.settle("all");
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]?.idleReleaseAt).toBeDefined();
  } finally { h.close(); }
  expect(inspectLiveIndexRetentionForTests(h.registry)).toHaveLength(0);
});

it("does not rebuild or emit repeated coverage notices for an unchanged inventory over the retention budget", async () => {
  const h = createRetentionHarness({ threadCount: 12, budgetBytes: 4 * 1024, idleReleaseMs: 60_000 });
  try {
    // Cold start seeds and verifies once.
    const first = await h.read("all", "cold-start");
    expect(first.coverage?.state).toBe("checking");
    const baseline = await h.settle("all");
    expect(baseline.coverage?.state).toBe("complete");
    // Optional projection acceleration is shed before giving up live retention.
    expect(navigationQuerySnapshotAuxiliaryBytes(baseline)).toBe(0);

    expect(h.coverageNotices).toHaveLength(1);
    const joinsAfterWarm = h.joins();
    const listCallsAfterWarm = h.listCalls();
    h.coverageNotices.length = 0;

    // On an unchanged inventory over budget while active, repeated GC passes + sidebar reads
    // must NOT rebuild the index, regress coverage to checking, or emit coverage notices.
    for (let cycle = 0; cycle < 4; cycle++) {
      h.advance(15_000);
      expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(0);
      const next = await h.read("all", `cycle-${cycle}`);
      expect(next.coverage?.state).toBe("complete");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(h.joins()).toBe(joinsAfterWarm);
    expect(h.listCalls()).toBe(listCallsAfterWarm);
    expect(h.coverageNotices).toHaveLength(0);
  } finally { h.close(); }
});

it("reclaims an idle over-budget live index and warm-rebuilds directly at complete without coverage notices", async () => {
  const h = createRetentionHarness({ threadCount: 12, budgetBytes: 4 * 1024, idleReleaseMs: 60_000 });
  try {
    const baseline = await h.settle("all");
    expect(baseline.coverage?.state).toBe("complete");
    const stateBeforeIdle = inspectLiveIndexRetentionForTests(h.registry);
    expect(stateBeforeIdle[0]?.retained).toBe(true);
    expect(stateBeforeIdle[0]?.idleReleaseAt).toBeDefined();

    // Advance past the idle bound without reading -> memory is genuinely reclaimable.
    h.advance(60_001);
    expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(1);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]?.alive).toBe(false);

    const joinsBeforeRebuild = h.joins();
    const listsBeforeRebuild = h.listCalls();
    h.coverageNotices.length = 0;

    // Next read performs ONE warm rebuild directly at complete — no saved-seed checking flash or coverage notice.
    const rebuilt = await h.read("all", "after-idle");
    expect(rebuilt.coverage?.state).toBe("complete");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.joins()).toBe(joinsBeforeRebuild + 1);
    expect(h.listCalls()).toBe(listsBeforeRebuild + 1);
    expect(h.coverageNotices).toHaveLength(0);
  } finally { h.close(); }
});

it("announces the return from checking to complete once across warm reads", async () => {
  const h = createRetentionHarness({ threadCount: 8, budgetBytes: 3 * 1024 });
  try {
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    h.coverageNotices.length = 0;
    h.setCoverage("checking");
    expect((await h.settle("all")).coverage?.state).toBe("checking");
    expect(h.coverageNotices).toHaveLength(1);
    h.setCoverage("complete");
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    expect(h.coverageNotices).toHaveLength(2);
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    expect(h.coverageNotices).toHaveLength(2);
  } finally { h.close(); }
});

it("still reports genuine checking and degraded coverage after initial startup completes", async () => {
  const h = createRetentionHarness({ threadCount: 12, budgetBytes: 4 * 1024, idleReleaseMs: 60_000 });
  try {
    expect((await h.settle("all")).coverage?.state).toBe("complete");

    h.setCoverage("degraded");
    const degraded = await h.settle("all");
    expect(degraded.coverage?.state).toBe("degraded");

    h.setCoverage("checking");
    const checking = await h.settle("all");
    expect(checking.coverage?.state).toBe("checking");

    // Even across an idle reclamation while genuinely checking, coverage stays checking.
    h.advance(65_000);
    collectUnretainedLiveIndexesForTests(h.registry);
    expect((await h.read("all", "checking-after-gc")).coverage?.state).toBe("checking");

    h.setCoverage("complete");
    expect((await h.settle("all")).coverage?.state).toBe("complete");
  } finally { h.close(); }
});

function retentionViewerPins() {
  const pin: NavigationThreadSummary = {
    id: "remote-pin", source: "codex", title: "Remote pinned thread", titleSource: "explicit",
    createdAt: 1, updatedAt: 1, threadStatus: "idle", inbox: { inInbox: false }, pinnedRank: "100",
    linkedDirectories: [{ id: "d-0", label: "Project 0", kind: "local", path: "/fixture/0" }],
    federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: "remote-pin", instanceId: "peer" }), instanceLabel: "Peer" },
  };
  return {
    source: {},
    appendsPins: true as const,
    prepare: async () => (index: NavigationQueryIndex) => appendViewerNavigationPins({ ...index, localInstanceId: "local" }, [pin]),
  };
}

async function measureWarmViewer(directoryCount: number, reads: number) {
  const h = createRetentionHarness({ threadCount: directoryCount, directoryCount, budgetBytes: 3 * 1024 });
  try {
    const pins = retentionViewerPins();
    const owner = await h.settle("all");
    const baseline = await h.settle("all", pins);
    expect(baseline.threads.some((row) => row.id === "remote-pin")).toBe(true);
    const [scope] = inspectLiveIndexRetentionForTests(h.registry);
    expect(scope?.idleReleaseAt).toBeDefined();
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
    const iterator = Array.prototype[Symbol.iterator];
    let visited = 0;
    Object.defineProperty(Array.prototype, Symbol.iterator, {
      ...descriptor,
      value(this: unknown[]) {
        if (this === owner.directories) visited += this.length;
        return iterator.call(this);
      },
    });
    try {
      for (let i = 0; i < reads; i++) {
        h.advance(100);
        expect(await h.read("all", "warm-viewer", pins)).toBe(baseline);
      }
    } finally {
      Object.defineProperty(Array.prototype, Symbol.iterator, descriptor);
    }
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({
      bytes: scope!.bytes, idleReleaseAt: h.now() + 60_000,
    });
    return visited;
  } finally { h.close(); }
}

it("renews an over-budget viewer lease without rescanning unchanged owner directories", async () => {
  expect(await measureWarmViewer(8, 3)).toBe(0);
});

it("keeps a realistic multi-repo inventory with bulky gitStatus and viewer pins within the 8 MiB retention budget", async () => {
  const h = createRetentionHarness({ threadCount: 200, titlePadding: 40, directoryCount: 40, bulkyGitStatus: true });
  try {
    const viewerPins = retentionViewerPins();
    const settled = await h.settle("all", viewerPins);
    expect(settled.coverage?.state).toBe("complete");
    // Compacted gitStatus stripped branch/commit lists from the retained index.
    expect(settled.directories[0]?.gitStatus?.currentBranch).toBe("main");
    expect(settled.directories[0]?.gitStatus?.branches).toBeUndefined();
    expect(settled.directories[0]?.gitStatus?.recentCommits).toBeUndefined();

    const [scope] = inspectLiveIndexRetentionForTests(h.registry);
    expect(scope?.retained).toBe(true);
    expect(scope?.idleReleaseAt).toBeUndefined();
    expect(scope?.bytes).toBeLessThan(NAVIGATION_RETAINED_BYTE_BUDGET / 4);
  } finally { h.close(); }
});

it("does not extend or resurrect an over-budget idle release lease on background events", async () => {
  const h = createRetentionHarness({ threadCount: 12, budgetBytes: 4 * 1024, idleReleaseMs: 60_000 });
  try {
    const baseline = await h.settle("all");
    expect(baseline.coverage?.state).toBe("complete");
    const initialDeadline = inspectLiveIndexRetentionForTests(h.registry)[0]?.idleReleaseAt;
    expect(initialDeadline).toBe(h.now() + 60_000);

    // Background event halfway through the idle window must NOT extend idleReleaseAt.
    h.advance(30_000);
    h.editRow(1);
    await h.drain(6);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]?.idleReleaseAt).toBe(initialDeadline);

    // Expire the idle lease past initialDeadline without GC yet.
    h.advance(31_000);
    expect(collectUnretainedLiveIndexesForTests(h.registry, { collect: false })).toBe(1);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({ retained: false, alive: true });

    // A background event arriving before GC must NOT resurrect strong retention.
    h.editRow(2);
    await h.drain(6);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({ retained: false, alive: true });
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]?.idleReleaseAt).toBeUndefined();
    expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(1);
  } finally { h.close(); }
});

it("re-retains an idle-expired over-budget live index when an active read arrives before GC", async () => {
  const h = createRetentionHarness({ threadCount: 12, budgetBytes: 4 * 1024, idleReleaseMs: 60_000 });
  try {
    expect((await h.settle("all")).coverage?.state).toBe("complete");
    const joinsAfterWarm = h.joins();

    // Idle lease expires, but V8 has not yet collected the WeakRef.
    h.advance(61_000);
    expect(collectUnretainedLiveIndexesForTests(h.registry, { collect: false })).toBe(1);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({ retained: false, alive: true });

    // Active sidebar read on unchanged inventory re-retains and re-arms the lease with 0 rebuilds.
    const next = await h.read("all", "active-return");
    expect(next.coverage?.state).toBe("complete");
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({
      retained: true,
      alive: true,
      idleReleaseAt: h.now() + 60_000,
    });
    expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(0);
    expect(h.joins()).toBe(joinsAfterWarm);

    // Same for the reuseSettledLive fast path after another idle expiry before GC.
    h.advance(61_000);
    expect(collectUnretainedLiveIndexesForTests(h.registry, { collect: false })).toBe(1);
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({ retained: false, alive: true });
    const reused = await loadLocalNavigationQueryIndex({ registry: h.registry, callerReason: "pwf3-read", reuseSettledLive: true });
    expect(reused.coverage?.state).toBe("complete");
    expect(inspectLiveIndexRetentionForTests(h.registry)[0]).toMatchObject({
      retained: true,
      alive: true,
      idleReleaseAt: h.now() + 60_000,
    });
    expect(collectUnretainedLiveIndexesForTests(h.registry)).toBe(0);
    expect(h.joins()).toBe(joinsAfterWarm);
  } finally { h.close(); }
});

it("maintains retention bounds and genuine coverage across arbitrary read, GC, idle, and coverage sequences", async () => {
  const commandArb: fc.Arbitrary<RetentionCommand> = fc.oneof(
    fc.record({ kind: fc.constant("read" as const), backend: fc.constantFrom("all" as const, "codex" as const) }),
    fc.constant({ kind: "expireIdle" as const }),
    fc.constant({ kind: "gc" as const }),
    fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(10_000, 70_000) }),
    fc.record({ kind: fc.constant("setCoverage" as const), state: fc.constantFrom("complete" as const, "checking" as const, "degraded" as const) }),
    fc.record({ kind: fc.constant("editRow" as const), value: fc.integer({ min: 1, max: 20 }) }),
  );
  const budgetBytes = 3 * 1024;
  const idleReleaseMs = 60_000;
  await fc.assert(fc.asyncProperty(fc.array(commandArb, { minLength: 4, maxLength: 16, size: "max" }), async (commands) => {
    const h = createRetentionHarness({ threadCount: 8, budgetBytes, idleReleaseMs });
    try {
      expect((await h.settle("all")).coverage?.state).toBe("complete");
      let expectedCoverage: "complete" | "checking" | "degraded" = "complete";
      let expectedTitle = h.rows[0]!.title;
      const lastReadAt = new Map<"all" | "codex", number>([["all", h.now()]]);
      const warmed = new Set<"all" | "codex">(["all"]);

      const assertRetentionBounds = () => {
        const scopes = inspectLiveIndexRetentionForTests(h.registry);
        const retained = scopes.filter((scope) => scope.retained);
        const overBudgetRetained = retained.filter((scope) => scope.bytes > budgetBytes);
        // At most one active over-budget scope may be retained, always carrying an idle lease bound to lastReadAt.
        expect(overBudgetRetained.length).toBeLessThanOrEqual(1);
        for (const scope of overBudgetRetained) {
          const readAt = lastReadAt.get(scope.backend as "all" | "codex");
          expect(readAt).toBeDefined();
          expect(scope.idleReleaseAt).toBe(readAt! + idleReleaseMs);
        }
        const permanentBytes = retained.filter((scope) => scope.idleReleaseAt === undefined)
          .reduce((sum, scope) => sum + scope.bytes, 0);
        expect(permanentBytes).toBeLessThanOrEqual(budgetBytes);
      };

      assertRetentionBounds();
      for (const cmd of commands) {
        if (cmd.kind === "advance") {
          h.advance(cmd.ms);
        } else if (cmd.kind === "expireIdle") {
          collectUnretainedLiveIndexesForTests(h.registry, { collect: false });
          for (const scope of inspectLiveIndexRetentionForTests(h.registry)) {
            const readAt = lastReadAt.get(scope.backend as "all" | "codex");
            if (scope.bytes > budgetBytes && readAt !== undefined && h.now() - readAt >= idleReleaseMs) {
              expect(scope.retained).toBe(false);
              expect(scope.idleReleaseAt).toBeUndefined();
            }
          }
          assertRetentionBounds();
        } else if (cmd.kind === "gc") {
          collectUnretainedLiveIndexesForTests(h.registry);
          for (const scope of inspectLiveIndexRetentionForTests(h.registry)) {
            const readAt = lastReadAt.get(scope.backend as "all" | "codex");
            if (scope.bytes > budgetBytes && readAt !== undefined) {
              if (h.now() - readAt >= idleReleaseMs) {
                // Idle over-budget scopes MUST be reclaimed on GC even if background edits occurred while idle.
                expect(scope.retained).toBe(false);
                expect(scope.alive).toBe(false);
              } else {
                expect(scope.retained).toBe(true);
                expect(scope.alive).toBe(true);
                expect(scope.idleReleaseAt).toBe(readAt + idleReleaseMs);
              }
            }
          }
          assertRetentionBounds();
        } else if (cmd.kind === "setCoverage") {
          // Count real transitions separately from notices caused by a warm read.
          const liveScopes = inspectLiveIndexRetentionForTests(h.registry).filter((scope) => scope.alive);
          const noticesBefore = h.coverageNotices.length;
          h.setCoverage(cmd.state);
          await h.drain(4);
          expect(h.coverageNotices.length - noticesBefore).toBe(cmd.state === expectedCoverage ? 0 : liveScopes.length);
          expectedCoverage = cmd.state;
          assertRetentionBounds();
        } else if (cmd.kind === "editRow") {
          h.editRow(cmd.value);
          expectedTitle = h.rows[0]!.title;
          // Let background drain publish so we verify background events never extend or resurrect idle leases.
          await h.drain(4);
          assertRetentionBounds();
        } else {
          const scopeBefore = inspectLiveIndexRetentionForTests(h.registry).find((s) => s.backend === cmd.backend);
          const priorReadAt = lastReadAt.get(cmd.backend);
          const wasWarmAndActive = warmed.has(cmd.backend) && scopeBefore?.alive === true
            && priorReadAt !== undefined && h.now() - priorReadAt < idleReleaseMs
            && expectedCoverage === "complete";
          const noticesBefore = h.coverageNotices.length;
          const index = await h.settle(cmd.backend);
          lastReadAt.set(cmd.backend, h.now());
          expect(index.coverage?.state).toBe(expectedCoverage);
          if (expectedCoverage === "complete") {
            expect(index.threads.find((row) => row.id === "t-0")?.title).toBe(expectedTitle);
            warmed.add(cmd.backend);
            if (wasWarmAndActive) {
              expect(h.coverageNotices.length).toBe(noticesBefore);
            }
          }
          const scopeAfter = inspectLiveIndexRetentionForTests(h.registry).find((s) => s.backend === cmd.backend);
          expect(scopeAfter?.alive).toBe(true);
          expect(scopeAfter?.retained).toBe(true);
          if (scopeAfter && scopeAfter.bytes > budgetBytes) {
            expect(scopeAfter.idleReleaseAt).toBe(h.now() + idleReleaseMs);
            expect(navigationQuerySnapshotAuxiliaryBytes(index)).toBe(0);
          }
          assertRetentionBounds();
        }
      }
    } finally { h.close(); }
  }), { numRuns: dstRunCount(5) });
});
