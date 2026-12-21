import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { OwnerQueueEvents } from "../owner-queue-services";
import {
  OPERATOR_QUESTIONS_LIST_DISMISSED_CHANNEL, OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL, OPERATOR_REQUESTS_LIST_CHANNEL, OPERATOR_REQUESTS_MARK_SEEN_CHANNEL,
} from "../../shared/ipc";

const fixture = vi.hoisted(() => {
  const target = { scope: "remote" as const, instanceId: "owner" };
  return {
    target,
    windows: [undefined, target, { scope: "remote" as const, instanceId: "other" }].map((target) => ({
      target, isDestroyed: () => false, send: vi.fn(),
    })),
    handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
    remote: vi.fn(async (..._args: unknown[]): Promise<unknown> => ["question-1"]), localDismiss: vi.fn(), localList: vi.fn(() => []),
    remoteListener: undefined as ((event: AgentEvent) => void) | undefined,
    peerListener: undefined as ((instanceId: string) => void) | undefined,
    mountedCounts: new Map<string, { live: number; revoked: number }>(),
    pins: [] as Array<{ ref: { target: typeof target; backend: string; threadId: string } }>,
  };
});

vi.mock("electron", () => ({ ipcMain: {
  removeHandler: (channel: string) => fixture.handlers.delete(channel),
  handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => fixture.handlers.set(channel, handler),
} }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({
  listRemoteThreadPins: async () => fixture.pins,
  countRemoteThreadPinsByInstance: async () => fixture.mountedCounts,
}) }));
vi.mock("../operator-requests/operator-request-runtime", () => ({
  localOperatorQuestionOperations: { dismiss: fixture.localDismiss, listDismissed: fixture.localList },
}));
vi.mock("../federation/federation-runtime", () => ({ getDesktopFederationRuntime: () => ({
  requestOperatorQuestionOperation: fixture.remote,
  onRemoteBackendEvent: (listener: (event: AgentEvent) => void) => { fixture.remoteListener = listener; return () => {}; },
  onPeerStatusChanged: (listener: (instanceId: string) => void) => { fixture.peerListener = listener; return () => {}; },
}) }));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn() }) }));

import { registerOperatorRequestIpcHandlers } from "../shell/ipc/operator-requests-ipc";
import { changesOperatorQueueMounts } from "../operator-requests/operator-request-mount-change";
import { mainWindowEventChannels } from "../shell/main-window-channels";
import { WINDOW_KIND_MAIN, _resetWindowChannelsForTests, registerWindowChannels } from "../shell/window-channels";

const events: OwnerQueueEvents = new EventEmitter();
function publishMountEvent(event: AgentEvent): void {
  if (changesOperatorQueueMounts(event)) events.emit("operatorRequestsChanged", { reason: "questions" });
}

// The real registry, fed the channels createMainWindow registers, so a
// window missing a channel misses its broadcasts here as it does in the app.
function registerTestWindows(): void {
  _resetWindowChannelsForTests();
  for (const window of fixture.windows) {
    registerWindowChannels({ webContents: window, on: () => {} } as unknown as BrowserWindow,
      WINDOW_KIND_MAIN, mainWindowEventChannels(window.target), window.target);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.mountedCounts.clear();
  fixture.pins.length = 0;
  registerTestWindows();
  registerOperatorRequestIpcHandlers({
    operatorRequests: { list: () => ({ serverRequests: [], questions: [], seenKeys: [] }), markSeen: vi.fn() },
    events,
  });
});

const question = { backend: "codex", threadId: "thread-1", messageId: "question-1" };

describe("operator question IPC ownership", () => {
  it("reads one pair per bounded owner batch while older owners keep exact thread reads", async () => {
    const older = { ...fixture.target, instanceId: "older" };
    for (const target of [fixture.target, older]) {
      for (const threadId of ["a", "b", "a"]) fixture.pins.push({ ref: { target, backend: "codex", threadId } });
    }
    const list = fixture.handlers.get(OPERATOR_REQUESTS_LIST_CHANNEL)!;
    fixture.remote.mockImplementation(async (target, operation) => {
      const value = operation === "list" ? { serverRequests: [], questions: [], seenKeys: [] } : [];
      return target === fixture.target ? { batch: "complete", value } : value;
    });
    try {
      await list({ sender: fixture.windows[0] }, {});
      for (const operation of ["list", "listPending"]) {
        expect(fixture.remote).toHaveBeenCalledWith(fixture.target, operation, {
          backend: "codex", threadId: "a", batchThreads: [{ backend: "codex", threadId: "b" }],
        });
        expect(fixture.remote).toHaveBeenCalledWith(older, operation, expect.objectContaining({ backend: "codex", threadId: "a" }));
        expect(fixture.remote).toHaveBeenCalledWith(older, operation, { backend: "codex", threadId: "b" });
      }
      expect(fixture.remote).toHaveBeenCalledTimes(6);
    } finally {
      fixture.remote.mockRestore();
    }
  });

  it.each([false, true])("routes a dismissal and its saved state to the owner (remote window: %s)", async (remoteWindow) => {
    const sender = fixture.windows[remoteWindow ? 1 : 0];
    const request = { ...question, ...(!remoteWindow ? { federationTarget: fixture.target } : {}) };
    await fixture.handlers.get(OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL)!({ sender }, request);
    expect(fixture.remote).toHaveBeenCalledWith(fixture.target, "dismiss", question);
    expect(fixture.localDismiss).not.toHaveBeenCalled();
    const response = await fixture.handlers.get(OPERATOR_QUESTIONS_LIST_DISMISSED_CHANNEL)!({ sender }, request);
    expect(response).toEqual(["question-1"]);
    expect(fixture.remote).toHaveBeenLastCalledWith(fixture.target, "listDismissed", question);
    expect(fixture.localList).not.toHaveBeenCalled();
  });

  it.each([false, true])("routes queue reads and seen marks through IPC to the owner (remote window=%s)", async (remoteWindow) => {
    const sender = fixture.windows[remoteWindow ? 1 : 0];
    fixture.remote.mockImplementationOnce(async () => ({ serverRequests: [], questions: [], seenKeys: ["todo:card"] }))
      .mockImplementationOnce(async () => []);
    const request = remoteWindow ? {} : { federationTarget: fixture.target };
    await expect(fixture.handlers.get(OPERATOR_REQUESTS_LIST_CHANNEL)!({ sender }, request)).resolves.toEqual({
      serverRequests: [], questions: [], seenKeys: ["remote-operator:owner:todo%3Acard"],
    });
    expect(fixture.remote).toHaveBeenCalledWith(fixture.target, "list", {});
    expect(fixture.remote).toHaveBeenCalledWith(fixture.target, "listPending", {});
    await fixture.handlers.get(OPERATOR_REQUESTS_MARK_SEEN_CHANNEL)!({ sender }, { keys: ["remote-operator:owner:todo%3Acard"] });
    expect(fixture.remote).toHaveBeenLastCalledWith(fixture.target, "markSeen", { keys: ["todo:card"] });
  });

  it("never falls back to a colliding local question after an owner rejects the request", async () => {
    fixture.remote.mockRejectedValueOnce(new Error("Update the owner."));
    await expect(fixture.handlers.get(OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL)!(
      { sender: fixture.windows[0] }, { ...question, federationTarget: fixture.target },
    )).rejects.toThrow("Update the owner.");
    expect(fixture.localDismiss).not.toHaveBeenCalled();
  });

  it("serves local requests and sends scoped owner changes to local windows", async () => {
    await fixture.handlers.get(OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL)!({ sender: fixture.windows[0] }, question);
    expect(fixture.localDismiss).toHaveBeenCalledWith(question);
    events.emit("operatorRequestsChanged", { reason: "questions", backend: "codex", threadId: "thread-1" });
    expect(fixture.windows[0]!.send).toHaveBeenCalledOnce();
    expect(fixture.windows[1]!.send).not.toHaveBeenCalled();
  });

  it("keeps continuous owner queues through transcript switches but refreshes on partial coverage and gaps", () => {
    const ack = (proof: object) => fixture.remoteListener!({ backend: "codex", federationTarget: fixture.target,
      notification: { method: "federation/eventStream/changed", params: { instanceId: "owner", epoch: "next", ...proof } },
    });
    ack({ navigationContinuous: true, fullNavigationContinuous: true });
    ack({ navigationContinuous: true });
    ack({});
    for (const window of fixture.windows.slice(0, 2)) expect(window.send).toHaveBeenCalledTimes(2);
  });

  it("refreshes the correct viewers on remote changes, stream recovery and reconnection", async () => {
    fixture.mountedCounts.set("owner", { live: 1, revoked: 0 });
    fixture.remoteListener!({ backend: "codex", federationTarget: fixture.target,
      notification: { method: "thread/operatorQuestions/changed", params: { backend: "codex", threadId: "thread-1" } },
    });
    for (const window of fixture.windows.slice(0, 2)) {
      expect(window.send).toHaveBeenCalledWith(OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL, {
        reason: "questions", backend: "codex", threadId: "thread-1", federationTarget: fixture.target,
      });
    }
    expect(fixture.windows[2]!.send).not.toHaveBeenCalled();
    fixture.remoteListener!({ backend: "codex", federationTarget: fixture.target,
      notification: { method: "federation/eventStream/changed", params: {} },
    } as AgentEvent);
    expect(fixture.windows[1]!.send).toHaveBeenCalledTimes(2);
    fixture.peerListener!("owner");
    await Promise.resolve();
    expect(fixture.windows[1]!.send).toHaveBeenCalledTimes(3);
    expect(fixture.windows[2]!.send).not.toHaveBeenCalled();
  });

  it("a peer status change refreshes only its full viewer when its mounts are revoked", async () => {
    fixture.mountedCounts.set("owner", { live: 1, revoked: 0 });
    fixture.mountedCounts.set("other", { live: 0, revoked: 1 });
    fixture.peerListener!("other");
    await Promise.resolve();
    expect(fixture.windows[0]!.send).not.toHaveBeenCalled();
    expect(fixture.windows[1]!.send).not.toHaveBeenCalled();
    expect(fixture.windows[2]!.send).toHaveBeenCalledOnce();
  });

  it("refreshes the main window on saved membership changes and ignores rank and summary changes", () => {
    const publish = (params: { threadId?: string; pinned?: boolean; membershipChanged?: false }) => publishMountEvent({
      backend: "codex",
      notification: { method: "navigation/remoteThreadPins/changed", params: { instanceId: "owner", ...params } },
    });
    publish({});
    publish({ threadId: "thread-1", pinned: true, membershipChanged: false });
    expect(fixture.windows[0]!.send).not.toHaveBeenCalled();
    publish({ threadId: "thread-1", pinned: true });
    publish({ pinned: false });
    expect(fixture.windows[0]!.send).toHaveBeenCalledTimes(2);
    expect(fixture.windows[1]!.send).not.toHaveBeenCalled();
    expect(fixture.windows[2]!.send).not.toHaveBeenCalled();
  });

  // A full-window viewer reads its queue from the owner. Answering a question
  // there closed it on the owner, whose own sidebar cleared, while the
  // viewer's chip stayed because the viewer window never subscribed.
  it.each([
    ["an answered or dismissed question", { reason: "questions", backend: "codex", threadId: "thread-1" }],
    ["a resolved approval or input request", { reason: "requests" }],
  ] as const)("tells a full-window viewer about %s on its owner", (_label, params) => {
    fixture.remoteListener!({ backend: "codex", federationTarget: fixture.target,
      notification: { method: "thread/operatorRequests/changed", params },
    } as AgentEvent);
    expect(fixture.windows[1]!.send).toHaveBeenCalledWith(OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL, {
      ...params, federationTarget: fixture.target,
    });
    expect(fixture.windows[2]!.send).not.toHaveBeenCalled();
  });
});
