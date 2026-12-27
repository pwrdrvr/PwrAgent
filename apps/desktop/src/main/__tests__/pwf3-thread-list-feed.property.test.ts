import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ownerEvent, THREAD_LIST_MAX_CHANGES, THREAD_LIST_NOTICE_LIMITS, type OwnerEvent, type ThreadListChange } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { navigationInvalidationForLocalEvent } from "../federation/navigation-invalidation";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { ThreadListFeed, THREAD_LIST_WINDOW_MS, threadListNotice } from "../federation/pwf3-thread-list-feed";

type Marker = Extract<OwnerEvent, { interest: "thread_list" }>;
type Notice = Extract<AgentEvent["notification"], { method: "navigation/invalidated" }>["params"];
const event = (method: string, params: object, backend = "codex") => ({ backend, notification: { method, params } }) as AgentEvent;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function feed(wanted = () => true) {
  const markers: { at: number; marker: Marker }[] = [];
  const start = Date.now();
  // Everything a viewer sees crosses the wire schema.
  const list = new ThreadListFeed(marker => markers.push({
    at: Date.now() - start, marker: decodeValue(ownerEvent, encodeValue(ownerEvent, marker)) as Marker,
  }), wanted);
  return { list, markers };
}

const revisions = { version: 1 as const, repository: "r".repeat(43), descriptor: "d".repeat(43) };
const directoryGitChanges = [{ key: "dir", revisions }];
const rows = [{ backend: "codex" as const, threadId: "T" }];

describe("the wire change", () => {
  // The record names every field of the notice, so a new one fails to compile
  // here until the wire carries it.
  const complete: Required<Omit<Notice, "reconciliationDiagnostic">> = {
    sourceMethod: "navigation/liveIndex/reconciled", ciWatchMarksChanged: false, directoryKey: "dir", directoryGitRevisions: revisions,
    directoryGitBackend: "all", directoryGitChanges, reconciledRows: { backend: "all", rows, directoryGitChanges },
    reconciledDirectories: { backend: "codex", directoryKeys: ["dir"], rows, directoryGitChanges },
    threadId: "T", threadIds: ["T", "U"], settled: true, sidebarEnrichmentRows: rows, automationId: "a", runId: "r",
  };

  it("carries every field of a navigation notice to the viewer", () => {
    const { list, markers } = feed();
    const local: AgentEvent = { ...event("navigation/invalidated", { ...complete, worktreePath: "/tree" }, "acp:grok"),
      navigationDirectoryScope: { version: 1, directoryKeys: ["dir"] } };
    list.push(local);
    expect(threadListNotice("owner", markers[0]!.marker.changes![0]!)).toEqual({ ...local, federationTarget: { scope: "remote", instanceId: "owner" } });
  });

  it.each([
    ["turn/completed", { threadId: "T", turnId: "t", turn: { output: [{ text: "secret" }] } }],
    ["thread/name/updated", { threadId: "T", threadName: "secret" }],
    ["thread/turnQueue/updated", { threadId: "T", queueEntryId: "secret", status: "queued" }],
    ["thread/started", { thread: { id: "T", preview: "secret" } }],
  ])("matches the legacy notice for %s and holds no thread content", (method, params) => {
    const { list, markers } = feed();
    const local = event(method, params);
    list.push(local);
    const { federationTarget: _, ...notice } = threadListNotice("owner", markers[0]!.marker.changes![0]!)!;
    expect(notice).toEqual(JSON.parse(JSON.stringify(navigationInvalidationForLocalEvent(local))));
    expect(JSON.stringify(markers)).not.toContain("secret");
  });

  it("asks for a full refresh when the wire cannot carry a field", () => {
    const { list, markers } = feed();
    list.push(event("navigation/invalidated", { sourceMethod: "x", threadId: "T", future: true }));
    expect(markers.map(({ marker }) => marker)).toEqual([{ interest: "thread_list", partial: true }]);
  });
});

describe("coalescing", () => {
  it("keeps a Settle when the marker overflows, because it also ends messaging bindings", () => {
    const { list, markers } = feed();
    list.push(event("turn/started", { threadId: "first" }));
    list.push(event("thread/settled/updated", { threadId: "early", settledAt: 1 }));
    for (let i = 0; i < THREAD_LIST_MAX_CHANGES * 2; i++) list.push(event("turn/started", { threadId: String(i) }));
    list.push(event("thread/settled/updated", { threadId: "late", settledAt: 1 }));
    vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS);
    expect(markers).toHaveLength(2);
    expect(markers[1]!.marker.partial).toBe(true);
    expect(markers[1]!.marker.changes!.map(({ threadId }) => threadId)).toEqual(["early", "late"]);
  });

  // Oracle: the plain set of settled threads. No other notice ends their bindings.
  it("names every settled thread, however many settle at once, in markers that fit a frame", () => {
    const settle = fc.record({
      wait: fc.constantFrom(0, 0, 1, THREAD_LIST_WINDOW_MS),
      threads: fc.constantFrom(1, 400, THREAD_LIST_NOTICE_LIMITS.threadIds),
      rows: fc.constantFrom(0, 1, THREAD_LIST_MAX_CHANGES + 1),
      path: fc.constantFrom("/tree", "/木".repeat(1_000)),
    });
    fc.assert(fc.property(fc.array(settle, { minLength: 1, maxLength: 6, size: "max" }), steps => {
      const { list, markers } = feed();
      const settled = new Set<string>();
      for (const [step, { wait, threads, rows: moved, path }] of steps.entries()) {
        vi.advanceTimersByTime(wait);
        const threadIds = Array.from({ length: threads }, (_, i) => `${step}-${String(i).padStart(34, "0")}`);
        for (const id of threadIds) settled.add(id);
        list.push(event("thread/settled/updated", { threadIds, settledAt: 1 }));
        for (let i = 0; i < moved; i++) list.push(event("navigation/threadGitWorkingState/updated", { threadId: String(i), worktreePath: path + i }));
      }
      vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS * 12);
      expect(new Set(markers.flatMap(({ marker }) => marker.changes ?? []).flatMap(change => change.settled ? change.threadIds ?? [] : []))).toEqual(settled);
      for (const { marker } of markers) expect(encodeCbor(encodeValue(ownerEvent, marker)).length).toBeLessThan(56 * 1024);
      expect(vi.getTimerCount()).toBe(0);
      list.dispose();
    }), { numRuns: 20 });
  });

  it("keeps a provider's catalog change when the marker overflows, because no row stands for it", () => {
    const { list, markers } = feed();
    list.push(event("turn/started", { threadId: "first" }));
    list.push(event("backend/acpRuntimeCapabilities/updated", { backend: "acp:grok" }, "acp:grok"));
    for (let i = 0; i < THREAD_LIST_MAX_CHANGES * 2; i++) list.push(event("turn/started", { threadId: String(i) }));
    list.push(event("backend/providerStatus/updated", { backend: "acp:antigravity" }, "acp:antigravity"));
    // Only Antigravity reports its catalog through its status.
    list.push(event("backend/providerStatus/updated", { backend: "codex" }));
    vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS);
    expect(markers[1]!.marker.partial).toBe(true);
    expect(markers[1]!.marker.changes!.map(change => threadListNotice("owner", change)!.notification)).toEqual(
      ["acp:grok", "acp:antigravity"].map(backend => ({ method: "backend/acpRuntimeCapabilities/updated", params: { backend } })));
  });

  it("projects nothing while no viewer watches, and nothing after disposal", () => {
    let watched = false;
    const { list, markers } = feed(() => watched);
    const local = event("thread/name/updated", { get threadId() { throw new Error("read without a viewer"); } });
    expect(() => list.push(local)).not.toThrow();
    watched = true;
    list.push(event("turn/started", { threadId: "T" }));
    list.push(event("turn/completed", { threadId: "T" }));
    list.dispose();
    vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS * 2);
    expect(markers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Oracle: the plain list of changes, each due one window after it happened.
  it("announces every change within one window, in bounded markers", () => {
    const step = fc.record({
      wait: fc.constantFrom(0, 0, 0, 1, THREAD_LIST_WINDOW_MS - 1, THREAD_LIST_WINDOW_MS, THREAD_LIST_WINDOW_MS * 3),
      method: fc.constantFrom("turn/started", "turn/completed", "thread/name/updated", "thread/settled/updated"),
      // Bursts of new threads reach the cap. Repeats exercise deduplication.
      threads: fc.oneof(fc.constant([0, 1]), fc.integer({ min: 0, max: 3 }).map(i => [i, 1]), fc.constant([10, THREAD_LIST_MAX_CHANGES + 1])),
    });
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 12, size: "max" }), steps => {
      const { list, markers } = feed();
      const start = Date.now();
      const emitted: { at: number; method: string; threadId: string }[] = [];
      for (const { wait, method, threads: [first, count] } of steps) {
        vi.advanceTimersByTime(wait);
        for (let i = first!; i < first! + count!; i++) {
          emitted.push({ at: Date.now() - start, method, threadId: String(i) });
          list.push(event(method, { threadId: String(i), ...(method === "thread/settled/updated" && { settledAt: 1 }) }));
        }
      }
      vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS);
      const names = (marker: Marker, method: string, threadId: string) =>
        marker.changes?.some((change: ThreadListChange) => change.sourceMethod === method && change.threadId === threadId);
      for (const { at, method, threadId } of emitted) {
        expect(markers.some(({ at: sent, marker }) => sent >= at && sent <= at + THREAD_LIST_WINDOW_MS
          && (marker.partial || names(marker, method, threadId)))).toBe(true);
      }
      markers.forEach(({ at, marker }, i) => {
        expect(marker.changes?.length ?? 0).toBeLessThanOrEqual(THREAD_LIST_MAX_CHANGES);
        if (i) expect(at - markers[i - 1]!.at).toBeGreaterThanOrEqual(THREAD_LIST_WINDOW_MS);
      });
      list.dispose();
    }), { numRuns: 60 });
  });
});

it.each([16, 32, 64])("sends each of %i viewers one marker per window, however many threads change", async n => {
  let notify!: (local: AgentEvent) => void;
  const sources: { follow(after: object, signal: AbortSignal, ack: () => void, deliver: (update: { event: Marker }) => void, expired: () => void): void }[] = [];
  const publisher = createDesktopEventPublisher({
    owner: "owner", authorized: () => true, registry: { onEvent: listener => { notify = listener; return () => {}; } },
    server: { register: (_viewer, _target, source) => { sources.push(source as never); return () => {}; } },
  });
  const life = new AbortController();
  const delivered: Marker[] = [];
  for (let i = 0; i < n; i++) {
    const { snapshot } = await publisher.capture("viewer-" + i, { topic: "owner", scope: { owner: "owner", interest: "thread_list" } },
      life.signal, life.signal, async () => ({ interest: "thread_list" }));
    sources[i]!.follow(snapshot, life.signal, () => {}, ({ event: marker }) => { delivered.push(marker); }, () => { throw new Error("gap"); });
  }
  // A turn starts on every thread, twice within one window.
  for (let burst = 0; burst < 2; burst++) for (let i = 0; i < n; i++) notify(event("turn/started", { threadId: String(i) }));
  vi.advanceTimersByTime(THREAD_LIST_WINDOW_MS * 4);
  // The first change leaves at once. The rest share the next marker.
  expect(delivered).toHaveLength(2 * n);
  expect(delivered.every(({ partial }) => !partial)).toBe(true);
  expect(new Set(delivered.slice(n).flatMap(({ changes }) => changes!.map(({ threadId }) => threadId))).size).toBe(n);
  publisher.dispose();
});
