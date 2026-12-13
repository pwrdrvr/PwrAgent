import { createHash } from "node:crypto";
import { createNavigationQuerySnapshot, projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { navigationRequestForOwner, stampRemoteNavigationQueryPage } from "../federation/federation-navigation-query";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import {
  NavigationQueryError,
  NavigationQueryStore,
  fingerprintNavigationMaterialization,
} from "../app-server/navigation-query-store";

function thread(id: string, title = `Thread ${id}`): NavigationThreadSummary {
  const order = Number(id.replace(/\D/g, "")) || 1;
  return {
    id,
    source: "codex",
    title,
    titleSource: "derived",
    createdAt: order,
    updatedAt: order,
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
}

function snapshot(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: 1,
    unchanged: false,
    threads,
    inboxThreadKeys: [],
    directories: [],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  };
}

function request(
  patch: Partial<NavigationQueryRequest> = {},
): NavigationQueryRequest {
  return {
    protocol: 2,
    consumer: "main-sidebar",
    query: { kind: "lens", lens: "recents" },
    ...patch,
  };
}

describe("NavigationQueryStore", () => {
  it.each([
    { kind: "directory-index" },
    { kind: "star-map-geometry" },
    { kind: "messaging-projects" },
  ] satisfies NavigationQueryRequest["query"][])("returns an empty directory collection for $kind", async (query) => {
    const page = await new NavigationQueryStore().readPage({
      scopeKey: "viewer", request: request({ query }), loadIndex: async () => snapshot([]),
    });
    expect(page.directories).toEqual([]);
    expect(page.entries).toEqual([]);
    expect(page.complete).toBe(true);
    expect(page.nextCursor).toBeUndefined();
  });

  it.each(["checking", "degraded", "complete"] as const)("pages visible Attention children without loading their idle parents or the whole inventory during %s discovery", async (state) => {
    const children = Array.from({ length: 23 }, (_, index) => ({ ...thread(`child-${index}`),
      createdAt: index + 1, updatedAt: index + 1,
      parentThreadId: "idle-parent", parentThreadBackend: "codex" as const,
      inbox: { inInbox: true }, threadStatus: index === 22 ? "active" as const : "idle" as const,
    }));
    const loadIndex = vi.fn(async () => ({ ...snapshot([
      ...Array.from({ length: 1000 }, (_, index) => thread(`idle-${index}`)),
      { ...thread("idle-parent"), subthreadsCollapsed: true }, ...children,
    ]), coverage: { state } }));
    const store = new NavigationQueryStore();
    const view = request({ query: { kind: "lens", lens: "attention" }, pageSize: 10,
      attentionView: { id: "attention-children", promoteOnTurnEnd: true } });
    const read = (cursor?: string) => store.readPage({ scopeKey: "viewer", loadIndex, request: { ...view, cursor } });
    const first = await read();
    expect(first.coverage).toEqual({ state });
    expect(first.entries).toHaveLength(10);
    expect(first.entries.every(({ placement }) => placement.kind === "root")).toBe(true);
    expect(first.counts).toMatchObject({ active: 1, unread: 23, review: 22 });
    expect(first.nextCursor).toBeDefined();
    const second = await read(first.nextCursor);
    const third = await read(second.nextCursor);
    const entries = [...first.entries, ...second.entries, ...third.entries];
    expect([second.entries.length, third.entries.length]).toEqual([10, 3]);
    expect(entries.map(({ row }) => row.id)).toEqual([...children].reverse().map((row) => row.id));
    expect(entries.every(({ placement, row }) => placement.kind === "root" && row.parentThreadId === "idle-parent")).toBe(true);
    expect(entries.map(({ attentionRank }) => attentionRank)).toEqual(Array.from({ length: 23 }, (_, index) => 23 - index));
    expect(third.nextCursor).toBeUndefined();
    expect(loadIndex).toHaveBeenCalledTimes(1);
    for (const page of [first, second, third]) {
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    }
  });

  it.each(["checking", "degraded", "complete"] as const)("does not treat an Attention parent on a later page as outside the lens during %s discovery", async (state) => {
    const store = new NavigationQueryStore();
    const parent = { ...thread("parent"), inbox: { inInbox: true }, updatedAt: 1 };
    const child = { ...thread("child"), parentThreadId: parent.id, inbox: { inInbox: true }, updatedAt: 2 };
    const loadIndex = vi.fn(async () => ({ ...snapshot([parent, child]), coverage: { state } }));
    const view = request({ query: { kind: "lens", lens: "attention" }, pageSize: 1,
      attentionView: { id: "grouped-attention", promoteOnTurnEnd: true } });
    const first = await store.readPage({ scopeKey: "viewer", loadIndex, request: view });
    expect(first.entries.map(({ row }) => row.id)).toEqual(["child"]);
    expect(first.entries[0]?.placement).toEqual({ kind: "child", parent: { backend: "codex", threadId: "parent" } });
    const second = await store.readPage({ scopeKey: "viewer", loadIndex, request: { ...view, cursor: first.nextCursor } });
    expect(second.entries.map(({ row, placement }) => [row.id, placement.kind])).toEqual([["parent", "root"]]);
    expect(loadIndex).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("records off-page turn boundaries independently of reads with promotion=%s", async (promoteOnTurnEnd) => {
    const store = new NavigationQueryStore();
    const threads = Array.from({ length: 30 }, (_, i) => ({ ...thread(`thread-${i}`), inbox: { inInbox: true }, threadStatus: "idle" as "idle" | "active" }));
    const view = request({ query: { kind: "lens", lens: "attention" }, pageSize: 10,
      attentionView: { id: "window", promoteOnTurnEnd } });
    const read = (cursor?: string) => store.readPage({ scopeKey: "viewer", loadIndex: async () => snapshot(threads), request: { ...view, cursor } });
    const initial = await read();
    const event = (id: number, active: boolean) => store.observeAttentionEvent({ backend: "codex",
      notification: { method: active ? "turn/started" : "turn/completed", params: { threadId: `thread-${id}`, turnId: `turn-${id}` } },
    } as AgentEvent);
    event(0, true);
    event(1, true);
    event(0, false);
    event(0, false);
    threads[0]!.updatedAt = 1000;
    threads[1]!.threadStatus = "active";
    const next = await read();
    expect(next.entries.slice(0, 2).map(({ row }) => row.id)).toEqual(promoteOnTurnEnd ? ["thread-0", "thread-1"] : ["thread-1", "thread-0"]);
    expect(next.counts.active).toBe(1);
    const frozenCursor = await read(initial.nextCursor);
    expect(frozenCursor.generation).toBe(initial.generation);
    expect(frozenCursor.counts.active).toBe(0);
    threads[0]!.updatedAt += 1;
    const overlay = await read();
    expect(overlay.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual(next.entries.map(({ row, attentionRank }) => [row.id, attentionRank]));
  });

  it("keeps a canonical turn boundary's rank when the owner read it overtook finishes, without rereading", async () => {
    const store = new NavigationQueryStore();
    const original = [{ ...thread("first"), threadStatus: "idle" as const, inbox: { inInbox: true } }];
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(original) });
    let resolve!: (value: NavigationSnapshot) => void;
    const loadIndex = vi.fn(() => new Promise<NavigationSnapshot>((done) => { resolve = done; }));
    const read = store.readPage({ scopeKey: "viewer", request: view, loadIndex });
    store.observeAttentionEvent({ backend: "codex", notification: { method: "turn/started", params: { threadId: "first", turnId: "new-turn" } } } as AgentEvent);
    resolve(snapshot(original));
    const result = await read;
    expect(loadIndex).toHaveBeenCalledTimes(1);
    expect(result.entries[0]?.attentionRank).toBe(2);
    // The refresh the boundary asks for sees the turn at the same rank.
    const next = await store.readPage({ scopeKey: "viewer", request: view,
      loadIndex: async () => snapshot([{ ...original[0]!, threadStatus: "active" }]) });
    expect(next.counts.active).toBe(1);
    expect(next.entries[0]?.attentionRank).toBe(2);
  });

  it("never fails an Attention read because boundaries land during every owner read", async () => {
    const store = new NavigationQueryStore();
    const threads = [1, 2].map((id) => ({ ...thread(`thread-${id}`), threadStatus: "idle" as const, inbox: { inInbox: true } }));
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(threads) });
    let turn = 0;
    const loadIndex = vi.fn(async () => {
      store.observeAttentionEvent({ backend: "codex",
        notification: { method: "turn/started", params: { threadId: "thread-1", turnId: `turn-${++turn}` } } } as AgentEvent);
      return snapshot(threads);
    });
    for (let read = 1; read <= 3; read++) {
      const result = await store.readPage({ scopeKey: "viewer", request: view, loadIndex });
      expect(loadIndex).toHaveBeenCalledTimes(read);
      expect(result.entries.map(({ row, attentionRank }) => [row.id, attentionRank]))
        .toEqual([["thread-1", read + 2], ["thread-2", 2]]);
    }
    // A boundary for another lens's reader does not touch this view's read.
    const recents = await store.readPage({ scopeKey: "viewer", request: request(), loadIndex });
    expect(recents.entries).toHaveLength(2);
    expect(loadIndex).toHaveBeenCalledTimes(4);
  });

  it("does not re-rank a thread that a boundary removed from Attention during the owner read", async () => {
    const store = new NavigationQueryStore();
    const threads = [1, 2].map((id) => ({ ...thread(`thread-${id}`), threadStatus: "idle" as const, inbox: { inInbox: true },
      updatedAt: id }));
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    const initial = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(threads) });
    expect(initial.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-2", 2], ["thread-1", 1]]);
    const loadIndex = vi.fn(async () => {
      store.observeAttentionEvent({ backend: "codex",
        notification: { method: "navigation/thread/seen", params: { threadId: "thread-2" } } } as AgentEvent);
      // The listing predates the seen mark, so it still lists the thread unread.
      return snapshot(threads);
    });
    const overtaken = await store.readPage({ scopeKey: "viewer", request: view, loadIndex });
    expect(loadIndex).toHaveBeenCalledTimes(1);
    // The overtaken listing must not admit it again as a new member at the top.
    expect(overtaken.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1], ["thread-2", undefined]]);
    const seen = [threads[0]!, { ...threads[1]!, inbox: { inInbox: false } }];
    const next = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(seen) });
    expect(next.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1]]);
  });

  it("does not let an older listing undo a newer one when reads for one Attention view overlap", async () => {
    const store = new NavigationQueryStore();
    const view = { id: "window", promoteOnTurnEnd: true };
    const rows = (status: "active" | "idle", updatedAt: number) => [
      { ...thread("thread-1"), threadStatus: status, inbox: { inInbox: true }, updatedAt },
      { ...thread("thread-2"), threadStatus: "idle" as const, inbox: { inInbox: true }, updatedAt: 2 },
    ];
    const attention = request({ query: { kind: "lens", lens: "attention" }, attentionView: view });
    // The main window sends one Attention view with every query it demands.
    const recents = request({ query: { kind: "lens", lens: "recents" }, attentionView: view });
    await store.readPage({ scopeKey: "viewer", request: attention,
      loadIndex: async () => ({ ...snapshot(rows("active", 1)), observedAt: 1 }) });
    let resolveOlder!: (value: NavigationSnapshot & { observedAt: number }) => void;
    const older = store.readPage({ scopeKey: "viewer", request: attention,
      loadIndex: () => new Promise((resolve) => { resolveOlder = resolve; }) });
    // A later listing sees the turn end and moves the thread once, for review.
    const newer = await store.readPage({ scopeKey: "viewer", request: recents,
      loadIndex: async () => ({ ...snapshot(rows("idle", 5)), observedAt: 3 }) });
    expect(newer.counts.active).toBe(0);
    resolveOlder({ ...snapshot(rows("active", 1)), observedAt: 2 });
    const olderPage = await older;
    expect(olderPage.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 3], ["thread-2", 2]]);
    const next = await store.readPage({ scopeKey: "viewer", request: attention,
      loadIndex: async () => ({ ...snapshot(rows("idle", 5)), observedAt: 4 }) });
    // The older listing neither restarted the turn nor caused another move.
    expect(next.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 3], ["thread-2", 2]]);
    expect(next.counts.active).toBe(0);
  });

  it("does not let an older listing admit a thread a newer complete listing left out", async () => {
    const store = new NavigationQueryStore();
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    const rows = (unread: boolean) => [
      { ...thread("thread-1"), threadStatus: "idle" as const, inbox: { inInbox: true }, updatedAt: 1 },
      { ...thread("thread-2"), threadStatus: "idle" as const, inbox: { inInbox: unread }, updatedAt: 2 },
    ];
    let resolveOlder!: (value: NavigationSnapshot & { observedAt: number }) => void;
    const older = store.readPage({ scopeKey: "viewer", request: view,
      loadIndex: () => new Promise((resolve) => { resolveOlder = resolve; }) });
    // The view's first two reads overlap, and the newer one settles first.
    await store.readPage({ scopeKey: "viewer", request: view,
      loadIndex: async () => ({ ...snapshot(rows(false)), observedAt: 3 }) });
    resolveOlder({ ...snapshot(rows(true)), observedAt: 2 });
    const olderPage = await older;
    expect(olderPage.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1], ["thread-2", undefined]]);
  });

  it("does not let a listing that began before a boundary undo it when the read starts after the boundary", async () => {
    const store = new NavigationQueryStore();
    const threads = [1, 2].map((id) => ({ ...thread(`thread-${id}`), threadStatus: "idle" as const, inbox: { inInbox: true },
      updatedAt: id }));
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(threads) });
    store.observeAttentionEvent({ backend: "codex",
      notification: { method: "navigation/thread/seen", params: { threadId: "thread-2" } } } as AgentEvent);
    // The index pool learns of the boundary after the store does, so this read
    // can still be served a scan that began before the seen mark.
    const page = await store.readPage({ scopeKey: "viewer", request: view,
      loadIndex: async () => ({ ...snapshot(threads), observedAt: 0 }) });
    expect(page.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1], ["thread-2", undefined]]);
    const seen = [threads[0]!, { ...threads[1]!, inbox: { inInbox: false } }];
    const next = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot(seen) });
    expect(next.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1]]);
  });

  it("keeps a thread archived during an owner read out of Attention under incomplete coverage", async () => {
    const store = new NavigationQueryStore();
    const threads = [1, 2].map((id) => ({ ...thread(`thread-${id}`), threadStatus: "idle" as const, inbox: { inInbox: true },
      updatedAt: id }));
    const checking = (rows: NavigationThreadSummary[]) => ({ ...snapshot(rows), coverage: { state: "checking" as const } });
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => checking(threads) });
    const overtaken = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => {
      store.observeAttentionEvent({ backend: "codex",
        notification: { method: "thread/archived", params: { threadId: "thread-2" } } } as AgentEvent);
      return checking(threads);
    } });
    // The older listing still shows the thread, but cannot rank it again.
    expect(overtaken.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1], ["thread-2", undefined]]);
    // A partial listing that omits the thread proves nothing about it, and
    // must not keep its old member alive either.
    const partial = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => checking([threads[0]!]) });
    expect(partial.entries.map(({ row, attentionRank }) => [row.id, attentionRank])).toEqual([["thread-1", 1]]);
    // Unarchived later, it returns as a new member at the top, not at its old rank.
    const restored = await store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => checking(threads) });
    expect(restored.entries.map(({ row }) => row.id)).toEqual(["thread-2", "thread-1"]);
    expect(restored.entries[0]!.attentionRank).toBeGreaterThan(2);
  });

  it("admits remote event ranks only for the exact viewer-owned mounted identity", async () => {
    const store = new NavigationQueryStore();
    const local = thread("same-id");
    const remote: NavigationThreadSummary = { ...local, federation: {
      instanceLabel: "Mounted owner", ref: { backend: "codex", threadId: local.id, target: { scope: "remote", instanceId: "mounted" } },
    } };
    const view = request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "window", promoteOnTurnEnd: true } });
    const read = () => store.readPage({ scopeKey: "viewer", request: view, loadIndex: async () => snapshot([local, remote]) });
    await read();
    for (const instanceId of ["unmounted", "mounted"]) store.observeAttentionEvent({ backend: "codex",
      federationTarget: { scope: "remote", instanceId },
      notification: { method: "turn/started", params: { threadId: local.id, turnId: "turn-1" } },
    } as AgentEvent);
    remote.threadStatus = "active";
    const result = await read();
    expect(result.entries.map((entry) => [entry.row.ref.ownerInstanceId, entry.attentionRank])).toEqual([["mounted", 1]]);
    expect(result.counts.active).toBe(1);
  });

  it("pages a complete group child-first and discovers children of foreign roots absent from the local index", async () => {
    const children = Array.from({ length: 121 }, (_, index) => ({ ...thread(`child-${index}`), parentThreadId: "root", parentThreadBackend: "codex" as const }));
    const foreignChild = { ...thread("foreign-child"), parentThreadId: "foreign-root", parentThreadBackend: "codex" as const, parentThreadInstanceId: "peer" };
    const store = new NavigationQueryStore();
    const read = (cursor?: string) => store.readPage({ scopeKey: "groups", loadIndex: async () => snapshot([thread("root"), ...children, foreignChild]),
      request: request({ query: { kind: "group-members", roots: [{ backend: "codex", threadId: "root" },
        { backend: "codex", threadId: "foreign-root", ownerInstanceId: "peer" }] }, pageSize: 10, cursor }) });
    const rows: string[] = [];
    let page = await read();
    while (true) {
      expect(page.entries.length).toBeLessThanOrEqual(10);
      expect(page.counts.total).toBe(123);
      rows.push(...page.entries.map(({ row }) => row.id));
      if (!page.nextCursor) break;
      page = await read(page.nextCursor);
    }
    expect(rows).toHaveLength(123);
    expect(rows.indexOf("root")).toBeGreaterThan(rows.indexOf("child-120"));
    expect(rows).toContain("foreign-child");
  });

  it("rejects cyclic group membership before returning a page", async () => {
    await expect(new NavigationQueryStore().readPage({ scopeKey: "groups",
      loadIndex: async () => snapshot([{ ...thread("root"), parentThreadId: "child" }, { ...thread("child"), parentThreadId: "root" }]),
      request: request({ query: { kind: "group-members", roots: [{ backend: "codex", threadId: "root" }] } }) }))
      .rejects.toThrow("cycle");
  });

  it("filters messaging eligibility before paging and reports the complete collection count", async () => {
    const threads = Array.from({ length: 100 }, (_, index) => ({ ...thread(String(index)),
      executionMode: index % 2 ? "full-access" as const : "default" as const,
      summary: "private selected-only text", agent: { name: "Agent", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 },
    }));
    const index = snapshot(threads);
    index.directories = [{ key: "repo", kind: "directory", label: "Repo", threadKeys: threads.map((row) => `codex:${row.id}`), needsAttentionCount: 0 }];
    const store = new NavigationQueryStore();
    const read = (cursor?: string) => store.readPage({ scopeKey: "messaging", loadIndex: async () => index,
      request: request({ consumer: "messaging-browse", pageSize: 8, cursor,
        query: { kind: "messaging-threads", agentOnly: true, excludeFullAccess: true, allowedBackends: ["codex"], directoryKey: "repo" } }) });
    const first = await read();
    expect(first.collectionSize).toBe(50);
    expect(first.counts.total).toBe(50);
    expect(first.entries).toHaveLength(8);
    expect(first.entries.every(({ row }) => row.executionMode === "default")).toBe(true);
    expect(JSON.stringify(first)).not.toContain("private selected-only text");
    const second = await read(first.nextCursor);
    expect(second.collectionSize).toBe(50);
    expect(second.rangeStart).toBe(8);
    expect(second.entries.some(({ row }) => first.entries.some((entry) => entry.row.id === row.id))).toBe(false);
  });

  it("pages compact messaging projects with complete counts and a single owner scratchpad", async () => {
    const index = snapshot([thread("one"), thread("two")]);
    index.directories = [
      { key: "workspace:old", kind: "workspace", label: "Workspaces", path: "/old", threadKeys: ["codex:one"], needsAttentionCount: 0, latestUpdatedAt: 1 },
      { key: "workspace:new", kind: "workspace", label: "Workspaces", path: "/new", threadKeys: ["codex:one", "codex:two"], needsAttentionCount: 0, latestUpdatedAt: 2 },
      ...Array.from({ length: 20 }, (_, value) => ({ key: `repo:${value}`, kind: "directory" as const, label: `Repo ${value}`, threadKeys: [], needsAttentionCount: 0 })),
    ];
    const store = new NavigationQueryStore();
    const page = await store.readPage({ scopeKey: "messaging", loadIndex: async () => index,
      request: request({ consumer: "messaging-browse", pageSize: 8, query: { kind: "messaging-projects", scratchpadFirst: true } }) });
    expect(page.collectionSize).toBe(21);
    expect(page.directories).toHaveLength(8);
    expect(page.directories?.[0]).toMatchObject({ key: "workspace:new", counts: { total: 2 } });
    expect(page.directories?.[0]).not.toHaveProperty("threadKeys");
    expect(page.entries).toEqual([]);
    expect(page.nextCursor).toBeDefined();
  });

  it("returns compact owner model counts without thread or launchpad contents", async () => {
    const threads = Array.from({ length: 1001 }, (_, index) => ({
      ...thread(String(index), "private thread contents".repeat(1000)), model: "owner-model",
      modelMigrationRevision: index % 2 ? "previous" : "current", fastMode: index % 3 === 0,
    }));
    threads.push({ ...thread("other"), source: "acp:grok", model: "foreign-backend", modelMigrationRevision: "current", fastMode: true });
    const store = new NavigationQueryStore();
    const page = await store.readPage({ scopeKey: "settings", loadIndex: async () => snapshot(threads),
      request: request({ consumer: "settings", backend: "codex", query: { kind: "model-inventory" } }),
    });
    expect(page.entries).toEqual([]);
    expect(page.modelGroups).toEqual([
      { backend: "codex", model: "owner-model", modelMigrationRevision: "current", threadCount: 501, fastThreadCount: 167 },
      { backend: "codex", model: "owner-model", modelMigrationRevision: "previous", threadCount: 500, fastThreadCount: 167 },
    ]);
    expect(page.counts.total).toBe(1001);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024);
    expect(JSON.stringify(page)).not.toContain("private thread contents");
  });

  it("pages model inventory groups with immutable generation and unchanged semantics", async () => {
    const threads = Array.from({ length: 101 }, (_, index) => ({ ...thread(String(index)), model: `model-${index}` }));
    const store = new NavigationQueryStore();
    const query = request({ consumer: "settings", query: { kind: "model-inventory" }, pageSize: 100 });
    const first = await store.readPage({ scopeKey: "settings", loadIndex: async () => snapshot(threads), request: query });
    const last = await store.readPage({ scopeKey: "settings", loadIndex: async () => snapshot([]), request: { ...query, cursor: first.nextCursor } });
    expect(first.modelGroups).toHaveLength(100);
    expect(last.modelGroups).toHaveLength(1);
    expect(last.complete).toBe(true);
    expect(last.generation).toBe(first.generation);
    const unchanged = await store.readPage({ scopeKey: "settings", loadIndex: async () => snapshot(threads),
      request: { ...query, completeBaselineRevision: last.countsRevision },
    });
    expect(unchanged.unchanged).toBe(true);
  });

  it.each(["local", "remote"])("discovers every project with independent bounded card pages for %s maps", async (owner) => {
    const store = new NavigationQueryStore();
    const threads = Array.from({ length: 15 }, (_, project) => Array.from({ length: 23 }, (_, card) => ({
      ...thread(`project-${project}-card-${card}`),
      linkedDirectories: [{ id: `dir-${project}`, kind: "local" as const, path: `/repos/project-${project}`, label: `project-${project}` }],
    }))).flat();
    const loadIndex = async () => snapshot(threads);
    const target = { scope: "remote" as const, instanceId: "map-owner" };
    const read = async (query: NavigationQueryRequest) => {
      const page = await store.readPage({ scopeKey: owner, loadIndex,
        request: owner === "remote" ? navigationRequestForOwner({ ...query, federationTarget: target }, target) : query });
      return owner === "remote" ? stampRemoteNavigationQueryPage({ page, target, instanceLabel: "Map owner" }) : page;
    };
    const geometry = await read(request({ query: { kind: "star-map-geometry" }, pageSize: 100 }));
    expect(geometry.directories).toHaveLength(15);
    for (const project of geometry.directories!) {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await read(request({ query: { kind: "star-map", filters: {}, projectKey: project.key }, pageSize: 10, cursor }));
        expect(page.entries.every(({ row }) => row.ref.ownerInstanceId === (owner === "remote" ? target.instanceId : undefined))).toBe(true);
        expect(page.entries.length).toBeLessThanOrEqual(10);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
        expect(page.counts.total).toBe(23);
        expect(page.entries.every(({ row }) => row.linkedDirectories[0]?.path === project.path)).toBe(true);
        ids.push(...page.entries.map(({ row }) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(ids).size).toBe(23);
    }
  });

  it("pages complete project geometry by primary membership rather than loaded cards or secondary links", async () => {
    const threads = Array.from({ length: 101 }, (_, index) => ({
      ...thread(String(index)),
      linkedDirectories: [
        { id: `primary-${index}`, kind: "local" as const, label: `Project ${index}`, path: `/repos/project-${index}` },
        { id: `secondary-${index}`, kind: "local" as const, label: "Secondary", path: "/repos/secondary" },
      ],
    }));
    const store = new NavigationQueryStore();
    const query = request({ query: { kind: "star-map-geometry" }, pageSize: 100 });
    const first = await store.readPage({ loadIndex: async () => snapshot(threads), request: query, scopeKey: "viewer" });
    expect(first.directories).toHaveLength(100);
    expect(first.complete).toBe(false);
    const last = await store.readPage({ loadIndex: async () => snapshot([]), request: { ...query, cursor: first.nextCursor }, scopeKey: "viewer" });
    expect(last.directories).toHaveLength(1);
    expect(last.complete).toBe(true);
    const descriptors = [...first.directories!, ...last.directories!];
    expect(descriptors.reduce((total, directory) => total + directory.counts.total, 0)).toBe(101);
    expect(descriptors.some((directory) => directory.path === "/repos/secondary")).toBe(false);
    expect(JSON.stringify(descriptors)).not.toContain("threadKeys");
  });

  /**
   * A geometry row's `key` is this machine's absolute path. The Star Map
   * pools a whole federation into one body per project, so it also needs
   * the one fact about a checkout that reads the same on every machine.
   */
  it("stamps project geometry with the directory's repository identity", async () => {
    const threads = [
      {
        ...thread("worktree"),
        linkedDirectories: [
          { id: "wt", kind: "worktree" as const, label: "feature", path: "/repos/pwragent/.worktrees/feature" },
        ],
      },
      {
        ...thread("plain"),
        linkedDirectories: [
          { id: "plain", kind: "local" as const, label: "Unversioned", path: "/repos/notes" },
        ],
      },
    ];
    const directories = [
      { key: "directory:/repos/pwragent", kind: "directory" as const, label: "PwrAgnt",
        path: "/repos/pwragent", threadKeys: [], needsAttentionCount: 0,
        gitStatus: { originRepository: "github.com/pwrdrvr/pwragent" } },
      { key: "directory:/repos/notes", kind: "directory" as const, label: "Unversioned",
        path: "/repos/notes", threadKeys: [], needsAttentionCount: 0 },
    ];
    const store = new NavigationQueryStore();
    const page = await store.readPage({
      scopeKey: "viewer",
      loadIndex: async () => ({ ...snapshot(threads), directories }),
      request: request({ query: { kind: "star-map-geometry" }, pageSize: 100 }),
    });

    const byPath = new Map(page.directories!.map((row) => [row.path, row.repositoryKey]));
    // The worktree collapsed onto its repo root, and the identity came
    // from the root's cached status — a worktree shares its repository's
    // remote, so either path answers the same question.
    expect(byPath.get("/repos/pwragent")).toBe("github.com/pwrdrvr/pwragent");
    // No origin, no identity. The lens falls back to the folder name
    // rather than being handed an empty string to pool on.
    expect(byPath.get("/repos/notes")).toBeUndefined();
  });

  it("filters Star Map facets on the owner and counts off-page members", async () => {
    const threads = Array.from({ length: 1001 }, (_, index) => ({
      ...thread(String(index)),
      inbox: { inInbox: true, reason: "updated-since-seen" as const },
      ...(index % 2 === 0 ? { agent: { name: "Agent", instructions: "private configuration", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 } } : {}),
    }));
    const store = new NavigationQueryStore();
    const result = await store.readPage({
      scopeKey: "viewer",
      loadIndex: async () => ({ ...snapshot(threads), inputRequestThreadKeys: new Set(["codex:1000"]) }),
      request: request({ query: { kind: "star-map", filters: { agent: "include", approval: "include" } }, pageSize: 10 }),
    });
    expect(result.entries.map((entry) => entry.row.id)).toEqual(["1000"]);
    expect(result.entries[0]?.row.needsInput).toBe(true);
    expect(result.facets?.matches).toMatchObject({ attention: 501, approval: 1, agent: 1 });
    expect(result.facets?.unread).toBe(501);
    expect(JSON.stringify(result)).not.toContain("private configuration");
    expect(result.counts.total).toBe(1001);
  });

  it("keeps numeric owner pin order and includes pins through unrelated facet filters", async () => {
    const threads = [
      { ...thread("1"), pinnedRank: "1024" },
      { ...thread("2"), pinnedRank: "256" },
      { ...thread("3"), pinnedRank: "2048" },
    ];
    const store = new NavigationQueryStore();
    const result = await store.readPage({ scopeKey: "viewer", loadIndex: async () => snapshot(threads),
      request: request({ query: { kind: "star-map", filters: { agent: "include" } } }),
    });
    expect(result.entries.map((entry) => entry.row.id)).toEqual(["2", "1", "3"]);
    const excluded = await store.readPage({ scopeKey: "viewer", loadIndex: async () => snapshot(threads),
      request: request({ query: { kind: "star-map", filters: { pinned: "exclude" } } }),
    });
    expect(excluded.entries).toEqual([]);
  });

  it("invalidates row and count revisions when owner input readiness changes", async () => {
    const store = new NavigationQueryStore();
    const threadKeys = new Set<string>();
    const params = { scopeKey: "viewer", loadIndex: async () => ({ ...snapshot([thread("1")]), inputRequestThreadKeys: threadKeys }),
      request: request({ query: { kind: "star-map" as const, filters: {} } }),
    };
    const first = await store.readPage(params);
    threadKeys.add("codex:1");
    const changed = await store.readPage({ ...params, request: { ...params.request, completeBaselineRevision: first.countsRevision } });
    expect(changed.unchanged).not.toBe(true);
    expect(changed.entries[0]?.row.rowRevision).not.toBe(first.entries[0]?.row.rowRevision);
    expect(changed.facets?.matches.approval).toBe(1);
  });

  it("rejects a cursor whose requester was rewritten around another retained generation", async () => {
    const store = new NavigationQueryStore();
    const loadIndex = async () => snapshot([thread("1"), thread("2")]);
    const first = await store.readPage({
      loadIndex, request: request({ pageSize: 1 }), scopeKey: "owner-a",
    });
    const cursor = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
    cursor.scopeKey = "owner-b";
    await expect(store.readPage({
      loadIndex,
      request: request({ cursor: Buffer.from(JSON.stringify(cursor)).toString("base64url") }),
      scopeKey: "owner-b",
    })).rejects.toMatchObject({ code: "navigation_invalid_request" });
  });

  it("rejects a lens split other than pinned or unpinned", async () => {
    const store = new NavigationQueryStore();
    const loadIndex = async () => snapshot([thread("1")]);
    await expect(store.readPage({
      loadIndex,
      request: request({ query: { kind: "lens", lens: "inbox", roots: "all" as "pinned" } }),
      scopeKey: "owner",
    })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(store.readPage({
      loadIndex,
      request: request({ query: { kind: "lens", lens: "inbox", roots: "pinned" } }),
      scopeKey: "owner",
    })).resolves.toMatchObject({ collectionSize: 0 });
  });

  it("refuses owner resolution outside this machine's viewer inventory", async () => {
    const store = new NavigationQueryStore();
    const loadIndex = vi.fn(async () => snapshot([thread("1")]));
    const query = { kind: "exact" as const, identities: [{ backend: "codex" as const, threadId: "1" }], resolveFromOwners: true as const };
    for (const patch of [{}, { inventory: "owner" as const },
      { inventory: "viewer" as const, federationTarget: { scope: "remote" as const, instanceId: "peer" } }]) {
      await expect(store.readPage({
        loadIndex, request: request({ query, ...patch }), scopeKey: "renderer-viewer",
      })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    }
    expect(loadIndex).not.toHaveBeenCalled();
    await expect(store.readPage({
      loadIndex, request: request({ query, inventory: "viewer" }), scopeKey: "renderer-viewer",
    })).resolves.toMatchObject({ complete: true });
  });

  it("fits a continuation in the same byte budget as its rows", async () => {
    const load = (titleLength: number) => snapshot([
      thread("2", "x".repeat(titleLength)),
      thread("1"),
    ]);
    const probe = await new NavigationQueryStore().readPage({
      loadIndex: async () => load(1),
      request: request({ pageSize: 1 }), scopeKey: "scope",
    });
    const wrapperBytes = Buffer.byteLength(JSON.stringify(probe), "utf8") - 1;
    const page = await new NavigationQueryStore().readPage({
      loadIndex: async () => load(NAVIGATION_QUERY_MAX_RESULT_BYTES - wrapperBytes - 1),
      request: request({ pageSize: 100 }), scopeKey: "scope",
    });
    expect(page.entries).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(page), "utf8"))
      .toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  });

  it("keeps owner Attention ranks across pages, lens changes and cursor expiry", async () => {
    let now = 1_000;
    const store = new NavigationQueryStore({ now: () => now });
    const a = { ...thread("1"), threadStatus: "active" as const };
    const b = { ...thread("2"), threadStatus: "active" as const };
    const owner = snapshot([a, b]);
    const loadIndex = async () => owner;
    const attention = request({
      query: { kind: "lens", lens: "attention" },
      attentionView: { id: "window-a", promoteOnTurnEnd: true },
      pageSize: 1,
    });
    const read = (next = attention) => store.readPage({
      loadIndex, request: next, scopeKey: "requester",
    });
    const first = await read();
    expect(first.entries[0]?.row.id).toBe("2");
    a.updatedAt = 100;
    await read({ ...attention, query: { kind: "lens", lens: "inbox" } });
    const second = await read({ ...attention, cursor: first.nextCursor });
    expect(second.entries[0]?.row.id).toBe("1");
    expect(second.entries[0]?.attentionRank).toBeLessThan(first.entries[0]!.attentionRank!);
    now += 60_001;
    const rebaseline = await read();
    expect(rebaseline.entries[0]?.row.id).toBe("2");
    expect(rebaseline.entries[0]?.attentionRank).toBe(first.entries[0]?.attentionRank);

    owner.threads = [{ ...a, threadStatus: "idle", inbox: { inInbox: true } }, b];
    const finished = await read();
    expect(finished.entries[0]?.row.id).toBe("1");
    expect(finished.counts).toMatchObject({ active: 1, review: 1 });
  });

  it("isolates Attention view policies and retains off-page membership", async () => {
    const store = new NavigationQueryStore();
    const owner = snapshot([
      { ...thread("1"), inbox: { inInbox: true } },
      { ...thread("2"), inbox: { inInbox: true } },
    ]);
    const read = (promoteOnTurnEnd: boolean, id = promoteOnTurnEnd ? "promoting-view" : "stable-view") => store.readPage({
      loadIndex: async () => owner,
      request: request({
        query: { kind: "lens", lens: "attention" },
        attentionView: { id, promoteOnTurnEnd },
        pageSize: 1,
      }),
      scopeKey: "requester",
    });
    await read(true);
    await read(false);
    owner.threads[0]!.updatedAt = 100;
    expect((await read(true)).entries[0]?.row.id).toBe("1");
    expect((await read(false)).entries[0]?.row.id).toBe("2");
    store.releaseAttentionView("requester", "stable-view");
    await expect(read(false)).rejects.toThrow("has closed");
    expect((await read(false, "replacement-view")).entries[0]?.row.id).toBe("1");
  });

  it("changing one view's promotion preference does not mint new membership ranks", async () => {
    const store = new NavigationQueryStore();
    const owner = snapshot([{ ...thread("1"), inbox: { inInbox: true }, threadStatus: "active" },
      { ...thread("2"), inbox: { inInbox: true }, threadStatus: "active" }]);
    const read = (promoteOnTurnEnd: boolean) => store.readPage({ scopeKey: "requester", loadIndex: async () => owner,
      request: request({ query: { kind: "lens", lens: "attention" }, attentionView: { id: "same-window", promoteOnTurnEnd } }) });
    const initial = await read(true);
    // Streamed timestamps cannot reorder already-ranked active turns, including
    // when the operator changes the end-of-turn promotion preference.
    owner.threads[0]!.updatedAt = 100;
    const changed = await read(false);
    expect(changed.entries.map((entry) => [entry.row.id, entry.orderKey]))
      .toEqual(initial.entries.map((entry) => [entry.row.id, entry.orderKey]));
  });

  it("cursor_preserves_generation_during_owner_activity", async () => {
    let owner = snapshot(
      Array.from({ length: 25 }, (_, index) => thread(String(index + 1))),
    );
    const store = new NavigationQueryStore();
    const loadIndex = async (): Promise<NavigationSnapshot> => owner;
    const first = await store.readPage({
      loadIndex,
      request: request({ pageSize: 10 }),
      scopeKey: "local-window",
    });
    expect(first.entries).toHaveLength(10);
    expect(first.nextCursor).toBeTruthy();

    owner = snapshot([thread("26"), ...owner.threads]);
    const second = await store.readPage({
      loadIndex,
      request: request({ cursor: first.nextCursor, pageSize: 10 }),
      scopeKey: "local-window",
    });

    expect(second.generation).toBe(first.generation);
    expect(second.entries.map((entry) => entry.row.id)).not.toContain("26");
    expect(new Set([
      ...first.entries.map((entry) => entry.row.id),
      ...second.entries.map((entry) => entry.row.id),
    ]).size).toBe(20);
  });

  it("unchanged_requires_a_complete_matching_query_baseline", async () => {
    const owner = snapshot([thread("1"), thread("2")]);
    const store = new NavigationQueryStore();
    const loadIndex = async (): Promise<NavigationSnapshot> => owner;
    const first = await store.readPage({
      loadIndex,
      request: request(),
      scopeKey: "local-window",
    });
    expect(first.complete).toBe(true);

    const unchanged = await store.readPage({
      loadIndex,
      request: request({ completeBaselineRevision: first.countsRevision }),
      scopeKey: "local-window",
    });
    expect(unchanged).toEqual(expect.objectContaining({
      complete: true,
      entries: [],
      unchanged: true,
    }));
    expect(Buffer.byteLength(JSON.stringify(unchanged), "utf8")).toBeLessThan(1024);

    const otherQuery = await store.readPage({
      loadIndex,
      request: request({
        completeBaselineRevision: first.countsRevision,
        query: { kind: "lens", lens: "inbox" },
      }),
      scopeKey: "local-window",
    });
    expect(otherQuery.unchanged).not.toBe(true);
    expect(otherQuery.entries).toHaveLength(2);
  });

  it("caps every serialized result and rejects one oversized identity row", async () => {
    const store = new NavigationQueryStore();
    const owner = snapshot(
      Array.from({ length: 100 }, (_, index) =>
        thread(String(index + 1), `Thread ${index + 1} ${"x".repeat(4_000)}`)),
    );
    const page = await store.readPage({
      loadIndex: async () => owner,
      request: request(),
      scopeKey: "local-window",
    });
    expect(page.entries.length).toBeGreaterThan(0);
    expect(page.entries.length).toBeLessThan(100);
    expect(Buffer.byteLength(JSON.stringify(page), "utf8"))
      .toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);

    await expect(store.readPage({
      loadIndex: async () => snapshot([thread("large", "x".repeat(300_000))]),
      request: request({ query: { kind: "lens", lens: "inbox" } }),
      scopeKey: "local-window",
    })).rejects.toMatchObject({
      code: "navigation_item_too_large",
    } satisfies Partial<NavigationQueryError>);
  });

  it("expires an idle cursor explicitly", async () => {
    let now = 1_000;
    const store = new NavigationQueryStore({ now: () => now });
    const owner = snapshot(
      Array.from({ length: 5 }, (_, index) => thread(String(index + 1))),
    );
    const first = await store.readPage({
      loadIndex: async () => owner,
      request: request({ pageSize: 1 }),
      scopeKey: "local-window",
    });
    now += 60_001;

    await expect(store.readPage({
      loadIndex: async () => owner,
      request: request({ cursor: first.nextCursor, pageSize: 1 }),
      scopeKey: "local-window",
    })).rejects.toMatchObject({
      code: "navigation_cursor_expired",
    } satisfies Partial<NavigationQueryError>);
  });
});

it("stamps current viewer grants and removes a revoked grant on an already stamped row", async () => {
  const page = await new NavigationQueryStore().readPage({ scopeKey: "grants", loadIndex: async () => snapshot([thread("one")]), request: request() });
  const target = { scope: "remote" as const, instanceId: "owner" };
  const granted = stampRemoteNavigationQueryPage({ page, target, instanceLabel: "Owner", capabilities: ["thread_navigation", "turn_control"], peerStatus: "connected" });
  expect(granted.entries[0]?.row.federation).toMatchObject({ capabilities: ["thread_navigation", "turn_control"], peerStatus: "connected" });
  const revoked = stampRemoteNavigationQueryPage({ page: granted, target, instanceLabel: "Owner", capabilities: ["thread_navigation"], peerStatus: "disconnected" });
  expect(revoked.entries[0]?.row.federation).toMatchObject({ capabilities: ["thread_navigation"], peerStatus: "disconnected" });
});

it.each([undefined, "owner", "other-owner"])("stamps off-page parent ownership independently of child ownership %s", async (childOwner) => {
  const store = new NavigationQueryStore();
  const page = await store.readPage({ scopeKey: "remote-placement", loadIndex: async () => snapshot([thread("child")]), request: request() });
  const entry = page.entries[0]!;
  const stamped = stampRemoteNavigationQueryPage({ instanceLabel: "Owner", target: { scope: "remote", instanceId: "owner" }, page: {
    ...page, entries: [{ ...entry,
      row: { ...entry.row, ref: { ...entry.row.ref, ownerInstanceId: childOwner } },
      placement: { kind: "child", parent: { backend: "codex", threadId: "off-page-parent" } },
    }],
  } });
  expect(stamped.entries[0]?.placement).toEqual({ kind: "child", parent: {
    backend: "codex", threadId: "off-page-parent", ownerInstanceId: "owner",
  } });
  expect(stamped.entries[0]?.row.ref.ownerInstanceId).toBe(childOwner ?? "owner");
  const foreign = stampRemoteNavigationQueryPage({ instanceLabel: "Owner", target: { scope: "remote", instanceId: "owner" }, page: {
    ...stamped, entries: [{ ...stamped.entries[0]!, placement: { kind: "child", parent: {
      backend: "codex", threadId: "off-page-parent", ownerInstanceId: "foreign-parent-owner",
    } } }],
  } });
  expect(foreign.entries[0]?.placement).toEqual({ kind: "child", parent: {
    backend: "codex", threadId: "off-page-parent", ownerInstanceId: "foreign-parent-owner",
  } });
});

it("localizes exact and child identities only for the serving owner", () => {
  const owner = { scope: "remote" as const, instanceId: "owner" };
  const identities = [{ backend: "codex" as const, threadId: "same", ownerInstanceId: "owner" },
    { backend: "codex" as const, threadId: "same", ownerInstanceId: "foreign" }];
  expect(navigationRequestForOwner(request({ federationTarget: owner, query: { kind: "exact", identities } }), owner).query)
    .toEqual({ kind: "exact", identities: [{ backend: "codex", threadId: "same" }, identities[1]] });
  expect(navigationRequestForOwner(request({ query: { kind: "children", parent: identities[0]! } }), owner).query)
    .toEqual({ kind: "children", parent: { backend: "codex", threadId: "same" } });
});

it("rebaselines an expired cursor at an owner identity without replaying preceding pages", async () => {
  let now = 0;
  const store = new NavigationQueryStore({ now: () => now });
  const threads = Array.from({ length: 120 }, (_, index) => thread(String(index)));
  const loadIndex = async () => snapshot(threads);
  const query = request({ pageSize: 10 });
  const first = await store.readPage({ scopeKey: "window", loadIndex, request: query });
  now = 60_001;
  await expect(store.readPage({ scopeKey: "window", loadIndex, request: { ...query, cursor: first.nextCursor } }))
    .rejects.toMatchObject({ code: "navigation_cursor_expired" });
  const anchored = await store.readPage({ scopeKey: "window", loadIndex, request: { ...query,
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "35" } },
  } });
  expect(anchored.entries[0]?.row.id).toBe("35");
  expect(anchored.entries).toHaveLength(10);
  expect(anchored.rangeStart).toBeGreaterThan(70);
  expect(anchored.counts.total).toBe(120);
  expect(anchored.generation).not.toBe(first.generation);
  await expect(store.readPage({ scopeKey: "window", loadIndex, request: { ...query,
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "removed" } },
  } })).rejects.toMatchObject({ code: "navigation_anchor_missing" });
});

it("localizes only the serving owner's thread anchor", () => {
  const target = { scope: "remote" as const, instanceId: "owner" };
  const query = request({ anchor: { kind: "thread", ref: { backend: "codex", threadId: "t", ownerInstanceId: "owner" } } });
  expect(navigationRequestForOwner(query, target).anchor).toEqual({ kind: "thread", ref: { backend: "codex", threadId: "t" } });
  expect(navigationRequestForOwner({ ...query, anchor: { kind: "thread", ref: { backend: "codex", threadId: "t", ownerInstanceId: "other" } } }, target).anchor)
    .toEqual({ kind: "thread", ref: { backend: "codex", threadId: "t", ownerInstanceId: "other" } });
});

it("rejects cursor and unchanged-baseline combinations with an anchor", async () => {
  const store = new NavigationQueryStore();
  for (const conflict of [{ cursor: "old" }, { completeBaselineRevision: "old" }]) {
    await expect(store.readPage({ scopeKey: "window", loadIndex: async () => snapshot([]),
      request: request({ ...conflict, anchor: { kind: "directory", key: "directory:/selected" } }),
    })).rejects.toMatchObject({ code: "navigation_invalid_request" });
  }
});

it("does not certify incomplete provider coverage as an authoritative empty population", async () => {
  const store = new NavigationQueryStore();
  const checking = await store.readPage({ scopeKey: "window", request: request(),
    loadIndex: async () => ({ ...snapshot([]), coverage: { state: "checking" as const } }),
  });
  expect(checking.coverage.state).toBe("checking");
  const ready = await store.readPage({ scopeKey: "window", request: request({ completeBaselineRevision: checking.countsRevision }),
    loadIndex: async () => ({ ...snapshot([]), coverage: { state: "complete" as const } }),
  });
  expect(ready.coverage.state).toBe("complete");
  expect(ready.unchanged).not.toBe(true);
  expect(ready.countsRevision).not.toBe(checking.countsRevision);
});

it("does not recreate Attention ranks or generations when an owner read finishes after teardown", async () => {
  const store = new NavigationQueryStore();
  let resolve!: (value: ReturnType<typeof snapshot>) => void;
  const pending = store.readPage({ scopeKey: "window", request: request({ attentionView: { id: "closed-lifetime", promoteOnTurnEnd: true } }),
    loadIndex: () => new Promise((done) => { resolve = done; }),
  });
  store.releaseAttentionView("window", "closed-lifetime");
  resolve(snapshot([thread("1")]));
  await expect(pending).rejects.toThrow("closed during");
  await expect(store.readPage({ scopeKey: "window", request: request({ attentionView: { id: "closed-lifetime", promoteOnTurnEnd: true } }),
    loadIndex: async () => snapshot([]),
  })).rejects.toThrow("has closed");
  // Released generations cannot fill the eight-generation budget as views open and close.
  for (let index = 0; index < 12; index += 1) {
    await store.readPage({ scopeKey: "window", request: request({ attentionView: { id: `next-${index}`, promoteOnTurnEnd: true } }),
      loadIndex: async () => snapshot([thread("1")]),
    });
    store.releaseAttentionView("window", `next-${index}`);
  }
});

it("bounds closed Attention lifetime metadata and expires it after the late-read window", async () => {
  let now = 0;
  const store = new NavigationQueryStore({ now: () => now });
  const read = (id: string) => store.readPage({ scopeKey: "viewer", request: request({ attentionView: { id, promoteOnTurnEnd: true } }),
    loadIndex: async () => snapshot([]),
  });
  for (let index = 0; index < 256; index += 1) {
    await read(String(index));
    store.releaseAttentionView("viewer", String(index));
  }
  await expect(read("next")).rejects.toMatchObject({ code: "navigation_busy" });
  now = 60_001;
  await expect(read("next")).resolves.toMatchObject({ protocol: 2 });
});


it("does not spend cursor slots on complete exact reads or one-page lists", async () => {
  const store = new NavigationQueryStore();
  const owner = snapshot(Array.from({ length: 20 }, (_, index) => thread(String(index))));
  const first = await store.readPage({ scopeKey: "window", request: request({ pageSize: 10 }), loadIndex: async () => owner });
  for (let index = 0; index < 20; index += 1) {
    const exact = await store.readPage({ scopeKey: "window", request: request({ query: { kind: "exact", identities: [{ backend: "codex", threadId: String(index) }] } }), loadIndex: async () => owner });
    expect(exact.complete).toBe(true);
    expect(exact.nextCursor).toBeUndefined();
    const page = await store.readPage({ scopeKey: `window-${index}`, request: request(), loadIndex: async () => snapshot([thread(String(index))]) });
    expect(page.complete).toBe(true);
  }
  const rest = await store.readPage({ scopeKey: "window", request: request({ pageSize: 10, cursor: first.nextCursor }), loadIndex: async () => { throw new Error("Cursor must use retained authority"); } });
  expect(rest.generation).toBe(first.generation);
  expect(rest.entries).toHaveLength(10);
  expect(rest.complete).toBe(true);
});

it("idle_reconciliation_does_not_transfer_unchanged_rows: renews a retained range below 1 KiB after expiry", async () => {
  let now = 1;
  const store = new NavigationQueryStore({ now: () => now });
  const threads = Array.from({ length: 30 }, (_, index) => thread(`t${index}`));
  const read = (patch: Partial<NavigationQueryRequest> = {}) => store.readPage({
    scopeKey: "viewer", request: request({ pageSize: 10, ...patch }), loadIndex: async () => snapshot(threads),
  });
  const first = await read();
  now += 61_000;
  const retainedRange = { revision: first.countsRevision, ownerEpoch: first.ownerEpoch, start: 0, count: 10 };
  const ack = await read({ retainedRange });
  expect(ack.rangeUnchanged).toEqual({ start: 0, count: 10 });
  expect(ack.unchanged).toBeUndefined();
  expect(ack.complete).toBe(false);
  expect(ack.entries).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify(ack))).toBeLessThan(1024);
  const next = await read({ cursor: ack.nextCursor });
  expect(next.entries).toHaveLength(10);
  expect(next.entries.some((entry) => first.entries.some((old) => old.row.ref.threadId === entry.row.ref.threadId))).toBe(false);
  threads[0]!.title = "Changed owner metadata";
  expect((await read({ retainedRange })).rangeUnchanged).toBeUndefined();
  expect((await read({ retainedRange: { ...retainedRange, ownerEpoch: "previous-process" } })).rangeUnchanged).toBeUndefined();
  await expect(read({ retainedRange: { ...retainedRange, count: -1 } })).rejects.toThrow("Invalid retained navigation range");
});

it("streams the same UTF-8 revision and backing count as canonical materialization JSON", () => {
  const value = { queryKey: "query", coverage: { state: "complete" as const },
    counts: { total: 1, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 1, launchpadPresent: false,
    entries: [], directories: [{ key: "directory:日本語", kind: "directory" as const,
      label: "A \"quoted\" project 🚀", counts: { total: 1, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 1, launchpadPresent: false }],
    collectionSize: undefined };
  const canonical = JSON.stringify(value);
  expect(fingerprintNavigationMaterialization(value)).toEqual({
    revision: createHash("sha256").update(canonical).digest("base64url"),
    retainedBytes: Buffer.byteLength(canonical, "utf8"),
  });
});

it("uses one directory baseline for omitted and explicit owner inventory", async () => {
  const index = createNavigationQuerySnapshot({ ...snapshot([thread("1")]), coverage: { state: "complete" } });
  const store = new NavigationQueryStore();
  const read = (patch: Partial<NavigationQueryRequest>) => store.readPage({ request: request({ query: { kind: "directory-index" }, ...patch }),
    scopeKey: "owner", loadIndex: async () => index });
  const explicit = await read({ inventory: "owner" });
  expect(explicit.directoryGitProof).toBeDefined();
  const implicit = await read({});
  expect([implicit.queryKey, implicit.countsRevision, implicit.directoryGitProof])
    .toEqual([explicit.queryKey, explicit.countsRevision, explicit.directoryGitProof]);
  expect((await read({ completeBaselineRevision: explicit.countsRevision })).unchanged).toBe(true);
});

it("keeps both owner cursors when only Git proofs exceed the shared generation budget", async () => {
  const query = request({ inventory: "owner", pageSize: 1 });
  const threads = Array.from({ length: 80 }, (_, i) => thread(String(i + 1), ""));
  const raw = { threads, directories: [], coverage: { state: "complete" as const } };
  const size = () => Buffer.byteLength(JSON.stringify(projectNavigationQuery({ request: query, index: raw })));
  const room = 16 * 1024 * 1024 - size();
  for (const [i, row] of threads.entries()) row.title = "x".repeat(Math.floor(room / threads.length) + Number(i < room % threads.length));
  expect(size()).toBe(16 * 1024 * 1024);
  const index = createNavigationQuerySnapshot(raw);
  const store = new NavigationQueryStore();
  const read = (scopeKey: string, cursor?: string) => store.readPage({ incremental: true, request: { ...query, cursor }, scopeKey, loadIndex: async () => index });
  const first = await read("first");
  const second = await read("second");
  for (const [scope, page] of [["first", first], ["second", second]] as const) {
    expect(page.nextCursor).toBeTruthy();
    const next = await read(scope, page.nextCursor);
    expect(next.entries[0]?.row.id).toBe("79");
    expect(next.countsRevision).toBe(page.countsRevision);
    expect(next.directoryGitProof).toBeUndefined();
  }
});

it("keeps both Git dependencies when two directory keys supply the same linked path", async () => {
  const row = thread("1");
  row.linkedDirectories = [{ id: "1", kind: "local", label: "Project", path: "/checkout" }];
  const data = snapshot([row]);
  data.directories = ["a", "b"].map((key) => ({ key, label: key, kind: "directory", path: "/checkout",
    needsAttentionCount: 0, threadKeys: key === "a" ? ["codex:1"] : [] }));
  const index = createNavigationQuerySnapshot({ ...data, coverage: { state: "complete" } });
  const page = await new NavigationQueryStore().readPage({ scopeKey: "owner", loadIndex: async () => index,
    request: request({ inventory: "owner", query: { kind: "directory", directoryKey: "a" } }) });
  expect(page.entries).toHaveLength(1);
  expect(page.directoryGitProof?.directories.map(([key]) => key)).toEqual(["a", "b"]);
});

it("keeps directory Git dependencies immutable across an owner cursor", async () => {
  const key = "directory:/fixture";
  const data = snapshot([thread("1"), thread("2")]);
  data.directories = [{ key, label: "Fixture", kind: "directory", needsAttentionCount: 0, threadKeys: ["codex:1", "codex:2"] }];
  const index = createNavigationQuerySnapshot({ ...data, coverage: { state: "complete" } });
  const store = new NavigationQueryStore();
  const read = (patch: Partial<NavigationQueryRequest> = {}) => store.readPage({ scopeKey: "owner", loadIndex: async () => index,
    request: request({ inventory: "owner", query: { kind: "directory", directoryKey: key }, pageSize: 1, ...patch }) });
  const first = await read();
  const proof = first.directoryGitProof!;
  expect(first.nextCursor).toBeTruthy();
  expect(proof.directories).toHaveLength(1);
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Object.isFrozen(proof.directories)).toBe(true);
  expect(Object.isFrozen(proof.directories[0])).toBe(true);
  expect((await read({ cursor: first.nextCursor })).directoryGitProof).toEqual(proof);
  const range = await read({ retainedRange: { revision: first.countsRevision, ownerEpoch: first.ownerEpoch, start: 0, count: 1 } });
  expect(range.rangeUnchanged).toEqual({ start: 0, count: 1 });
  expect(range.directoryGitProof).toBeUndefined();
  const complete = await read({ pageSize: 2 });
  const ack = await read({ pageSize: 2, completeBaselineRevision: complete.countsRevision });
  expect(ack.unchanged).toBe(true);
  expect(ack.directoryGitProof).toBeUndefined();
});

it.each([
  { overflow: 0, deferredPr: false }, { overflow: 1, deferredPr: false }, { overflow: 0, deferredPr: true },
])("admits viewer owner proofs only when their canonical bytes fit (overflow $overflow, deferred PR $deferredPr)", async ({ overflow, deferredPr }) => {
  const query = request({ inventory: "viewer", pageSize: 1 });
  const threads = Array.from({ length: 160 }, (_, i) => thread(String(i + 1), ""));
  // Recents are newest first. The second page will observe a detached PR
  // and needs a few more bytes to remember that observation for its cursor.
  if (deferredPr) threads.at(-2)!.prs = [{ provider: "github.com", org: "fixture", repo: "project", number: 1,
    state: "passing", url: "https://github.com/fixture/project/pull/1" }];
  const raw = { threads, directories: [], coverage: { state: "complete" as const } };
  const project = (index: typeof raw) => projectNavigationQuery({ request: query, index, deferPullRequests: deferredPr });
  const limit = 32 * 1024 * 1024;
  const room = limit - Buffer.byteLength(JSON.stringify({ ...project(raw), viewerRowOwners: [] })) + overflow;
  for (const [i, row] of threads.entries()) {
    row.title = "x".repeat(Math.floor(room / threads.length) + Number(i < room % threads.length));
  }
  const index = createNavigationQuerySnapshot(raw);
  const expected = project(raw);
  const canonical = JSON.stringify(overflow ? expected : { ...expected, viewerRowOwners: [] });
  expect(Buffer.byteLength(canonical)).toBeLessThanOrEqual(limit);
  const store = new NavigationQueryStore();
  const read = (cursor?: string) => store.readPage({ incremental: deferredPr, request: { ...query, cursor }, scopeKey: "viewer", loadIndex: async () => index,
    ...(deferredPr ? { pullRequests: { read: async () => [[]], verify: async () => [] } } : {}) });
  const first = await read();
  expect(first.entries).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  expect(first.viewerRowOwners).toEqual(overflow ? undefined : []);
  expect(first.directoryGitProof).toBeUndefined();
  if (deferredPr) {
    const second = await read(first.nextCursor);
    expect(second.entries[0]?.row.id).toBe(threads.at(-2)!.id);
    expect(second.nextCursor).toBeTruthy();
    const third = await read(second.nextCursor);
    expect(third.countsRevision).toBe(first.countsRevision);
    expect(third.viewerRowOwners).toBeUndefined();
  } else {
    expect(first.countsRevision).toBe(createHash("sha256").update(canonical).digest("base64url"));
  }
});

it("never serializes a whole retained collection while fingerprinting its generation", () => {
  const value = { queryKey: "large-query", coverage: { state: "complete" as const },
    counts: { total: 205, active: 0, unread: 0, review: 0 }, entries: [],
    directories: Array.from({ length: 205 }, (_, index) => ({ key: `directory:${index}`,
      kind: "directory" as const, label: "Label ".repeat(100),
      counts: { total: 1, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 1, launchpadPresent: false })) };
  const stringify = vi.spyOn(JSON, "stringify");
  let serializedCollection: boolean;
  try {
    fingerprintNavigationMaterialization(value);
    serializedCollection = stringify.mock.calls.some(([input]) => {
      if (Array.isArray(input)) return input.length > 100;
      return input && typeof input === "object"
        && Object.values(input).some((field) => Array.isArray(field) && field.length > 100);
    });
  } finally { stringify.mockRestore(); }
  expect(serializedCollection).toBe(false);
});


it("admits fresh queries and refresh generations under cursor pressure", async () => {
  const store = new NavigationQueryStore();
  const owner = snapshot(Array.from({ length: 20 }, (_, i) => thread(String(i))));
  const loadIndex = async () => owner;
  let first: Awaited<ReturnType<typeof store.readPage>> | undefined;
  for (let i = 0; i < 40; i += 1) {
    owner.threads[0]!.title = `Revision ${i}`;
    const result = await store.readPage({ scopeKey: `window-${i % 12}`, request: request({ pageSize: 10 }), loadIndex });
    expect(result.entries).toHaveLength(10);
    first ??= result;
  }
  await expect(store.readPage({ scopeKey: "window-0", request: request({ pageSize: 10, cursor: first!.nextCursor }), loadIndex }))
    .rejects.toMatchObject({ code: "navigation_cursor_expired" });
  await expect(store.readPage({ scopeKey: "window-0", request: request({ pageSize: 10 }), loadIndex })).resolves.toMatchObject({ protocol: 2 });
});

it.each([
  ["pinned", (threads: NavigationThreadSummary[]) => { threads[1] = { ...threads[1]!, pinnedRank: "1024" }; }],
  ["child", (threads: NavigationThreadSummary[]) => { threads[1] = { ...threads[1]!, parentThreadId: "0", parentThreadBackend: "codex" }; }],
  ["not-indexed", (threads: NavigationThreadSummary[]) => { threads.splice(1, 1); }],
  ["other-owner", (threads: NavigationThreadSummary[]) => { threads[1] = { ...threads[1]!, federation: { instanceLabel: "Peer",
    ref: { backend: "codex", threadId: "1", target: { scope: "remote", instanceId: "peer" } } } }; }],
  ["other-directory", (_threads: NavigationThreadSummary[], keys: string[]) => { keys.splice(1, 1); }],
  // An archived row still indexed and listed stays a member; what moved it is named instead.
  ["pinned", (threads: NavigationThreadSummary[]) => { threads[1] = { ...threads[1]!, archivedAt: 5, pinnedRank: "1024" }; }],
] as const)("names why a directory anchor left its query: %s", async (reason, change) => {
  const threads = Array.from({ length: 3 }, (_, index) => thread(String(index)));
  const keys = threads.map((row) => `codex:${row.id}`);
  change(threads, keys);
  const loadIndex = async () => ({ ...snapshot(threads),
    directories: [{ key: "repo", kind: "directory" as const, label: "Repo", threadKeys: keys, needsAttentionCount: 0 }] });
  const anchored = request({ pageSize: 10, query: { kind: "directory", directoryKey: "repo", roots: "unpinned" },
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "1" } } });
  const refused = new NavigationQueryStore().readPage({ scopeKey: "window", loadIndex, request: anchored });
  await expect(refused).rejects.toMatchObject({ code: "navigation_anchor_missing" });
  // Electron keeps only the message, so the reason has to live there.
  await expect(refused).rejects.toThrow(`(reason: ${reason})`);
  await expect(refused).rejects.not.toThrow(/Thread 1|codex:1/);
});

it("names an archived anchor that a Star Map query filters out", async () => {
  const threads = Array.from({ length: 3 }, (_, index) => thread(String(index)));
  threads[1] = { ...threads[1]!, archivedAt: 5 };
  const anchored = request({ pageSize: 10, query: { kind: "star-map", filters: {} },
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "1" } } });
  await expect(new NavigationQueryStore().readPage({ scopeKey: "window", loadIndex: async () => snapshot(threads), request: anchored }))
    .rejects.toThrow("(reason: archived)");
});

it("names a local anchor spelled with this owner's instance ID as a ref mismatch", async () => {
  const threads = Array.from({ length: 3 }, (_, index) => thread(String(index)));
  const anchored = request({ pageSize: 10, anchor: { kind: "thread", ref: { backend: "codex", threadId: "1", ownerInstanceId: "self" } } });
  await expect(new NavigationQueryStore().readPage({ scopeKey: "window",
    loadIndex: async () => ({ ...snapshot(threads), localInstanceId: "self" }), request: anchored }))
    .rejects.toThrow("(reason: ref-mismatch)");
});
