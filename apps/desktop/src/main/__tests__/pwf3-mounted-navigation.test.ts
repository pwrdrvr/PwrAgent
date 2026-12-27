import { createHash } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type {
  FederationNavigationPageRequest, NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { threadListNotice, threadListRefreshNotice } from "../federation/pwf3-thread-list-feed";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { network } from "./helpers/pwf3-desktop-network";

const target = { scope: "remote" as const, instanceId: "owner" };
const ref = (threadId: string) => buildFederatedThreadRef({ backend: "codex", instanceId: "owner", threadId });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function mounted(routed: boolean, size: number, version?: number, answer = (page: NavigationQueryPage) => page) {
  const graph = await network(routed, false, undefined, undefined, version);
  const store = new NavigationQueryStore();
  // Distinct titles and repeated project metadata put 94 rows near the
  // observed 144 KB raw / 33 KB compressed frame without copying any content.
  const rows = Array.from({ length: size + 1 }, (_, i): NavigationThreadSummary => ({
    id: String(i), source: "codex", titleSource: "explicit",
    title: Array.from({ length: 8 }, (_, j) => createHash("sha256").update(i + "/" + j).digest("base64")).join(""),
    updatedAt: i + 1, inbox: { inInbox: true },
    linkedDirectories: [{ id: "dir", kind: "local", label: "project", path: "/" + "directory/".repeat(98) }],
  }));
  let observedAt = 0;
  Object.assign(graph.owner.desktop.backend, {
    getNavigationQueryPage: async (request: NavigationQueryRequest) => answer(await store.readPage({
      scopeKey: "viewer", request,
      loadIndex: async () => ({
        observedAt: ++observedAt, coverage: { state: "complete" }, directories: [], threads: rows.slice(),
      }),
    })),
  });
  // Measure the owner's encoded RPC_OK frames, before record sealing.
  // On a routed connection this is the owner-to-gateway link.
  const frames: { bytes: number; raw?: number; compressed?: boolean }[] = [];
  graph.last.server.observeFrames({
    selected() {}, received() {},
    sent(lane, type, bytes, _method, meta) {
      if (lane === 2 && type === 2) frames.push({ bytes, raw: meta?.uncompressedBytes, compressed: meta?.compressed });
    },
  });
  const received: number[] = [];
  const backend = {
    async getNavigationQueryPage(request: FederationNavigationPageRequest) {
      const page = await graph.backend.getNavigationQueryPage(request);
      received.push(page.entries.length);
      return page;
    },
  };
  const problems = vi.fn();
  const archived: Pick<NavigationThreadSummary, "id" | "source">[] = [];
  let trailing: (() => void) | undefined;
  const cache = new RemoteThreadSummaryCache({
    peers: () => [{ target, label: "owner", capabilities: ["thread_navigation", "event_subscriptions", "navigation_group_invalidations"] }],
    peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
    fetchSnapshot: vi.fn(), fetchArchivedThreads: async () => archived, onPinnedRefreshProblem: problems,
    fetchPinnedSnapshot: (_peer, keys, options, state) => readFederationPinnedSnapshot(backend, keys, options, state, true, true),
    setTimeout(callback, ms) {
      if (ms === 1_000) trailing = callback;
      return {} as ReturnType<typeof setTimeout>;
    },
    clearTimeout() {},
  });
  onTestFinished(() => cache.dispose());
  const pins = rows.slice(0, size - 1).map(row => ({ ref: ref(row.id), addedAt: 1, instanceLabel: "owner" }));
  const watched = [ref(String(size - 1))];
  cache.readPinnedThreads(pins);
  await tick();
  cache.resolveWatchedThreads(watched);
  await tick();
  const check = () => {
    expect(problems).not.toHaveBeenCalled();
    const seen = [...cache.readPinnedThreads(pins).threads, ...cache.resolveWatchedThreads(watched, { cacheOnly: true })];
    expect(new Map(seen.map(row => [row.id, row.title]))).toEqual(new Map(rows.slice(0, size).map(row => [row.id, row.title])));
    expect(new Map(cache.cachedRemoteThreads().map(row => [row.id, row.title])))
      .toEqual(new Map(rows.slice(0, -1).map(row => [row.id, row.title])));
    expect(graph.legacy).not.toHaveBeenCalled();
  };
  check();
  const cold = frames.at(-1)!;
  const notice = (i: number) => cache.invalidate("owner", threadListNotice("owner", {
    backend: "codex", sourceMethod: "thread/name/updated", threadId: rows[i]!.id,
  }));
  return {
    cold, frames, received, rows, notice, check, flush: () => trailing?.(),
    archived, read: () => cache.readPinnedThreads(pins), reconnect: graph.relinkOwner, gateway: graph.gateway,
    invalidate: () => cache.invalidate("owner"),
    async refresh(i?: number) {
      frames.length = received.length = 0;
      if (i === undefined) cache.invalidate("owner", threadListRefreshNotice("owner"));
      else {
        rows[i] = { ...rows[i]!, title: rows[i]!.title + "+" };
        notice(i);
      }
      await tick();
      trailing?.();
      await tick();
      check();
    },
  };
}

it.each([false, true])("sends only changed mounted rows across a PWF3 workspace refresh (gateway %s)", async routed => {
  const { cold, frames, received, refresh } = await mounted(routed, 94);
  expect(cold.compressed).toBe(true);
  expect(cold.raw).toBeGreaterThan(140_000);
  expect(cold.bytes).toBeGreaterThan(30_000);
  await refresh(94); // A known non-member's rename cannot affect the group.
  expect(frames).toHaveLength(0);
  await refresh(); // An unscoped notice still has to check with the owner.
  expect(received).toEqual([0]);
  expect(frames[0]!.bytes).toBeLessThan(2_048);
  for (const i of [0, 93, 1, 93]) {
    await refresh(i);
    expect(received).toEqual([1]);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.bytes).toBeLessThan(2_048);
  }
});

it.each([
  { version: 11, routed: true }, // 1.6.41
  { version: 15, routed: false }, // 1.6.43 and 1.6.44
  { version: 17, routed: false },
  { version: 17, routed: true },
])("keeps complete revalidation and full changes on a v$version owner (gateway $routed)", async ({ version, routed }) => {
  const { received, refresh } = await mounted(routed, 6, version);
  await refresh();
  expect(received).toEqual([0]);
  await refresh(5);
  expect(received).toEqual([6]);
});

it("revalidates a changed continuation without retransmitting a stable head or losing descendants", async () => {
  const { rows, received, refresh } = await mounted(true, 3);
  rows.splice(3, 0, ...Array.from({ length: 100 }, (_, i) => ({
    ...rows[0]!, id: "child-" + i, parentThreadId: "0", title: "child " + i,
  })));
  await refresh();
  // The expanded subscription must recheck the newly discovered children.
  expect(received).toEqual([100, 3, 0]);
  await refresh(2);
  expect(received).toEqual([0, 1]);
  await refresh(3);
  expect(received).toEqual([1, 0]);
});

it("keeps the unchanged tail when an edit moves the first page's byte boundary", async () => {
  const { rows, received, frames, refresh } = await mounted(true, 3);
  const directory = { id: "dir", kind: "local" as const, label: "project", path: "/" + "directory/".repeat(241) };
  rows.splice(3, 0, ...Array.from({ length: 160 }, (_, i) => ({
    ...rows[0]!, id: "child-" + i, parentThreadId: "0", title: rows[i % 3]!.title + i,
    linkedDirectories: [directory],
  })));
  await refresh();
  const first = received[0]!;
  expect(first).toBeLessThan(100);
  expect(received).toHaveLength(4); // Three pages, then the expanded subscription's check.
  const initial = rows[3]!;
  rows[3] = { ...initial, linkedDirectories: [directory, { ...directory, id: "two" }, { ...directory, id: "three" }] };
  await refresh(3);
  // The page got shorter. Only the changed row and the row displaced
  // across each boundary may travel again, without extra round trips.
  expect(received[0]).toBe(1);
  expect(received[1]).toBeGreaterThan(0);
  expect(received.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(3);
  expect(received).toHaveLength(3);
  expect(frames.reduce((sum, frame) => sum + frame.bytes, 0)).toBeLessThan(4_096);
  await refresh(3);
  expect(received).toEqual([1, 0, 0]);
  rows[3] = initial;
  await refresh(3);
  expect(received).toHaveLength(3);
  expect(received.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(3);
});

it("publishes the latest watched title after a burst inside a single mounted refresh window", async () => {
  const { rows, frames, received, notice, flush, check } = await mounted(false, 8);
  frames.length = received.length = 0;
  for (let i = 0; i < 24; i++) {
    rows[7] = { ...rows[7]!, title: "edit " + i };
    notice(7);
    await tick();
  }
  flush();
  await tick();
  check();
  expect(received).toEqual([1, 1]);
  expect(frames.reduce((total, frame) => total + frame.bytes, 0)).toBeLessThan(4_096);
});

it("requires separate archive proof when a patch removes a pin and shifts the surviving rows", async () => {
  const { rows, received, archived, invalidate, read } = await mounted(true, 6);
  received.length = 0;
  const removed = rows.shift()!;
  invalidate();
  await tick();
  expect(received).toEqual([0]);
  expect(read().archived).toEqual([]);
  expect(read().threads.map(row => row.id)).toEqual(["0", "1", "2", "3", "4"]);
  archived.push(removed);
  invalidate();
  await tick();
  expect(read().archived).toEqual([ref("0")]);
  expect(read().threads.map(row => row.id)).toEqual(["1", "2", "3", "4"]);
});

it("rebuilds a mounted page on a new owner link before using deltas again", async () => {
  const { received, refresh, reconnect } = await mounted(true, 6);
  await reconnect();
  await refresh(1);
  expect(received).toEqual([6]);
  await refresh(2);
  expect(received).toEqual([1]);
});

it("falls back to the complete proof when a relay's next link drops to v17", async () => {
  const { received, refresh, reconnect, gateway } = await mounted(true, 6);
  // Keep the viewer link and its previous advertisement while the other
  // session negotiates a lower version.
  gateway!.carrier.profiles = new Map(gateway!.carrier.profiles).set(2, 17);
  await reconnect();
  await refresh();
  expect(received).toEqual([0]);
  await refresh(5);
  expect(received).toEqual([6]);
});

it("recovers when a downgraded relay reaches an owner refusing unchanged answers", async () => {
  let refused = 0;
  const { received, refresh, reconnect, gateway } = await mounted(true, 6, undefined, page => {
    if (page.unchanged) {
      refused++;
      throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
    }
    return page;
  });
  gateway!.carrier.profiles = new Map(gateway!.carrier.profiles).set(2, 17);
  await reconnect();
  await refresh();
  expect(received).toEqual([6]);
  await refresh();
  expect(received).toEqual([6]);
  expect(refused).toBe(1);
  await refresh(5);
  expect(received).toEqual([6]);
});
