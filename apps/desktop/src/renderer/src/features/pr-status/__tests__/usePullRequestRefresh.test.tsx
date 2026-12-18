import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  type NavigationThreadSummary,
  type RefreshThreadPullRequestsResponse,
} from "@pwragent/shared/contracts/navigation";
import { usePullRequestRefresh } from "../usePullRequestRefresh";
import type { DesktopApi } from "../../../lib/desktop-api";

function buildThread(
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: "thread-1",
    source: "codex",
    title: "Thread",
    titleSource: "explicit",
    createdAt: 1,
    updatedAt: 2,
    inbox: { inInbox: false },
    linkedDirectories: [
      {
        id: "directory:/repo",
        kind: "local",
        label: "repo",
        path: "/repo",
      },
    ],
    gitBranch: "feat/pr-chip",
    ...overrides,
  };
}

function buildResponse(
  overrides: Partial<RefreshThreadPullRequestsResponse> = {},
): RefreshThreadPullRequestsResponse {
  return {
    backend: "codex",
    threadId: "thread-1",
    provider: "github.com",
    ghAvailable: true,
    prs: [
      {
        provider: "github.com",
        number: 249,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "passing",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/249",
      },
    ],
    ...overrides,
  };
}

describe("usePullRequestRefresh", () => {
  it("notifies main once when Chromium reports that the network returned", async () => {
    const probePullRequestPollingAfterReconnect = vi.fn(async () => undefined);
    const desktopApi = {
      probePullRequestPollingAfterReconnect,
    } satisfies DesktopApi;

    const { unmount } = renderHook(() =>
      usePullRequestRefresh({ desktopApi }),
    );

    window.dispatchEvent(new Event("online"));
    await waitFor(() => {
      expect(probePullRequestPollingAfterReconnect).toHaveBeenCalledOnce();
    });

    unmount();
    window.dispatchEvent(new Event("online"));
    expect(probePullRequestPollingAfterReconnect).toHaveBeenCalledOnce();
  });

  it("refreshes navigation when the PR probe returns changed PRs", async () => {
    const onRefreshNavigation = vi.fn(async () => undefined);
    const refreshThreadPullRequests = vi.fn(async () => buildResponse());
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        onRefreshNavigation,
        selectedThread: buildThread(),
      }),
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "scheduled",
        branch: "feat/pr-chip",
        directoryPaths: ["/repo"],
      });
    });
    await waitFor(() => {
      expect(onRefreshNavigation).toHaveBeenCalledOnce();
    });
  });

  it("routes a remote hover refresh to the thread owner", async () => {
    const onRefreshNavigation = vi.fn(async () => undefined);
    const refreshThreadPullRequests = vi.fn(async () => buildResponse());
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { result } = renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        onRefreshNavigation,
      }),
    );
    result.current.prefetch(buildThread({
      federation: {
        ref: buildFederatedThreadRef({
          backend: "codex",
          instanceId: "peer-laptop",
          threadId: "thread-1",
        }),
        instanceLabel: "Laptop",
        peerStatus: "connected",
      },
    }));

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "feat/pr-chip",
        directoryPaths: ["/repo"],
        federationTarget: {
          scope: "remote",
          instanceId: "peer-laptop",
        },
      });
    });
    await waitFor(() => {
      expect(onRefreshNavigation).toHaveBeenCalledOnce();
    });
  });

  it("clears local polling focus when selection moves to a remote thread", async () => {
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({ prs: [] }));
    const setPullRequestPollingFocus = vi.fn(async () => undefined);
    const desktopApi = {
      refreshThreadPullRequests,
      setPullRequestPollingFocus,
    } satisfies DesktopApi;
    const { rerender } = renderHook(
      ({ selectedThread }: { selectedThread: NavigationThreadSummary }) =>
        usePullRequestRefresh({ desktopApi, selectedThread }),
      {
        initialProps: { selectedThread: buildThread({ prs: [] }) },
      },
    );

    await waitFor(() => {
      expect(setPullRequestPollingFocus).toHaveBeenCalledWith({
        threadKeys: ["codex:thread-1"],
      });
    });

    rerender({
      selectedThread: buildThread({
        id: "remote-thread",
        prs: [],
        federation: {
          ref: buildFederatedThreadRef({
            backend: "codex",
            instanceId: "peer-laptop",
            threadId: "remote-thread",
          }),
          instanceLabel: "Laptop",
          peerStatus: "connected",
        },
      }),
    });

    await waitFor(() => {
      expect(setPullRequestPollingFocus).toHaveBeenLastCalledWith({
        threadKeys: [],
      });
    });
  });

  it("does not refresh navigation when the PR probe matches current PRs", async () => {
    const response = buildResponse();
    const onRefreshNavigation = vi.fn(async () => undefined);
    const refreshThreadPullRequests = vi.fn(async () => response);
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        onRefreshNavigation,
        selectedThread: buildThread({ prs: response.prs }),
      }),
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
    });
    expect(onRefreshNavigation).not.toHaveBeenCalled();
  });

  it.each(["remote_refresh_unsupported", "remote_peer_unavailable"] as const)("preserves displayed PRs when an attached instance skips the probe: %s", async (skippedReason) => {
    const onRefreshNavigation = vi.fn(async () => undefined);
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({
      ghAvailable: false,
      prs: [],
      refreshStarted: false,
      skippedReason,
    }));
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        onRefreshNavigation,
        selectedThread: buildThread({ prs: buildResponse().prs }),
      }),
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
    });
    expect(onRefreshNavigation).not.toHaveBeenCalled();
  });

  it("refreshes navigation when a failing PR gains running-check metadata", async () => {
    const currentPr = {
      ...buildResponse().prs[0]!,
      state: "failing" as const,
      checkState: "failing" as const,
    };
    const response = buildResponse({
      prs: [{ ...currentPr, checksStillRunning: true }],
    });
    const onRefreshNavigation = vi.fn(async () => undefined);
    const refreshThreadPullRequests = vi.fn(async () => response);
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        onRefreshNavigation,
        selectedThread: buildThread({ prs: [currentPr] }),
      }),
    );

    await waitFor(() => {
      expect(onRefreshNavigation).toHaveBeenCalledOnce();
    });
  });

  it("does not refresh again when the selected thread object is replaced", async () => {
    const response = buildResponse({ prs: [] });
    const refreshThreadPullRequests = vi.fn(async () => response);
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { rerender } = renderHook(
      ({ selectedThread }: { selectedThread: NavigationThreadSummary }) =>
        usePullRequestRefresh({
          desktopApi,
          selectedThread,
        }),
      {
        initialProps: {
          selectedThread: buildThread({ prs: [] }),
        },
      },
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
    });

    rerender({
      selectedThread: buildThread({ prs: [], updatedAt: 99 }),
    });

    await new Promise((resolve) => window.setTimeout(resolve, 20));
    expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
  });

  it("does not refresh again when only the navigation refresh callback changes", async () => {
    const response = buildResponse({ prs: [] });
    const refreshThreadPullRequests = vi.fn(async () => response);
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { rerender } = renderHook(
      ({ onRefreshNavigation }: { onRefreshNavigation: () => Promise<void> }) =>
        usePullRequestRefresh({
          desktopApi,
          onRefreshNavigation,
          selectedThread: buildThread({ prs: [] }),
        }),
      {
        initialProps: {
          onRefreshNavigation: vi.fn(async () => undefined),
        },
      },
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
    });

    rerender({
      onRefreshNavigation: vi.fn(async () => undefined),
    });

    await new Promise((resolve) => window.setTimeout(resolve, 20));
    expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
  });

  it("refreshes again when the selected thread PR request changes", async () => {
    const response = buildResponse({ prs: [] });
    const refreshThreadPullRequests = vi.fn(async () => response);
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { rerender } = renderHook(
      ({ selectedThread }: { selectedThread: NavigationThreadSummary }) =>
        usePullRequestRefresh({
          desktopApi,
          selectedThread,
        }),
      {
        initialProps: {
          selectedThread: buildThread({ prs: [] }),
        },
      },
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledOnce();
    });

    rerender({
      selectedThread: buildThread({ gitBranch: "feat/next", prs: [] }),
    });

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(2);
    });
    expect(refreshThreadPullRequests).toHaveBeenLastCalledWith({
      backend: "codex",
      threadId: "thread-1",
      trigger: "scheduled",
      branch: "feat/next",
      directoryPaths: ["/repo"],
    });
  });

  it("uses the observed branch for PR refresh when it differs from the expected branch", async () => {
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({ prs: [] }));
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
        selectedThread: buildThread({
          gitBranch: "feat/old",
          observedGitBranch: "fix/new-pr",
          prs: [],
        }),
      }),
    );

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "scheduled",
        branch: "fix/new-pr",
        directoryPaths: ["/repo"],
      });
    });
  });

  it("marks hover prefetches as user-triggered refreshes", async () => {
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({ prs: [] }));
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { result } = renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
      }),
    );

    result.current.prefetch(buildThread());

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "feat/pr-chip",
        directoryPaths: ["/repo"],
      });
    });
  });

  it("prefetches retained PR chips from HEAD worktree links", async () => {
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({ prs: [] }));
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { result } = renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
      }),
    );

    result.current.prefetch(buildThread({
      gitBranch: undefined,
      linkedDirectories: [
        {
          id: "/repo/app",
          kind: "worktree",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/.worktrees/app",
          gitBranch: "HEAD",
        },
      ],
      prs: buildResponse().prs,
    }));

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "HEAD",
        directoryPaths: ["/repo/.worktrees/app"],
      });
    });
  });

  it("scopes directory-derived branch refreshes to matching linked directories", async () => {
    const refreshThreadPullRequests = vi.fn(async () => buildResponse({ prs: [] }));
    const desktopApi = {
      refreshThreadPullRequests,
    } satisfies DesktopApi;

    const { result } = renderHook(() =>
      usePullRequestRefresh({
        desktopApi,
      }),
    );

    result.current.prefetch(buildThread({
      gitBranch: undefined,
      linkedDirectories: [
        {
          id: "/repo/app",
          kind: "worktree",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/.worktrees/app",
          gitBranch: "feat/app",
        },
        {
          id: "/repo/docs",
          kind: "worktree",
          label: "docs",
          path: "/repo/docs",
          worktreePath: "/repo/.worktrees/docs",
          gitBranch: "feat/docs",
        },
      ],
      prs: [],
    }));

    await waitFor(() => {
      expect(refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "feat/app",
        directoryPaths: ["/repo/.worktrees/app"],
      });
    });
  });

  it.each(["thread_not_found", "no_refresh_context", "remote_refresh_unsupported"] as const)(
    "stops the 60s scheduled polling loop when main reports permanent skip: %s",
    async (skippedReason) => {
      vi.useFakeTimers();
      try {
        const refreshThreadPullRequests = vi.fn(async () =>
          buildResponse({
            ghAvailable: false,
            prs: [],
            refreshStarted: false,
            skippedReason,
          }),
        );
        const desktopApi = {
          refreshThreadPullRequests,
        } satisfies DesktopApi;

        renderHook(() =>
          usePullRequestRefresh({
            desktopApi,
            selectedThread: buildThread({ id: "missing-thread", prs: [] }),
          }),
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(refreshThreadPullRequests).toHaveBeenCalledTimes(1);

        // Advancing 5 minutes must not fire repeated 60s polls for the same key.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(refreshThreadPullRequests).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("stops the 60s loop on permanent owner refresh-context errors and resumes when branch changes", async () => {
    vi.useFakeTimers();
    try {
      const refreshThreadPullRequests = vi.fn(async (req: { branch: string }) => {
        if (req.branch === "feat/missing") {
          throw new Error("No owner PR refresh context is available for acp:antigravity:thread-1.");
        }
        return buildResponse({ prs: [] });
      });
      const desktopApi = {
        refreshThreadPullRequests,
      } satisfies DesktopApi;

      const { rerender } = renderHook(
        ({ selectedThread }: { selectedThread: NavigationThreadSummary }) =>
          usePullRequestRefresh({ desktopApi, selectedThread }),
        {
          initialProps: {
            selectedThread: buildThread({
              source: "acp:antigravity",
              gitBranch: "feat/missing",
              prs: [],
            }),
          },
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(1);

      // Changing branch changes the request key and resumes polling.
      rerender({
        selectedThread: buildThread({
          source: "acp:antigravity",
          gitBranch: "feat/active",
          prs: [],
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes federated remote thread PR refresh to the owning instance, stops 60s retries on no_refresh_context, and retries transient disconnects", async () => {
    vi.useFakeTimers();
    try {
      const ownerTarget = { scope: "remote" as const, instanceId: "pwr_m5_max" };
      const remoteThread = buildThread({
        id: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        source: "claude",
        gitBranch: "feat/dormer-v3",
        prs: [],
        federation: {
          instanceLabel: "Harold-MBP-M5-Max",
          ref: {
            target: ownerTarget,
            backend: "claude",
            threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
          },
        },
      });
      const onRefreshNavigation = vi.fn(async () => undefined);
      let calls = 0;
      const refreshThreadPullRequests = vi.fn(async () => {
        calls += 1;
        // First call: owning peer temporarily offline (transient — must NOT suppress).
        if (calls === 1) {
          return buildResponse({
            backend: "claude",
            threadId: remoteThread.id,
            ghAvailable: false,
            prs: [],
            refreshStarted: false,
            skippedReason: "remote_peer_unavailable",
          });
        }
        // Second call: owning peer online but thread has no owner PR refresh context.
        return buildResponse({
          backend: "claude",
          threadId: remoteThread.id,
          ghAvailable: false,
          prs: [],
          refreshStarted: false,
          skippedReason: "no_refresh_context",
        });
      });
      const desktopApi = {
        refreshThreadPullRequests,
      } satisfies DesktopApi;

      renderHook(() =>
        usePullRequestRefresh({
          desktopApi,
          onRefreshNavigation,
          selectedThread: remoteThread,
        }),
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(1);
      expect(refreshThreadPullRequests).toHaveBeenLastCalledWith({
        backend: "claude",
        threadId: remoteThread.id,
        trigger: "scheduled",
        branch: "feat/dormer-v3",
        directoryPaths: ["/repo"],
        federationTarget: ownerTarget,
      });

      // After 60s, retries because remote_peer_unavailable is transient, then receives no_refresh_context.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(2);

      // Subsequent 5 minutes must NOT keep polling every minute.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(refreshThreadPullRequests).toHaveBeenCalledTimes(2);
      expect(onRefreshNavigation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
