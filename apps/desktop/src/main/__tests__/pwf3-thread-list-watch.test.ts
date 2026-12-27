import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { NavigationSnapshot } from "@pwragent/shared/contracts/navigation";
import type { OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { THREAD_LIST_WINDOW_MS } from "../federation/pwf3-thread-list-feed";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { SUMMARY_CONSUMER, target, viewer, viewerRuntime } from "./helpers/pwf3-viewer-runtime";

type CacheOptions = ConstructorParameters<typeof RemoteThreadSummaryCache>[0];
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const snapshot = (...threads: ReturnType<typeof row>[]): NavigationSnapshot => ({
  backend: "all", fetchedAt: 1, unchanged: false, threads, inboxThreadKeys: [], directories: [],
  launchpadDefaults: { backend: "codex", executionMode: "default" },
});
const row = (id: string, title: string) => ({
  id, source: "codex" as const, title, titleSource: "explicit" as const, linkedDirectories: [], inbox: { inInbox: false as const },
});

/** The cache behind mounted remote rows, over whatever the viewer believes about its subscription. */
function summaries({ runtime, internals }: ReturnType<typeof viewerRuntime>, options: Pick<CacheOptions, "fetchPinnedSnapshot" | "now">) {
  const cache = internals.remoteThreadSummaryCache = new RemoteThreadSummaryCache({
    peers: () => runtime.connectedPeerTargets(),
    peerStatus: () => ({ status: "connected" }),
    fetchSnapshot: async () => snapshot(),
    fetchArchivedThreads: async () => [],
    hasNavigationSubscription: id => internals.hasNavigationSubscription(id),
    onPeerInterestChanged: interests => void runtime.setEventSubscriptions(SUMMARY_CONSUMER,
      interests.map(({ instanceId, threadSelection }) => ({ sourceInstanceId: instanceId, eventClasses: ["navigation"], threadSelection }))),
    ...options,
  });
  onTestFinished(() => cache.dispose());
  const pins = (ids: string[], peer = "owner") => ids.map((threadId, addedAt) => ({
    ref: { target: target(peer), backend: "codex" as const, threadId }, addedAt, instanceLabel: peer, mountToken: threadId,
  }));
  return {
    cache,
    show: async (ids: string[], peers = ["owner"]) =>
      (await cache.resolvePinnedThreads(peers.flatMap(peer => pins(ids, peer)))).threads.map(({ title }) => title),
  };
}

const changes = ["turn/started", "turn/completed", "thread/name/updated", "thread/status/changed", "thread/archived"];

describe("thread-list changes on a native link", () => {
  it.each([false, true])("reach a navigation subscriber (gateway %s)", async routed => {
    const { follow, emit, notices, claims } = await viewer({ routed });
    follow();
    await vi.waitFor(() => expect(claims()).toBe(true));
    // Whatever changed before the watch opened has to be read once.
    expect(notices()).toEqual([{ sourceMethod: "navigation/providerThreads/refreshed" }]);
    for (const method of changes) emit(method);
    await vi.waitFor(() => expect(notices().slice(1)).toEqual(changes.map(sourceMethod => ({ sourceMethod, threadId: "T" }))));
  });

  it("refresh a mounted row at once, and never leave it wrong", async () => {
    const view = await viewer();
    let title = "Before";
    const { show } = summaries(view, {
      now: () => 0,
      fetchPinnedSnapshot: async () => snapshot(row("T", title)),
    });
    await show(["T"]);
    await vi.waitFor(async () => { expect(view.claims()).toBe(true); expect(await show(["T"])).toEqual(["Before"]); });
    title = "After";
    view.emit("thread/name/updated");
    // The clock stands still, so the expiry of an unsubscribed row cannot help.
    await vi.waitFor(async () => expect(await show(["T"])).toEqual(["After"]), { timeout: 3_000 });
  });

  it("reach the phone's dashboard, which follows navigation and to-dos together", async () => {
    const { runtime, emit, events } = await viewer();
    runtime.setEventSubscriptions("connect-dashboard:1",
      [{ sourceInstanceId: "owner", eventClasses: ["navigation", "todo_feed"], threadSelection: { kind: "all" } }]);
    // The filter connect-service applies before it reads that computer again.
    const refreshes = () => events.filter(({ notification: { method, params } }) => navigationQueryEventRequiresRefresh(method, params)).length;
    await vi.waitFor(() => expect(refreshes()).toBeGreaterThan(0));
    const before = refreshes();
    emit("thread/name/updated");
    await vi.waitFor(() => expect(refreshes()).toBe(before + 1));
  });

  it("drop notices about threads that this viewer does not follow", async () => {
    const { follow, emit, notices, claims } = await viewer();
    follow(["mine"]);
    await vi.waitFor(() => expect(claims()).toBe(true));
    emit("thread/name/updated", { threadId: "other" });
    emit("thread/name/updated", { threadId: "mine" });
    await vi.waitFor(() => expect(notices().slice(1)).toEqual([{ sourceMethod: "thread/name/updated", threadId: "mine" }]));
  });
});

describe("a claimed subscription", () => {
  it("is never made for an owner without the watch, whose rows expire instead", async () => {
    const view = await viewer({ threadsVersion: 16 });
    let title = "Before";
    let now = 0;
    const { show } = summaries(view, {
      now: () => now,
      fetchPinnedSnapshot: async () => snapshot(row("T", title)),
    });
    await show(["T"]);
    await vi.waitFor(async () => expect(await show(["T"])).toEqual(["Before"]));
    await settle();
    expect(view.claims()).toBe(false);
    title = "After";
    view.emit("thread/name/updated");
    now = 15_000;
    await show(["T"]);
    await vi.waitFor(async () => expect(await show(["T"])).toEqual(["After"]));
  });

  it.each(["event_subscriptions", "thread_navigation"] as const)("is never made when the owner refuses %s", async missing => {
    const { owner, follow, emit, notices, claims } = await viewer();
    owner.caps.splice(0, owner.caps.length, ...owner.caps.filter(cap => cap !== missing));
    follow();
    await settle();
    emit("thread/name/updated");
    await settle();
    expect(claims()).toBe(false);
    expect(notices()).toEqual([]);
  });

  it("ends with the grant, before a change that already waits for its window", async () => {
    const { owner, follow, emit, notices, claims } = await viewer();
    follow();
    await vi.waitFor(() => expect(claims()).toBe(true));
    emit("turn/started");
    await vi.waitFor(() => expect(notices()).toHaveLength(2));
    emit("thread/name/updated", { threadId: "secret" });
    owner.caps.splice(owner.caps.indexOf("event_subscriptions"), 1);
    await settle(THREAD_LIST_WINDOW_MS + 100);
    expect(JSON.stringify(notices())).not.toContain("secret");
    expect(claims()).toBe(false);
  });

  it("ends with the link", async () => {
    const { follow, claims, first } = await viewer();
    follow();
    await vi.waitFor(() => expect(claims()).toBe(true));
    first.disconnect();
    await vi.waitFor(() => expect(claims()).toBe(false));
  });
});

describe("thread-list work", () => {
  it.each([16, 32, 64])("opens one watch per owner and keeps one read in flight per owner (%i owners and threads)", async n => {
    const ids = Array.from({ length: n }, (_, i) => "owner-" + i);
    const watches = new Map<string, (event: OwnerEvent) => void>();
    const opened = vi.fn();
    const stream = () => ({ suspend() {}, resume: async () => {} });
    const clients = new Map(ids.map(id => [id, {
      threadsVersion: 17, sessionSignal: new AbortController().signal,
      subscribeThread: () => { throw new Error("A thread list needs no thread subscription"); },
      subscribeChanges: stream,
      watchOwner(interest: OwnerEvent["interest"], receive: (event: OwnerEvent) => void, _failed: unknown, acknowledged?: () => void) {
        if (interest !== "thread_list") return stream();
        opened();
        watches.set(id, receive);
        return { suspend() {}, resume: async () => { receive({ interest }); acknowledged?.(); } };
      },
    }]));
    const view = viewerRuntime(peer => clients.get(peer), ids);
    const reading = new Map<string, number>();
    let peak = 0;
    let reads = 0;
    const { show } = summaries(view, {
      fetchPinnedSnapshot: async ({ instanceId }) => {
        reads++;
        reading.set(instanceId, (reading.get(instanceId) ?? 0) + 1);
        peak = Math.max(peak, reading.get(instanceId)!);
        await settle(20);
        reading.set(instanceId, reading.get(instanceId)! - 1);
        return snapshot(...ids.map(id => row(id, id)));
      },
    });
    await show(ids, ids);
    await vi.waitFor(() => expect(ids.every(id => view.claims(id))).toBe(true));
    await settle(60);
    const settled = reads;
    // Every owner reports a change to every thread, twice, during the reads.
    for (let burst = 0; burst < 2; burst++) {
      for (const receive of watches.values()) {
        receive({ interest: "thread_list", changes: ids.map(threadId => ({ backend: "codex", sourceMethod: "turn/started", threadId })) });
      }
      await settle(5);
    }
    await settle(60);
    expect(opened).toHaveBeenCalledTimes(n);
    expect(peak).toBe(1);
    // The rest of the burst waits for the cache's own one-second window.
    expect(reads - settled).toBeLessThanOrEqual(n);
  });
});
