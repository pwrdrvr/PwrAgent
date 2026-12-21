import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type NavigationLaunchpadConfigResponse,
  type NavigationQueueProjection,
  type NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { NAVIGATION_REMOTE_OWNER_MAX_BYTES } from "@pwragent/shared/navigation-remote-owner";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";

const request: NavigationQueryRequest = {
  protocol: 2,
  consumer: "main-sidebar",
  query: { kind: "lens", lens: "inbox" },
};
const page: NavigationQueryPage = {
  protocol: 2,
  queryKey: "query",
  generation: "generation",
  ownerEpoch: "owner",
  countsRevision: "revision",
  coverage: { state: "complete" },
  counts: { total: 0, active: 0, unread: 0, review: 0 },
  entries: [],
  complete: true,
};

function threadLinkRequest(threadId: string): NavigationQueryRequest {
  return { ...request, consumer: "exact-link", query: { kind: "exact", identities: [{ backend: "codex", threadId }] } };
}

it.each(["demand", "refresh"] as const)("keeps settled disclosure separate when %s starts first", async (firstReason) => {
  const pool = new NavigationQueryPool();
  const query = { kind: "directory", directoryKey: "directory:repo", settled: "only" } as const;
  const firstPage = Promise.withResolvers<NavigationQueryPage>();
  const first = pool.read({ consumerId: "first", request: { ...request, query, readReason: firstReason },
    load: () => firstPage.promise });
  const secondLoad = vi.fn(async () => page);
  const second = pool.read({ consumerId: "second", request: { ...request, query,
    readReason: firstReason === "demand" ? "refresh" : "demand" }, load: secondLoad });
  firstPage.resolve(page);
  await Promise.all([first, second]);
  expect(secondLoad).toHaveBeenCalledOnce();
});

async function checkThreadLinkContention(linkCount: number, ownerOffset: number, openQueuedLink = false) {
  const pool = new NavigationQueryPool();
  const releases: Array<() => void> = [];
  const passiveLoads = new Set<number>();
  let holdLinks = true;
  const links = Array.from({ length: linkCount }, (_, i) => pool.read({
    consumerId: `link-${i}`,
    request: threadLinkRequest(`thread-${ownerOffset + i}`),
    load: () => {
      passiveLoads.add(i);
      return holdLinks
        ? new Promise<NavigationQueryPage>((resolve) => { releases.push(() => resolve(page)); }) : Promise.resolve(page);
    },
  }));
  try {
    expect(releases.length).toBeLessThanOrEqual(4);
    const foreground = vi.fn(async () => page);
    const sidebar = pool.read({ consumerId: "sidebar", request, load: foreground });
    const ref = { backend: "codex" as const, threadId: "selected" };
    const detail: NavigationSelectedDetailResponse = { protocol: 2, ref, readiness: "ready", identity: "present", revision: "stack" };
    const readDetail = vi.fn(async () => detail);
    const stack = pool.readExact({ kind: "detail", consumerId: "stack", ref,
      identity: ref.threadId, operation: "stack", detailResource: "stackLayers", load: readDetail });
    expect(foreground).toHaveBeenCalledOnce();
    expect(readDetail).toHaveBeenCalledOnce();
    await Promise.all([sidebar, stack]);
    if (openQueuedLink) {
      const loadCard = vi.fn(async () => page);
      const card = pool.read({ consumerId: "opened-link",
        request: { ...threadLinkRequest(`thread-${ownerOffset + 4}`), readReason: "demand" }, load: loadCard });
      expect(loadCard).toHaveBeenCalledOnce();
      await expect(card).resolves.toEqual(page);
      expect(passiveLoads.has(4)).toBe(false);
    }
  } finally {
    holdLinks = false;
    releases.forEach((release) => release());
    await Promise.allSettled(links);
    links.forEach((_, i) => pool.release(`link-${i}`));
    pool.release("sidebar");
    pool.release("stack");
    pool.release("opened-link");
  }
  if (openQueuedLink) expect(passiveLoads.has(4)).toBe(true);
}

it("admits a sidebar page during a burst of passive thread-link reads", async () => {
  await checkThreadLinkContention(8, 0);
});

it("opens a card for a queued chip while four unrelated passive reads are active", async () => {
  await checkThreadLinkContention(8, 0, true);
});

it("sends demand to the owner when the card's passive RPC is already in flight", async () => {
  const pool = new NavigationQueryPool();
  const request = { ...threadLinkRequest("remote-thread"),
    federationTarget: { scope: "remote", instanceId: "peer" } as const };
  let finishPassive!: (value: NavigationQueryPage) => void;
  const passive = pool.read({ consumerId: "passive", request,
    load: () => new Promise((resolve) => { finishPassive = resolve; }) });
  const loadDemand = vi.fn(async () => page);
  const demand = pool.read({ consumerId: "card", request: { ...request, readReason: "demand" }, load: loadDemand });
  try {
    expect(loadDemand).toHaveBeenCalledOnce();
    await expect(demand).resolves.toEqual(page);
  } finally {
    finishPassive(page);
    await Promise.allSettled([passive, demand]);
    pool.release("passive");
    pool.release("card");
  }
});

async function checkReciprocalThreadLinks(count: number, openedEvery: number): Promise<void> {
  vi.useFakeTimers();
  try {
    const pools = [new NavigationQueryPool({ onDiagnosticWarning: () => {} }),
      new NavigationQueryPool({ onDiagnosticWarning: () => {} })] as const;
    const deadlineAt = Date.now() + 50;
    const ownerReads = vi.fn(async () => page);
    const requests = pools.flatMap((viewer, source) => {
      const destination = source === 0 ? 1 : 0;
      const owner = pools[destination];
      return Array.from({ length: count }, (_, i) => {
        const consumerId = `out-${source}-${i}`;
        const peerConsumerId = `in-${source}-${i}`;
        const readReason = openedEvery > 0 && i % openedEvery === 0 ? "demand" as const : undefined;
        const target = { scope: "remote" as const, instanceId: `instance-${destination}` };
        const request = { ...threadLinkRequest(`thread-${i}`), deadlineAt, readReason, federationTarget: target };
        return viewer.read({ consumerId, request,
          load: async () => {
            // Both viewers can fill their outbound allowance before delivery.
            await Promise.resolve();
            return owner.read({ consumerId: peerConsumerId, scopeKey: `federation:instance-${source}`,
              request: navigationRequestForOwner(request, target), load: ownerReads }).finally(() => owner.release(peerConsumerId));
          },
        }).finally(() => viewer.release(consumerId));
      });
    });
    const results = Promise.allSettled(requests);
    await vi.advanceTimersByTimeAsync(50);
    expect((await results).map(({ status }) => status)).toEqual(Array(2 * count).fill("fulfilled"));
    expect(ownerReads).toHaveBeenCalledTimes(2 * count);
    expect(pools.map((pool) => pool.getBudgetUsage().activeReads)).toEqual([0, 0]);
  } finally {
    vi.useRealTimers();
  }
}

it("completes simultaneous outbound link bursts on both owners", async () => {
  await checkReciprocalThreadLinks(4, 0);
});

it("completes reciprocal passive and opened link reads with one owner load per request", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 4, max: 20 }), fc.integer({ min: 0, max: 4 }),
    checkReciprocalThreadLinks), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("keeps capacity available after passive callers time out while their owner reads finish", async () => {
  vi.useFakeTimers();
  const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
  const releases: Array<() => void> = [];
  try {
    const links = Array.from({ length: 4 }, (_, i) => pool.read({
      consumerId: `expired-${i}`,
      request: { ...threadLinkRequest(`expired-${i}`), deadlineAt: Date.now() + 20 },
      load: () => new Promise<NavigationQueryPage>((resolve) => { releases.push(() => resolve(page)); }),
    }));
    const expired = Promise.allSettled(links);
    await vi.advanceTimersByTimeAsync(21);
    expect((await expired).map(({ status }) => status)).toEqual(Array(4).fill("rejected"));
    expect(pool.getBudgetUsage().activeReads).toBe(4);
    const queuedLoad = vi.fn(async () => page);
    const queued = pool.read({ consumerId: "queued", request: threadLinkRequest("queued"), load: queuedLoad });
    const sidebar = pool.read({ consumerId: "sidebar", request, load: async () => page });
    await expect(sidebar).resolves.toEqual(page);
    expect(queuedLoad).not.toHaveBeenCalled();
    releases.splice(0).forEach((release) => release());
    await expect(queued).resolves.toEqual(page);
  } finally {
    releases.forEach((release) => release());
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  }
});

it("bounds passive navigation occupancy across link bursts", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 8, max: 40 }), fc.nat(), fc.boolean(), checkThreadLinkContention), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

describe("NavigationQueryPool", () => {
  it("bounds coalesced waiters even when all requests reuse one consumer token", async () => {
    const pool = new NavigationQueryPool();
    let finish!: (value: NavigationLaunchpadConfigResponse) => void;
    const load = vi.fn(() => new Promise<NavigationLaunchpadConfigResponse>((resolve) => { finish = resolve; }));
    const params = { kind: "launchpad" as const, consumerId: "same-window", identity: "directory", operation: "full", load };
    const pending = Array.from({ length: 256 }, () => pool.readExact(params));
    await expect(pool.readExact(params)).rejects.toMatchObject({ code: "navigation_busy" });
    expect(load).toHaveBeenCalledTimes(1);
    finish({ protocol: 2, revision: "complete" });
    expect(await Promise.all(pending)).toHaveLength(256);
    pool.release("same-window");
  });

  it("does not retain settled exact responses across conditional revisions", async () => {
    const pool = new NavigationQueryPool();
    const value: NavigationLaunchpadConfigResponse = { protocol: 2, revision: "config" };
    for (let revision = 0; revision < 20; revision++) {
      await pool.readExact({ kind: "launchpad", consumerId: "window", identity: "directory", operation: String(revision), load: async () => value });
      expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    }
    pool.release("window");
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("serves invalidated exact results to their own readers without rejecting demand or rereading unrelated owners", async () => {
    const pool = new NavigationQueryPool();
    const ref = { backend: "codex" as const, threadId: "same" };
    const pending: Array<Promise<unknown>> = [];
    const signals: AbortSignal[] = [];
    const finish: Array<() => void> = [];
    const loads: Array<ReturnType<typeof vi.fn>> = [];
    const detailLoads: Array<Parameters<typeof pool.readExact<"detail">>[0]["load"]> = [];
    for (const instanceId of ["a", "b"]) {
      let reads = 0;
      const load = vi.fn(({ signal }: { signal: AbortSignal }) => {
        reads += 1;
        signals.push(signal);
        const value = { protocol: 2 as const, ref, revision: reads === 1 ? "stale" : "canonical",
          readiness: "ready" as const, identity: "unresolved" as const };
        return reads === 1 ? new Promise<typeof value>((resolve) => finish.push(() => resolve(value))) : Promise.resolve(value);
      });
      loads.push(load);
      detailLoads.push(load);
      pending.push(pool.readExact({ kind: "detail", consumerId: instanceId, identity: "same", operation: "full", ref,
        owner: { scope: "remote", instanceId }, load }));
    }
    pending.push(pool.readExact({ kind: "launchpad", consumerId: "config", identity: "directory", operation: "full",
      owner: { scope: "remote", instanceId: "a" }, load: ({ signal }) => {
        signals.push(signal);
        return new Promise((resolve) => finish.push(() => resolve({ protocol: 2, revision: "config" })));
      } }));
    pool.invalidateExactOwner({ scope: "remote", instanceId: "a" }, ref);
    pool.invalidateExactOwner({ scope: "remote", instanceId: "a" }, ref);
    // A reader admitted after the change waits for a read that starts after it.
    pending.push(pool.readExact({ kind: "detail", consumerId: "a", identity: "same", operation: "full", ref,
      owner: { scope: "remote", instanceId: "a" }, load: detailLoads[0]! }));
    const settled = Promise.allSettled(pending);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
    for (const done of finish) done();
    expect((await settled).map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    await expect(pending[0]).resolves.toMatchObject({ revision: "stale" });
    await expect(pending[3]).resolves.toMatchObject({ revision: "canonical" });
    expect(loads.map((load) => load.mock.calls.length)).toEqual([2, 1]);
    for (const consumer of ["a", "b", "config"]) pool.release(consumer);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("gives a selected detail joined after a branch check its own read without rereading its queue", async () => {
    const pool = new NavigationQueryPool();
    const ref = { backend: "codex" as const, threadId: "branch-thread" };
    let finishStale!: () => void;
    let reads = 0;
    const loadDetail = vi.fn(async () => {
      const read = ++reads;
      if (read === 1) await new Promise<void>((resolve) => { finishStale = resolve; });
      return { protocol: 2 as const, ref, revision: read === 1 ? "stale" : "current",
        readiness: "ready" as const, identity: "unresolved" as const };
    });
    const loadQueue = vi.fn(async () => ({
      protocol: 2 as const, ref, revision: "queue", readiness: "ready" as const,
      complete: true, entries: [],
    }));
    const detailParams = { kind: "detail" as const, consumerId: "selected", identity: "branch-thread",
      operation: "full", ref, load: loadDetail };
    const stale = pool.readExact(detailParams);
    const queue = pool.readExact({ kind: "queue", consumerId: "queue", identity: "branch-thread",
      operation: "full", ref, load: loadQueue });
    pool.invalidateExactOwner(undefined, ref, "detail");
    const joined = pool.readExact(detailParams);
    expect(loadDetail).toHaveBeenCalledTimes(1);
    finishStale();
    await expect(stale).resolves.toMatchObject({ revision: "stale" });
    await expect(joined).resolves.toMatchObject({ revision: "current" });
    await expect(queue).resolves.toMatchObject({ revision: "queue" });
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(loadQueue).toHaveBeenCalledTimes(1);
    pool.release("selected");
    pool.release("queue");
  });

  it.each(["invalidation", "resume revision"])("serves a pre-event page to its own reader and fences later reads by %s", async (cause) => {
    const pool = new NavigationQueryPool();
    let finish!: (value: NavigationQueryPage) => void;
    let finishStarted!: (value: NavigationQueryPage) => void;
    const started = { ...page, counts: { ...page.counts, active: 1 }, countsRevision: "started" };
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise<NavigationQueryPage>((resolve) => { finish = resolve; }))
      .mockImplementationOnce(() => new Promise<NavigationQueryPage>((resolve) => { finishStarted = resolve; }));
    const first = pool.read({ consumerId: "sidebar", request, load });
    let finishRemote!: (value: NavigationQueryPage) => void;
    const remoteLoad = vi.fn(() => new Promise<NavigationQueryPage>((resolve) => { finishRemote = resolve; }));
    const remote = pool.read({ consumerId: "remote", request: {
      ...request, federationTarget: { scope: "remote", instanceId: "other-owner" },
    }, load: remoteLoad });
    if (cause === "invalidation") pool.invalidateQueryOwner();
    const summaryRevision = cause === "resume revision" ? 1 : undefined;
    const refreshed = pool.read({ consumerId: "map", request, load, summaryRevision });
    const joined = pool.read({ consumerId: "star-map", request, load, summaryRevision });
    finish(page);
    finishRemote(page);
    await expect(remote).resolves.toEqual(page);
    expect(remoteLoad).toHaveBeenCalledTimes(1);
    await expect(first).resolves.toEqual(page);
    // An overtaken page is served, never retained in the pool.
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    finishStarted(started);
    await expect(Promise.all([refreshed, joined])).resolves.toEqual([started, started]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[0]![0].signal).not.toBe(load.mock.calls[1]![0].signal);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    pool.release("sidebar");
    pool.release("map");
    pool.release("star-map");
    pool.release("remote");
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("shares an in-flight directory index across a row enrichment publication", async () => {
    const pool = new NavigationQueryPool();
    const directoryIndex = { ...request, query: { kind: "directory-index" } } as const;
    const pending = Promise.withResolvers<NavigationQueryPage>();
    const load = vi.fn(() => pending.promise);
    const first = pool.read({ consumerId: "initial", request: directoryIndex, load });
    pool.invalidateQueryOwner(undefined, "metadata", "navigation/sidebarEnrichment/updated", {
      backend: "codex", notification: { method: "navigation/sidebarEnrichment/updated", params: {} },
    });
    const second = pool.read({ consumerId: "after-enrichment", request: directoryIndex, load });
    pending.resolve(page);
    await expect(Promise.all([first, second])).resolves.toEqual([page, page]);
    // Stack and PR chips do not change directory descriptors or counts.
    expect(load).toHaveBeenCalledOnce();
    pool.release("initial");
    pool.release("after-enrichment");
  });

  it("never reloads a page for its own readers while invalidations land during every load", async () => {
    const pool = new NavigationQueryPool();
    const gates: Array<(value: NavigationQueryPage) => void> = [];
    const load = vi.fn(() => new Promise<NavigationQueryPage>((resolve) => { gates.push(resolve); }));
    const reads = [pool.read({ consumerId: "reader-0", request, load })];
    for (let attempt = 0; attempt < 3; attempt++) {
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(attempt + 1));
      pool.invalidateQueryOwner();
      // Two later readers share one follow-up, however many changes land.
      reads.push(pool.read({ consumerId: `reader-${attempt + 1}`, request, load }));
      pool.invalidateQueryOwner();
      reads.push(pool.read({ consumerId: `joined-${attempt + 1}`, request, load }));
      gates[attempt]!({ ...page, generation: `load-${attempt}` });
    }
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    gates[3]!({ ...page, generation: "load-3" });
    expect((await Promise.all(reads)).map((result) => result.generation))
      .toEqual(["load-0", "load-1", "load-1", "load-2", "load-2", "load-3", "load-3"]);
    expect(load).toHaveBeenCalledTimes(4);
    // Settled pages are owned by callers, never retained in the pool.
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    for (const consumer of ["reader-0", "reader-1", "joined-1", "reader-2", "joined-2", "reader-3", "joined-3"]) pool.release(consumer);
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("returns an overtaken read's own failure to its readers without retrying it", async () => {
    const pool = new NavigationQueryPool();
    let fail!: (error: Error) => void;
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise<NavigationQueryPage>((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue(page);
    const first = pool.read({ consumerId: "first", request, load });
    pool.invalidateQueryOwner();
    const later = pool.read({ consumerId: "later", request, load });
    fail(new Error("earlier owner failure"));
    await expect(first).rejects.toThrow("earlier owner failure");
    await expect(later).resolves.toEqual(page);
    expect(load).toHaveBeenCalledTimes(2);
    pool.release("first");
    pool.release("later");
  });

  it("cancels an overtaken read and its follow-up only after the query's last consumer leaves", async () => {
    const pool = new NavigationQueryPool();
    const signals: AbortSignal[] = [];
    const load = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<NavigationQueryPage>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const first = pool.read({ consumerId: "first", request, load });
    pool.invalidateQueryOwner();
    const later = pool.read({ consumerId: "later", request: { ...request, consumer: "star-map" }, load });
    const settled = Promise.allSettled([first, later]);
    pool.release("first");
    expect(signals[0]!.aborted).toBe(false);
    pool.release("later");
    expect(signals[0]!.aborted).toBe(true);
    expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    // The follow-up was cancelled while it waited, before it read anything.
    expect(load).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(pool.getBudgetUsage())
      .toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 }));
  });

  it("shares eight physical slots between collection and exact configuration reads", async () => {
    const pool = new NavigationQueryPool();
    const resolve: Array<(page: NavigationQueryPage) => void> = [];
    const pending = Array.from({ length: 8 }, (_, index) => pool.read({ consumerId: `page-${index}`,
      request: { ...request, query: { kind: "search", text: String(index) } },
      load: () => new Promise<NavigationQueryPage>((done) => { resolve.push(done); }),
    }));
    const config: NavigationLaunchpadConfigResponse = { protocol: 2, revision: "config" };
    const load = vi.fn(async () => config);
    const exact = pool.readExact({ kind: "launchpad", consumerId: "selected-config", identity: "local-directory", operation: "full", load });
    expect(load).not.toHaveBeenCalled();
    expect(pool.getBudgetUsage().activeReads).toBe(8);
    resolve[0]!(page);
    await pending[0];
    await expect(exact).resolves.toEqual(config);
    expect(load).toHaveBeenCalledTimes(1);
    for (const done of resolve.slice(1)) done(page);
    await Promise.all(pending);
    for (let index = 0; index < 8; index++) pool.release(`page-${index}`);
    pool.release("selected-config");
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("releases exact consumers independently and never rejoins an aborted physical read", async () => {
    const pool = new NavigationQueryPool();
    const config: NavigationLaunchpadConfigResponse = { protocol: 2, revision: "config" };
    let finish!: (value: NavigationLaunchpadConfigResponse) => void;
    let signal!: AbortSignal;
    const load = vi.fn(({ signal: current }: { signal: AbortSignal }) => {
      signal = current;
      return new Promise<NavigationLaunchpadConfigResponse>((resolve) => { finish = resolve; });
    });
    const params = { kind: "launchpad" as const, identity: "owner-directory", operation: "full", load };
    const a = pool.readExact({ ...params, consumerId: "window-a" });
    const b = pool.readExact({ ...params, consumerId: "window-b" });
    const old = Promise.allSettled([a, b]);
    pool.release("window-a");
    expect(signal.aborted).toBe(false);
    pool.release("window-b");
    expect(signal.aborted).toBe(true);
    const freshLoad = vi.fn(async () => ({ ...config, revision: "fresh" }));
    const fresh = pool.readExact({ ...params, consumerId: "window-c", load: freshLoad });
    expect(freshLoad).not.toHaveBeenCalled();
    expect((await old).every((result) => result.status === "rejected")).toBe(true);
    expect(pool.getBudgetUsage().activeReads).toBe(1);
    finish(config);
    await expect(fresh).resolves.toMatchObject({ revision: "fresh" });
    expect(freshLoad).toHaveBeenCalledTimes(1);
    pool.release("window-c");
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("returns at the transaction deadline while retaining an unresponsive provider's physical slot", async () => {
    vi.useFakeTimers();
    try {
      const pool = new NavigationQueryPool();
      let resolve!: (value: NavigationQueryPage) => void;
      const pending = pool.read({ consumerId: "window", request: { ...request, deadlineAt: Date.now() + 20 },
        load: () => new Promise((done) => { resolve = done; }) });
      const rejected = expect(pending).rejects.toMatchObject({ code: "navigation_busy" });
      await vi.advanceTimersByTimeAsync(21);
      await rejected;
      expect(pool.getBudgetUsage().activeReads).toBe(1);
      resolve(page);
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.getBudgetUsage().activeReads).toBe(0);
      expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("honors a coalesced consumer's shorter deadline without cancelling the shared owner read", async () => {
    vi.useFakeTimers();
    try {
      const pool = new NavigationQueryPool();
      let resolve!: (value: NavigationQueryPage) => void;
      const load = vi.fn(() => new Promise<NavigationQueryPage>((done) => { resolve = done; }));
      const first = pool.read({ consumerId: "first", request, load });
      const second = pool.read({ consumerId: "second", request: { ...request, deadlineAt: Date.now() + 5 }, load });
      const rejected = expect(second).rejects.toMatchObject({ code: "navigation_busy" });
      await vi.advanceTimersByTimeAsync(6);
      await rejected;
      expect(load).toHaveBeenCalledTimes(1);
      resolve(page);
      await expect(first).resolves.toEqual(page);
    } finally { vi.useRealTimers(); }
  });

  it("reconnect_deduplicates_consumer_cold_reads", async () => {
    const pool = new NavigationQueryPool();
    let resolve!: (value: NavigationQueryPage) => void;
    let calls = 0;
    const load = () => {
      calls += 1;
      return new Promise<NavigationQueryPage>((done) => { resolve = done; });
    };
    const a = pool.read({ consumerId: "window-a", request, load });
    const b = pool.read({ consumerId: "window-b", request: { ...request, consumer: "star-map" }, load });
    expect(calls).toBe(1);
    pool.release("window-a");
    resolve(page);
    expect(await a).toEqual(page);
    expect(await b).toEqual(page);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("shares physical admission but never shares results across authenticated requester scopes", async () => {
    const pool = new NavigationQueryPool();
    const completions: (() => void)[] = [];
    const load = vi.fn(() => new Promise<NavigationQueryPage>((resolve) => completions.push(() => resolve(page))));
    const first = pool.read({ consumerId: "peer-a-1", scopeKey: "federation:a", request, load });
    const duplicate = pool.read({ consumerId: "peer-a-2", scopeKey: "federation:a", request, load });
    const other = pool.read({ consumerId: "peer-b", scopeKey: "federation:b", request, load });
    const local = pool.read({ consumerId: "window", request, load });
    expect(load).toHaveBeenCalledTimes(3);
    expect(pool.getBudgetUsage().activeReads).toBe(3);
    for (const complete of completions) complete();
    await Promise.all([first, duplicate, other, local]);
    for (const consumer of ["peer-a-1", "peer-a-2", "peer-b", "window"]) pool.release(consumer);
    expect(pool.getBudgetUsage().activeReads).toBe(0);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
  });

  it("aborts the owner read only after the last consumer releases", async () => {
    const pool = new NavigationQueryPool();
    let ownerSignal!: AbortSignal;
    const load = ({ signal }: { signal: AbortSignal }) => {
      ownerSignal = signal;
      return new Promise<NavigationQueryPage>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const a = pool.read({ consumerId: "a", request, load });
    const b = pool.read({ consumerId: "b", request, load });
    const settled = Promise.allSettled([a, b]);
    pool.release("a");
    expect(ownerSignal.aborted).toBe(false);
    pool.release("b");
    expect(ownerSignal.aborted).toBe(true);
    expect((await settled).every((result) => result.status === "rejected")).toBe(true);
    expect(pool.getBudgetUsage().activeReads).toBe(0);
  });

  it("never exhausts the 64 MiB pool budget across long-running mounted cursor reads or blocks another mounted query", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const paddedTitle = "x".repeat(250_000);
    const largePage: NavigationQueryPage = {
      ...page,
      entries: [{
        orderKey: "0",
        placement: { kind: "root" },
        row: {
          id: "t-1",
          source: "codex",
          ref: { backend: "codex", threadId: "t-1" },
          rowRevision: "r-1",
          ordinaryChildCount: 0,
          nativeSubAgentGroupPresent: false,
          queueCount: 0,
          queueState: "ready",
          title: paddedTitle,
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      }],
    };
    expect(Buffer.byteLength(JSON.stringify(largePage), "utf8")).toBeGreaterThan(250_000);
    expect(Buffer.byteLength(JSON.stringify(largePage), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);

    // 270 sequential cursor reads (~67.5 MiB cumulative) on a single mounted
    // query without releasing or invalidating must never trip navigation_busy.
    for (let cursor = 0; cursor < 270; cursor += 1) {
      const result = await pool.read({
        consumerId: "mounted-sidebar",
        request: { ...request, cursor: `cursor-${cursor}` },
        load: async () => largePage,
      });
      expect(result).toBe(largePage);
    }
    // A second mounted consumer on a different query must also succeed cleanly.
    await expect(pool.read({
      consumerId: "mounted-secondary",
      request: { ...request, query: { kind: "search", text: "second" } },
      load: async () => largePage,
    })).resolves.toBe(largePage);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    pool.release("mounted-sidebar");
    pool.release("mounted-secondary");
  });

  it("never leaks retained bytes across mounted query cursor, anchor, baseline, and retained-range operations", async () => {
    type PoolOp =
      | { kind: "cursor"; consumer: number; cursor: string }
      | { kind: "anchor"; consumer: number; threadId: string }
      | { kind: "baseline"; consumer: number; revision: string }
      | { kind: "retainedRange"; consumer: number; revision: string; count: number }
      | { kind: "exact"; consumer: number; operation: string }
      | { kind: "invalidate" }
      | { kind: "release"; consumer: number };

    const opArb: fc.Arbitrary<PoolOp> = fc.oneof(
      fc.record({ kind: fc.constant("cursor" as const), consumer: fc.integer({ min: 0, max: 3 }), cursor: fc.string({ minLength: 1, maxLength: 12 }) }),
      fc.record({ kind: fc.constant("anchor" as const), consumer: fc.integer({ min: 0, max: 3 }), threadId: fc.string({ minLength: 1, maxLength: 12 }) }),
      fc.record({ kind: fc.constant("baseline" as const), consumer: fc.integer({ min: 0, max: 3 }), revision: fc.string({ minLength: 1, maxLength: 12 }) }),
      fc.record({
        kind: fc.constant("retainedRange" as const),
        consumer: fc.integer({ min: 0, max: 3 }),
        revision: fc.string({ minLength: 1, maxLength: 8 }),
        count: fc.integer({ min: 1, max: 100 }),
      }),
      fc.record({ kind: fc.constant("exact" as const), consumer: fc.integer({ min: 0, max: 3 }), operation: fc.string({ minLength: 1, maxLength: 12 }) }),
      fc.constant({ kind: "invalidate" as const }),
      fc.record({ kind: fc.constant("release" as const), consumer: fc.integer({ min: 0, max: 3 }) }),
    );

    const ref = { backend: "codex" as const, threadId: "exact-thread" };
    const exactDetail: NavigationSelectedDetailResponse = {
      protocol: 2,
      ref,
      revision: "rev-1",
      readiness: "ready",
      identity: "present",
    };

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 2, maxLength: 24 }), async (ops) => {
        const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
        for (const op of ops) {
          if (op.kind === "cursor") {
            await pool.read({
              consumerId: `c-${op.consumer}`,
              request: { ...request, cursor: op.cursor },
              load: async () => page,
            });
          } else if (op.kind === "anchor") {
            await pool.read({
              consumerId: `c-${op.consumer}`,
              request: { ...request, anchor: { kind: "thread", ref: { backend: "codex", threadId: op.threadId } } },
              load: async () => page,
            });
          } else if (op.kind === "baseline") {
            await pool.read({
              consumerId: `c-${op.consumer}`,
              request: { ...request, completeBaselineRevision: op.revision },
              load: async () => page,
            });
          } else if (op.kind === "retainedRange") {
            await pool.read({
              consumerId: `c-${op.consumer}`,
              request: { ...request, retainedRange: { revision: op.revision, ownerEpoch: "owner", start: 0, count: op.count } },
              load: async () => page,
            });
          } else if (op.kind === "exact") {
            await pool.readExact({
              kind: "detail",
              consumerId: `exact-${op.consumer}`,
              ref,
              identity: ref.threadId,
              operation: op.operation,
              load: async () => exactDetail,
            });
          } else if (op.kind === "invalidate") {
            pool.invalidateQueryOwner();
            pool.invalidateExactOwner();
          } else {
            pool.release(`c-${op.consumer}`);
            pool.release(`exact-${op.consumer}`);
          }
          expect(pool.getBudgetUsage().retainedBytes).toBe(0);
        }
        for (let i = 0; i < 4; i += 1) {
          pool.release(`c-${i}`);
          pool.release(`exact-${i}`);
        }
        expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("admits a ninth mounted query by evicting idle backing without requiring a view to close", async () => {
    const pool = new NavigationQueryPool();
    for (let index = 0; index < 8; index += 1) {
      await pool.read({
        consumerId: String(index),
        request: { ...request, query: { kind: "search", text: String(index) } },
        load: async () => page,
      });
    }
    let loaded = false;
    const ninth = pool.read({
      consumerId: "ninth",
      request: { ...request, query: { kind: "search", text: "ninth" } },
      load: async () => { loaded = true; return page; },
    });
    expect(loaded).toBe(true);
    expect(pool.getBudgetUsage().queries).toBe(8);
    await ninth;
    expect(loaded).toBe(true);
    expect(pool.getBudgetUsage().queries).toBe(8);
  });

  it("cancels waiting admission without issuing an owner read", async () => {
    const pool = new NavigationQueryPool();
    const pending: Array<Promise<NavigationQueryPage>> = [];
    const finish: Array<() => void> = [];
    for (let index = 0; index < 8; index += 1) {
      pending.push(pool.read({
        consumerId: String(index),
        request: { ...request, query: { kind: "search", text: String(index) } },
        load: () => new Promise((resolve) => finish.push(() => resolve(page))),
      }));
    }
    let called = false;
    const waiting = pool.read({
      consumerId: "closed",
      request: { ...request, query: { kind: "search", text: "closed" } },
      load: async () => { called = true; return page; },
    });
    pool.release("closed");
    await expect(waiting).rejects.toMatchObject({ code: "navigation_busy" });
    expect(called).toBe(false);
    for (const done of finish) done();
    await Promise.all(pending);
  });

  it.each(["detail", "queue"] as const)("returns expected cancellation for a %s waiting behind physical reads", async (kind) => {
    const pool = new NavigationQueryPool();
    const finish: Array<() => void> = [];
    const active = Array.from({ length: 8 }, (_, index) => pool.readExact({
      kind: "launchpad", consumerId: `active-${index}`, identity: String(index), operation: "full",
      load: () => new Promise<NavigationLaunchpadConfigResponse>((resolve) => finish.push(() => resolve({ protocol: 2, revision: "ready" }))),
    }));
    const load = vi.fn();
    const waiting = pool.readExact({ kind, consumerId: "closed", identity: "waiting", operation: "full", load });
    const settled = Promise.allSettled([waiting]);
    pool.release("closed");
    const [result] = await settled;
    for (const done of finish) done();
    await Promise.all(active);
    for (let index = 0; index < 8; index += 1) pool.release(`active-${index}`);
    expect(result).toMatchObject({ status: "rejected", reason: { code: "navigation_busy" } });
    expect(load).not.toHaveBeenCalled();
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("retains the consumer admission budget when inactive backing is evicted", async () => {
    const pool = new NavigationQueryPool();
    for (let i = 0; i < 256; i += 1) await pool.read({ consumerId: String(i),
      request: { ...request, query: { kind: "search", text: String(i) } }, load: async () => page });
    expect(pool.getBudgetUsage().queries).toBe(8);
    await expect(pool.read({ consumerId: "extra", request, load: async () => page })).rejects.toMatchObject({ code: "navigation_busy" });
    pool.release("0");
    await expect(pool.read({ consumerId: "extra", request, load: async () => page })).resolves.toEqual(page);
    for (let i = 1; i < 256; i += 1) pool.release(String(i));
    pool.release("extra");
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("serializes distinct page reads for the same query", async () => {
    const pool = new NavigationQueryPool();
    let finish!: (page: NavigationQueryPage) => void;
    const first = pool.read({
      consumerId: "view", request,
      load: () => new Promise((resolve) => { finish = resolve; }),
    });
    let secondStarted = false;
    const second = pool.read({
      consumerId: "view", request: { ...request, cursor: "next" },
      load: async () => { secondStarted = true; return page; },
    });
    expect(secondStarted).toBe(false);
    finish(page);
    await Promise.all([first, second]);
    expect(secondStarted).toBe(true);
  });
});

it("does not coalesce different visible anchors into the same page transaction", async () => {
  const pool = new NavigationQueryPool();
  let resolve!: (value: NavigationQueryPage) => void;
  const first = pool.read({ consumerId: "a", request: { ...request,
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "a" } },
  }, load: () => new Promise((done) => { resolve = done; }) });
  const loadSecond = vi.fn(async () => ({ ...page, rangeStart: 50 }));
  const second = pool.read({ consumerId: "b", request: { ...request,
    anchor: { kind: "thread", ref: { backend: "codex", threadId: "b" } },
  }, load: loadSecond });
  expect(loadSecond).not.toHaveBeenCalled();
  resolve(page);
  await first;
  await expect(second).resolves.toMatchObject({ rangeStart: 50 });
  expect(loadSecond).toHaveBeenCalledTimes(1);
  pool.release("a"); pool.release("b");
});

it("does not coalesce viewer mounts with the otherwise identical owner inventory", async () => {
  const pool = new NavigationQueryPool();
  let resolveOwner!: (value: NavigationQueryPage) => void;
  const owner = pool.read({ consumerId: "owner", request,
    load: () => new Promise((resolve) => { resolveOwner = resolve; }) });
  const viewerLoad = vi.fn(async () => ({ ...page, counts: { ...page.counts, total: 1 } }));
  const viewer = await pool.read({ consumerId: "viewer", request: { ...request, inventory: "viewer" }, load: viewerLoad });
  expect(viewerLoad).toHaveBeenCalledTimes(1);
  expect(viewer.counts.total).toBe(1);
  resolveOwner(page);
  expect((await owner).counts.total).toBe(0);
  pool.release("owner");
  pool.release("viewer");
});

it.each(["remote-window", "mentions"] as const)("separates stack and mention projections when %s gets there first", async (firstConsumer) => {
  const pool = new NavigationQueryPool();
  const firstRequest = { ...request, consumer: firstConsumer, pageSize: 10 };
  const secondConsumer = firstConsumer === "remote-window" ? "mentions" : "remote-window";
  const secondPage = { ...page, generation: "second-projection" };
  let finishFirst!: (value: NavigationQueryPage) => void;
  const secondLoad = vi.fn(async () => secondPage);
  const duplicateLoad = vi.fn(async () => secondPage);
  const first = pool.read({ consumerId: "first", scopeKey: "federation:viewer", request: firstRequest,
    load: () => new Promise((resolve) => { finishFirst = resolve; }) });
  const second = pool.read({ consumerId: "second", scopeKey: "federation:viewer",
    request: { ...firstRequest, consumer: secondConsumer }, load: secondLoad });
  const duplicate = pool.read({ consumerId: "duplicate", scopeKey: "federation:viewer",
    request: { ...firstRequest, consumer: firstConsumer === "remote-window" ? "main-sidebar" : "search" }, load: duplicateLoad });
  // An identical projection shares the first read. The other projection can
  // start immediately and receives its own result, regardless of arrival order.
  const separateProjectionStarted = secondLoad.mock.calls.length;
  finishFirst(page);
  await expect(Promise.all([first, second, duplicate])).resolves.toEqual([page, secondPage, page]);
  expect(separateProjectionStarted).toBe(1);
  expect(duplicateLoad).not.toHaveBeenCalled();
});

async function checkAdmissionTiming(blockedBy: "another page" | "global capacity", queuedMs: number, loadMs: number) {
  let now = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const warn = vi.fn();
  const pool = new NavigationQueryPool({ slowReadThresholdMs: 1, onDiagnosticWarning: warn });
  let finishLoad!: (value: NavigationQueryPage) => void;
  let signalLoadStarted!: () => void;
  const loadStarted = new Promise<void>((resolve) => { signalLoadStarted = resolve; });
  const releaseBlockers: Array<() => void> = [];
  try {
    const blockers = blockedBy === "another page"
      ? [pool.read({
          consumerId: "previous", request: { ...request, cursor: "previous" },
          load: () => new Promise((resolve) => releaseBlockers.push(() => resolve(page))),
        })]
      : Array.from({ length: 8 }, (_, index) => pool.readExact({
          kind: "launchpad", consumerId: `blocker-${index}`, identity: String(index), operation: "full",
          load: () => new Promise<NavigationLaunchpadConfigResponse>((resolve) => {
            releaseBlockers.push(() => resolve({ protocol: 2, revision: "ready" }));
          }),
        }));
    const waiting = pool.read({ consumerId: "waiting", request, load: () => new Promise((resolve) => {
      finishLoad = resolve;
      signalLoadStarted();
    }) });
    now += 1;
    const earlyJoin = pool.read({ consumerId: "early-join", request: { ...request, consumer: "remote-window" },
      load: async () => page });
    expect(finishLoad).toBeUndefined();
    now += queuedMs - 1;
    releaseBlockers.forEach((release) => release());
    await loadStarted;
    now += 1;
    const lateJoin = pool.read({ consumerId: "late-join", request: { ...request, consumer: "search" },
      load: async () => page });
    now += loadMs - 1;
    finishLoad(page);
    await Promise.all([...blockers, waiting, earlyJoin, lateJoin]);
    for (const [consumer, elapsedMs, waitMs] of [
      ["main-sidebar", queuedMs + loadMs, queuedMs],
      ["remote-window", queuedMs + loadMs - 1, queuedMs - 1],
      ["search", loadMs - 1, 0],
    ] as const) {
      expect(warn).toHaveBeenCalledWith("slow navigation query", expect.objectContaining({
        queryKind: "lens", consumer, elapsedMs, waitMs,
      }));
    }
  } finally {
    releaseBlockers.forEach((release) => release());
    finishLoad?.(page);
    clock.mockRestore();
  }
}

it("counts time queued behind another page before measuring owner work", async () => {
  await checkAdmissionTiming("another page", 2_500, 20);
});

it("measures queue delay up to the shared owner load for each caller", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("another page" as const, "global capacity" as const),
    fc.integer({ min: 2, max: 3_000 }),
    fc.integer({ min: 2, max: 500 }),
    checkAdmissionTiming,
  ), { numRuns: 15 });
});

it("logs a diagnostic warning when a navigation read is slow or hits navigation_busy", async () => {
  vi.useFakeTimers();
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const pool = new NavigationQueryPool({
    slowReadThresholdMs: 2_000,
    onDiagnosticWarning: (message, fields) => warnings.push({ message, fields }),
  });
  try {
    let finish!: (value: NavigationQueryPage) => void;
    const slowRead = pool.read({
      consumerId: "slow-view",
      request,
      load: () => new Promise((resolve) => { finish = resolve; }),
    });
    await vi.advanceTimersByTimeAsync(2_500);
    finish(page);
    await slowRead;
    expect(warnings).toContainEqual(expect.objectContaining({
      message: "slow navigation query",
      fields: expect.objectContaining({ kind: "query", queryKind: "lens", consumer: "main-sidebar", origin: "local", requester: "local" }),
    }));

    warnings.length = 0;
    let finishFederated!: (value: NavigationQueryPage) => void;
    const federatedSlowRead = pool.read({
      consumerId: "federation:peer_m5:read:1",
      scopeKey: "federation:peer_m5",
      request,
      load: () => new Promise((resolve) => { finishFederated = resolve; }),
    });
    await vi.advanceTimersByTimeAsync(2_500);
    finishFederated(page);
    await federatedSlowRead;
    expect(warnings).toContainEqual(expect.objectContaining({
      message: "slow navigation query",
      fields: expect.objectContaining({ kind: "query", queryKind: "lens", consumer: "main-sidebar", origin: "federation", requester: "peer_m5" }),
    }));
    pool.release("federation:peer_m5:read:1");

    warnings.length = 0;
    const deadlineRead = pool.read({
      consumerId: "timeout-view",
      request: { ...request, deadlineAt: Date.now() + 500 },
      load: () => new Promise(() => undefined),
    });
    const settled = deadlineRead.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(600);
    expect(await settled).toMatchObject({ code: "navigation_busy" });
    expect(warnings).toContainEqual(expect.objectContaining({
      message: "navigation query busy",
      fields: expect.objectContaining({ kind: "query", queryKind: "lens", consumer: "main-sidebar" }),
    }));
  } finally {
    pool.release("slow-view");
    pool.release("timeout-view");
    vi.useRealTimers();
  }
});

it("reserves local sidebar slots even when stalled remote peers saturate remote capacity", async () => {
  const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
  const remoteResolvers: Array<() => void> = [];
  const remoteReads = Array.from({ length: 8 }, (_, index) =>
    pool.read({
      consumerId: `remote-sidebar-${index}`,
      request: {
        ...request,
        federationTarget: { scope: "remote", instanceId: `stalled-peer-${index % 3}` },
        query: { kind: "search", text: `remote-${index}` },
      },
      load: () => new Promise<NavigationQueryPage>((resolve) => {
        remoteResolvers.push(() => resolve(page));
      }),
    }),
  );
  try {
    // Even when 8 stalled remote queries saturate the 8 remote slots, local
    // sidebar reads still admit immediately via reserved local headroom.
    expect(remoteResolvers.length).toBe(8);
    const localLoad = vi.fn(async () => page);
    const localSidebar = pool.read({
      consumerId: "local-main-sidebar",
      request,
      load: localLoad,
    });
    expect(localLoad).toHaveBeenCalledOnce();
    await expect(localSidebar).resolves.toEqual(page);
  } finally {
    for (const resolve of remoteResolvers) resolve();
    for (let i = 0; i < 8; i++) pool.release(`remote-sidebar-${i}`);
    pool.release("local-main-sidebar");
    await Promise.allSettled(remoteReads);
  }
});

it("cancelOwner immediately aborts disconnected remote peer reads without slow-query warnings", async () => {
  vi.useFakeTimers();
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const pool = new NavigationQueryPool({
    slowReadThresholdMs: 2_000,
    onDiagnosticWarning: (message, fields) => warnings.push({ message, fields }),
  });
  const signals: AbortSignal[] = [];
  const target = { scope: "remote" as const, instanceId: "peer-disconnecting" };
  try {
    const reads = Array.from({ length: 4 }, (_, index) =>
      pool.read({
        consumerId: `remote-${index}`,
        request: {
          ...request,
          federationTarget: target,
          query: { kind: "search", text: `q-${index}` },
        },
        load: ({ signal }) => {
          signals.push(signal);
          return new Promise<NavigationQueryPage>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      }),
    );
    expect(pool.getBudgetUsage().activeReads).toBe(4);
    await vi.advanceTimersByTimeAsync(2_500);
    const disconnectError = new Error("Peer disconnected");
    pool.cancelOwner(target, disconnectError);
    const results = await Promise.allSettled(reads);
    expect(results.every((r) => r.status === "rejected" && r.reason === disconnectError)).toBe(true);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(pool.getBudgetUsage().activeReads).toBe(0);
    expect(warnings).toEqual([]);
  } finally {
    for (let i = 0; i < 4; i++) pool.release(`remote-${i}`);
    vi.useRealTimers();
  }
});

it("never lets local queries exceed MAX_QUERIES by evicting an idle remote query", async () => {
  const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
  await pool.read({
    consumerId: "remote-idle",
    request: {
      ...request,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      query: { kind: "directory", directoryKey: "directory:remote-0" },
    },
    load: async () => page,
  });
  const resolvers: Array<() => void> = [];
  const locals = Array.from({ length: 8 }, (_, index) =>
    pool.read({
      consumerId: `local-${index}`,
      request: { ...request, query: { kind: "directory", directoryKey: `directory:local-${index}` } },
      load: () => new Promise<NavigationQueryPage>((resolve) => {
        resolvers.push(() => resolve(page));
      }),
    }),
  );
  let ninthStarted = false;
  const ninth = pool.read({
    consumerId: "local-8",
    request: { ...request, query: { kind: "directory", directoryKey: "directory:local-8" } },
    load: async () => {
      ninthStarted = true;
      return page;
    },
  });
  try {
    await Promise.resolve();
    expect(pool.getBudgetUsage().activeReads).toBe(8);
    expect(ninthStarted).toBe(false);
  } finally {
    resolvers.forEach((resolve) => resolve());
    await Promise.allSettled([...locals, ninth]);
    pool.release("remote-idle");
    for (let i = 0; i <= 8; i++) pool.release(`local-${i}`);
  }
});

it("maintains local/remote query and active-read bounds across randomized pool operations", async () => {
  type Op =
    | { kind: "read"; consumer: number; dir: number; remote?: string }
    | { kind: "release"; consumer: number }
    | { kind: "cancelOwner"; remote: string }
    | { kind: "invalidate"; remote?: string }
    | { kind: "settleOne"; idx: number; ok: boolean };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("read" as const),
      consumer: fc.integer({ min: 0, max: 11 }),
      dir: fc.integer({ min: 0, max: 11 }),
      remote: fc.option(fc.constantFrom("peer-a", "peer-b"), { nil: undefined }),
    }),
    fc.record({ kind: fc.constant("release" as const), consumer: fc.integer({ min: 0, max: 11 }) }),
    fc.record({ kind: fc.constant("cancelOwner" as const), remote: fc.constantFrom("peer-a", "peer-b") }),
    fc.record({
      kind: fc.constant("invalidate" as const),
      remote: fc.option(fc.constantFrom("peer-a", "peer-b"), { nil: undefined }),
    }),
    fc.record({
      kind: fc.constant("settleOne" as const),
      idx: fc.integer({ min: 0, max: 15 }),
      ok: fc.boolean(),
    }),
  );

  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 8, maxLength: 32 }), async (ops) => {
      const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
      const pendingLoads: Array<{ resolve: (p: NavigationQueryPage) => void; reject: (e: Error) => void }> = [];
      const promises: Array<Promise<unknown>> = [];

      const assertInvariants = (): void => {
        const usage = pool.getBudgetUsage();
        expect(usage.queries).toBeLessThanOrEqual(10);
        expect(usage.activeReads).toBeGreaterThanOrEqual(0);
        expect(usage.activeReads).toBeLessThanOrEqual(10);
      };

      try {
        for (const op of ops) {
          if (op.kind === "read") {
            const p = pool.read({
              consumerId: `c-${op.consumer}`,
              request: {
                ...request,
                query: { kind: "directory", directoryKey: `directory:d-${op.dir}` },
                ...(op.remote ? { federationTarget: { scope: "remote" as const, instanceId: op.remote } } : {}),
              },
              load: ({ signal }) => new Promise<NavigationQueryPage>((resolve, reject) => {
                if (signal.aborted) {
                  reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
                  return;
                }
                const onAbort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
                signal.addEventListener("abort", onAbort, { once: true });
                pendingLoads.push({
                  resolve: (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
                  reject: (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
                });
              }),
            });
            p.catch(() => undefined);
            promises.push(p);
          } else if (op.kind === "release") {
            pool.release(`c-${op.consumer}`);
          } else if (op.kind === "cancelOwner") {
            pool.cancelOwner({ scope: "remote", instanceId: op.remote }, new Error("peer offline"));
          } else if (op.kind === "invalidate") {
            pool.invalidateQueryOwner(op.remote ? { scope: "remote", instanceId: op.remote } : undefined);
          } else if (op.kind === "settleOne" && pendingLoads.length > 0) {
            const chosen = pendingLoads.splice(op.idx % pendingLoads.length, 1)[0]!;
            if (op.ok) chosen.resolve(page);
            else chosen.reject(new Error("load failed"));
          }
          await Promise.resolve();
          assertInvariants();
        }
      } finally {
        for (const pendingLoad of pendingLoads.splice(0)) pendingLoad.resolve(page);
        for (let c = 0; c < 12; c++) pool.release(`c-${c}`);
        await Promise.allSettled(promises);
      }
      expect(pool.getBudgetUsage().activeReads).toBe(0);
    }),
    { numRuns: Number(process.env.MBT_RUNS ?? 10) },
  );
});

describe("remote exact viewer-stamp budgets", () => {
  const remoteOwner = { scope: "remote" as const, instanceId: "pwr_c9a3be06-b652-48df-9ea0-0a165344f86b" };
  const ownerRef = { backend: "acp:antigravity" as const, threadId: "27a0dd74-2a82-4b49-9728-122d43d94094" };
  const viewerRef = { ...ownerRef, ownerInstanceId: remoteOwner.instanceId };

  function buildOwnerDetailAtBytes(targetBytes: number): NavigationSelectedDetailResponse {
    const base: NavigationSelectedDetailResponse = {
      protocol: 2,
      ref: ownerRef,
      revision: "rev-detail",
      readiness: "ready",
      identity: "present",
      thread: {
        id: ownerRef.threadId,
        source: ownerRef.backend,
        title: "",
        titleSource: "derived",
        createdAt: 1,
        updatedAt: 2,
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
    };
    const pad = Math.max(0, targetBytes - Buffer.byteLength(JSON.stringify(base), "utf8"));
    return { ...base, thread: { ...base.thread!, title: "a".repeat(pad) } };
  }

  function stampDetail(ownerDetail: NavigationSelectedDetailResponse): NavigationSelectedDetailResponse {
    return {
      ...ownerDetail,
      ref: viewerRef,
      ...(ownerDetail.thread ? {
        thread: {
          ...ownerDetail.thread,
          federation: {
            instanceLabel: "Harold-MBP-M5-Max",
            capabilities: [...FEDERATION_CAPABILITIES],
            peerStatus: "connected",
            ref: { target: remoteOwner, backend: ownerDetail.thread.source, threadId: ownerDetail.thread.id },
          },
        },
      } : {}),
    };
  }

  function buildOwnerQueueAtBytes(targetBytes: number): NavigationQueueProjection {
    const base: NavigationQueueProjection = {
      protocol: 2,
      ref: ownerRef,
      revision: "rev-queue",
      readiness: "ready",
      complete: true,
      entries: [{ queueEntryId: "q-1", createdAt: 1, displayText: "", origin: "manual", position: 0 }],
    };
    const pad = Math.max(0, targetBytes - Buffer.byteLength(JSON.stringify(base), "utf8"));
    return { ...base, entries: [{ ...base.entries[0]!, displayText: "q".repeat(pad) }] };
  }

  it("admits a remote selected detail whose owner payload fills the 252 KiB budget before viewer federation stamping", async () => {
    const pool = new NavigationQueryPool();
    const ownerDetail = buildOwnerDetailAtBytes(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(ownerDetail), "utf8")).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    const stamped = stampDetail(ownerDetail);
    const stampedBytes = Buffer.byteLength(JSON.stringify(stamped), "utf8");
    expect(stampedBytes).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);

    const result = await pool.readExact({
      kind: "detail",
      consumerId: "selected-detail:1",
      owner: remoteOwner,
      ref: viewerRef,
      identity: JSON.stringify([ownerRef.backend, ownerRef.threadId]),
      operation: JSON.stringify([null, false, true, null, null]),
      load: async () => stamped,
    });
    expect(result).toBe(stamped);
    expect(pool.getBudgetUsage().retainedBytes).toBe(0);
    pool.release("selected-detail:1");
  });

  it("admits a remote queue page whose owner payload fills the 252 KiB budget before ownerInstanceId stamping", async () => {
    const pool = new NavigationQueryPool();
    const ownerQueue = buildOwnerQueueAtBytes(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(ownerQueue), "utf8")).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
    const stamped: NavigationQueueProjection = { ...ownerQueue, ref: viewerRef };
    expect(Buffer.byteLength(JSON.stringify(stamped), "utf8")).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);

    const result = await pool.readExact({
      kind: "queue",
      consumerId: "queue:1",
      owner: remoteOwner,
      ref: viewerRef,
      identity: JSON.stringify([ownerRef.backend, ownerRef.threadId]),
      operation: JSON.stringify([null, null]),
      load: async () => stamped,
    });
    expect(result).toBe(stamped);
    pool.release("queue:1");
  });

  it("enforces the exact 252 KiB owner boundary and 32 KiB viewer-stamp cap across remote detail and queue reads", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("detail-main" as const, "detail-collection" as const, "queue" as const),
      fc.integer({ min: -2_400, max: 128 }),
      async (variant, ownerDelta) => {
        const pool = new NavigationQueryPool();
        const targetBytes = NAVIGATION_QUERY_MAX_RESULT_BYTES + ownerDelta;
        if (variant === "queue") {
          const ownerQueue = buildOwnerQueueAtBytes(targetBytes);
          const stamped: NavigationQueueProjection = { ...ownerQueue, ref: viewerRef };
          const read = pool.readExact({
            kind: "queue",
            consumerId: "c",
            owner: remoteOwner,
            ref: viewerRef,
            identity: "q",
            operation: "op",
            load: async () => stamped,
          });
          if (ownerDelta <= 0) await expect(read).resolves.toBe(stamped);
          else await expect(read).rejects.toMatchObject({ code: "navigation_item_too_large" });
          pool.release("c");
          return;
        }
        const ownerDetail: NavigationSelectedDetailResponse = variant === "detail-main"
          ? buildOwnerDetailAtBytes(targetBytes)
          : (() => {
            const base: NavigationSelectedDetailResponse = {
              protocol: 2,
              ref: ownerRef,
              revision: "rev-col",
              readiness: "ready",
              identity: "present",
              collectionPage: {
                name: "subAgents",
                revision: "rev-col",
                values: { subAgents: [{ monitorId: "m-1", task: "", status: "running", createdAt: 1, updatedAt: 1 }] },
                complete: true,
              },
            };
            const pad = Math.max(0, targetBytes - Buffer.byteLength(JSON.stringify(base), "utf8"));
            return {
              ...base,
              collectionPage: {
                ...base.collectionPage!,
                values: { subAgents: [{ ...base.collectionPage!.values.subAgents![0]!, task: "t".repeat(pad) }] },
              },
            };
          })();
        const stamped = stampDetail(ownerDetail);
        const read = pool.readExact({
          kind: "detail",
          consumerId: "c",
          owner: remoteOwner,
          ref: viewerRef,
          identity: "d",
          operation: "op",
          load: async () => stamped,
        });
        if (ownerDelta <= 0) await expect(read).resolves.toBe(stamped);
        else await expect(read).rejects.toMatchObject({ code: "navigation_item_too_large" });
        pool.release("c");
      },
    ), { numRuns: 24 });

    // Local detail never gets a remote-stamp exemption, and runaway viewer stamps are still rejected.
    const pool = new NavigationQueryPool();
    const oversizedLocal = stampDetail(buildOwnerDetailAtBytes(NAVIGATION_QUERY_MAX_RESULT_BYTES));
    await expect(pool.readExact({
      kind: "detail",
      consumerId: "local",
      ref: ownerRef,
      identity: "d-local",
      operation: "op",
      load: async () => oversizedLocal,
    })).rejects.toMatchObject({ code: "navigation_item_too_large" });

    const runawayStamp: NavigationSelectedDetailResponse = {
      ...stampDetail(buildOwnerDetailAtBytes(4_096)),
      thread: {
        ...stampDetail(buildOwnerDetailAtBytes(4_096)).thread!,
        federation: {
          ...stampDetail(buildOwnerDetailAtBytes(4_096)).thread!.federation!,
          instanceLabel: "x".repeat(NAVIGATION_REMOTE_OWNER_MAX_BYTES + 64),
        },
      },
    };
    await expect(pool.readExact({
      kind: "detail",
      consumerId: "runaway",
      owner: remoteOwner,
      ref: viewerRef,
      identity: "d-runaway",
      operation: "op",
      load: async () => runawayStamp,
    })).rejects.toMatchObject({ code: "navigation_item_too_large" });
    pool.release("local");
    pool.release("runaway");
  });

  it("does not launch load or leak a query when release() runs after wake() before admission resumes", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const blockers: Array<Promise<NavigationQueryPage>> = [];
    const finishes: Array<() => void> = [];
    for (let index = 0; index < 8; index += 1) {
      blockers.push(pool.read({
        consumerId: `blocker-${index}`,
        request: { ...request, query: { kind: "search", text: `b-${index}` } },
        load: () => new Promise((resolve) => finishes.push(() => resolve(page))),
      }));
    }
    let releaseAfterWake = false;
    const canary = pool.read({
      consumerId: "canary",
      request: { ...request, query: { kind: "search", text: "canary" } },
      load: async () => {
        if (!releaseAfterWake) {
          releaseAfterWake = true;
          // Runs after wake() already resolved queued's waitForCapacity promise
          // and before queued's microtask continuation resumes.
          pool.release("ephemeral");
        }
        return page;
      },
    });
    const load = vi.fn(async () => page);
    const queued = pool.read({
      consumerId: "ephemeral",
      request: { ...request, query: { kind: "search", text: "queued" } },
      load,
    });
    // Free two blockers so one slot remains open after canary admits itself.
    finishes[0]!();
    finishes[1]!();
    await Promise.all([blockers[0], blockers[1], canary]);
    pool.release("blocker-0");
    pool.release("blocker-1");
    pool.release("canary");

    await expect(queued).rejects.toMatchObject({ code: "navigation_busy" });
    expect(load).not.toHaveBeenCalled();

    for (let index = 2; index < 8; index += 1) {
      finishes[index]!();
      await blockers[index];
      pool.release(`blocker-${index}`);
    }
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("does not launch load when cancelOwner() runs after wake() before a queued remote admission resumes", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const blockers: Array<Promise<NavigationQueryPage>> = [];
    const finishes: Array<() => void> = [];
    for (let index = 0; index < 8; index += 1) {
      blockers.push(pool.read({
        consumerId: `blocker-${index}`,
        request: { ...request, query: { kind: "search", text: `b-${index}` } },
        load: () => new Promise((resolve) => finishes.push(() => resolve(page))),
      }));
    }
    const disconnectError = Object.assign(new Error("Federation peer peer-1 disconnected."), {
      code: "FEDERATION_PEER_UNAVAILABLE",
    });
    let cancelledAfterWake = false;
    const canary = pool.read({
      consumerId: "canary",
      request: { ...request, query: { kind: "search", text: "canary" } },
      load: async () => {
        if (!cancelledAfterWake) {
          cancelledAfterWake = true;
          // Runs after wake() resolved queued's waitForCapacity promise and
          // before queued's microtask continuation resumes.
          pool.cancelOwner(remoteOwner, disconnectError);
        }
        return page;
      },
    });
    const load = vi.fn(async () => page);
    const queued = pool.read({
      consumerId: "remote-reader",
      request: { ...request, federationTarget: remoteOwner, query: { kind: "search", text: "remote-queued" } },
      load,
    });
    finishes[0]!();
    finishes[1]!();
    await Promise.all([blockers[0], blockers[1], canary]);
    pool.release("blocker-0");
    pool.release("blocker-1");
    pool.release("canary");

    await expect(queued).rejects.toBe(disconnectError);
    expect(load).not.toHaveBeenCalled();

    pool.release("remote-reader");
    for (let index = 2; index < 8; index += 1) {
      finishes[index]!();
      await blockers[index];
      pool.release(`blocker-${index}`);
    }
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("aborts a consumer's superseded queued admission when it switches to a different query", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const blockers: Array<Promise<NavigationQueryPage>> = [];
    const finishes: Array<() => void> = [];
    for (let index = 0; index < 8; index += 1) {
      blockers.push(pool.read({
        consumerId: `blocker-${index}`,
        request: { ...request, query: { kind: "search", text: `b-${index}` } },
        load: () => new Promise((resolve) => finishes.push(() => resolve(page))),
      }));
    }
    const abandonedLoad = vi.fn(async () => page);
    const superseded = pool.read({
      consumerId: "switcher",
      request: { ...request, query: { kind: "search", text: "first-search" } },
      load: abandonedLoad,
    });
    const currentLoad = vi.fn(async () => page);
    const current = pool.read({
      consumerId: "switcher",
      request: { ...request, query: { kind: "search", text: "second-search" } },
      load: currentLoad,
    });

    await expect(superseded).rejects.toMatchObject({ code: "navigation_busy" });
    for (let index = 0; index < 8; index += 1) {
      finishes[index]!();
      await blockers[index];
      pool.release(`blocker-${index}`);
    }
    await expect(current).resolves.toEqual(page);
    expect(abandonedLoad).not.toHaveBeenCalled();
    expect(currentLoad).toHaveBeenCalledTimes(1);
    expect(pool.getBudgetUsage().queries).toBe(1);
    pool.release("switcher");
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("evicts an idle query and wakes queued waiters when its last consumer switches to an existing query", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const activeBlockers: Array<Promise<NavigationQueryPage>> = [];
    const finishes: Array<() => void> = [];
    // 7 active queries + 1 idle query ("idle-q") occupy all 8 slots.
    for (let index = 0; index < 7; index += 1) {
      activeBlockers.push(pool.read({
        consumerId: `active-${index}`,
        request: { ...request, query: { kind: "search", text: `active-${index}` } },
        load: () => new Promise((resolve) => finishes.push(() => resolve(page))),
      }));
    }
    await pool.read({
      consumerId: "switcher",
      request: { ...request, query: { kind: "search", text: "idle-q" } },
      load: async () => page,
    });
    expect(pool.getBudgetUsage().queries).toBe(8);

    // Switch consumer from idle-q to already-existing active-0.
    const joined = pool.read({
      consumerId: "switcher",
      request: { ...request, query: { kind: "search", text: "active-0" } },
      load: async () => page,
    });
    // idle-q now has zero consumers and no active reads, so it must be evicted immediately.
    expect(pool.getBudgetUsage().queries).toBe(7);

    for (const done of finishes) done();
    await Promise.all([...activeBlockers, joined]);
    for (let index = 0; index < 7; index += 1) pool.release(`active-${index}`);
    pool.release("switcher");
    expect(pool.getBudgetUsage()).toEqual({ queries: 0, exactResources: 0, retainedBytes: 0, activeReads: 0 });
  });

  it("preserves consumer ownership, cancellation, and zero-leak invariants under interleaved async schedules", async () => {
    type Step =
      | { kind: "read"; consumer: number; query: number; remote: boolean; cursor: number }
      | { kind: "switch"; consumer: number; query: number }
      | { kind: "release"; consumer: number }
      | { kind: "cancelRemote" }
      | { kind: "invalidate"; remote: boolean };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("read" as const),
        consumer: fc.integer({ min: 0, max: 11 }),
        query: fc.integer({ min: 0, max: 11 }),
        remote: fc.boolean(),
        cursor: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant("switch" as const),
        consumer: fc.integer({ min: 0, max: 11 }),
        query: fc.integer({ min: 0, max: 11 }),
      }),
      fc.record({ kind: fc.constant("release" as const), consumer: fc.integer({ min: 0, max: 11 }) }),
      fc.constant({ kind: "cancelRemote" as const }),
      fc.record({ kind: fc.constant("invalidate" as const), remote: fc.boolean() }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(stepArb, { minLength: 10, maxLength: 32, size: "max" }),
        async (scheduler, steps) => {
          const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
          let inFlightReads = 0;
          const activeConsumerQuery = new Map<string, string>();
          let remoteCancelEpoch = 0;
          const loadViolations: string[] = [];

          const startRead = (consumerId: string, queryId: number, remote: boolean, cursor: number): void => {
            const logicalKey = `${remote ? "r" : "l"}:${queryId}`;
            const startRemoteEpoch = remoteCancelEpoch;
            activeConsumerQuery.set(consumerId, logicalKey);
            inFlightReads += 1;
            void pool.read({
              consumerId,
              request: {
                ...request,
                ...(remote ? { federationTarget: remoteOwner } : {}),
                query: { kind: "search", text: `q-${queryId}` },
                ...(cursor > 0 ? { cursor: `c-${cursor}` } : {}),
              },
              load: async ({ signal }) => {
                // Verify load never starts for a consumer that was already released
                // or switched to a different query (unless coalesced with another
                // consumer still owning this logicalKey).
                const someoneStillOwns = [...activeConsumerQuery.values()].includes(logicalKey);
                if (!someoneStillOwns) {
                  loadViolations.push(`load started for abandoned query ${logicalKey}`);
                }
                if (remote && remoteCancelEpoch > startRemoteEpoch) {
                  loadViolations.push(`remote load started after cancelOwner for ${logicalKey}`);
                }
                return await scheduler.schedule(Promise.resolve(page), `load:${logicalKey}:${cursor}`).then((res) => {
                  signal.throwIfAborted();
                  return res;
                });
              },
            }).catch(() => undefined).finally(() => {
              inFlightReads -= 1;
            });
          };

          const stepErrors: unknown[] = [];
          for (const step of steps) {
            void scheduler.scheduleFunction(async () => {
              if (step.kind === "read") {
                startRead(`c-${step.consumer}`, step.query, step.remote, step.cursor);
              } else if (step.kind === "switch") {
                startRead(`c-${step.consumer}`, step.query, false, 0);
              } else if (step.kind === "release") {
                const consumerId = `c-${step.consumer}`;
                activeConsumerQuery.delete(consumerId);
                pool.release(consumerId);
              } else if (step.kind === "cancelRemote") {
                remoteCancelEpoch += 1;
                pool.cancelOwner(remoteOwner);
              } else {
                pool.invalidateQueryOwner(step.remote ? remoteOwner : undefined);
              }
              expect(pool.getBudgetUsage().retainedBytes).toBe(0);
            })().catch((error: unknown) => {
              stepErrors.push(error);
            });
          }

          while (scheduler.count() > 0 || inFlightReads > 0) {
            if (scheduler.count() > 0) {
              await scheduler.waitOne();
            } else {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
          // Flush any aborted load's completion.finally() microtasks.
          await new Promise<void>((resolve) => setImmediate(resolve));
          for (let consumer = 0; consumer <= 11; consumer += 1) {
            pool.release(`c-${consumer}`);
          }
          if (stepErrors.length > 0) {
            throw stepErrors[0];
          }
          expect(loadViolations).toEqual([]);
          expect(pool.getBudgetUsage()).toEqual({
            queries: 0,
            exactResources: 0,
            retainedBytes: 0,
            activeReads: 0,
          });
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 12) },
    );
  });
});

it.each([false, true])("withholds a pooled FIFO from a released window (token reused %s)", async reuse => {
  const pool = new NavigationQueryPool();
  const gate = Promise.withResolvers<NavigationQueueProjection>();
  const ref = { backend: "codex", threadId: "t" } as const;
  const load = vi.fn(() => gate.promise);
  const read = (consumerId: string) => pool.readExact({
    kind: "queue", consumerId, identity: "t", ref, operation: "initial", load,
  });
  const stale = read("window");
  const remaining = read("remaining");
  pool.release("window");
  const fresh = reuse ? read("window") : undefined;
  gate.resolve({ protocol: 2, ref, revision: "r", entries: [], complete: true, readiness: "ready" });
  await expect(stale).rejects.toMatchObject({ code: "navigation_busy" });
  await expect(remaining).resolves.toMatchObject({ revision: "r" });
  if (fresh) expect(await fresh).toEqual(await remaining);
  expect(load).toHaveBeenCalledOnce();
  pool.release("remaining");
  pool.release("window");
});
