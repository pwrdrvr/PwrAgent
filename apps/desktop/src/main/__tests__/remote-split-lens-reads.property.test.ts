import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { navigationInvalidationMayChangeMembership, navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { createNavigationQuerySnapshot, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { navigationInvalidationForLocalEvent } from "../federation/federation-runtime";
import { dstRunCount, drainSchedulerUntil } from "./helpers/dst-kit";

// A remote Inbox window splits the owner's Updated lens into its Pinned group
// and the rest. Every row notice from an active owner used to re-read the
// Pinned group, which during one turn on an unpinned thread never changes.
const target = { scope: "remote" as const, instanceId: "owner_one" };
const WAKE = Date.now() + 1e9;

type Root = { pinned: boolean; snoozed: boolean; settled: boolean; children: number; settledChild: boolean };
const rootArb = fc.record({ pinned: fc.boolean(), snoozed: fc.boolean(), settled: fc.boolean(),
  children: fc.nat(2), settledChild: fc.boolean() });

// Row changes keep membership; the rest move a root between buckets.
const ROW_CHANGES = ["title", "active", "idle", "seen", "background"] as const;
const MEMBERSHIP_CHANGES = ["pin", "unpin", "settle"] as const;
type Change = typeof ROW_CHANGES[number] | typeof MEMBERSHIP_CHANGES[number];
type Op = { thread: number; change: Change };
// Thread choices favor the first roots so successive changes collide.
const threadArb = fc.oneof({ weight: 3, arbitrary: fc.nat(1) }, { weight: 1, arbitrary: fc.nat(20) });
const anyOp = fc.record({ thread: threadArb, change: fc.constantFrom<Change>(...ROW_CHANGES, ...MEMBERSHIP_CHANGES) });

function population(roots: Root[]): NavigationQueryIndex {
  const threads: NavigationThreadSummary[] = [];
  for (const [index, root] of roots.entries()) {
    const id = `r${index}`;
    threads.push({ id, source: "codex", title: id, titleSource: "explicit", createdAt: index, updatedAt: 100 + index,
      inbox: { inInbox: true }, linkedDirectories: [],
      ...(root.pinned ? { pinnedRank: String(1000 + index) } : {}),
      ...(root.snoozed ? { snoozedUntil: WAKE } : {}),
      ...(root.settled && !root.pinned ? { settledAt: 1 } : {}) });
    for (let child = 0; child < root.children; child++) {
      threads.push({ id: `${id}-${child}`, source: "codex", title: `${id}-${child}`, titleSource: "explicit",
        createdAt: 50 + child, updatedAt: 100, inbox: { inInbox: true }, linkedDirectories: [],
        parentThreadId: id, parentThreadBackend: "codex",
        ...(root.settledChild && child === 0 ? { settledAt: 2 } : {}) });
    }
  }
  return { threads, coverage: { state: "complete" },
    directories: [{ key: "directory:/fixture", label: "Fixture", kind: "directory", needsAttentionCount: 0,
      threadKeys: threads.map((thread) => buildThreadIdentityKey(thread.source, thread.id)) }] };
}

/** The owner applies a change, then announces it as its local event. */
function apply(data: NavigationQueryIndex, op: Op, step: number): { data: NavigationQueryIndex; threadId: string; local: AgentEvent } {
  const ids = [...data.threads.filter((thread) => !thread.parentThreadId), ...data.threads.filter((thread) => thread.parentThreadId)]
    .map((thread) => thread.id).concat("unknown");
  const threadId = ids[op.thread % ids.length]!;
  const root = !threadId.includes("-");
  const edit = (change: (thread: NavigationThreadSummary) => NavigationThreadSummary) => ({ ...data,
    threads: data.threads.map((thread) => thread.id === threadId ? change(thread) : thread) });
  const event = (method: string, params: Record<string, unknown> = {}): AgentEvent =>
    ({ backend: "codex", notification: { method, params: { threadId, ...params } } }) as never;
  switch (op.change) {
    case "title": return { threadId, data: edit((thread) => ({ ...thread, title: `${thread.id} #${step}` })),
      local: event("thread/name/updated") };
    case "active": return { threadId, data: edit((thread) => ({ ...thread, threadStatus: "active" })),
      local: event("thread/status/changed", { status: { type: "active", activeFlags: [] } }) };
    case "idle": return { threadId, data: edit((thread) => ({ ...thread, threadStatus: "idle", updatedAt: 200 + step,
      inbox: { inInbox: true } })), local: event("turn/completed", { turn: { id: `t${step}` } }) };
    case "seen": return { threadId, data: edit((thread) => ({ ...thread, inbox: { inInbox: false } })),
      local: event("navigation/thread/seen", { seenUpdatedAt: 300 + step }) };
    case "background": return { threadId, data: edit((thread) => ({ ...thread, hasBackgroundTasks: !thread.hasBackgroundTasks })),
      local: event("thread/backgroundTasks/updated") };
    case "pin": return { threadId, data: root ? edit((thread) => ({ ...thread, pinnedRank: String(2000 + step) })) : data,
      local: event("thread/pin/added", { pinnedRank: String(2000 + step) }) };
    case "unpin": return { threadId, data: root ? edit(({ pinnedRank: _rank, ...thread }) => thread) : data,
      local: event("thread/pin/removed") };
    case "settle": return { threadId, data: root ? edit((thread) => ({ ...thread, settledAt: 400 + step })) : data,
      local: event("thread/settled/updated", { settledAt: 400 + step }) };
  }
}

const request = (roots: "pinned" | "unpinned"): NavigationQueryRequest => ({ protocol: 2, consumer: "main-sidebar",
  inventory: "owner", federationTarget: target, pageSize: 100, query: { kind: "lens", lens: "inbox", roots } });
const demand = new Map([["pinned", request("pinned")], ["unpinned", request("unpinned")]]);

async function ownerPage(store: NavigationQueryStore, sent: NavigationQueryRequest, index: NavigationQueryIndex, scopeKey: string) {
  const page = await store.readPage({ request: navigationRequestForOwner(sent, target), scopeKey, loadIndex: async () => index });
  return expandNavigationRemoteOwner({ ...page, remoteOwner: { instanceId: target.instanceId, instanceLabel: "Owner" } });
}
const visible = (page: NavigationQueryPage | undefined) => page && JSON.stringify({ counts: page.counts,
  collectionSize: page.collectionSize,
  rows: page.entries.map(({ row }) => [row.id, row.title, row.updatedAt, row.threadStatus, row.inbox.inInbox, row.hasBackgroundTasks]) });

async function until(predicate: () => boolean) {
  for (let step = 0; step < 1_000 && !predicate(); step++) await Promise.resolve();
  expect(predicate()).toBe(true);
}

/** Both buckets equal a fresh owner read. */
async function expectOwnerPages(window: NavigationWindowQueries, index: NavigationQueryIndex, label: string) {
  for (const [key, sent] of demand) {
    const fresh = await ownerPage(new NavigationQueryStore(), sent, index, "oracle");
    expect(visible(window.getSnapshot().resources.get(key)?.state.page), `${key} after ${label}`).toBe(visible(fresh));
  }
}

const remoteEvent = (local: AgentEvent) => ({ ...navigationInvalidationForLocalEvent(local)!, federationTarget: target });

it("re-reads a split lens bucket only for a row notice about its own members", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(rootArb, { minLength: 1, maxLength: 5 }),
    fc.array(anyOp, { minLength: 1, maxLength: 6 }),
    async (roots, ops) => {
      let data = population(roots);
      let index = createNavigationQuerySnapshot(data);
      const store = new NavigationQueryStore();
      const reads: string[] = [];
      const window = new NavigationWindowQueries({ getNavigationQueryPage: async (sent) => {
        reads.push(sent.query.kind === "lens" ? sent.query.roots ?? "all" : sent.query.kind);
        return ownerPage(store, sent, index, "viewer_one");
      } });
      const idle = () => [...window.getSnapshot().resources.values()].every((resource) => !resource.loading);
      try {
        window.setDemand(demand);
        await until(idle);
        for (const [position, op] of ops.entries()) {
          const before = await ownerPage(new NavigationQueryStore(), request("pinned"), index, "oracle");
          const next = apply(data, op, position);
          data = next.data;
          index = createNavigationQuerySnapshot(data);
          const event = remoteEvent(next.local);
          reads.length = 0;
          if (navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) {
            window.invalidate(undefined, [target], event);
          }
          await window.refresh(undefined, [target], true);
          await until(idle);
          const label = `${op.change} ${next.threadId}`;
          await expectOwnerPages(window, index, label);
          // Budget: a row notice about a thread outside the Pinned group,
          // before and after its change, never re-reads that group.
          const after = await ownerPage(new NavigationQueryStore(), request("pinned"), index, "oracle");
          const member = [before, after].some((page) => page.entries.some(({ row }) => row.id === next.threadId));
          if (!member && !navigationInvalidationMayChangeMembership(next.local.notification.method)) {
            expect(reads, label).not.toContain("pinned");
          }
        }
      } finally { window.dispose(); }
    }), { numRuns: dstRunCount(20) });
});

// Owner reads cross the scheduler twice: the request reaches the owner, which
// reads its current index, and the reply comes back. Notices therefore land
// while reads are in flight, and replies can overtake each other.
it("converges on the owner's buckets when notices race in-flight reads", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(rootArb, { minLength: 1, maxLength: 4 }),
    fc.array(fc.record({ op: anyOp, steps: fc.nat(3) }), { minLength: 1, maxLength: 6 }),
    async (scheduler, roots, ops) => {
      let data = population(roots);
      let index = createNavigationQuerySnapshot(data);
      const store = new NavigationQueryStore();
      const window = new NavigationWindowQueries({ getNavigationQueryPage: async (sent) => {
        await scheduler.schedule(Promise.resolve(), `request ${sent.query.kind === "lens" ? sent.query.roots : ""}`);
        const page = await ownerPage(store, sent, index, "viewer_one");
        await scheduler.schedule(Promise.resolve(), "reply");
        return page;
      } });
      const quiet = () => scheduler.count() === 0
        && [...window.getSnapshot().resources.values()].every((resource) => !resource.loading && !resource.state.stale);
      try {
        window.setDemand(demand);
        await drainSchedulerUntil(scheduler, quiet);
        for (const [position, { op, steps }] of ops.entries()) {
          const next = apply(data, op, position);
          data = next.data;
          index = createNavigationQuerySnapshot(data);
          const event = remoteEvent(next.local);
          if (navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) {
            window.invalidate(undefined, [target], event);
            // The window's refresh timer does not wait for the read.
            void window.refresh(undefined, [target], true);
          }
          // Let the refresh reach its scheduled request before delivering.
          for (let step = 0; step < steps; step++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (scheduler.count() > 0) await scheduler.waitOne();
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await drainSchedulerUntil(scheduler, quiet);
        await expectOwnerPages(window, index, `${ops.length} changes`);
      } finally { window.dispose(); }
    }), { numRuns: dstRunCount(10) });
});

// A pin's read reaches the owner, which lists the new member, and a row
// notice for that member arrives before the reply. The old page cannot
// exclude the member, so the notice must fence the reply.
it("fences a pin's in-flight read for a row notice about the new member", async () => {
  let data = population([{ pinned: true, snoozed: false, settled: false, children: 0, settledChild: false },
    { pinned: false, snoozed: false, settled: false, children: 0, settledChild: false }]);
  let index = createNavigationQuerySnapshot(data);
  const store = new NavigationQueryStore();
  let hold: Promise<void> | undefined;
  const window = new NavigationWindowQueries({ getNavigationQueryPage: async (sent) => {
    const page = await ownerPage(store, sent, index, "viewer_one");
    await hold;
    return page;
  } });
  const idle = () => [...window.getSnapshot().resources.values()].every((resource) => !resource.loading);
  try {
    window.setDemand(demand);
    await until(idle);
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    const announce = (op: Op, step: number) => {
      const next = apply(data, op, step);
      data = next.data;
      index = createNavigationQuerySnapshot(data);
      window.invalidate(undefined, [target], remoteEvent(next.local));
      return window.refresh(undefined, [target], true);
    };
    const pinned = announce({ thread: 1, change: "pin" }, 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const renamed = announce({ thread: 1, change: "title" }, 1);
    hold = undefined;
    release();
    await Promise.all([pinned, renamed]);
    await until(idle);
    await expectOwnerPages(window, index, "pin then rename");
  } finally { window.dispose(); }
});

it("keeps an active unpinned thread's turn from re-reading the Pinned group", async () => {
  const data = population([{ pinned: true, snoozed: false, settled: false, children: 1, settledChild: false },
    { pinned: false, snoozed: false, settled: false, children: 0, settledChild: false }]);
  const index = createNavigationQuerySnapshot(data);
  const store = new NavigationQueryStore();
  const reads: string[] = [];
  const window = new NavigationWindowQueries({ getNavigationQueryPage: async (sent) => {
    reads.push(sent.query.kind === "lens" ? sent.query.roots ?? "all" : sent.query.kind);
    return ownerPage(store, sent, index, "viewer_one");
  } });
  try {
    window.setDemand(demand);
    await until(() => [...window.getSnapshot().resources.values()].every((resource) => !resource.loading));
    reads.length = 0;
    for (const method of ["turn/started", "thread/status/changed", "turn/completed"] as const) {
      window.invalidate(undefined, [target], remoteEvent({ backend: "codex",
        notification: { method, params: { threadId: "r1" } } } as never));
      await window.refresh(undefined, [target], true);
    }
    expect(reads).toEqual(["unpinned", "unpinned", "unpinned"]);
  } finally { window.dispose(); }
});
