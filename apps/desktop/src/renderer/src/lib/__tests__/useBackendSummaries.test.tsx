import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ProviderCatalogRefreshState } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../desktop-api";
import {
  BACKEND_SUMMARIES_REFRESH_EVENT,
  useBackendSummaries,
} from "../useBackendSummaries";

describe("useBackendSummaries", () => {
  it("sends explicit Antigravity usage intent only from a visible, focused viewer", async () => {
    const listBackends = vi.fn().mockResolvedValue({ fetchedAt: 1, backends: [] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const federationTarget = { scope: "remote", instanceId: "peer" } as const;
    const { result, unmount } = renderHook(() =>
      useBackendSummaries({ listBackends }, { federationTarget, pollRateLimits: true }));
    try {
      await act(async () => {});
      listBackends.mockClear();
      await act(async () => { result.current.requestAntigravityQuota(); });
      visibility.mockReturnValue("visible");
      focus.mockReturnValue(false);
      await act(async () => { result.current.requestAntigravityQuota(); });
      expect(listBackends).not.toHaveBeenCalled();

      focus.mockReturnValue(true);
      await act(async () => { result.current.requestAntigravityQuota(); });
      expect(listBackends).toHaveBeenCalledExactlyOnceWith({
        includeUnavailable: true, refreshAntigravityQuota: true, federationTarget,
      });
    } finally {
      unmount();
      visibility.mockRestore();
      focus.mockRestore();
    }
  });

  it("uses one on-demand response per remote owner and ignores a late response from a former owner", async () => {
    const ownerA = { scope: "remote", instanceId: "owner-a" } as const;
    const ownerB = { scope: "remote", instanceId: "owner-b" } as const;
    type List = NonNullable<DesktopApi["listBackends"]>;
    type Result = Awaited<ReturnType<List>>;
    const waitingA = Promise.withResolvers<Result>();
    const waitingB = Promise.withResolvers<Result>();
    const usage = (usedPercent: number): Result["backends"] => [{
      kind: "acp:antigravity",
      label: "Antigravity",
      available: true,
      methods: [],
      executionModes: [],
      capabilities: {
        listThreads: true, createThread: true, resumeThread: true, renameThread: true,
        readThread: true, startTurn: true, interruptTurn: true, steerTurn: false,
        transcriptPagination: false, toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
      },
      rateLimits: [{ name: "Weekly Gemini", usedPercent }],
    }];
    const listBackends = vi.fn<List>(async (request) => {
      if (!request?.refreshAntigravityQuota) return { fetchedAt: 1, backends: [] };
      const target = request.federationTarget;
      return await (target?.scope === "remote" && target.instanceId === ownerA.instanceId ? waitingA : waitingB).promise;
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { result, rerender, unmount } = renderHook(
      ({ owner }) => useBackendSummaries({ listBackends }, { federationTarget: owner }),
      { initialProps: { owner: ownerA as typeof ownerA | typeof ownerB } },
    );
    try {
      const requestsFor = (instanceId: string) => listBackends.mock.calls.filter(([request]) => {
        const target = request?.federationTarget;
        return request?.refreshAntigravityQuota && target?.scope === "remote" && target.instanceId === instanceId;
      });
      await act(async () => {});
      for (const burst of [4, 8, 16]) {
        await act(async () => {
          for (let i = 0; i < burst; i++) result.current.requestAntigravityQuota();
        });
        expect(requestsFor(ownerA.instanceId)).toHaveLength(1);
      }
      const backends = usage(31);
      rerender({ owner: ownerB });
      await act(async () => { result.current.requestAntigravityQuota(); });
      expect(requestsFor(ownerB.instanceId)).toHaveLength(1);
      await act(async () => { waitingB.resolve({ fetchedAt: 2, backends }); });
      expect(result.current.backends).toEqual(backends);
      await act(async () => { waitingA.resolve({ fetchedAt: 3, backends: usage(89) }); });
      expect(result.current.backends).toEqual(backends);
    } finally {
      unmount();
      focus.mockRestore();
      visibility.mockRestore();
    }
  });

  it("requests fresh quotas and account metadata when the provider tab opens", async () => {
    const listBackends = vi.fn().mockResolvedValue({ fetchedAt: 1, backends: [] });
    const desktopApi = { listBackends };
    const { unmount } = renderHook(() => useBackendSummaries(desktopApi));
    await act(async () => {});
    listBackends.mockClear();
    await act(async () => { window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)); });
    expect(listBackends).toHaveBeenCalledWith({ includeUnavailable: true, refreshRateLimits: true });
    unmount();
  });

  it("refreshes quotas while visible and stops when the sidebar closes", async () => {
    vi.useFakeTimers();
    const listBackends = vi.fn().mockResolvedValue({ fetchedAt: 1, backends: [] });
    const desktopApi = { listBackends };
    const { result, rerender, unmount } = renderHook(
      ({ open }) => useBackendSummaries(desktopApi, { pollRateLimits: open }),
      { initialProps: { open: true } },
    );
    try {
      await act(async () => {});
      expect(listBackends).toHaveBeenCalledWith({
        includeUnavailable: true,
        refreshRateLimits: true,
      });
      listBackends.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(listBackends).toHaveBeenCalledTimes(1);
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      listBackends.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(listBackends).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await act(async () => {});
      expect(listBackends).toHaveBeenCalledTimes(1);
      rerender({ open: false });
      listBackends.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(listBackends).not.toHaveBeenCalled();
      await act(async () => { await result.current.refreshRateLimits(); });
      expect(listBackends).toHaveBeenCalledWith({
        includeUnavailable: true,
        refreshRateLimits: true,
      });
    } finally {
      unmount();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("never replaces summaries with an older read that resolves later", async () => {
    const claude = (usedPercent: number) => [{
      kind: "claude", label: "Claude", available: true,
      rateLimits: [{ name: "Weekly limit", limitId: "seven_day", usedPercent }],
    }] as unknown as Awaited<ReturnType<NonNullable<DesktopApi["listBackends"]>>>["backends"];
    const pending: Array<(value: Awaited<ReturnType<NonNullable<DesktopApi["listBackends"]>>>) => void> = [];
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => await new Promise((resolve) => { pending.push(resolve); }),
    );
    const { result } = renderHook(() => useBackendSummaries({ listBackends }));
    await act(async () => { void result.current.refreshRateLimits(); });
    expect(pending).toHaveLength(2);
    // The later read was assembled after the earlier one and lands first.
    await act(async () => { pending[1]({ fetchedAt: 20, backends: claude(50) }); });
    expect(result.current.backends[0].rateLimits?.[0].usedPercent).toBe(50);
    await act(async () => { pending[0]({ fetchedAt: 10, backends: claude(49) }); });
    expect(result.current.backends[0].rateLimits?.[0].usedPercent).toBe(50);
    // An unchanged newer read keeps the same objects, so nothing re-renders.
    const shown = result.current.backends;
    await act(async () => { void result.current.refreshRateLimits(); });
    await act(async () => { pending[2]({ fetchedAt: 30, backends: claude(50) }); });
    expect(result.current.backends).toBe(shown);
  });

  it("distinguishes pending discovery from a completed empty result", async () => {
    let resolveBackends!: (value: {
      fetchedAt: number;
      backends: [];
    }) => void;
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => await new Promise((resolve) => {
        resolveBackends = resolve;
      }),
    );
    const { result } = renderHook(() => useBackendSummaries({ listBackends }));

    expect(result.current.loaded).toBe(false);

    await act(async () => {
      resolveBackends({ fetchedAt: 1, backends: [] });
    });

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
  });

  it("refreshes cached ACP models only when explicitly requested", async () => {
    const listAcpAgents = vi
      .fn<NonNullable<DesktopApi["listAcpAgents"]>>()
      .mockResolvedValue({
        fetchedAt: 2,
        entries: [],
      });
    const staleKimi = {
      kind: "acp:kimi" as const,
      source: "acp" as const,
      label: "Kimi",
      available: true,
      methods: [],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: true,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: false,
        transcriptPagination: false,
        toolUse: true,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
      executionModes: [],
      launchpadOptions: {
        models: [
          {
            id: "kimi-code/kimi-for-coding",
            label: "Kimi-k2.6",
            current: true,
          },
        ],
      },
    };
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [staleKimi],
      })
      .mockResolvedValue({
        fetchedAt: 2,
        backends: [
          {
            ...staleKimi,
            launchpadOptions: {
              models: [
                {
                  id: "kimi-code/kimi-for-coding",
                  label: "K2.7 Coding",
                  current: true,
                },
                {
                  id: "kimi-code/k3",
                  label: "K3",
                },
              ],
            },
          },
        ],
      });

    const desktopApi: DesktopApi = {
      listAcpAgents,
      listBackends,
    };
    const { result } = renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(result.current.backends[0]?.launchpadOptions?.models).toEqual([
        expect.objectContaining({ label: "Kimi-k2.6" }),
      ]);
    });
    expect(listAcpAgents).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.refreshAcpAgents();
    });

    await waitFor(() => {
      expect(result.current.backends[0]?.launchpadOptions?.models).toEqual([
        expect.objectContaining({ label: "K2.7 Coding" }),
        expect.objectContaining({ label: "K3" }),
      ]);
    });
    expect(listAcpAgents).not.toHaveBeenCalled();
    expect(listBackends).toHaveBeenCalledTimes(2);
  });

  it("re-reads summaries when a Settings provider refresh settles", async () => {
    let listener: ((state: ProviderCatalogRefreshState) => void) | undefined;
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValue({ fetchedAt: 1, backends: [] });
    const desktopApi: DesktopApi = {
      listBackends,
      onProviderCatalogRefresh: (callback) => {
        listener = callback;
        return () => undefined;
      },
    };
    const run = (
      status: ProviderCatalogRefreshState["status"],
      revision: number,
    ): ProviderCatalogRefreshState => ({
      runId: 1,
      revision,
      status,
      startedAt: 1,
      providers: [],
    });

    renderHook(() => useBackendSummaries(desktopApi));
    await waitFor(() => expect(listBackends).toHaveBeenCalledTimes(1));

    // Progress alone reads nothing; the run can take minutes.
    act(() => listener?.(run("running", 2)));
    expect(listBackends).toHaveBeenCalledTimes(1);

    // Settings may be closed by now, so this hook re-reads on its own.
    act(() => listener?.(run("completed", 3)));
    await waitFor(() => expect(listBackends).toHaveBeenCalledTimes(2));
    expect(listBackends).toHaveBeenLastCalledWith({ includeUnavailable: true });
  });

  it("refreshes backend details when ACP provider status updates", async () => {
    let eventHandler: ((event: AgentEvent) => void) | undefined;
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValue({
        fetchedAt: 1,
        backends: [],
      });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: (callback) => {
        eventHandler = callback;
        return () => undefined;
      },
    };

    renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(1);
    });
    eventHandler?.({
      backend: "acp:grok",
      notification: {
        method: "backend/providerStatus/updated",
        params: { backend: "acp:grok" },
      },
    });

    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(2);
    });
  });

  it("refreshes cached summaries when startup provider discovery completes", async () => {
    let eventHandler: ((event: AgentEvent) => void) | undefined;
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [],
      })
      .mockResolvedValueOnce({
        fetchedAt: 2,
        backends: [{
          kind: "codex",
          label: "Codex",
          available: true,
          methods: [],
          capabilities: {
            listThreads: true,
            createThread: true,
            resumeThread: true,
            renameThread: true,
            readThread: true,
            startTurn: true,
            interruptTurn: true,
            steerTurn: false,
            transcriptPagination: false,
            toolUse: false,
            approvalRequests: false,
            multiDirectoryThreads: true,
          },
          executionModes: [],
        }],
      });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: (callback) => {
        eventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
      expect(result.current.backends).toEqual([]);
    });
    eventHandler?.({
      backend: "codex",
      notification: {
        method: "navigation/providerThreads/refreshed",
        params: { failedProviders: 0 },
      },
    });

    await waitFor(() => {
      expect(result.current.backends).toEqual([
        expect.objectContaining({ kind: "codex", available: true }),
      ]);
    });
    expect(listBackends).toHaveBeenCalledTimes(2);
  });

  it("refreshes backend details when Codex rate limits update", async () => {
    let eventHandler: ((event: AgentEvent) => void) | undefined;
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [
          {
            kind: "codex",
            label: "OpenAI",
            available: true,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        fetchedAt: 2,
        backends: [
          {
            kind: "codex",
            label: "OpenAI",
            available: true,
            account: {
              type: "chatgpt",
              email: "user@example.com",
              planType: "pro",
            },
            rateLimits: [{ name: "5h limit", usedPercent: 15, remaining: 85 }],
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        fetchedAt: 3,
        backends: [
          {
            kind: "codex",
            label: "OpenAI",
            available: true,
            account: {
              type: "chatgpt",
              email: "user@example.com",
              planType: "team",
            },
            rateLimits: [{ name: "5h limit", usedPercent: 10, remaining: 90 }],
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [],
          },
        ],
      });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: (callback) => {
        eventHandler = callback;
        return () => undefined;
      },
    };

    const { result } = renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(1);
    });

    eventHandler?.({
      backend: "codex",
      notification: {
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex",
          },
        },
      },
    });

    await waitFor(() => {
      expect(result.current.backends[0]?.account?.planType).toBe("pro");
      expect(result.current.backends[0]?.rateLimits?.[0]?.remaining).toBe(85);
    });

    eventHandler?.({
      backend: "codex",
      notification: {
        method: "account/updated",
        params: {
          account: {
            planType: "team",
          },
        },
      },
    });

    await waitFor(() => {
      expect(result.current.backends[0]?.account?.planType).toBe("team");
      expect(result.current.backends[0]?.rateLimits?.[0]?.remaining).toBe(90);
    });
  });

  it("refreshes backend details when settings request a summary refresh", async () => {
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [
          {
            kind: "acp:grok",
            label: "Grok",
            available: false,
            unavailableReason: "Grok API key is not set",
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: true,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: false,
            },
            executionModes: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        fetchedAt: 2,
        backends: [
          {
            kind: "acp:grok",
            label: "Grok",
            available: true,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: true,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: false,
            },
            executionModes: [],
          },
        ],
      });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(result.current.backends[0]?.available).toBe(false);
    });

    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));

    await waitFor(() => {
      expect(result.current.backends[0]?.available).toBe(true);
    });
    expect(listBackends).toHaveBeenCalledTimes(2);
  });

  it("refreshes ACP model details when runtime capabilities update", async () => {
    let eventHandler: ((event: AgentEvent) => void) | undefined;
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [
          {
            kind: "acp:kimi",
            source: "acp",
            label: "Kimi Code CLI",
            available: true,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              archiveThread: true,
              restoreThread: true,
              archiveWorktree: false,
              restoreWorktree: false,
              renameThread: true,
              readThread: true,
              startTurn: true,
              startReview: false,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: true,
              multiDirectoryThreads: true,
            },
            executionModes: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        fetchedAt: 2,
        backends: [
          {
            kind: "acp:kimi",
            source: "acp",
            label: "Kimi Code CLI",
            available: true,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              archiveThread: true,
              restoreThread: true,
              archiveWorktree: false,
              restoreWorktree: false,
              renameThread: true,
              readThread: true,
              startTurn: true,
              startReview: false,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: true,
              multiDirectoryThreads: true,
            },
            executionModes: [],
            launchpadOptions: {
              models: [
                {
                  id: "kimi-code/kimi-for-coding,thinking",
                  label: "kimi-for-coding (thinking)",
                  current: true,
                },
              ],
            },
          },
        ],
      });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: (callback) => {
        eventHandler = callback;
        return () => undefined;
      },
    };

    const { result } = renderHook(() => useBackendSummaries(desktopApi));

    await waitFor(() => {
      expect(result.current.backends[0]?.launchpadOptions).toBeUndefined();
    });

    eventHandler?.({
      backend: "acp:kimi",
      notification: {
        method: "backend/acpRuntimeCapabilities/updated",
        params: {
          backend: "acp:kimi",
        },
      },
    });

    await waitFor(() => {
      expect(result.current.backends[0]?.launchpadOptions?.models?.[0]).toMatchObject({
        id: "kimi-code/kimi-for-coding,thinking",
        label: "kimi-for-coding (thinking)",
      });
    });
    expect(listBackends).toHaveBeenCalledTimes(2);
  });

  it("loads backend summaries from the selected remote instance", async () => {
    let eventHandler: ((event: AgentEvent) => void) | undefined;
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const listAcpAgents = vi.fn();
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValue({ fetchedAt: 1, backends: [] });
    const desktopApi: DesktopApi = {
      listAcpAgents,
      listBackends,
      onAgentEvent: (callback) => {
        eventHandler = callback;
        return () => undefined;
      },
    };

    const { result } = renderHook(() => useBackendSummaries(desktopApi, {
      federationTarget,
    }));

    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledWith({
        includeUnavailable: true,
        federationTarget,
      });
    });

    await act(async () => {
      await result.current.refreshAcpAgents();
    });
    expect(listAcpAgents).not.toHaveBeenCalled();
    expect(listBackends).toHaveBeenCalledTimes(2);

    eventHandler?.({
      backend: "codex",
      notification: {
        method: "account/updated",
        params: {},
      },
    });
    await act(async () => undefined);
    expect(listBackends).toHaveBeenCalledTimes(2);

    eventHandler?.({
      backend: "codex",
      federationTarget,
      notification: {
        method: "account/updated",
        params: {},
      },
    });
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(3);
    });
  });

  it("preserves remote backend summaries while disconnected and refreshes on reconnect", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const codexBackend = {
      kind: "codex" as const,
      label: "OpenAI",
      available: true,
      methods: [],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: true,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: false,
        transcriptPagination: false,
        toolUse: false,
        approvalRequests: false,
        multiDirectoryThreads: true,
      },
      executionModes: [],
    };
    let rejectOutageRead: ((error: Error) => void) | undefined;
    const outageRead = new Promise<never>((_resolve, reject) => {
      rejectOutageRead = reject;
    });
    const listBackends = vi
      .fn<NonNullable<DesktopApi["listBackends"]>>()
      .mockResolvedValueOnce({
        fetchedAt: 1,
        backends: [codexBackend],
      })
      .mockReturnValueOnce(outageRead)
      .mockResolvedValueOnce({
        fetchedAt: 2,
        backends: [{ ...codexBackend, label: "OpenAI reconnected" }],
      });
    const desktopApi: DesktopApi = {
      listBackends,
    };
    const { rerender, result } = renderHook(
      ({ suspended }) => useBackendSummaries(desktopApi, {
        federationTarget,
        suspended,
      }),
      { initialProps: { suspended: false } },
    );

    await waitFor(() => {
      expect(result.current.backends[0]?.label).toBe("OpenAI");
    });

    act(() => {
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    });
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(2);
    });
    rerender({ suspended: true });
    await act(async () => {
      rejectOutageRead?.(new Error("Federation peer is not connected"));
      await outageRead.catch(() => undefined);
    });

    expect(result.current.backends[0]?.label).toBe("OpenAI");
    expect(result.current.error).toBeUndefined();
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    expect(listBackends).toHaveBeenCalledTimes(2);

    rerender({ suspended: false });
    await waitFor(() => {
      expect(result.current.backends[0]?.label).toBe("OpenAI reconnected");
    });
    expect(listBackends).toHaveBeenCalledTimes(3);
  });

  it("reruns once after an in-flight read when a provider update arrives, without double-polling on interval ticks", async () => {
    vi.useFakeTimers();
    let agentEventListener: ((event: AgentEvent) => void) | undefined;
    let catalogRefreshListener: ((state: ProviderCatalogRefreshState) => void) | undefined;
    type List = NonNullable<DesktopApi["listBackends"]>;
    type Result = Awaited<ReturnType<List>>;
    const initialRead = Promise.withResolvers<Result>();
    const postEventRead = Promise.withResolvers<Result>();
    const rateLimitPoll = Promise.withResolvers<Result>();
    const makeBackend = (label: string): Result["backends"] => [{
      kind: "codex",
      label,
      available: true,
      methods: [],
      executionModes: [],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: true,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: true,
        transcriptPagination: false,
        toolUse: true,
        approvalRequests: true,
        multiDirectoryThreads: true,
      },
    }];
    let plainCalls = 0;
    let rateLimitCalls = 0;
    const listBackends = vi.fn<List>(async (request) => {
      if (request?.refreshRateLimits) {
        rateLimitCalls += 1;
        return await rateLimitPoll.promise;
      }
      plainCalls += 1;
      return await (plainCalls === 1 ? initialRead.promise : postEventRead.promise);
    });
    const desktopApi: DesktopApi = {
      listBackends,
      onAgentEvent: (listener) => {
        agentEventListener = listener;
        return () => {
          agentEventListener = undefined;
        };
      },
      onProviderCatalogRefresh: (listener) => {
        catalogRefreshListener = listener;
        return () => {
          catalogRefreshListener = undefined;
        };
      },
    };
    const { result, unmount } = renderHook(() =>
      useBackendSummaries(desktopApi, { pollRateLimits: true }));
    try {
      await act(async () => {});
      expect(plainCalls).toBe(1);
      expect(rateLimitCalls).toBe(1);

      // Post-event invalidations arrive while the initial read is still in flight.
      act(() => {
        agentEventListener?.({
          backend: "codex",
          notification: { method: "backend/providerStatus/updated", params: {} },
        } as AgentEvent);
        catalogRefreshListener?.({
          runId: 1,
          revision: 2,
          status: "completed",
          startedAt: 1,
          providers: [],
        });
      });
      // Still single-flight while the first read is pending.
      expect(plainCalls).toBe(1);

      // When the pre-event read settles, exactly one follow-up read runs to fetch post-event state.
      await act(async () => {
        initialRead.resolve({ fetchedAt: 1, backends: makeBackend("Stale") });
        await Promise.resolve();
      });
      expect(plainCalls).toBe(2);

      await act(async () => {
        postEventRead.resolve({ fetchedAt: 2, backends: makeBackend("Fresh") });
        await Promise.resolve();
      });
      expect(result.current.backends[0]?.label).toBe("Fresh");

      // A periodic 30s rate-limit tick while the previous poll is still in flight joins without
      // scheduling a back-to-back follow-up poll when the slow poll settles.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(rateLimitCalls).toBe(1);

      await act(async () => {
        rateLimitPoll.resolve({ fetchedAt: 3, backends: makeBackend("Fresh") });
        await Promise.resolve();
      });
      expect(rateLimitCalls).toBe(1);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });
});
