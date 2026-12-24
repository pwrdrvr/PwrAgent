import { act, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationDirectorySummary,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import {
  NavigationWindowQueries,
  prepareNavigationDemand,
} from "../navigation-window-queries";
import { useNavigationSelectedDetail } from "../useNavigationSelectedDetail";
import {
  indexLoadedDirectoryRows,
  indexLoadedThreadRows,
  type NavigationLoadedRows,
} from "../navigation-loaded-rows";
import { reconcileLoadedNavigationRows } from "../useThreadNavigation";

function directoryRequest(key: string): NavigationQueryRequest {
  return {
    protocol: 2,
    inventory: "owner",
    consumer: "main-sidebar",
    query: { kind: "directory", directoryKey: key, roots: "unpinned" },
    pageSize: 50,
  };
}

function directoryPage(key: string, countsRevision: string): NavigationQueryPage {
  return {
    protocol: 2, queryKey: `directory:${key}`, generation: "generation", ownerEpoch: "owner", countsRevision,
    counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
    entries: [], directories: [], complete: true,
  };
}

describe("navigation window and detail recompute bounds", () => {
  it.each(["local", "peer"] as const)("refreshes %s selected detail for an Auto-fix-only watch notice", async (scope) => {
    const owner = scope === "peer" ? { scope: "remote" as const, instanceId: "owner" } : undefined;
    const ref = { backend: "codex" as const, threadId: "selected", ...(owner ? { ownerInstanceId: owner.instanceId } : {}) };
    let receive: ((event: AgentEvent) => void) | undefined;
    const base: Omit<NavigationSelectedDetailResponse, "revision"> = {
      protocol: 2, ref, readiness: "ready", identity: "present",
      thread: { source: ref.backend, id: ref.threadId, title: "Selected", titleSource: "explicit",
        linkedDirectories: [], inbox: { inInbox: false } },
    };
    const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
      .mockResolvedValueOnce({ ...base, revision: "before" })
      .mockResolvedValueOnce({ ...base, revision: "after" });
    const api: DesktopApi = { getNavigationSelectedDetail: read,
      onAgentEvent: (callback) => { receive = callback; return () => { receive = undefined; }; } };
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref, federationTarget: owner }));
    try {
      await act(async () => {});
      expect(result.current.state?.detail?.revision).toBe("before");
      const params = { threadId: ref.threadId, ciWatchMarksChanged: false as const };
      const notification: AgentEvent["notification"] = owner
        ? { method: "navigation/invalidated", params: { ...params, sourceMethod: "thread/prWatches/updated" } }
        : { method: "thread/prWatches/updated", params: { ...params, backend: ref.backend } };
      await act(async () => {
        receive?.({ backend: ref.backend, notification, federationTarget: owner });
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(result.current.state?.detail?.revision).toBe("after");
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("batches subscriber notifications in setPreparedDemand and setVisible(true)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 12 }), (resourceCount) => {
        const api: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery"> = {
          getNavigationQueryPage: vi.fn(() => new Promise<NavigationQueryPage>(() => {})),
          releaseNavigationQuery: vi.fn(async () => undefined),
        };
        const controller = new NavigationWindowQueries(api, { view: 1, effect: 1 });
        let notifications = 0;
        const unsubscribe = controller.subscribe(() => {
          notifications += 1;
        });
        try {
          controller.setVisible(true);
          notifications = 0;

          const requests = new Map<string, NavigationQueryRequest>();
          for (let i = 0; i < resourceCount; i += 1) {
            requests.set(`directory:dir-${i}`, directoryRequest(`dir-${i}`));
          }
          controller.setPreparedDemand(prepareNavigationDemand(requests));
          // One batched publish for all N added resources, not N + 1.
          expect(notifications).toBe(1);

          controller.setVisible(false);
          notifications = 0;
          controller.setVisible(true);
          // One batched publish on visibility restore, not N + 1.
          expect(notifications).toBe(1);
        } finally {
          unsubscribe();
          controller.dispose();
        }
      }),
      { numRuns: 5, examples: [[1], [8]] },
    );
  });

  // Every publish re-renders the shell. The number of publishes for one refresh
  // must follow its duration, not how many collections the sidebar shows.
  it("coalesces the settled reads of one refresh without withholding a page or its completion", async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.integer({ min: 0, max: 400 }), { minLength: 1, maxLength: 28 }),
          async (latencies) => {
            const requests = new Map(latencies.map((_, i) => [`directory:dir-${i}`, directoryRequest(`dir-${i}`)] as const));
            const landed = new Map<string, number>();
            let revision = "before";
            const api: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery"> = {
              getNavigationQueryPage: vi.fn(async (request: NavigationQueryRequest) => {
                const key = request.query.kind === "directory" ? request.query.directoryKey : "";
                const countsRevision = revision;
                if (revision === "after") {
                  await new Promise((resolve) => setTimeout(resolve, latencies[Number(key.slice(4))]));
                  landed.set(`directory:${key}`, Date.now());
                }
                return directoryPage(key, countsRevision);
              }),
              releaseNavigationQuery: vi.fn(async () => undefined),
            };
            const controller = new NavigationWindowQueries(api, { view: 1, effect: 1 });
            try {
              controller.setPreparedDemand(prepareNavigationDemand(requests));
              await vi.advanceTimersByTimeAsync(0);
              const shown = (id: string) => controller.getSnapshot().resources.get(id);
              for (const id of requests.keys()) expect(shown(id)?.state.page?.countsRevision).toBe("before");

              const publishedAt = new Map<string, number>();
              let publishes = 0;
              controller.subscribe(() => {
                publishes += 1;
                for (const id of requests.keys()) {
                  if (shown(id)?.state.page?.countsRevision === "after" && !publishedAt.has(id)) publishedAt.set(id, Date.now());
                }
              });
              revision = "after";
              const startedAt = Date.now();
              let completed = false;
              const refresh = controller.refresh().then(() => {
                completed = true;
                // A caller that awaits the refresh reads its result at once.
                for (const id of requests.keys()) {
                  expect(shown(id)?.state.page?.countsRevision).toBe("after");
                  expect(shown(id)?.loading).toBe(false);
                }
              });
              expect(publishes).toBe(1);
              while (!completed) await vi.advanceTimersByTimeAsync(1);
              await refresh;

              const elapsed = Date.now() - startedAt;
              // Loading, the final flush, and at most one publish per window.
              expect(publishes).toBeLessThanOrEqual(2 + Math.floor(elapsed / 100));
              for (const [id, at] of landed) expect(publishedAt.get(id)! - at).toBeLessThanOrEqual(100);
            } finally {
              controller.dispose();
            }
          },
        ),
        { numRuns: 5, examples: [[Array.from({ length: 28 }, (_, i) => 10 + i)], [[0, 400]], [[5]]] },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes a first page and a failed refresh without waiting for the rest of the batch", async () => {
    vi.useFakeTimers();
    const pending = new Promise<NavigationQueryPage>(() => {});
    let mode: "load" | "fail" = "load";
    const api: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery"> = {
      getNavigationQueryPage: vi.fn(async (request: NavigationQueryRequest) => {
        if (request.query.kind === "directory" && request.query.directoryKey === "slow") return pending;
        if (mode === "fail") throw new Error("owner unavailable");
        return directoryPage("fast", "before");
      }),
      releaseNavigationQuery: vi.fn(async () => undefined),
    };
    const controller = new NavigationWindowQueries(api, { view: 1, effect: 1 });
    try {
      controller.setPreparedDemand(prepareNavigationDemand(new Map([
        ["fast", directoryRequest("fast")], ["slow", directoryRequest("slow")],
      ])));
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getSnapshot().resources.get("fast")?.state.page?.countsRevision).toBe("before");
      mode = "fail";
      void controller.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getSnapshot().resources.get("fast")?.state.error).toBeTruthy();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves unchanged NavigationDirectorySummary object identities in reconcileLoadedNavigationRows", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 10 }),
        fc.nat(),
        (dirCount, threadPick) => {
          const directories: NavigationDirectorySummary[] = Array.from({ length: dirCount }, (_, i) => ({
            key: `dir-${i}`,
            label: `Project ${i}`,
            path: `/repo/p${i}`,
            kind: "directory",
            counts: { total: 1, active: 0, review: 0 },
          } as unknown as NavigationDirectorySummary));
          const threads: NavigationThreadSummary[] = Array.from({ length: dirCount }, (_, i) => ({
            id: `t-${i}`,
            source: "codex",
            title: `Thread ${i}`,
            titleSource: "explicit",
            updatedAt: 1_000 + i,
            createdAt: 1_000 + i,
            linkedDirectories: [{ id: `d-${i}`, kind: "local", label: `Project ${i}`, path: `/repo/p${i}` }],
            inbox: { inInbox: false },
          } as unknown as NavigationThreadSummary));

          const previous: NavigationLoadedRows = {
            directoryRows: indexLoadedDirectoryRows(directories),
            threadRows: indexLoadedThreadRows(threads),
          };
          const changedIdx = threadPick % dirCount;
          const nextThreads = threads.map((t, i) =>
            i === changedIdx ? { ...t, title: `${t.title} updated` } : { ...t },
          );
          const nextDirs = directories.map((d) => ({ ...d }));
          const next: NavigationLoadedRows = {
            directoryRows: indexLoadedDirectoryRows(nextDirs),
            threadRows: indexLoadedThreadRows(nextThreads),
          };

          const reconciled = reconcileLoadedNavigationRows(previous, next);
          expect(reconciled).not.toBe(previous);
          for (const dir of directories) {
            expect(reconciled.directoryRows.get(dir.key)).toBe(previous.directoryRows.get(dir.key));
          }
          const changedKey = `codex:t-${changedIdx}`;
          expect(reconciled.threadRows.get(changedKey)).not.toBe(previous.threadRows.get(changedKey));
        },
      ),
      { numRuns: 5, examples: [[2, 0], [6, 3]] },
    );
  });

  it("reuses a directory row exactly when its serialized fields match", () => {
    const directory = fc.record({
      label: fc.constantFrom("Project", "Renamed"),
      pinnedRank: fc.constantFrom(undefined, 1, 2),
      counts: fc.record({ total: fc.nat(1), active: fc.nat(1), unread: fc.nat(1), review: fc.constant(0) }),
      gitStatus: fc.constantFrom(undefined, { branch: "main" }, { branch: "topic" }),
    });
    const rows = (value: object): NavigationLoadedRows => ({
      directoryRows: indexLoadedDirectoryRows([{ key: "dir", path: "/repo", kind: "directory", ...value } as unknown as NavigationDirectorySummary]),
      threadRows: indexLoadedThreadRows([]),
    });
    fc.assert(fc.property(directory, directory, (left, right) => {
      const previous = rows(left);
      const reused = reconcileLoadedNavigationRows(previous, rows(right)).directoryRows.get("dir") === previous.directoryRows.get("dir");
      expect(reused).toBe(JSON.stringify(left) === JSON.stringify(right));
    }), { numRuns: 5, examples: [
      [{ label: "Project", pinnedRank: undefined, counts: { total: 1, active: 0, unread: 0, review: 0 }, gitStatus: undefined },
        { label: "Project", pinnedRank: undefined, counts: { total: 1, active: 0, unread: 0, review: 0 }, gitStatus: undefined }],
      [{ label: "Project", pinnedRank: 1, counts: { total: 1, active: 0, unread: 0, review: 0 }, gitStatus: { branch: "main" } },
        { label: "Project", pinnedRank: 1, counts: { total: 1, active: 0, unread: 1, review: 0 }, gitStatus: { branch: "main" } }],
      [{ label: "Project", pinnedRank: 1, counts: { total: 1, active: 0, unread: 0, review: 0 }, gitStatus: { branch: "main" } },
        { label: "Project", pinnedRank: undefined, counts: { total: 1, active: 0, unread: 0, review: 0 }, gitStatus: { branch: "main" } }],
    ] });
  });

  it("does not emit collectionReadiness loading/ready commits when all collections are already cached", async () => {
    const ref = { backend: "codex" as const, threadId: "cached-detail" };
    const manifest = [{ name: "subAgents" as const, count: 1, revision: "rev-1" }];
    const baseDetail = (revision: string): NavigationSelectedDetailResponse => ({
      protocol: 2,
      ref,
      revision,
      readiness: "ready",
      identity: "present",
      collections: manifest,
      thread: {
        source: "codex",
        id: ref.threadId,
        title: "Cached detail",
        titleSource: "explicit",
        linkedDirectories: [],
        inbox: { inInbox: false },
        threadStatus: "idle",
      },
    });
    const read = vi
      .fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
      .mockResolvedValueOnce(baseDetail("r1"))
      .mockResolvedValueOnce({
        protocol: 2,
        ref,
        revision: "rev-1",
        readiness: "ready",
        identity: "present",
        collectionPage: {
          name: "subAgents",
          revision: "rev-1",
          complete: true,
          values: {
            subAgents: [
              { monitorId: "m1", task: "Done", status: "success", createdAt: 1, updatedAt: 1 },
            ],
          },
        },
      })
      .mockResolvedValueOnce(baseDetail("r2"));
    const api: DesktopApi = {
      getNavigationSelectedDetail: read,
      releaseNavigationQuery: vi.fn(async () => undefined),
    };

    const observedReadiness: Array<string | undefined> = [];
    const { result, unmount } = renderHook(() => {
      const hook = useNavigationSelectedDetail({ desktopApi: api, ref });
      observedReadiness.push(hook.state?.collectionReadiness);
      return hook;
    });
    try {
      await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
      observedReadiness.length = 0;

      // Refresh with a new detail revision whose collection revision is unchanged.
      await act(async () => {
        await result.current.refresh();
      });
      await waitFor(() => expect(result.current.state?.detail?.revision).toBe("r2"));
      // Must never flash collectionReadiness back to "loading" when cached.
      expect(observedReadiness).not.toContain("loading");
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
    }
  });
});
