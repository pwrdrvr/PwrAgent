import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { createNavigationQuerySnapshot, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { navigationInvalidationForLocalEvent } from "../federation/federation-runtime";

// A remote Inbox window splits the owner's Updated lens into its Pinned group
// and the rest. Every row notice from an active owner used to re-read the
// Pinned group, which during one turn on an unpinned thread never changes.
const target = { scope: "remote" as const, instanceId: "owner_one" };
const WAKE = Date.now() + 1e9;
const ROW_METHODS = ["thread/name/updated", "thread/status/changed", "turn/completed", "navigation/thread/seen"] as const;

type Root = { pinned: boolean; snoozed: boolean; settled: boolean; children: number; settledChild: boolean };
const rootArb = fc.record({ pinned: fc.boolean(), snoozed: fc.boolean(), settled: fc.boolean(),
  children: fc.nat(2), settledChild: fc.boolean() });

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

const request = (roots: "pinned" | "unpinned"): NavigationQueryRequest => ({ protocol: 2, consumer: "main-sidebar",
  inventory: "owner", federationTarget: target, pageSize: 100, query: { kind: "lens", lens: "inbox", roots } });
const demand = new Map([["pinned", request("pinned")], ["unpinned", request("unpinned")]]);

async function ownerPage(store: NavigationQueryStore, sent: NavigationQueryRequest, index: NavigationQueryIndex, scopeKey: string) {
  const page = await store.readPage({ request: navigationRequestForOwner(sent, target), scopeKey, loadIndex: async () => index });
  return expandNavigationRemoteOwner({ ...page, remoteOwner: { instanceId: target.instanceId, instanceLabel: "Owner" } });
}
const visible = (page: NavigationQueryPage | undefined) => page && JSON.stringify({ counts: page.counts,
  collectionSize: page.collectionSize, rows: page.entries.map(({ row }) => [row.id, row.title, row.updatedAt]) });

async function until(predicate: () => boolean) {
  for (let step = 0; step < 1_000 && !predicate(); step++) await Promise.resolve();
  expect(predicate()).toBe(true);
}

it("re-reads a split lens bucket only for a row notice about its own members", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(rootArb, { minLength: 1, maxLength: 5 }),
    fc.array(fc.record({ thread: fc.nat(20), method: fc.constantFrom(...ROW_METHODS) }), { minLength: 1, maxLength: 5 }),
    async (roots, steps) => {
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
        for (const [position, step] of steps.entries()) {
          const ids = [...data.threads.map((thread) => thread.id), "unknown"];
          const threadId = ids[step.thread % ids.length]!;
          const before = await ownerPage(new NavigationQueryStore(), request("pinned"), index, "oracle");
          // The owner applies the row change, then announces it.
          data = { ...data, threads: data.threads.map((thread) => thread.id !== threadId ? thread
            : { ...thread, title: `${thread.id} #${position}`, updatedAt: 200 + position }) };
          index = createNavigationQuerySnapshot(data);
          const local: AgentEvent = { backend: "codex", notification: { method: step.method,
            params: { threadId, ...(step.method === "navigation/thread/seen" ? { seenUpdatedAt: 300 + position } : {}) } } as never };
          const event = { ...navigationInvalidationForLocalEvent(local)!, federationTarget: target };
          reads.length = 0;
          if (navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) {
            window.invalidate(undefined, [target], event);
          }
          await window.refresh(undefined, [target], true);
          await until(idle);
          // Oracle: a fresh owner read of each bucket.
          for (const [key, sent] of demand) {
            const fresh = await ownerPage(new NavigationQueryStore(), sent, index, "oracle");
            expect(visible(window.getSnapshot().resources.get(key)?.state.page), `${key} after ${step.method} ${threadId}`)
              .toBe(visible(fresh));
          }
          // Budget: a notice about a thread outside the Pinned group, before
          // and after its change, never re-reads that group.
          const after = await ownerPage(new NavigationQueryStore(), request("pinned"), index, "oracle");
          const member = [before, after].some((page) => page.entries.some(({ row }) => row.id === threadId));
          if (!member) expect(reads, `${step.method} ${threadId}`).not.toContain("pinned");
        }
      } finally { window.dispose(); }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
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
      const event = { ...navigationInvalidationForLocalEvent({ backend: "codex",
        notification: { method, params: { threadId: "r1" } } as never })!, federationTarget: target };
      window.invalidate(undefined, [target], event);
      await window.refresh(undefined, [target], true);
    }
    expect(reads).toEqual(["unpinned", "unpinned", "unpinned"]);
  } finally { window.dispose(); }
});
