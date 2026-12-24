import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import { readNavigationReconciliationDiagnostic } from "@pwragent/shared/navigation-reconciliation-diagnostics";
import { ListingDiagnostics, listingDiagnostics, listingRequestFields } from "../diagnostics/listing-diagnostics";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationIndexReadPool } from "../app-server/navigation-index-read-pool";
import { readRendererListingDiagnostics, setRendererListingDiagnosticsEnabled } from "../diagnostics/renderer-listing-diagnostics";
import type { HotCpuTarget } from "../shell/diagnostics/hot-cpu-profiler";

beforeEach(() => listingDiagnostics.setEnabled(true));
afterEach(() => listingDiagnostics.setEnabled(false));

const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" },
  diagnostic: { origin: "68ca84ce-8d32-4230-a10f-76bc96eb2f33", view: 1, effect: 2, logical: 3, attempt: 1, cause: "turn", trigger: "turn/completed", invalidations: 2, caller: "scheduled/thread-lifecycle" } };
const page: NavigationQueryPage = { protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "o", countsRevision: "r",
  coverage: { state: "complete" }, counts: { total: 0, active: 0, unread: 0, review: 0 }, entries: [], complete: true };
const eventsSince = (before: number) => {
  const snapshot = listingDiagnostics.snapshot();
  return snapshot.events.slice(-(snapshot.recorded - before));
};

describe("bounded listing diagnostics", () => {
  it("clears renderer recording without requiring an attached CDP debugger", async () => {
    const sendCommand = vi.fn(async () => { throw new Error("detached"); });
    const executeJavaScript = vi.fn(async () => undefined);
    const target = { debugger: { sendCommand }, executeJavaScript } as unknown as HotCpuTarget & { executeJavaScript: typeof executeJavaScript };
    await setRendererListingDiagnosticsEnabled(target, false);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(executeJavaScript).toHaveBeenCalledExactlyOnceWith("globalThis.__pwragentSetNavigationListingDiagnosticsEnabled?.(false)");
  });

  it("correlates launch notices only for the lifetime of a CPU monitor recording", () => {
    const diagnostics = new ListingDiagnostics();
    const event: AgentEvent = { backend: "codex", notification: { method: "thread/subAgents/updated",
      params: { threadId: "private-subject", navigationChanged: false } } };
    const delivery = () => diagnostics.recordLaunchDelivery("send", event, "private-owner", "private-peer", "private-frame");
    diagnostics.setEnabled(true, "replay");
    delivery();
    expect(diagnostics.snapshot().recorded).toBe(0);
    diagnostics.setEnabled(true);
    delivery();
    const tags = diagnostics.snapshot().events[0]!;
    const compact: AgentEvent = { backend: "codex", notification: { method: "navigation/invalidated",
      params: { sourceMethod: event.notification.method, threadId: "private-subject" } } };
    diagnostics.recordLaunchDelivery("receive", compact, "private-owner", "private-relay", "private-frame");
    const received = diagnostics.snapshot().events[1]!;
    expect(received).toMatchObject({ ownerTag: tags.ownerTag, frameTag: tags.frameTag, subjectTag: tags.subjectTag,
      compact: true, detailOnly: false, trigger: "thread/subAgents/updated" });
    expect(tags.detailOnly).toBe(true);
    expect(received.peerTag).not.toBe(tags.peerTag);
    expect(diagnostics.launchFields(compact, "private-owner")?.subjectTag).toBe(received.subjectTag);
    expect(diagnostics.launchFields({ ...compact, notification: { method: "navigation/invalidated",
      params: { sourceMethod: "private-source" } } })).toBeUndefined();
    expect(diagnostics.launchFields(event, "x".repeat(1025))?.ownerTag).toBeUndefined();
    expect(JSON.stringify(diagnostics.snapshot())).not.toContain("private-");
    diagnostics.setEnabled(false);
    delivery();
    expect(diagnostics.snapshot().recorded).toBe(2);
    diagnostics.setEnabled(true);
    delivery();
    expect(diagnostics.snapshot().events[2]!.subjectTag).not.toBe(tags.subjectTag);
  });

  it("admits only bounded reconciliation evidence on receipt", () => {
    const diagnostics = new ListingDiagnostics();
    const evidence = { producer: "owner-reconcile", reason: "git-delta", provider: "all", gap: true, proof: "overflow", proofKeys: 120,
      gapSources: ["overlay", "provider"], broadField: "other" } as const;
    expect(diagnostics.publishReconciliation(evidence)).toBeUndefined();
    diagnostics.setEnabled(true);
    const reconciliation = diagnostics.publishReconciliation(evidence)!;
    expect(reconciliation.proofKeys).toBe(101);
    const event = (value: unknown): AgentEvent => ({ backend: "codex", notification: { method: "navigation/invalidated", params: {
      sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, reconciliationDiagnostic: value as typeof reconciliation,
    } } });
    const secret = "private peer title and path";
    const clean = diagnostics.receiveReconciliation(event({ ...reconciliation, payload: secret }));
    expect(clean.notification.params).toEqual(event(reconciliation).notification.params);
    const invalid = diagnostics.receiveReconciliation(event({ ...reconciliation, producer: secret }));
    expect(invalid.notification.params).toMatchObject({ reconciliationDiagnostic: { producer: "unattributed", reason: "unknown" } });
    expect(diagnostics.snapshot().events[1]?.reconciliation).toMatchObject({ gapSources: ["overlay", "provider"], broadField: "other" });
    for (const unknown of [{ gapSources: [secret] }, { gapSources: secret }, { broadField: secret }]) {
      expect(readNavigationReconciliationDiagnostic({ ...reconciliation, ...unknown })).toBeUndefined();
    }
    expect(diagnostics.snapshot().events.map(({ phase, reconciliation }) => [phase, reconciliation?.producer]))
      .toEqual([["invalidate", "owner-reconcile"], ["receive", "owner-reconcile"], ["receive", "unattributed"]]);
    expect(JSON.stringify(diagnostics.snapshot())).not.toContain(secret);
    diagnostics.setEnabled(false);
    expect(diagnostics.receiveReconciliation(event({ ...reconciliation, notice: secret })).notification.params)
      .toEqual({ sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD });
  });

  it("bounds retention and copies only fixed vocabulary/numeric fields", () => {
    let now = 100;
    const diagnostics = new ListingDiagnostics(() => now);
    diagnostics.setEnabled(true);
    const secret = "PRIVATE title prompt payload path";
    for (let i = 0; i < 10_000; i++) diagnostics.record("ipc", "start", {
      origin: secret, reason: secret, caller: secret, consumer: secret, query: secret, trigger: secret,
      view: i, rows: NaN, logical: Infinity, ...({ payload: secret } as object),
    });
    const snapshot = diagnostics.snapshot();
    expect(snapshot).toMatchObject({ capacity: 4096, recorded: 10_000, overwritten: 5904, totals: { "ipc:start": 10_000 } });
    expect(snapshot.events).toHaveLength(4096);
    expect(snapshot.events[0]!.view).toBe(5904);
    expect(snapshot.events.at(-1)!.view).toBe(9999);
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(JSON.stringify(snapshot)).not.toContain("payload");
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(1024 * 1024);
    snapshot.events[0]!.view = -1;
    expect(diagnostics.snapshot().events[0]!.view).toBe(5904);
    now += 120_001;
    expect(diagnostics.snapshot().events).toEqual([]);
  });

  it("preserves bounded refresh callers and archived metadata attribution without retaining arbitrary text", () => {
    fc.assert(fc.property(
      fc.constantFrom("navigation/refresh", "scheduled/thread-lifecycle", "action/materialize-launchpad",
        "action/pr-detach", "action/messaging-unbind", "action/remote-pin-add", "action/remote-pin-remove",
        "action/reply-refresh", "action/automation-refresh",
        "renderer-navigation-query:archived-metadata", "federation-navigation-query:archived-metadata"),
      fc.string({ maxLength: 100 }),
      (caller, text) => {
        const diagnostics = new ListingDiagnostics();
    diagnostics.setEnabled(true);
        const next = { ...request, diagnostic: { ...request.diagnostic!, caller } };
        diagnostics.record("ipc", "start", listingRequestFields(next));
        diagnostics.record("provider-rpc", "start", { caller });
        diagnostics.record("ipc", "start", { caller: `PRIVATE/${text}` });
        diagnostics.record("ipc", "start", { caller: "PRIVATE/requestApproval" });
        diagnostics.record("provider-rpc", "start", { caller: "PRIVATE:archived-metadata" });
        const events = diagnostics.snapshot().events;
        expect(events[0]).toMatchObject({ caller, reason: "turn", trigger: "turn/completed" });
        expect(events[1]).toMatchObject({ caller });
        expect(events[2]).toMatchObject({ caller: "unknown" });
        expect(JSON.stringify(events)).not.toContain("PRIVATE/");
        expect(events.slice(2).every((event) => event.caller === "unknown")).toBe(true);
        expect(events).toHaveLength(5);
      },
    ));
  });

  it.each(["durable-turn-ownership", "durable-turn-ownership:archived-metadata"])(
    "retains %s as the listing caller",
    (caller) => {
      const diagnostics = new ListingDiagnostics();
      diagnostics.setEnabled(true);
      diagnostics.record("provider-rpc", "start", { caller });
      expect(diagnostics.snapshot().events[0]?.caller).toBe(caller);
    },
  );

  it.each(["stack-inventory", "forge-thread-scope", "selected-stack-detail", "ipc-list-threads"])(
    "retains only the fixed archive metadata suffix for %s", (base) => {
      const diagnostics = new ListingDiagnostics();
      diagnostics.setEnabled(true);
      const archived = `${base}:archived-metadata`;
      const callers = [base, archived, `${base}:/fixture/request`, `${archived}:archived-metadata`,
        "private-label:archived-metadata", base.repeat(20)];
      for (const caller of callers) diagnostics.record("provider-rpc", "start", { caller });
      expect(diagnostics.snapshot().events.map(event => event.caller))
        .toEqual([base, archived, "unknown", "unknown", "unknown", "unknown"]);
    },
  );

  it("keeps async causes isolated and links reused promises without retaining them", async () => {
    const diagnostics = new ListingDiagnostics();
    diagnostics.setEnabled(true);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const physical = diagnostics.trace("provider", { caller: "thread-list" }, async () => {
      await gate;
      return diagnostics.trace("provider-rpc", {}, async () => 42);
    });
    const reader = diagnostics.trace("navigation", { reason: "timer" }, async () => {
      diagnostics.link("provider", "coalesced", physical);
      return physical;
    });
    finish();
    expect(await reader).toBe(42);
    const events = diagnostics.snapshot().events;
    const provider = events.find((event) => event.stage === "provider" && event.phase === "start")!;
    const navigation = events.find((event) => event.stage === "navigation" && event.phase === "start")!;
    expect(events.find((event) => event.phase === "coalesced")).toMatchObject({ id: navigation.id, targetId: provider.id });
    expect(events.find((event) => event.stage === "provider-rpc" && event.phase === "start")).toMatchObject({ parentId: provider.id });
    expect(events).toHaveLength(7);
  });

  it("correlates two logical IPC readers with one owner/index execution and a completed index cache hit", async () => {
    const before = listingDiagnostics.snapshot().recorded;
    const pool = new NavigationQueryPool();
    const indexPool = new NavigationIndexReadPool(1000);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const index = { threads: [], directories: [] };
    const loadIndex = vi.fn(async () => { await gate; return index; });
    const load = vi.fn(async () => { await indexPool.read("fixture", loadIndex); return page; });
    const read = (consumerId: string, logical: number) => {
      const next = { ...request, diagnostic: { ...request.diagnostic!, logical,
        caller: logical === 2 ? "navigation/refresh" : request.diagnostic!.caller } };
      return listingDiagnostics.trace("ipc", { ...listingRequestFields(next), sender: 7 }, () => pool.read({ consumerId, request: next, load }));
    };
    const first = read("one", 1);
    const second = read("two", 2);
    finish();
    await Promise.all([first, second]);
    await read("one", 3);
    const events = eventsSince(before);
    expect(load).toHaveBeenCalledTimes(2);
    expect(loadIndex).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.stage === "ipc" && event.phase === "start")).toHaveLength(3);
    expect(events.filter((event) => event.stage === "owner-read" && event.phase === "start")).toHaveLength(2);
    const owner = events.find((event) => event.stage === "owner-page" && event.phase === "start")!;
    expect(events.find((event) => event.stage === "navigation" && event.phase === "coalesced")).toMatchObject({ targetId: owner.id });
    const indexStart = events.find((event) => event.stage === "index" && event.phase === "start")!;
    expect(events.find((event) => event.stage === "index" && event.phase === "cache-hit")).toMatchObject({ targetId: indexStart.id });
    expect(events.filter((event) => event.phase === "start" && event.stage === "navigation").map((event) => event.logical)).toEqual([1, 2, 3]);
    expect(events.find((event) => event.stage === "ipc")).toMatchObject({ origin: request.diagnostic!.origin, view: 1, effect: 2, reason: "turn", trigger: "turn/completed", invalidations: 2, caller: "scheduled/thread-lifecycle" });
    // Exact deterministic operation budget, independent of rows in the fixture.
    expect(events).toHaveLength(24);
    pool.release("one"); pool.release("two"); indexPool.invalidate("fixture");
  });

  it("records overtaken owner pages and cancellation separately from provider settlement", async () => {
    const before = listingDiagnostics.snapshot().recorded;
    const pool = new NavigationQueryPool();
    let finish!: (value: NavigationQueryPage) => void;
    const load = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(page);
    const first = pool.read({ consumerId: "a", request, load });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    pool.invalidateQueryOwner(undefined, "turn", "turn/completed");
    finish(page);
    await first;
    // The overtaken page is served to its reader, not loaded again.
    expect(load).toHaveBeenCalledTimes(1);
    const pending = pool.read({ consumerId: "b", request: { ...request, consumer: "star-map", query: { kind: "directory-index" } },
      load: () => new Promise((resolve) => { finish = resolve; }) });
    pool.release("b");
    await expect(pending).rejects.toThrow("cancelled");
    finish(page);
    await new Promise((resolve) => setImmediate(resolve));
    const events = eventsSince(before);
    const owner = events.find((event) => event.stage === "owner-page" && event.phase === "start")!;
    expect(events.filter((event) => event.phase === "overtaken"))
      .toEqual([expect.objectContaining({ stage: "owner-page", id: owner.id, reason: "owner-invalidated" })]);
    expect(events.some((event) => event.phase === "cancel" && event.targetId !== undefined)).toBe(true);
    expect(events.some((event) => event.stage === "navigation" && event.phase === "invalidate" && event.trigger === "turn/completed")).toBe(true);
    pool.release("a");
  });

  it("marks incoming Federation owner reads and remote viewer demand separately", async () => {
    const before = listingDiagnostics.snapshot().recorded;
    const pool = new NavigationQueryPool();
    await pool.read({ consumerId: "owner", scopeKey: "federation:fixture", request, load: async () => page });
    await pool.read({ consumerId: "viewer", request: { ...request, federationTarget: { scope: "remote", instanceId: "private-machine" } }, load: async () => page });
    const starts = eventsSince(before).filter((event) => event.stage === "navigation" && event.phase === "start");
    expect(starts.map((event) => event.source)).toEqual(["owner", "remote"]);
    expect(JSON.stringify(starts)).not.toContain("private-machine");
    pool.release("owner"); pool.release("viewer");
  });

  it("reads a renderer ring once per capture and bounds an unresponsive renderer", async () => {
    vi.useFakeTimers();
    try {
      const sendCommand = vi.fn().mockResolvedValueOnce({ result: { value: { events: [{ view: 1, phase: "effect" }] } } })
        .mockImplementationOnce(() => new Promise(() => {})).mockRejectedValueOnce(new Error("detached"));
      const target = { debugger: { sendCommand } } as unknown as HotCpuTarget;
      expect(await readRendererListingDiagnostics(target)).toMatchObject({ rendererListings: { events: [{ view: 1, phase: "effect" }] } });
      const timeout = readRendererListingDiagnostics(target);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await timeout).toMatchObject({ rendererListings: null });
      expect(await readRendererListingDiagnostics(target)).toMatchObject({ rendererListings: null });
      expect(sendCommand).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
