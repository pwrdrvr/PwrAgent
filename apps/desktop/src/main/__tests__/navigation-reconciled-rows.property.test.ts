import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationDirectoryGitStatus, NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, readNavigationReconciledRows } from "@pwragent/shared/navigation-query-events";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { projectLocalEventForFederation } from "../federation/federation-runtime";

const coverage = { state: "complete" as const };
const peer = { scope: "remote" as const, instanceId: "peer" };
type Mode = "owner" | "viewer" | "peer";

/** A peer answers in its own terms. The desktop names the owner on the way back. */
async function serve(store: NavigationQueryStore, scopeKey: string, request: NavigationQueryRequest, live: LiveNavigationIndex) {
  const { federationTarget, ...local } = request;
  if (federationTarget?.scope !== "remote") return store.readPage({ scopeKey, incremental: true, request, loadIndex: () => live.read() });
  const query = local.query.kind === "children" ? { ...local.query, parent: { ...local.query.parent, ownerInstanceId: undefined } }
    : local.query.kind === "exact" ? { ...local.query, identities: local.query.identities.map((ref) => ({ ...ref, ownerInstanceId: undefined })) }
    : local.query;
  const page = await store.readPage({ scopeKey, incremental: true, request: { ...local, query }, loadIndex: () => live.read() });
  return expandNavigationRemoteOwner({ ...page, remoteOwner: { instanceId: federationTarget.instanceId, instanceLabel: "Peer" } });
}

/** A sidebar with every tray open. The owner learns of each edit only through
 * a gap, so its reconciled notice is the sidebar's one chance to refresh. */
function sidebar(mode: Mode, traysPerProject: number, pageSize?: number) {
  const threads = new Map<string, NavigationThreadSummary>();
  const git = new Map<string, NavigationDirectoryGitStatus>();
  const demand = new Map<string, NavigationQueryRequest>();
  const target = mode === "peer" ? peer : undefined;
  const base: Omit<NavigationQueryRequest, "query"> = { protocol: 2, consumer: "main-sidebar",
    inventory: mode === "viewer" ? "viewer" : "owner", ...(target ? { federationTarget: target } : {}), ...(pageSize ? { pageSize } : {}) };
  for (const project of [0, 1]) {
    const directoryKey = `directory:/fixture/${project}`;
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
  demand.set("directory-index", { ...base, query: { kind: "directory-index" } });
  let reversed = false;
  const inventory = () => {
    const rows = structuredClone([...threads.values()]);
    if (reversed) rows.reverse();
    return { threads: rows, coverage, directories: buildDirectorySummaries({ threads: rows }).map((directory) =>
      git.has(directory.key) ? { ...directory, gitStatus: git.get(directory.key) } : directory) };
  };
  let version = 0;
  let notices = 0;
  const reads: string[] = [];
  let refreshed: Promise<void> | undefined;
  const store = new NavigationQueryStore();
  const names = new Map([...demand].map(([id, request]) => [JSON.stringify(request.query), id]));
  const live = new LiveNavigationIndex({
    backend: "all", version: () => String(version), changedKeys: () => undefined,
    list: async () => ({ rows: inventory().threads, coverage }), sqlite: async (rows) => rows,
    cached: () => undefined, inputKeys: () => new Set(),
    join: async () => inventory(), projectRows: async () => inventory().threads,
    directories: async () => ({ directories: inventory().directories }),
    notify: (row, options) => {
      notices++;
      const event: AgentEvent = { backend: "codex", notification: { method: "navigation/invalidated", params: row
        ? { sourceMethod: "navigation/threadSummary/updated", threadId: row.threadId }
        : { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, ...options?.directoryGit, ...options?.rowDelta } } };
      const delivered = target
        ? { ...JSON.parse(JSON.stringify(projectLocalEventForFederation(event, target.instanceId))) as AgentEvent, federationTarget: target } : event;
      window.invalidate(undefined, [target ?? { scope: "local" }], delivered);
      refreshed = window.refresh(undefined, undefined, true);
    },
    failed: (error) => { throw error; },
  });
  const window = new NavigationWindowQueries({ getNavigationQueryPage: (request) => {
    reads.push(names.get(JSON.stringify(request.query))!);
    return serve(store, "sidebar", request, live);
  } });
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await live.read();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await refreshed;
    }
  };
  return {
    threads, git, reads, window, settle,
    notices: () => notices,
    reverse: () => { reversed = !reversed; },
    open: async () => { window.setDemand(demand); await window.refresh();
      for (const [id, request] of demand) {
        const entries = window.getSnapshot().resources.get(id)?.state.page?.entries;
        if (request.query.kind === "children") expect(entries, id).toHaveLength(Math.min(2, pageSize ?? 2));
        if (request.query.kind === "exact") expect(entries, id).toHaveLength(1);
      }
      reads.length = 0;
      notices = 0;
    },
    /** Another writer changed the database. No event names the row. */
    reconcile: async () => { version++; await settle(); },
    /** Every visible value agrees with a projection built from nothing. */
    verify: async () => {
      const fresh = new NavigationQueryStore();
      const resources = window.getSnapshot().resources;
      const index = await live.read();
      expect(index.threads.map(({ id }) => id).sort()).toEqual([...threads.keys()].sort());
      for (const [id, request] of demand) {
        const expected = await serve(fresh, "oracle", request, live);
        const visible = (page: NavigationQueryPage | undefined) => ({
          rows: page?.entries.map(({ row, placement }) => ({ row, placement })),
          directories: page?.directories,
          // An open tray draws its project from the directory index.
          ...(request.query.kind === "children" ? {} : { counts: page?.counts }),
        });
        expect(visible(resources.get(id)?.state.page), id).toEqual(visible(expected));
      }
    },
    close: () => { window.dispose(); live.close(); },
  };
}

const edit = fc.record({
  kind: fc.constantFrom("status", "unread", "title", "activity", "working", "pin", "settle", "parent", "remove", "git", "reorder", "future"),
  project: fc.constantFrom(0, 1), tray: fc.constantFrom(0, 1), child: fc.constantFrom(undefined, 0, 1), value: fc.integer({ min: 0, max: 3 }),
});
type Edit = typeof edit extends fc.Arbitrary<infer T> ? T : never;

function apply(f: ReturnType<typeof sidebar>, { kind, project, tray, child, value }: Edit) {
  const id = child === undefined ? `parent-${project}-${tray}` : `child-${project}-${tray}-${child}`;
  const row = f.threads.get(id);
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
  else if (kind === "git") f.git.set(`directory:/fixture/${project}`, { currentBranch: `branch-${value}` });
  else if (kind === "reorder") f.reverse();
  // A field this build has never classified must keep the broad refresh.
  else if (kind === "future") Object.assign(row, { linkedDirectories: [{ ...row.linkedDirectories[0]!, label: `Label ${value}` }] });
}

it("keeps every mounted page equal to a fresh projection after unannounced edits", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom<Mode>("owner", "viewer", "peer"), fc.constantFrom(undefined, 1),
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
    }), { numRuns: 5 });
});

it.each(["owner", "viewer", "peer"] as const)("re-reads only the open tray that holds a changed thread (%s)", async (mode) => {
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

it.each(["owner", "viewer", "peer"] as const)("refreshes a project whose Git status changed along with another project's thread (%s)", async (mode) => {
  const f = sidebar(mode, 2);
  try {
    f.git.set("directory:/fixture/1", { currentBranch: "main" });
    await f.open();
    f.git.set("directory:/fixture/1", { currentBranch: "topic" });
    f.threads.get("child-0-1-0")!.threadStatus = "active";
    await f.reconcile();
    await f.verify();
    expect(f.reads).toContain("directory:/fixture/1");
    expect(f.reads).not.toContain("parent-0-0");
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
