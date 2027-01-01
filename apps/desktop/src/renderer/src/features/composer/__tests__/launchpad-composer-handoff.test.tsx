import { buildThreadComposerScopeKey } from "../useComposerDraftStore";
import { applyScheduledActionProjection, syncScheduledActionProjections } from "../../../lib/useScheduledThreadActionProjection";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { DesktopApi } from "../../../lib/desktop-api";
import { beginLaunchpadComposition, getLaunchpadComposerDestination, handoffLaunchpadComposer, resolveLaunchpadComposerScope, startLaunchpadComposer } from "../launchpad-composer-handoff";
import { getNextReleasableQueuedTurn, useComposerDraftStore } from "../useComposerDraftStore";

const thread: NavigationThreadSummary = {
  id: "new-thread",
  source: "codex",
  title: "Initial message",
  titleSource: "explicit",
  linkedDirectories: [],
  inbox: { inInbox: false },
  optimisticActiveTurn: { id: "first-turn" },
};
const source = "launchpad:project";
const target = buildThreadComposerScopeKey("codex", "new-thread");
const draft = (text: string) => ({
  draft: text,
  imageAttachments: [],
  fileAttachments: [],
  skillTokens: [],
});
const queued = (text: string) => ({
  id: text,
  text,
  input: [{ type: "text" as const, text }],
  imageAttachments: [],
  fileAttachments: [],
});

describe("launchpad composer handoff", () => {
  it("keeps pending attachments and queued edits with one start across both handoffs", () => {
    const { result } = renderHook(useComposerDraftStore);
    const store = result.current;
    const starting = "launchpad:starting:1:project";
    const destination = getLaunchpadComposerDestination(store, source);
    destination.submitting = true;
    store.pushDraft(source, draft("Earlier project draft"));
    store.pushDraft(source, draft("Parked project draft"));
    store.set(source, draft("Typed after Send"));
    store.setQueuedTurns(source, [queued("While preparing")]);
    startLaunchpadComposer(store, source, starting);
    expect(destination.scopeKey).toBe(starting);
    expect(store.get(source)?.draft).toBe("Parked project draft");
    expect(store.getQueuedTurns(source)).toEqual([]);
    beginLaunchpadComposition(store, source);
    handoffLaunchpadComposer(store, starting, thread);
    expect(destination.scopeKey).toBe(target);
    expect(store.get(target)?.draft).toBe("Typed after Send");
    expect(store.getQueuedTurns(target).map((item) => item.text)).toEqual(["While preparing"]);
    expect(store.popDraft(target)).toBeUndefined();
    expect(store.popDraft(source)?.draft).toBe("Earlier project draft");
  });

  it("moves the latest draft, parked drafts, and ordered follow-ups before selecting the thread", () => {
    const { result } = renderHook(useComposerDraftStore);
    const store = result.current;
    store.set(source, draft("Still typing"));
    store.pushDraft(source, draft("Older draft"));
    store.setQueuedTurns(source, [queued("second"), queued("third")]);
    act(() => handoffLaunchpadComposer(store, "launchpad:project", thread));
    expect(store.get(target)?.draft).toBe("Still typing");
    expect(store.popDraft(target)?.draft).toBe("Older draft");
    expect(store.getQueuedTurns(target).map((entry) => entry.text)).toEqual(["second", "third"]);
    expect(store.get(source)).toBeUndefined();
    expect(store.getQueuedTurns(source)).toEqual([]);
    expect(resolveLaunchpadComposerScope(store, source)).toBe(target);
  });

  it("retains the destination for an attachment finishing after another launchpad opens", () => {
    const { result } = renderHook(useComposerDraftStore);
    const destination = getLaunchpadComposerDestination(result.current, source);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread));
    beginLaunchpadComposition(result.current, source);
    expect(destination.scopeKey).toBe(target);
    expect(getLaunchpadComposerDestination(result.current, source).scopeKey).toBe(source);
  });

  it("steers the created thread even if another conversation is selected", async () => {
    const { result } = renderHook(useComposerDraftStore);
    const steerTurn = vi.fn<NonNullable<DesktopApi["steerTurn"]>>().mockResolvedValue({
      backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered",
    });
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, { steerTurn }));
    expect(steerTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: thread.id,
      expectedTurnId: "first-turn",
      input: [{ type: "text", text: "correction" }],
    }));
    await waitFor(() => expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ steerDelivery: "accepted", backendQueuePending: true }));
  });

  it("starts a Plan follow-up's fallback turn in Plan mode", async () => {
    const { result } = renderHook(useComposerDraftStore);
    const steerTurn = vi.fn<NonNullable<DesktopApi["steerTurn"]>>().mockResolvedValue({
      backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered",
    });
    const collaborationMode = { mode: "plan", settings: { developerInstructions: null } } as const;
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true, collaborationMode }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, { steerTurn }));
    expect(steerTurn.mock.calls[0]![0].fallback?.turn.collaborationMode).toEqual(collaborationMode);
    await waitFor(() => expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ steerDelivery: "accepted" }));
  });

  it("leaves a paused steer-when-ready follow-up waiting for Resume", async () => {
    const { result } = renderHook(useComposerDraftStore);
    const steerTurn = vi.fn<NonNullable<DesktopApi["steerTurn"]>>();
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true, paused: true }]);

    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, { steerTurn }));
    await act(async () => { await Promise.resolve(); });

    expect(steerTurn).not.toHaveBeenCalled();
    const [entry] = result.current.getQueuedTurns(target);
    expect(entry).toMatchObject({ id: "correction", paused: true, steerWhenReady: true });
    expect(entry).not.toHaveProperty("backendQueuePending");
    expect(entry).not.toHaveProperty("steerDelivery");
  });

  it.each(["before", "after"])("keeps the steer visible until its user message arrives %s the response", async (order) => {
    const { result } = renderHook(useComposerDraftStore);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    const unsubscribe = vi.fn();
    let resolve!: (value: Awaited<ReturnType<NonNullable<DesktopApi["steerTurn"]>>>) => void;
    const steerTurn = vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<DesktopApi["steerTurn"]>>>>((done) => { resolve = done; }));
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, {
      steerTurn,
      onAgentEvent: (callback) => { emit = callback; return unsubscribe; },
    }));
    expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ steerDelivery: "sending", backendQueuePending: true });
    const message = (type = "userMessage", threadId = thread.id, turnId = "first-turn") => emit({
      backend: "codex", notification: { method: "item/completed", params: {
        threadId, turnId, item: { id: "user-correction", type, content: [{ type: "text", text: "correction" }] },
      } },
    });
    act(() => { message("agentMessage"); message("userMessage", "other"); message("userMessage", thread.id, "other-turn"); });
    expect(result.current.getQueuedTurns(target)).toHaveLength(1);
    if (order === "before") act(() => message());
    await act(async () => resolve({ backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered" }));
    if (order === "after") {
      expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ steerDelivery: "accepted", backendQueuePending: true });
      expect(getNextReleasableQueuedTurn(result.current.getQueuedTurns(target))).toBeUndefined();
      act(() => message());
    }
    expect(result.current.getQueuedTurns(target)).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("holds unconfirmed delivery when the turn ends and releases its listener", async () => {
    const { result } = renderHook(useComposerDraftStore);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    const unsubscribe = vi.fn();
    const steerTurn = vi.fn<NonNullable<DesktopApi["steerTurn"]>>().mockResolvedValue({
      backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered",
    });
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, {
      steerTurn, onAgentEvent: (callback) => { emit = callback; return unsubscribe; },
    }));
    await waitFor(() => expect(result.current.getQueuedTurns(target)[0].steerDelivery).toBe("accepted"));
    act(() => emit({ backend: "codex", notification: {
      method: "turn/completed", params: { threadId: thread.id, turnId: "first-turn", turn: { id: "first-turn", status: "completed", output: [] } },
    } }));
    expect(result.current.getQueuedTurns(target)[0]).toMatchObject({
      text: "correction", manualReleaseRequired: true, backendQueuePending: false, steerDelivery: undefined,
    });
    expect(getNextReleasableQueuedTurn(result.current.getQueuedTurns(target))).toBeUndefined();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("retains backend recovery ownership when the turn ends before a held response", async () => {
    const { result } = renderHook(useComposerDraftStore);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    const unsubscribe = vi.fn();
    let resolve!: (value: Awaited<ReturnType<NonNullable<DesktopApi["steerTurn"]>>>) => void;
    const steerTurn = vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<DesktopApi["steerTurn"]>>>>((done) => { resolve = done; }));
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, {
      steerTurn, onAgentEvent: (callback) => { emit = callback; return unsubscribe; },
    }));
    act(() => emit({ backend: "codex", notification: {
      method: "turn/completed", params: { threadId: thread.id, turnId: "first-turn", turn: { id: "first-turn", status: "completed", output: [] } },
    } }));
    await act(async () => resolve({ backend: "codex", threadId: thread.id, turnId: "first-turn",
      disposition: "held", queueEntryId: "held-entry", holdReason: "Turn finished",
    }));
    expect(result.current.getQueuedTurns(target)[0]).toMatchObject({
      queueEntryId: "held-entry", text: "correction", manualReleaseRequired: true,
      backendQueuePending: false, steerDelivery: undefined,
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each(["turn/failed", "turn/cancelled"] as const)("recovers unconfirmed delivery on %s", async (method) => {
    const { result } = renderHook(useComposerDraftStore);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    const unsubscribe = vi.fn();
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    await act(async () => handoffLaunchpadComposer(result.current, "launchpad:project", thread, {
      steerTurn: async () => ({ backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered" }),
      onAgentEvent: (callback) => { emit = callback; return unsubscribe; },
    }));
    act(() => emit({ backend: "codex", notification: method === "turn/failed"
      ? { method, params: { threadId: thread.id, turnId: "first-turn", turn: { id: "first-turn", status: "failed", error: { message: "Provider failed" } } } }
      : { method, params: { threadId: thread.id, turnId: "first-turn", turn: { id: "first-turn", status: "cancelled" } } },
    }));
    expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ manualReleaseRequired: true, backendQueuePending: false });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each(["before", "after", "delivery-before"])("keeps ACP ownership across the old turn ending %s the response", async (order) => {
    const { result } = renderHook(useComposerDraftStore);
    const acpThread = { ...thread, source: "acp:grok" as const };
    const acpTarget = buildThreadComposerScopeKey(acpThread.source, thread.id);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    const unsubscribe = vi.fn();
    let resolve!: (value: Awaited<ReturnType<NonNullable<DesktopApi["steerTurn"]>>>) => void;
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", acpThread, {
      steerTurn: () => new Promise((done) => { resolve = done; }),
      onAgentEvent: (callback) => { emit = callback; return unsubscribe; },
    }));
    const end = () => emit({ backend: acpThread.source, notification: {
      method: "turn/completed", params: { threadId: thread.id, turnId: "first-turn", turn: { id: "first-turn", status: "completed", output: [] } },
    } });
    const deliver = () => emit({ backend: acpThread.source, notification: { method: "item/completed", params: {
      threadId: thread.id, turnId: "next-turn", item: { id: "delivered-message", type: "userMessage", content: [{ type: "text", text: "correction" }] },
    } } });
    if (order !== "after") act(end);
    if (order === "delivery-before") act(deliver);
    await act(async () => resolve({ backend: acpThread.source, threadId: thread.id, turnId: "first-turn", disposition: "queued" }));
    if (order === "after") act(end);
    if (order === "delivery-before") {
      expect(result.current.getQueuedTurns(acpTarget)).toEqual([]);
      expect(unsubscribe).toHaveBeenCalledOnce();
      return;
    }
    expect(result.current.getQueuedTurns(acpTarget)[0]).toMatchObject({ backendQueuePending: true, steerDelivery: "accepted" });
    expect(result.current.getQueuedTurns(acpTarget)[0].manualReleaseRequired).not.toBe(true);
    expect(unsubscribe).not.toHaveBeenCalled();
    act(deliver);
    expect(result.current.getQueuedTurns(acpTarget)).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("confirms file-only delivery using the submitted file-reference text", async () => {
    const { result } = renderHook(useComposerDraftStore);
    let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] = () => undefined;
    result.current.setQueuedTurns(source, [{ ...queued(""), steerWhenReady: true,
      input: [{ type: "text", text: "[@notes.txt](/repo/notes.txt)" }],
      fileAttachments: [{ id: "file", label: "notes.txt", path: "/repo/notes.txt" }],
    }]);
    await act(async () => handoffLaunchpadComposer(result.current, "launchpad:project", thread, {
      steerTurn: async () => ({ backend: "codex", threadId: thread.id, turnId: "first-turn", disposition: "steered" }),
      onAgentEvent: (callback) => { emit = callback; return () => undefined; },
    }));
    act(() => emit({ backend: "codex", notification: { method: "item/completed", params: {
      threadId: thread.id, turnId: "first-turn", item: { id: "delivered-message", type: "userMessage", content: [{ type: "text", text: "[@notes.txt](/repo/notes.txt)" }] },
    } } }));
    expect(result.current.getQueuedTurns(target)).toEqual([]);
  });

  it("holds a failed steer for explicit recovery without losing its content", async () => {
    const { result } = renderHook(useComposerDraftStore);
    const steerTurn = vi.fn().mockRejectedValue(new Error("Connection lost"));
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", thread, { steerTurn }));
    await waitFor(() => expect(result.current.getQueuedTurns(target)[0]).toMatchObject({
      text: "correction", manualReleaseRequired: true, backendQueuePending: false,
      errorMessage: "Connection lost",
    }));
    expect(getNextReleasableQueuedTurn(result.current.getQueuedTurns(target))).toBeUndefined();
  });

  it.each(["event", "refresh", "early event"])("releases scheduled follow-ups only after positive admission (%s)", (delivery) => {
    const { result } = renderHook(useComposerDraftStore);
    const store = result.current;
    const action: ScheduledThreadAction = {
      id: "scheduled-first", backend: "codex", threadId: thread.id, kind: "turn", origin: "desktop",
      status: "started", scheduledFor: 100, createdAt: 1, updatedAt: 101,
      turnId: "scheduled-turn", displayText: "First message",
    };
    if (delivery === "early event") act(() => applyScheduledActionProjection(store, action));
    store.setQueuedTurns(source, [queued("second"), queued("third")]);
    act(() => handoffLaunchpadComposer(store, "launchpad:project", {
      ...thread, optimisticActiveTurn: undefined,
      scheduledStart: { actionId: action.id, scheduledFor: 100, state: "scheduled" },
    }));
    if (delivery !== "early event") {
      expect(store.getQueuedTurns(target)[0].manualReleaseRequired).not.toBe(true);
      expect(getNextReleasableQueuedTurn(store.getQueuedTurns(target), 1000)).toBeUndefined();
      // Neither the due time nor a stale/empty refresh proves admission.
      act(() => syncScheduledActionProjections(store, [], new Set([target])));
      expect(getNextReleasableQueuedTurn(store.getQueuedTurns(target), 1000)).toBeUndefined();
      act(() => delivery === "event"
        ? applyScheduledActionProjection(store, action)
        : syncScheduledActionProjections(store, [action]));
    }
    expect(getNextReleasableQueuedTurn(store.getQueuedTurns(target))?.text).toBe("second");
    expect(store.getQueuedTurns(target).map((entry) => entry.text)).toEqual(["second", "third"]);
  });

  it("delivers a scheduled steer when the first action starts", async () => {
    const { result } = renderHook(useComposerDraftStore);
    const steerTurn = vi.fn<NonNullable<DesktopApi["steerTurn"]>>().mockResolvedValue({
      backend: "codex", threadId: thread.id, turnId: "scheduled-turn", disposition: "steered",
    });
    result.current.setQueuedTurns(source, [{ ...queued("correction"), steerWhenReady: true }]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", {
      ...thread, optimisticActiveTurn: undefined,
      scheduledStart: { actionId: "first", scheduledFor: 100, state: "scheduled" },
    }, { steerTurn }));
    expect(steerTurn).not.toHaveBeenCalled();
    act(() => applyScheduledActionProjection(result.current, {
      id: "first", backend: "codex", threadId: thread.id, kind: "turn", origin: "desktop",
      status: "started", scheduledFor: 100, createdAt: 1, updatedAt: 101,
      turnId: "scheduled-turn", displayText: "First message",
    }));
    expect(steerTurn).toHaveBeenCalledWith(expect.objectContaining({ expectedTurnId: "scheduled-turn" }));
    await waitFor(() => expect(result.current.getQueuedTurns(target)[0]).toMatchObject({ steerDelivery: "accepted", backendQueuePending: true }));
  });

  it("does not release follow-ups ahead of a first message whose setup failed", () => {
    const { result } = renderHook(useComposerDraftStore);
    result.current.setQueuedTurns(source, [queued("second")]);
    act(() => handoffLaunchpadComposer(result.current, "launchpad:project", {
      ...thread, optimisticActiveTurn: undefined,
    }));
    expect(result.current.getQueuedTurns(target)[0].manualReleaseRequired).toBe(true);
    expect(getNextReleasableQueuedTurn(result.current.getQueuedTurns(target))).toBeUndefined();
  });
});
