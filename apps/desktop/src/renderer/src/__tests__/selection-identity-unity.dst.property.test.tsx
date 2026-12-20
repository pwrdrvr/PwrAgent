import { useCallback, useMemo } from "react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFederatedThreadRef,
  federatedThreadIdentityKey,
  type FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadHeader } from "../features/thread-detail/ThreadHeader";
import { Sidebar } from "../features/navigation/Sidebar";
import { planSearchResultOpen } from "../features/thread-search/search-result-open";
import type { DesktopApi } from "../lib/desktop-api";
import { threadSummaryIdentityKey } from "../lib/federated-thread-events";
import { navigationIdentityFromThreadKey } from "../lib/navigation-query-state";
import { ThreadLinkProvider } from "../lib/thread-links";
import {
  useNavigationHistory,
  type NavigationHistoryLocation,
} from "../lib/useNavigationHistory";
import { useThreadNavigation } from "../lib/useThreadNavigation";
import { navigationOwnerApiFixture } from "../test/navigation-owner-api-fixture";

const M2_TARGET: FederationRemoteTarget = {
  scope: "remote",
  instanceId: "pwr_m2_max",
};

const EMPTY_BACKENDS: never[] = [];
const NOOP_ASYNC = async (): Promise<void> => undefined;

function makeRemoteThread(id: string, title: string, updatedAt: number): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title,
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt,
    federation: {
      instanceLabel: "M2 Max",
      capabilities: ["thread_navigation", "turn_control", "remote_window"],
      peerStatus: "connected",
      ref: buildFederatedThreadRef({
        backend: "codex",
        instanceId: M2_TARGET.instanceId,
        threadId: id,
      }),
    },
  };
}

function setRendererFederationTarget(target: FederationRemoteTarget | undefined): () => void {
  const win = window as typeof window & { __pwragentFederationTarget?: FederationRemoteTarget };
  const previous = win.__pwragentFederationTarget;
  if (target) {
    win.__pwragentFederationTarget = target;
  } else {
    delete win.__pwragentFederationTarget;
  }
  return () => {
    if (previous) {
      win.__pwragentFederationTarget = previous;
    } else {
      delete win.__pwragentFederationTarget;
    }
  };
}

type HarnessHandle = {
  navigation: ReturnType<typeof useThreadNavigation>;
  history: ReturnType<typeof useNavigationHistory>;
};

function RemoteViewerHarness(props: {
  desktopApi: DesktopApi;
  onHandle: (handle: HarnessHandle) => void;
  onRenderObserve?: (snapshot: {
    selectedItemKey?: string;
    selectedThreadKey?: string;
    selectedThreadIdentityKey?: string;
  }) => void;
}) {
  const navigation = useThreadNavigation(props.desktopApi);
  props.onRenderObserve?.({
    selectedItemKey: navigation.selectedItemKey,
    selectedThreadKey: navigation.selectedThreadKey,
    selectedThreadIdentityKey: navigation.selectedThread
      ? threadSummaryIdentityKey(navigation.selectedThread)
      : undefined,
  });

  const historyLocation = useMemo<NavigationHistoryLocation | undefined>(() => {
    if (!navigation.selectedThreadKey) return undefined;
    const selected = navigation.selectedThread;
    const label = selected
      && threadSummaryIdentityKey(selected) === navigation.selectedThreadKey
      ? selected.title
      : undefined;
    return {
      view: "thread",
      threadKey: navigation.selectedThreadKey,
      ...(label ? { label } : {}),
    };
  }, [navigation.selectedThread, navigation.selectedThreadKey]);

  const restoreHistoryLocation = useCallback((location: NavigationHistoryLocation): void => {
    if (location.view !== "thread") return;
    const ref = navigationIdentityFromThreadKey(location.threadKey);
    if (!ref) return;
    void navigation.showThread({
      backend: ref.backend,
      threadId: ref.threadId,
      federationTarget: ref.ownerInstanceId
        ? { scope: "remote", instanceId: ref.ownerInstanceId }
        : undefined,
    });
  }, [navigation]);

  const history = useNavigationHistory({
    current: historyLocation,
    restore: restoreHistoryLocation,
    archivedThreadKeys: navigation.archivedThreadKeys,
  });

  props.onHandle({ navigation, history });

  return (
    <ThreadLinkProvider
      threads={navigation.threads}
      onOpenRemoteViewer={() => undefined}
      onShowThread={() => undefined}
    >
      <Sidebar
        backends={EMPTY_BACKENDS}
        browseMode={navigation.browseMode}
        directories={navigation.directories}
        directoryDisclosure={navigation.directoryDisclosure}
        inboxThreads={navigation.inboxThreads}
        loaded={navigation.loaded}
        loading={navigation.loading}
        pagedNavigation={navigation.pagedNavigation}
        recentThreads={navigation.recentThreads}
        selectedItemKey={navigation.selectedItemKey}
        selectedThreadDirectoryKeys={navigation.pagedNavigation.selectedDirectoryKeys}
        threads={navigation.threads}
        onBrowseModeChange={navigation.setBrowseMode}
        onCreateThread={NOOP_ASYNC}
        onOpenLaunchpad={NOOP_ASYNC}
        onSelectThread={navigation.selectThread}
      />
      <main>
        {navigation.selectedThread ? (
          <ThreadHeader
            thread={navigation.selectedThread}
            onRevealSelectedThreadInList={() => undefined}
          />
        ) : null}
      </main>
    </ThreadLinkProvider>
  );
}

function createRemoteFixtureApi(options?: {
  threads?: NavigationThreadSummary[];
  offPageThreads?: NavigationThreadSummary[];
  scheduler?: fc.Scheduler;
}): {
  api: DesktopApi;
} {
  const listed = [...(options?.threads ?? [
    makeRemoteThread("thread-alpha", "Alpha design thread", 200),
    makeRemoteThread("thread-mobile", "Build PwrAgent Mobile from the design board", 100),
  ])];
  const offPage = [...(options?.offPageThreads ?? [])];
  const schedule = <T,>(label: string, fn: () => Promise<T>): Promise<T> =>
    options?.scheduler
      ? options.scheduler.schedule(Promise.resolve(), label).then(fn)
      : fn();

  const base = navigationOwnerApiFixture({
    readPopulation: async () => ({
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      federationTarget: M2_TARGET,
      inboxThreadKeys: listed.map((thread) => threadSummaryIdentityKey(thread)),
      threads: [...listed],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    }),
    forkThread: async (request) => {
      const id = `fork-${request.sourceThreadId}-${listed.length + 1}`;
      const created = makeRemoteThread(id, `Fork of ${request.sourceThreadId}`, 300 + listed.length);
      listed.unshift(created);
      return {
        backend: request.backend,
        sourceThreadId: request.sourceThreadId,
        threadId: id,
        executionMode: request.executionMode ?? "default",
        workMode: request.workMode ?? "local",
      };
    },
    archiveThread: async (request) => ({
      backend: request.backend,
      threadId: request.threadId,
      archivedAt: 1_000,
      cleanup: [],
    }),
    readThread: async ({ backend = "codex", threadId }) => ({
      backend,
      threadId,
      fetchedAt: 1,
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  });

  const api: DesktopApi = {
    ...base,
    getNavigationQueryPage: async (request, consumer) =>
      schedule(`page:${request.query.kind}`, () => base.getNavigationQueryPage!(request, consumer)),
    getNavigationSelectedDetail: async (request, consumer) =>
      schedule(`detail:${request.ref.threadId}`, async () => {
        const extra = offPage.find(
          (candidate) => candidate.source === request.ref.backend && candidate.id === request.ref.threadId,
        );
        if (extra) {
          return {
            protocol: 2 as const,
            ref: {
              backend: extra.source,
              threadId: extra.id,
              ownerInstanceId: M2_TARGET.instanceId,
            },
            revision: `rev:${extra.id}`,
            readiness: "ready" as const,
            identity: "present" as const,
            thread: extra,
          };
        }
        return base.getNavigationSelectedDetail!(request, consumer);
      }),
  };

  return { api };
}

function assertTitleHoverAndSidebarSelectionAgree(view: ReturnType<typeof render>, expectedKey: string): void {
  const sidebar = view.getByRole("complementary", { name: "Threads" });
  const titleButton = view.container.querySelector<HTMLButtonElement>(".thread-header__title-button");
  expect(titleButton).not.toBeNull();

  // Hovering the title bar highlights the sidebar row it believes is open.
  fireEvent.pointerEnter(titleButton!);
  const hoveredKeys = [...sidebar.querySelectorAll("[data-thread-key] > .thread-row.is-link-target")]
    .map((card) => card.parentElement?.dataset.threadKey);
  fireEvent.pointerLeave(titleButton!);

  // The sidebar's active selection must mark the exact same row.
  const selectedKeys = [...sidebar.querySelectorAll("[data-thread-key] > .thread-row.is-selected")]
    .map((card) => card.parentElement?.dataset.threadKey);

  expect({ hoveredKeys, selectedKeys }).toEqual({
    hoveredKeys: [expectedKey],
    selectedKeys: [expectedKey],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Selection identity unity between loaded thread frame and sidebar list", () => {
  it("reproduces the M2 remote viewer Cmd+Shift+F click: title-bar hover and sidebar selection must agree", async () => {
    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    const { api } = createRemoteFixtureApi();
    let handle!: HarnessHandle;
    const view = render(
      <RemoteViewerHarness
        desktopApi={api}
        onHandle={(next) => {
          handle = next;
        }}
      />,
    );
    try {
      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
      });
      const expectedMobileKey = federatedThreadIdentityKey({
        backend: "codex",
        target: M2_TARGET,
        threadId: "thread-mobile",
      });

      // Exact Cmd+Shift+F result for a thread owned by M2 Max, clicked inside
      // the M2 Max remote viewer window.
      const searchResult = {
        backend: "codex" as const,
        threadId: "thread-mobile",
        federation: {
          ref: buildFederatedThreadRef({
            backend: "codex",
            instanceId: M2_TARGET.instanceId,
            threadId: "thread-mobile",
          }),
          instanceLabel: "M2 Max",
        },
      };
      const plan = planSearchResultOpen(searchResult, M2_TARGET);

      await act(async () => {
        if (plan.kind === "owner-window") {
          // Simulate main-process openFederationWindow -> WINDOW_SHOW_THREAD_CHANNEL
          // (where ipc/federation.ts stripped target and delivered { backend, threadId }).
          await handle.navigation.showThread({
            backend: plan.initialThread.backend,
            threadId: plan.initialThread.threadId,
          });
        } else if (plan.kind === "this-window") {
          await handle.navigation.showThread(plan);
        }
      });

      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-mobile");
      });

      // Invariant 1: the sidebar row lit by hovering the title bar is marked .is-selected.
      assertTitleHoverAndSidebarSelectionAgree(view, expectedMobileKey);
      // Invariant 2: navigation keys and loaded thread frame identity agree.
      expect(handle.navigation.selectedThreadKey).toBe(expectedMobileKey);
      expect(handle.navigation.selectedItemKey).toBe(expectedMobileKey);
      expect(threadSummaryIdentityKey(handle.navigation.selectedThread!)).toBe(expectedMobileKey);
      // Invariant 3: plan must stay in this-window with canonical threadKey so find deep-link works.
      expect(plan).toEqual({
        kind: "this-window",
        backend: "codex",
        federationTarget: M2_TARGET,
        threadId: "thread-mobile",
        threadKey: expectedMobileKey,
      });
    } finally {
      view.unmount();
      restoreTarget();
    }
  });

  it("keeps bare showThread({ backend, threadId }) in a remote viewer window aligned with sidebar selection", async () => {
    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    const { api } = createRemoteFixtureApi();
    let handle!: HarnessHandle;
    const view = render(
      <RemoteViewerHarness
        desktopApi={api}
        onHandle={(next) => {
          handle = next;
        }}
      />,
    );
    try {
      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
      });
      const expectedMobileKey = federatedThreadIdentityKey({
        backend: "codex",
        target: M2_TARGET,
        threadId: "thread-mobile",
      });

      await act(async () => {
        await handle.navigation.showThread({
          backend: "codex",
          threadId: "thread-mobile",
        });
      });

      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-mobile");
      });

      expect(handle.navigation.selectedItemKey).toBe(expectedMobileKey);
      expect(handle.navigation.selectedThreadKey).toBe(expectedMobileKey);
      assertTitleHoverAndSidebarSelectionAgree(view, expectedMobileKey);
    } finally {
      view.unmount();
      restoreTarget();
    }
  });

  it("keeps forkThread in a remote viewer window aligned with sidebar selection", async () => {
    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    const { api } = createRemoteFixtureApi();
    let handle!: HarnessHandle;
    const view = render(
      <RemoteViewerHarness
        desktopApi={api}
        onHandle={(next) => {
          handle = next;
        }}
      />,
    );
    try {
      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
      });

      await act(async () => {
        const ok = await handle.navigation.forkThread(handle.navigation.selectedThread!, "new-workspace");
        expect(ok).toBe(true);
      });

      const forkedId = "fork-thread-alpha-3";
      const expectedForkKey = federatedThreadIdentityKey({
        backend: "codex",
        target: M2_TARGET,
        threadId: forkedId,
      });

      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe(forkedId);
      });

      expect(handle.navigation.selectedItemKey).toBe(expectedForkKey);
      expect(handle.navigation.selectedThreadKey).toBe(expectedForkKey);
      assertTitleHoverAndSidebarSelectionAgree(view, expectedForkKey);
    } finally {
      view.unmount();
      restoreTarget();
    }
  });

  it("DST: never splits loaded thread frame from selectedThreadKey or clobbers a newer user click across scheduled async interleavings", async () => {
    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.constantFrom<"bare" | "scoped">("bare", "scoped"),
          async (scheduler, showMode) => {
            const offPage = makeRemoteThread("thread-offpage", "Off-page search hit", 50);
            const { api } = createRemoteFixtureApi({
              offPageThreads: [offPage],
              scheduler,
            });
            let handle!: HarnessHandle;
            const splitObservations: Array<{
              selectedItemKey?: string;
              selectedThreadKey?: string;
              selectedThreadIdentityKey?: string;
            }> = [];
            const view = render(
              <RemoteViewerHarness
                desktopApi={api}
                onHandle={(next) => {
                  handle = next;
                }}
                onRenderObserve={(snapshot) => {
                  if (
                    snapshot.selectedThreadIdentityKey
                    && snapshot.selectedThreadIdentityKey !== snapshot.selectedThreadKey
                  ) {
                    splitObservations.push(snapshot);
                  }
                }}
              />,
            );

            const drain = async (): Promise<void> => {
              for (let i = 0; i < 80; i += 1) {
                if (scheduler.count() === 0) {
                  await act(async () => {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                  });
                  if (scheduler.count() === 0) break;
                }
                await act(async () => {
                  await scheduler.waitOne();
                });
              }
            };

            try {
              await drain();
              expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");

              // Kick off a refresh so the next showThread queues behind it,
              // then select thread-mobile while that refresh is still in flight.
              let refreshPromise!: Promise<void>;
              let showPromise!: Promise<void>;
              await act(async () => {
                refreshPromise = handle.navigation.refresh();
                showPromise = handle.navigation.showThread({
                  backend: "codex",
                  threadId: "thread-offpage",
                  ...(showMode === "scoped" ? { federationTarget: M2_TARGET } : {}),
                });
                const mobile = handle.navigation.threads.find((t) => t.id === "thread-mobile")!;
                handle.navigation.selectThread(mobile);
              });

              await drain();
              await act(async () => {
                await Promise.all([refreshPromise, showPromise]);
              });
              await drain();

              const expectedMobileKey = federatedThreadIdentityKey({
                backend: "codex",
                target: M2_TARGET,
                threadId: "thread-mobile",
              });

              // Invariant A: NEVER observed a split between selectedThread and selectedThreadKey!
              expect(splitObservations).toEqual([]);
              // Invariant B: The user's newer click on thread-mobile must win — never clobbered back to thread-offpage!
              expect(handle.navigation.selectedThreadKey).toBe(expectedMobileKey);
              expect(handle.navigation.selectedThread?.id).toBe("thread-mobile");
              assertTitleHoverAndSidebarSelectionAgree(view, expectedMobileKey);
            } finally {
              view.unmount();
            }
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      restoreTarget();
    }
  });

  it("advances selection epoch synchronously on functional updaters so queued refreshes cannot clobber archive fallbacks", async () => {
    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    const offPage = makeRemoteThread("thread-offpage", "Off-page search hit", 50);
    let releaseFirstRefresh!: () => void;
    let notifyFirstRefreshHeld!: () => void;
    const firstRefreshHeld = new Promise<void>((resolve) => {
      notifyFirstRefreshHeld = resolve;
    });
    let holdNextPage = false;
    const { api: baseApi } = createRemoteFixtureApi({ offPageThreads: [offPage] });
    const api: DesktopApi = {
      ...baseApi,
      getNavigationQueryPage: async (request, consumer) => {
        if (holdNextPage) {
          holdNextPage = false;
          notifyFirstRefreshHeld();
          await new Promise<void>((resolve) => {
            releaseFirstRefresh = resolve;
          });
        }
        return baseApi.getNavigationQueryPage!(request, consumer);
      },
    };
    let handle!: HarnessHandle;
    const view = render(
      <RemoteViewerHarness
        desktopApi={api}
        onHandle={(next) => {
          handle = next;
        }}
      />,
    );
    try {
      await waitFor(() => {
        expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
      });

      const expectedAlphaKey = federatedThreadIdentityKey({
        backend: "codex",
        target: M2_TARGET,
        threadId: "thread-alpha",
      });

      // Hold the first refresh in flight, queue showThread(offPage) behind it,
      // then trigger a functional setSelectedItemKey (archiveThread) BEFORE React
      // renders and release the held refresh in the same turn.
      holdNextPage = true;
      let refreshPromise!: Promise<void>;
      let showPromise!: Promise<void>;
      let archivePromise!: Promise<unknown>;
      await act(async () => {
        refreshPromise = handle.navigation.refresh();
        await firstRefreshHeld;
        showPromise = handle.navigation.showThread({
          backend: "codex",
          federationTarget: M2_TARGET,
          threadId: "thread-offpage",
        });
        archivePromise = handle.navigation.archiveThread(offPage);
        releaseFirstRefresh();
        await Promise.all([refreshPromise, showPromise, archivePromise]);
      });

      await waitFor(() => {
        expect(handle.navigation.selectedThreadKey).toBe(expectedAlphaKey);
      });
      expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
      assertTitleHoverAndSidebarSelectionAgree(view, expectedAlphaKey);
    } finally {
      view.unmount();
      restoreTarget();
    }
  });

  it("MBT: maintains single-identity unity across random search, bare/scoped showThread, sidebar clicks, forks, and history", async () => {
    type Op =
      | { kind: "search-own"; targetId: "thread-alpha" | "thread-mobile" }
      | { kind: "show-bare"; targetId: "thread-alpha" | "thread-mobile" }
      | { kind: "show-scoped"; targetId: "thread-alpha" | "thread-mobile" }
      | { kind: "sidebar-click"; targetId: "thread-alpha" | "thread-mobile" }
      | { kind: "back" }
      | { kind: "forward" }
      | { kind: "fork" };

    const targetId = fc.constantFrom<"thread-alpha" | "thread-mobile">("thread-alpha", "thread-mobile");
    const op: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("search-own" as const), targetId }),
      fc.record({ kind: fc.constant("show-bare" as const), targetId }),
      fc.record({ kind: fc.constant("show-scoped" as const), targetId }),
      fc.record({ kind: fc.constant("sidebar-click" as const), targetId }),
      fc.constant({ kind: "back" as const }),
      fc.constant({ kind: "forward" as const }),
      fc.constant({ kind: "fork" as const }),
    );

    const restoreTarget = setRendererFederationTarget(M2_TARGET);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(op, { minLength: 2, maxLength: 8, size: "max" }),
          async (ops) => {
            const { api } = createRemoteFixtureApi();
            let handle!: HarnessHandle;
            const splitObservations: Array<{
              selectedItemKey?: string;
              selectedThreadKey?: string;
              selectedThreadIdentityKey?: string;
            }> = [];
            const view = render(
              <RemoteViewerHarness
                desktopApi={api}
                onHandle={(next) => {
                  handle = next;
                }}
                onRenderObserve={(snapshot) => {
                  if (
                    snapshot.selectedThreadIdentityKey
                    && snapshot.selectedThreadIdentityKey !== snapshot.selectedThreadKey
                  ) {
                    splitObservations.push(snapshot);
                  }
                }}
              />,
            );
            try {
              await waitFor(() => {
                expect(handle.navigation.selectedThread?.id).toBe("thread-alpha");
              });
              const sidebar = view.getByRole("complementary", { name: "Threads" });

              for (const step of ops) {
                if (step.kind === "search-own") {
                  const plan = planSearchResultOpen({
                    backend: "codex",
                    threadId: step.targetId,
                    federation: {
                      ref: buildFederatedThreadRef({
                        backend: "codex",
                        instanceId: M2_TARGET.instanceId,
                        threadId: step.targetId,
                      }),
                      instanceLabel: "M2 Max",
                    },
                  }, M2_TARGET);
                  expect(plan.kind).toBe("this-window");
                  if (plan.kind === "this-window") {
                    await act(async () => {
                      await handle.navigation.showThread(plan);
                    });
                  }
                } else if (step.kind === "show-bare") {
                  await act(async () => {
                    await handle.navigation.showThread({
                      backend: "codex",
                      threadId: step.targetId,
                    });
                  });
                } else if (step.kind === "show-scoped") {
                  await act(async () => {
                    await handle.navigation.showThread({
                      backend: "codex",
                      federationTarget: M2_TARGET,
                      threadId: step.targetId,
                    });
                  });
                } else if (step.kind === "sidebar-click") {
                  const key = federatedThreadIdentityKey({
                    backend: "codex",
                    target: M2_TARGET,
                    threadId: step.targetId,
                  });
                  const button = sidebar.querySelector<HTMLButtonElement>(
                    `[data-thread-key="${key}"] > .thread-row > .thread-row__open`,
                  );
                  expect(button).not.toBeNull();
                  await act(async () => {
                    fireEvent.click(button!);
                  });
                } else if (step.kind === "back") {
                  if (handle.history.canGoBack) {
                    await act(async () => {
                      handle.history.goBack();
                    });
                  }
                } else if (step.kind === "forward") {
                  if (handle.history.canGoForward) {
                    await act(async () => {
                      handle.history.goForward();
                    });
                  }
                } else if (step.kind === "fork") {
                  const current = handle.navigation.selectedThread;
                  if (current) {
                    await act(async () => {
                      await handle.navigation.forkThread(current, "new-workspace");
                    });
                  }
                }

                await waitFor(() => {
                  expect(handle.navigation.selectedThread).toBeDefined();
                  expect(handle.navigation.selectedThreadKey).toBe(
                    threadSummaryIdentityKey(handle.navigation.selectedThread!),
                  );
                });

                const expectedKey = handle.navigation.selectedThreadKey!;
                expect(handle.navigation.selectedItemKey).toBe(expectedKey);
                assertTitleHoverAndSidebarSelectionAgree(view, expectedKey);
              }
              expect(splitObservations).toEqual([]);
            } finally {
              view.unmount();
            }
          },
        ),
        { numRuns: 4 },
      );
    } finally {
      restoreTarget();
    }
  });
});
