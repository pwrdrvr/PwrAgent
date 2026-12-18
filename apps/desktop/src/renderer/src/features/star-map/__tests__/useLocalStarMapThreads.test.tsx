import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { countNavigationStarMapFacets } from "@pwragent/shared/navigation-star-map-filters";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { useLocalStarMapThreads } from "../useLocalStarMapThreads";

function thread(id: string): NavigationThreadSummary {
  return { id, source: "codex", title: id, titleSource: "derived", linkedDirectories: [], inbox: { inInbox: false } };
}
function page(request: NavigationQueryRequest, ids: string[] = []): NavigationQueryPage {
  // The caller supplies one page; its opaque cursor must not slice that page a second time.
  return navigationQueryFixture({ ...request, cursor: undefined }, { threads: ids.map(thread) });
}

it("reads local pages and complete geometry without a snapshot, and releases all leases on close", async () => {
  let completeGeometry!: (page: NavigationQueryPage) => void;
  const geometry = new Promise<NavigationQueryPage>((resolve) => { completeGeometry = resolve; });
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (request.query.kind === "star-map-geometry") {
      if (request.cursor) return geometry;
      return { ...page(request), complete: false, nextCursor: "geometry-next" };
    }
    return { ...page(request, [request.cursor ? "later" : "first"]),
      counts: { total: 1000, active: 100, unread: 200, review: 100 },
      complete: Boolean(request.cursor), nextCursor: request.cursor ? undefined : "rows-next" };
  });
  const release = vi.fn().mockResolvedValue(undefined);
  const snapshot = vi.fn(() => { throw new Error("Legacy snapshot forbidden"); });
  const api = { getNavigationQueryPage: read, releaseNavigationQuery: release, getNavigationSnapshot: snapshot } as unknown as DesktopApi;
  const hook = renderHook(() => useLocalStarMapThreads({ desktopApi: api, enabled: true, filters: {}, demandedIdentities: [] }));
  await waitFor(() => expect(hook.result.current.threads.map((row) => row.id)).toEqual(["first"]));
  expect(hook.result.current.geometryReady).toBe(false);
  expect(hook.result.current.counts?.total).toBe(1000);
  await act(async () => completeGeometry(page({ protocol: 2, consumer: "star-map", query: { kind: "star-map-geometry" } })));
  await waitFor(() => expect(hook.result.current.geometryReady).toBe(true));
  await act(() => hook.result.current.loadMore());
  expect(hook.result.current.threads.map((row) => row.id)).toEqual(["first", "later"]);
  expect(snapshot).not.toHaveBeenCalled();
  hook.unmount();
  expect(release.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it("resolves more than one selector batch without dropping demanded cards", async () => {
  const read = vi.fn(async (request: NavigationQueryRequest) => page(request,
    request.query.kind === "exact" ? request.query.identities.map((ref) => ref.threadId) : []));
  const api = { getNavigationQueryPage: read } as unknown as DesktopApi;
  const identities = Array.from({ length: 105 }, (_, index) => ({ backend: "codex" as const, threadId: String(index) }));
  const hook = renderHook(() => useLocalStarMapThreads({ desktopApi: api, enabled: true, filters: {}, demandedIdentities: identities }));
  await waitFor(() => expect(hook.result.current.threads).toHaveLength(105));
  const queries = read.mock.calls.map(([request]) => request).filter((request) => request.query.kind === "exact");
  expect(queries).toHaveLength(2);
  expect(queries[0]?.deadlineAt).toBe(queries[1]?.deadlineAt);
});

it("does not refresh metadata for streamed token updates", async () => {
  let notify!: (event: AgentEvent) => void;
  const read = vi.fn(async (request: NavigationQueryRequest) => page(request));
  const api = { getNavigationQueryPage: read, onAgentEvent: (listener: typeof notify) => { notify = listener; return () => undefined; } } as unknown as DesktopApi;
  renderHook(() => useLocalStarMapThreads({ desktopApi: api, enabled: true, filters: {}, demandedIdentities: [] }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => {
    for (let index = 0; index < 10; index += 1) {
      notify({ backend: "codex", notification: { method: "thread/tokenUsage/updated", params: { threadId: "thread" } } } as AgentEvent);
    }
  });
  expect(read).toHaveBeenCalledTimes(2);
});

it("retains last complete facets and counts while reactionFilter reloads in flight", async () => {
  let resolveReload!: (next: NavigationQueryPage) => void;
  let starMapReads = 0;
  const initialFacets = {
    ...countNavigationStarMapFacets([], {}),
    active: 2,
    unread: 1,
    attentionReactions: [{ emoji: "🔥", count: 2 }, { emoji: "👀", count: 1 }],
  };
  const updatedFacets = {
    ...countNavigationStarMapFacets([], {}),
    active: 1,
    unread: 0,
    attentionReactions: [{ emoji: "🔥", count: 2 }, { emoji: "👀", count: 1 }],
  };
  const read = vi.fn(async (request: NavigationQueryRequest) => {
    if (request.query.kind !== "star-map") return page(request);
    starMapReads += 1;
    if (starMapReads === 1) {
      return {
        ...page(request, ["a", "b"]),
        counts: { total: 2, active: 2, unread: 1, review: 1 },
        facets: initialFacets,
      };
    }
    return await new Promise<NavigationQueryPage>((resolve) => {
      resolveReload = resolve;
    });
  });
  const api = { getNavigationQueryPage: read } as unknown as DesktopApi;
  const filters = {};
  const demandedIdentities: [] = [];
  const hook = renderHook(
    ({ reactions }: { reactions?: NavigationReactionFilter }) =>
      useLocalStarMapThreads({ desktopApi: api, enabled: true, filters, reactions, demandedIdentities }),
    { initialProps: { reactions: undefined as NavigationReactionFilter | undefined } },
  );
  await waitFor(() => expect(hook.result.current.facets).toEqual(initialFacets));
  expect(hook.result.current.counts?.active).toBe(2);

  // Trigger a reactionFilter reload whose IPC promise stays pending.
  hook.rerender({ reactions: { include: ["🔥"] } });
  await waitFor(() => expect(starMapReads).toBe(2));
  expect(hook.result.current.facets).toEqual(initialFacets);
  expect(hook.result.current.counts?.active).toBe(2);

  // Once the replacement page resolves, facets update cleanly.
  await act(async () => {
    resolveReload({
      ...page({ protocol: 2, consumer: "star-map", query: { kind: "star-map", filters, reactions: { include: ["🔥"] } } }, ["a"]),
      counts: { total: 2, active: 1, unread: 0, review: 0 },
      facets: updatedFacets,
    });
  });
  await waitFor(() => expect(hook.result.current.facets).toEqual(updatedFacets));
  expect(hook.result.current.counts?.active).toBe(1);

  // A live non-complete (`checking`) page clears retained facets honestly.
  hook.rerender({ reactions: { exclude: ["🔥"] } });
  await waitFor(() => expect(starMapReads).toBe(3));
  await act(async () => {
    resolveReload({
      ...page({ protocol: 2, consumer: "star-map", query: { kind: "star-map", filters, reactions: { exclude: ["🔥"] } } }, []),
      coverage: { state: "checking" },
      facets: updatedFacets,
    });
  });
  await waitFor(() => expect(hook.result.current.facets).toBeUndefined());
  expect(hook.result.current.counts).toBeUndefined();
  hook.unmount();
});
