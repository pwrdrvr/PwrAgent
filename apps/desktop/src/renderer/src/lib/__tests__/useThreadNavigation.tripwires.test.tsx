import "@testing-library/jest-dom/vitest";
import { useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationSnapshot,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { act, renderHook, waitFor } from "../../test/phase-probes";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { navigationOwnerApiFixture, type NavigationOwnerFixtureApi } from "../../test/navigation-owner-api-fixture";
import { useComposerDraftStore } from "../../features/composer/useComposerDraftStore";
import { rendererBoundaryTripwire } from "../boundary-tripwire";
import { threadSummaryIdentityKey } from "../federated-thread-events";
import { useThreadNavigation } from "../useThreadNavigation";

function makePr(number: number, lifecycleState: PrSummary["lifecycleState"]): PrSummary {
  return {
    provider: "github.com",
    org: "example",
    repo: "project",
    number,
    state: lifecycleState === "merged" ? "merged" : "passing",
    lifecycleState,
    url: `https://github.com/example/project/pull/${number}`,
  };
}

describe("useThreadNavigation tripwire wiring", () => {
  afterEach(() => {
    rendererBoundaryTripwire.clear();
  });

  it("fires stale-read-overwrite when a live PR update regresses a merged PR back to open and stays silent on unrelated non-cache updates", async () => {
    rendererBoundaryTripwire.clear();
    let ownerThread: NavigationThreadSummary = {
      id: "thread-tripwire-1",
      title: "Tripwire fixture",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      threadStatus: "idle",
      inbox: { inInbox: false },
      updatedAt: 5_000,
      prs: [makePr(77, "merged")],
    };
    const threadKey = threadSummaryIdentityKey(ownerThread);
    const snapshot = (): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: 5_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [ownerThread],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    });
    const listeners = new Set<(event: AgentEvent) => void>();
    const api: NavigationOwnerFixtureApi = {
      readPopulation: async () => snapshot(),
      getNavigationQueryPage: vi.fn(async (request) => navigationQueryFixture(request, snapshot())),
      getNavigationSelectedDetail: () => new Promise(() => undefined),
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const emit = (event: AgentEvent) => {
      act(() => {
        for (const listener of listeners) listener(event);
      });
    };

    const { result, unmount } = renderHook(() => {
      const composerDraftStore = useComposerDraftStore();
      const ownerApi = useMemo(() => navigationOwnerApiFixture(api), []);
      return useThreadNavigation(ownerApi, { composerDraftStore });
    });

    try {
      await waitFor(() => expect(result.current.threads.map(threadSummaryIdentityKey)).toEqual([threadKey]));
      expect(rendererBoundaryTripwire.snapshot().total).toBe(0);

      // 1. Switch browse mode away and back (serving a cached lens page that
      // does not overwrite the live row), then emit a live thread/name/updated
      // event: restoredFromCache must NOT leak onto the later live update.
      act(() => {
        result.current.setBrowseMode("recents");
      });
      await waitFor(() => expect(result.current.browseMode).toBe("recents"));
      act(() => {
        result.current.setBrowseMode("inbox");
      });
      await waitFor(() => expect(result.current.browseMode).toBe("inbox"));
      ownerThread = { ...ownerThread, title: "Renamed fixture" };
      emit({
        backend: "codex",
        notification: {
          method: "thread/name/updated",
          params: { threadId: ownerThread.id, threadName: "Renamed fixture" },
        },
      });
      await waitFor(() => expect(result.current.threads[0]?.title).toBe("Renamed fixture"));
      expect(rendererBoundaryTripwire.snapshot().total).toBe(0);

      // 2. Emit a thread/pullRequests/updated regression (merged -> open) and
      // confirm useThreadNavigation's committed effect records stale-read-overwrite.
      ownerThread = { ...ownerThread, prs: [makePr(77, "open")] };
      emit({
        backend: "codex",
        notification: {
          method: "thread/pullRequests/updated",
          params: { threadId: ownerThread.id, prs: [makePr(77, "open")] },
        },
      });
      await waitFor(() => expect(rendererBoundaryTripwire.snapshot().countsByKind["stale-read-overwrite"]).toBe(1));
      expect(rendererBoundaryTripwire.snapshot().events[0]).toMatchObject({
        kind: "stale-read-overwrite",
        surface: "renderer",
        reason: "stale-page-regression",
        detailCode: "pr-lifecycle",
        count: 1,
      });
    } finally {
      unmount();
    }
  });
});
