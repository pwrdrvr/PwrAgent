import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { buildThreadComposerScopeKey, useComposerDraftStore } from "../../features/composer/useComposerDraftStore";
import type { DesktopApi } from "../desktop-api";
import {
  applyScheduledActionProjection,
  syncScheduledActionProjections,
  useScheduledThreadActionProjection,
} from "../useScheduledThreadActionProjection";

function scheduledAction(
  overrides: Partial<ScheduledThreadAction> = {},
): ScheduledThreadAction {
  return {
    id: "scheduled-1",
    backend: "codex",
    threadId: "thread-1",
    kind: "turn",
    origin: "desktop",
    status: "scheduled",
    scheduledFor: 20_000,
    displayText: "Follow up",
    turn: { input: [{ type: "text", text: "Follow up" }] },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("scheduled thread action projections", () => {
  it("retains the captured review mode through scheduled projection", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const scope = buildThreadComposerScopeKey("codex", "thread-1");
    syncScheduledActionProjections(result.current, [scheduledAction({ kind: "review", turn: undefined,
      review: { target: { type: "uncommittedChanges" }, runMode: "pwragent-sub-agent" },
    })]);
    expect(result.current.getQueuedTurns(scope)[0]?.reviewCommand?.runMode).toBe("pwragent-sub-agent");
  });

  it("shows the oversized step warning without adding it to the editable draft", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const scope = buildThreadComposerScopeKey("codex", "thread-1");
    syncScheduledActionProjections(result.current, [scheduledAction({ kind: "review", turn: undefined,
      review: { target: { type: "uncommittedChanges" }, continuationTooLong: true },
    })]);
    const [row] = result.current.getQueuedTurns(scope);
    expect(row.reviewCommand?.displayText).toContain("owning computer");
    expect(row.text).toBe("Follow up");
  });

  it("hydrates durable scheduled actions without replacing local queue state", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    store.setQueuedTurns(scopeKey, [{
      id: "local-1",
      text: "Local queue entry",
      imageAttachments: [],
      fileAttachments: [],
    }]);

    syncScheduledActionProjections(store, [scheduledAction()]);

    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({ id: "local-1" }),
      expect.objectContaining({
        scheduledActionId: "scheduled-1",
        scheduledSendAt: 20_000,
        text: "Follow up",
      }),
    ]);
  });

  it("keeps a stale-steer hold at the queue head during reconciliation", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    store.setQueuedTurns(scopeKey, [{
      id: "local-1",
      text: "Earlier queued message",
      imageAttachments: [],
      fileAttachments: [],
    }]);
    const held = scheduledAction({
      id: "held-1",
      status: "held",
      manualReleaseRequired: true,
      displayText: "Interrupted steer",
      updatedAt: 2_000,
    });

    applyScheduledActionProjection(store, held);
    expect(store.getQueuedTurns(scopeKey).map((entry) => entry.id)).toEqual([
      "scheduled-projection:held-1",
      "local-1",
    ]);

    syncScheduledActionProjections(store, [
      {
        ...held,
        queueEntryId: "scheduled-turn:held-1",
        errorMessage: "Provider still unavailable",
        updatedAt: 3_000,
      },
      scheduledAction({ id: "scheduled-2", scheduledFor: 30_000 }),
    ]);

    expect(store.getQueuedTurns(scopeKey).map((entry) => entry.id)).toEqual([
      "scheduled-projection:held-1",
      "local-1",
      "scheduled-projection:scheduled-2",
    ]);
    expect(store.getQueuedTurns(scopeKey)[0]).toMatchObject({
      queueEntryId: "scheduled-turn:held-1",
      holdReason: "Provider still unavailable",
    });
  });

  it("keeps a queued review ahead of a follow-up queued after it", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    const review = scheduledAction({
      id: "review-1",
      kind: "review",
      status: "queued",
      queueEntryId: "pending-review:1",
      turn: undefined,
      displayText: "Review changes against main",
      review: { target: { type: "baseBranch", branch: "main" }, draftText: "/review main" },
    });
    applyScheduledActionProjection(store, review);
    store.setQueuedTurns(scopeKey, [
      ...store.getQueuedTurns(scopeKey),
      {
        id: "backend-queued:follow-up",
        queueEntryId: "follow-up",
        text: "now squash and push",
        imageAttachments: [],
        fileAttachments: [],
      },
    ]);

    // The review starts when the active turn ends, before the turn FIFO
    // releases the follow-up, so a refresh must not move it behind that.
    syncScheduledActionProjections(store, [review]);

    expect(store.getQueuedTurns(scopeKey).map((entry) => entry.id)).toEqual([
      "scheduled-projection:review-1",
      "backend-queued:follow-up",
    ]);
  });

  it("keeps an agent's scheduled notice out of the composer queue", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    applyScheduledActionProjection(store, scheduledAction({
      kind: "notification",
      origin: "agent",
      displayText: "Review the changelog",
      turn: undefined,
      notification: { title: "Review the changelog", body: "It is ready.", urgency: "normal" },
    }));

    expect(store.getQueuedTurns(scopeKey)).toEqual([]);
  });

  it("removes the projection when the backend action becomes terminal", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    applyScheduledActionProjection(store, scheduledAction());

    applyScheduledActionProjection(
      store,
      scheduledAction({ status: "started", turnId: "turn-1" }),
    );

    expect(store.getQueuedTurns(scopeKey)).toEqual([]);
  });

  it("refreshes navigation when an unborn scheduled thread becomes terminal", async () => {
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const onThreadLifecycleChanged = vi.fn();
    const { result } = renderHook(() => useComposerDraftStore());
    const projection = renderHook(() => useScheduledThreadActionProjection({
      composerDraftStore: result.current,
      desktopApi: {
        listScheduledThreadActions: vi.fn(async () => ({
          actions: [],
          projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 1_000,
        })),
        onAgentEvent: (handler: (event: AgentEvent) => void) => {
          agentEventHandler = handler;
          return () => undefined;
        },
      } as unknown as DesktopApi,
      onThreadLifecycleChanged,
    }));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/scheduledAction/updated",
          params: {
            action: scheduledAction({ status: "cancelled" }),
          },
        },
      });
    });

    expect(onThreadLifecycleChanged).toHaveBeenCalledTimes(1);
    expect(onThreadLifecycleChanged).toHaveBeenCalledWith("scheduled/thread-lifecycle");
    projection.unmount();
  });

  it("turns a failed backend action into a locally recoverable draft", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");

    applyScheduledActionProjection(store, scheduledAction({
      status: "failed",
      errorMessage: "backend offline",
    }));

    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({
        failedScheduledActionId: "scheduled-1",
        errorMessage: "backend offline",
        text: "Follow up",
      }),
    ]);
    expect(
      store.getQueuedTurns(scopeKey)[0]?.scheduledActionId,
    ).toBeUndefined();
  });

  it("keeps a failed action ahead of a turn queued after it", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    const failed = scheduledAction({
      status: "failed",
      errorMessage: "backend offline",
    });
    applyScheduledActionProjection(store, failed);
    store.setQueuedTurns(scopeKey, [
      ...store.getQueuedTurns(scopeKey),
      {
        id: "queued-follow-up",
        text: "Follow up after it",
        imageAttachments: [],
        fileAttachments: [],
      },
    ]);

    // The failed row holds the queue, so neither a refresh nor a repeated
    // failure event may move it behind the turn it holds.
    syncScheduledActionProjections(store, [failed]);
    applyScheduledActionProjection(store, failed);

    expect(store.getQueuedTurns(scopeKey).map((entry) => entry.id)).toEqual([
      "scheduled-projection:scheduled-1",
      "queued-follow-up",
    ]);
  });

  it("drops a dismissed failure and does not place it again on a fresh sync", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    applyScheduledActionProjection(store, scheduledAction({
      status: "failed",
      errorMessage: "backend offline",
    }));

    // The owner publishes the dismissal as a cancelled action.
    applyScheduledActionProjection(store, scheduledAction({ status: "cancelled" }));
    expect(store.getQueuedTurns(scopeKey)).toEqual([]);

    // A new projection (reload, restart) reads the owner's list again.
    syncScheduledActionProjections(store, [scheduledAction({ status: "cancelled" })]);
    expect(store.getQueuedTurns(scopeKey)).toEqual([]);
  });

  it("reconciles compact invalidations without idle full-list polling", async () => {
    let listener!: (event: AgentEvent) => void;
    vi.useFakeTimers();
    const { result } = renderHook(() => useComposerDraftStore());
    const listScheduledThreadActions = vi.fn()
      .mockResolvedValueOnce({ actions: [], projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 1_000 })
      .mockResolvedValueOnce({
        actions: [scheduledAction()],
        projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 2_000,
      });
    const desktopApi = {
      listScheduledThreadActions,
      onAgentEvent: (next: (event: AgentEvent) => void) => { listener = next; return () => {}; },
    } as unknown as DesktopApi;
    const projection = renderHook(() => useScheduledThreadActionProjection({
      composerDraftStore: result.current,
      desktopApi,
    }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(listScheduledThreadActions).toHaveBeenCalledWith({
      projectionProtocol: 2, cursor: undefined, deadlineAt: expect.any(Number), federationTarget: undefined,
      includeFailed: true,
    }, expect.stringMatching(/^scheduled:/));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(listScheduledThreadActions).toHaveBeenCalledTimes(1);
    await act(async () => {
      listener({ backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/scheduledAction/updated" } } });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(listScheduledThreadActions).toHaveBeenCalledTimes(2);
    expect(listScheduledThreadActions).toHaveBeenLastCalledWith({
      projectionProtocol: 2, cursor: undefined, deadlineAt: expect.any(Number), federationTarget: undefined,
      terminalUpdatedAfter: 1_000,
    }, expect.stringMatching(/^scheduled:/));
    expect(
      result.current.getQueuedTurns(buildThreadComposerScopeKey("codex", "thread-1")),
    ).toEqual([
      expect.objectContaining({ scheduledActionId: "scheduled-1" }),
    ]);

    projection.unmount();
    vi.useRealTimers();
  });

  it("projects scheduled actions from every subscribed federation owner", async () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const ownerTwoAction = scheduledAction({
      id: "owner-two-action",
      backend: "acp:antigravity",
      turn: { input: [{ type: "text", text: "Follow up" }], model: "gemini-flash" },
      status: "held",
      threadId: "thread-1",
    });
    const listScheduledThreadActions = vi.fn(async (request) => ({
      actions:
        request.federationTarget?.scope === "remote"
        && request.federationTarget.instanceId === "owner-two"
          ? [ownerTwoAction]
          : request.federationTarget ? [] : [scheduledAction()],
      projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 1_000,
    }));
    const desktopApi = { listScheduledThreadActions, onAgentEvent: () => () => undefined } as unknown as DesktopApi;
    const projection = renderHook(() => useScheduledThreadActionProjection({
      composerDraftStore: result.current,
      desktopApi,
      sources: [
        { federationTarget: undefined },
        {
          federationTarget: {
            scope: "remote",
            instanceId: "owner-one",
          },
        },
        {
          federationTarget: {
            scope: "remote",
            instanceId: "owner-two",
          },
        },
      ],
    }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(listScheduledThreadActions).toHaveBeenCalledTimes(3);
    expect(listScheduledThreadActions).toHaveBeenCalledWith({
      projectionProtocol: 2, cursor: undefined, deadlineAt: expect.any(Number),
      federationTarget: {
        scope: "remote",
        instanceId: "owner-two",
      },
      includeFailed: true,
    }, expect.stringMatching(/^scheduled:/));
    expect(
      result.current.getQueuedTurns(buildThreadComposerScopeKey("acp:antigravity", "thread-1", { scope: "remote", instanceId: "owner-two" })),
    ).toEqual([
      expect.objectContaining({ scheduledActionId: "owner-two-action", model: "gemini-flash", manualReleaseRequired: true }),
    ]);

    expect(result.current.getQueuedTurns(buildThreadComposerScopeKey("codex", "thread-1")))
      .toEqual([expect.objectContaining({ scheduledActionId: "scheduled-1" })]);
    projection.unmount();
  });

  it("suspends remote reconciliation until the peer reconnects", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useComposerDraftStore());
    const listScheduledThreadActions = vi.fn(async () => ({
      actions: [],
      projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 1_000,
    }));
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer-one",
    };
    const desktopApi = {
      listScheduledThreadActions,
      onAgentEvent: () => () => undefined,
    } as unknown as DesktopApi;
    const projection = renderHook(
      ({ suspended }) => useScheduledThreadActionProjection({
        composerDraftStore: result.current,
        desktopApi,
        federationTarget,
        suspended,
      }),
      { initialProps: { suspended: false } },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(listScheduledThreadActions).toHaveBeenCalledTimes(1);

    projection.rerender({ suspended: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(listScheduledThreadActions).toHaveBeenCalledTimes(1);

    projection.rerender({ suspended: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(listScheduledThreadActions).toHaveBeenCalledTimes(2);

    projection.unmount();
    vi.useRealTimers();
  });

  it("hydrates failures retained before the renderer subscribed", async () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const listScheduledThreadActions = vi.fn(async () => ({
      actions: [scheduledAction({
        status: "failed",
        errorMessage: "failed before mount",
      })],
      projectionProtocol: 2, revision: "scheduled-revision", complete: true, observedAt: 2_000,
    }));
    const projection = renderHook(() => useScheduledThreadActionProjection({
      composerDraftStore: result.current,
      desktopApi: {
        listScheduledThreadActions,
        onAgentEvent: () => () => undefined,
      } as unknown as DesktopApi,
    }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(listScheduledThreadActions).toHaveBeenCalledWith({
      projectionProtocol: 2, cursor: undefined, deadlineAt: expect.any(Number), federationTarget: undefined,
      includeFailed: true,
    }, expect.stringMatching(/^scheduled:/));
    expect(
      result.current.getQueuedTurns(buildThreadComposerScopeKey("codex", "thread-1")),
    ).toEqual([
      expect.objectContaining({
        errorMessage: "failed before mount",
        failedScheduledActionId: "scheduled-1",
      }),
    ]);
    projection.unmount();
  });

  it("keeps review display copy separate from its editable slash command", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");

    applyScheduledActionProjection(store, scheduledAction({
      kind: "review",
      displayText: "Review changes against main",
      turn: undefined,
      review: {
        target: { type: "baseBranch", branch: "main" },
        draftText: "/review main",
      },
    }));

    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({
        text: "/review main",
        reviewCommand: expect.objectContaining({
          displayText: "Review changes against main",
        }),
      }),
    ]);
  });

  it("carries a picked reviewer onto the projected queued review", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");

    applyScheduledActionProjection(store, scheduledAction({
      kind: "review",
      displayText: "Review changes against main",
      turn: undefined,
      review: {
        target: { type: "baseBranch", branch: "main" },
        draftText: "/review main",
        reviewBackend: "acp:grok",
        model: "grok-4",
        reasoningEffort: "high",
      },
    }));

    // Without this the client-side release path re-issues the review on the
    // thread's own provider.
    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({
        reviewCommand: expect.objectContaining({
          reviewer: {
            backend: "acp:grok",
            model: "grok-4",
            reasoningEffort: "high",
          },
        }),
      }),
    ]);
  });

  it("omits the reviewer when the queued review inherits thread settings", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");

    applyScheduledActionProjection(store, scheduledAction({
      kind: "review",
      displayText: "Review changes against main",
      turn: undefined,
      review: {
        target: { type: "baseBranch", branch: "main" },
        draftText: "/review main",
        model: "gpt-5.6-sol",
      },
    }));

    expect(
      store.getQueuedTurns(scopeKey)[0]?.reviewCommand,
    ).not.toHaveProperty("reviewer");
  });

  it("deduplicates navigation queue mirrors by backend queue entry id", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    const queuedAction = scheduledAction({
      status: "queued",
      queueEntryId: "queue-entry-1",
    });
    const genericEntry = {
      id: "backend-queued:queue-entry-1",
      queueEntryId: "queue-entry-1",
      text: "Follow up",
      imageAttachments: [],
      fileAttachments: [],
    };

    store.setQueuedTurns(scopeKey, [genericEntry]);
    syncScheduledActionProjections(store, [queuedAction]);
    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({
        scheduledActionId: "scheduled-1",
        queueEntryId: "queue-entry-1",
      }),
    ]);

    store.setQueuedTurns(scopeKey, [genericEntry]);
    applyScheduledActionProjection(store, queuedAction);
    expect(store.getQueuedTurns(scopeKey)).toEqual([
      expect.objectContaining({
        scheduledActionId: "scheduled-1",
        queueEntryId: "queue-entry-1",
      }),
    ]);
  });

  it("removes a held row a restarted projection no longer receives", async () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const localScope = buildThreadComposerScopeKey("codex", "thread-1");
    const remoteTarget = { scope: "remote" as const, instanceId: "peer-1" };
    const remoteScope = buildThreadComposerScopeKey("codex", "thread-1", remoteTarget);
    const held = scheduledAction({
      id: "held-1",
      status: "held",
      queueEntryId: "scheduled-turn:held-1",
      manualReleaseRequired: true,
    });
    // An earlier projection placed both held rows, then unmounted. The local
    // action was cancelled while nothing was listening.
    syncScheduledActionProjections(store, [held]);
    syncScheduledActionProjections(store, [held], new Set(), remoteTarget);
    const failedScope = buildThreadComposerScopeKey("codex", "thread-2");
    syncScheduledActionProjections(store, [scheduledAction({
      id: "failed-1", threadId: "thread-2", status: "failed", errorMessage: "rejected",
    })]);
    act(() => {
      store.setQueuedTurns(localScope, [
        ...store.getQueuedTurns(localScope),
        { id: "local-draft", text: "typed here", imageAttachments: [], fileAttachments: [] },
      ]);
    });
    const listScheduledThreadActions = vi.fn(async (request: { federationTarget?: unknown }) => ({
      actions: request.federationTarget ? [held] : [],
      projectionProtocol: 2, revision: "after-cancel", complete: true, observedAt: 2_000,
    }));
    const projection = renderHook(() => useScheduledThreadActionProjection({
      composerDraftStore: store,
      desktopApi: {
        listScheduledThreadActions,
        onAgentEvent: () => () => undefined,
      } as unknown as DesktopApi,
    }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(store.getQueuedTurns(localScope).map((entry) => entry.id)).toEqual(["local-draft"]);
    expect(store.getQueuedTurns(failedScope)).toEqual([]);
    expect(store.getQueuedTurns(remoteScope).map((entry) => entry.id))
      .toEqual(["scheduled-projection:held-1"]);
    projection.unmount();
  });

  it("removes stale projections when a refresh no longer returns their scope", () => {
    const { result } = renderHook(() => useComposerDraftStore());
    const store = result.current;
    const scopeKey = buildThreadComposerScopeKey("codex", "thread-1");
    const projectedScopes = syncScheduledActionProjections(
      store,
      [scheduledAction()],
    );

    syncScheduledActionProjections(store, [], projectedScopes);

    expect(store.getQueuedTurns(scopeKey)).toEqual([]);
  });
});
