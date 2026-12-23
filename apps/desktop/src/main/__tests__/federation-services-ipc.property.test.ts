import fc from "fast-check";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ServiceForward,
  ServiceThread,
  ServiceUiRequest,
  ServiceUiResponse,
  ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import {
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_METHODS,
  FEDERATION_SERVICE_V2_CAPABILITY,
} from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_SERVICES_CHANNEL } from "../../shared/ipc";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { getDesktopNavigationQueryPool, resetDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";

type MockSender = EventEmitter & {
  id: number;
  destroyed: boolean;
  isDestroyed: () => boolean;
};
type MockEvent = { sender: MockSender };
type IpcHandler = (event: MockEvent, input: ServiceUiRequest) => Promise<ServiceUiResponse>;

const mock = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: IpcHandler) => void>(),
  removeHandler: vi.fn<(channel: string) => void>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(async () => undefined),
  runtime: undefined as DesktopFederationRuntime | undefined,
}));

vi.mock("electron", () => ({
  ipcMain: { handle: mock.handle, removeHandler: mock.removeHandler },
  shell: { openExternal: mock.openExternal },
}));

vi.mock("../federation/federation-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../federation/federation-runtime")>();
  return {
    ...actual,
    getDesktopFederationRuntime: () => {
      if (!mock.runtime) throw new Error("Test runtime not configured.");
      return mock.runtime;
    },
  };
});

import { DesktopFederationRuntime as RealDesktopFederationRuntime } from "../federation/federation-runtime";
import { disposeFederationServicesIpc, registerFederationServicesIpc } from "../shell/ipc/federation-services";

const LOCAL_OWNER = "owner-local";
const REMOTE_OWNER = "owner-remote";

type Deferred<T> = PromiseWithResolvers<T>;

type PendingList = {
  instanceId: string;
  thread: ServiceThread;
  deferred: Deferred<ThreadService[]>;
};

type PendingConnect = {
  windowId: number;
  service: ThreadService;
  deferred: Deferred<ServiceForward>;
};

type RuntimeInternals = {
  localInstanceId: string;
  serviceViews: Map<number, { viewId: string; instanceId: string; thread: ServiceThread }>;
  serviceForwarder: {
    list: (windowId: number, instanceId: string, thread: ServiceThread) => ServiceForward[];
    connect: (windowId: number, service: ThreadService) => Promise<ServiceForward>;
    disconnect: (windowId: number, forwardId: string) => void;
    leave: (windowId: number, thread?: ServiceThread, instanceId?: string) => void;
    dispose: () => void;
  };
  visiblePeers: () => unknown[];
  viewerCapabilitiesFor: () => string[];
  rpcFor: (target: { scope: "remote"; instanceId: string }) => {
    request: <T>(params: { method: string; params: unknown }) => Promise<T>;
  };
};

function makeService(instanceId: string, threadId: string, serviceId = `svc-${threadId}`): ThreadService {
  return {
    backend: "codex",
    threadId,
    serviceId,
    ownerInstanceId: instanceId,
    ownerSessionId: "session-1",
    address: "127.0.0.1",
    port: 3000,
    protocol: "http",
    name: `Preview ${threadId}`,
    description: "",
    createdAt: 1,
    expiresAt: 10_000,
  };
}

function makeSender(id = 1): MockEvent {
  const sender = Object.assign(new EventEmitter(), {
    id,
    destroyed: false,
    isDestroyed() {
      return sender.destroyed;
    },
  });
  return { sender };
}

function createHarness() {
  const runtime = new RealDesktopFederationRuntime();
  const internals = runtime as unknown as RuntimeInternals;
  internals.localInstanceId = LOCAL_OWNER;

  let nextForwardSeq = 1;
  const forwards = new Map<string, { windowId: number; forward: ServiceForward }>();
    const pendingLists: PendingList[] = [];
  const pendingConnects: PendingConnect[] = [];
  const removedServices: Array<{ instanceId: string; threadId: string; serviceId: string }> = [];
  const pendingRemoveResolvers: Array<Deferred<void>> = [];
  let holdNextRemove = false;
  let listRpcCount = 0;

  const serviceForwarder = {
    list: vi.fn((windowId: number, instanceId: string, thread: ServiceThread): ServiceForward[] =>
      [...forwards.values()]
        .filter((entry) => entry.windowId === windowId
          && entry.forward.service.ownerInstanceId === instanceId
          && entry.forward.service.backend === thread.backend
          && entry.forward.service.threadId === thread.threadId)
        .map((entry) => ({ ...entry.forward, service: { ...entry.forward.service } })),
    ),
    connect: vi.fn(async (windowId: number, service: ThreadService): Promise<ServiceForward> => {
      const existing = serviceForwarder.list(windowId, service.ownerInstanceId, service)
        .find((entry) => entry.service.serviceId === service.serviceId);
      if (existing) return existing;
      const deferred = Promise.withResolvers<ServiceForward>();
      pendingConnects.push({ windowId, service, deferred });
      return await deferred.promise;
    }),
    disconnect: vi.fn((windowId: number, forwardId: string): void => {
      const entry = forwards.get(forwardId);
      if (entry?.windowId === windowId) forwards.delete(forwardId);
    }),
    leave: vi.fn((windowId: number, thread?: ServiceThread, instanceId?: string): void => {
      for (const [forwardId, entry] of forwards) {
        if (entry.windowId !== windowId) continue;
        if (instanceId && entry.forward.service.ownerInstanceId !== instanceId) continue;
        if (thread && (entry.forward.service.backend !== thread.backend || entry.forward.service.threadId !== thread.threadId)) continue;
        forwards.delete(forwardId);
      }
    }),
    disconnectPeer: vi.fn((): void => undefined),
    dispose: vi.fn((): void => {
      forwards.clear();
    }),
  };

  internals.serviceForwarder = serviceForwarder;

  vi.spyOn(runtime, "threadServices").mockReturnValue({
    list: async (thread: ServiceThread) => {
      const deferred = Promise.withResolvers<ThreadService[]>();
      pendingLists.push({ instanceId: LOCAL_OWNER, thread, deferred });
      return await deferred.promise;
    },
    remove: (thread: ServiceThread, serviceId: string) => {
      removedServices.push({ instanceId: LOCAL_OWNER, threadId: thread.threadId, serviceId });
    },
    leaseHolders: () => [],
  } as never);

  vi.spyOn(runtime, "receiverPermissions").mockReturnValue({
    remoteShells: false,
    portForwarding: true,
    filePush: false,
    filePull: false,
    filePullOutsideThreadDirectories: false,
  });

  const visiblePeersSpy = vi.spyOn(internals, "visiblePeers").mockReturnValue([{
    id: REMOTE_OWNER,
    label: "Fixture Peer",
    shortLabel: "Peer",
    status: "connected",
    capabilities: [FEDERATION_SERVICE_CAPABILITY, FEDERATION_SERVICE_V2_CAPABILITY],
    receiverPermissions: { portForwarding: true },
  }]);

  vi.spyOn(internals, "viewerCapabilitiesFor").mockReturnValue([
    FEDERATION_SERVICE_CAPABILITY,
    FEDERATION_SERVICE_V2_CAPABILITY,
  ]);

  vi.spyOn(internals, "rpcFor").mockImplementation(({ instanceId }) => ({
    request: async <T>({ method, params }: { method: string; params: unknown }): Promise<T> => {
      if (method === FEDERATION_SERVICE_METHODS.remove) {
        const { threadId, serviceId } = params as { threadId: string; serviceId: string };
        removedServices.push({ instanceId, threadId, serviceId });
        if (holdNextRemove) {
          holdNextRemove = false;
          const deferred = Promise.withResolvers<void>();
          pendingRemoveResolvers.push(deferred);
          await deferred.promise;
        }
        return undefined as T;
      }
      if (method === FEDERATION_SERVICE_METHODS.list) {
        listRpcCount += 1;
        const deferred = Promise.withResolvers<ThreadService[]>();
        pendingLists.push({ instanceId, thread: params as ServiceThread, deferred });
        return await deferred.promise as T;
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  }));

  const resolveConnect = (index: number, outcome: "ok" | "fail" = "ok"): ServiceForward | undefined => {
    const [pending] = pendingConnects.splice(index, 1);
    if (!pending) return undefined;
    if (outcome === "fail") {
      pending.deferred.reject(new Error("Owner refused lease."));
      return undefined;
    }
    const localPort = 40_000 + nextForwardSeq;
    const forward: ServiceForward = {
      forwardId: `fwd-${nextForwardSeq++}`,
      service: pending.service,
      localPort,
      url: `http://127.0.0.1:${localPort}/`,
      sentBytes: 0,
      receivedBytes: 0,
    };
    forwards.set(forward.forwardId, { windowId: pending.windowId, forward });
    pending.deferred.resolve(forward);
    return forward;
  };

  const resolveList = (index: number, services: ThreadService[] | Error): void => {
    const [pending] = pendingLists.splice(index, 1);
    if (!pending) return;
    if (services instanceof Error) pending.deferred.reject(services);
    else pending.deferred.resolve(services);
  };

  mock.runtime = runtime;
  registerFederationServicesIpc();
  const handleCall = mock.handle.mock.calls.find(([channel]) => channel === FEDERATION_SERVICES_CHANNEL)?.[1];
  if (!handleCall) throw new Error("IPC handler was not registered.");

  return {
    runtime,
    internals,
    handleCall,
    forwards,
    pendingLists,
    pendingConnects,
    removedServices,
    pendingRemoveResolvers,
    serviceForwarder,
    visiblePeersSpy,
    setHoldNextRemove: (value: boolean) => { holdNextRemove = value; },
    listRpcCount: () => listRpcCount,
    resolveList,
    resolveConnect,
    activeForwardIds: () => [...forwards.keys()].sort(),
    activeView: (windowId = 1) => internals.serviceViews.get(windowId),
    close: async () => {
      disposeFederationServicesIpc();
      await runtime.stop();
      mock.runtime = undefined;
    },
  };
}

afterEach(() => {
  disposeFederationServicesIpc();
  mock.runtime = undefined;
  vi.clearAllMocks();
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("federation thread-services IPC cancellation", () => {
  it("cancels a superseded background watch cleanly through Electron IPC without affecting the newer view", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    try {
      const watch1 = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      expect(harness.pendingLists).toHaveLength(1);

      await expect(harness.handleCall(event, {
        action: "leave", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      })).resolves.toEqual({ services: [], forwards: [] });

      const service2 = makeService(REMOTE_OWNER, "thread-2", "svc-2");
      const watch2 = harness.handleCall(event, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-2", instanceId: REMOTE_OWNER,
      });
      expect(harness.pendingLists).toHaveLength(2);

      // Complete view-2 first so it is the settled active view, then finish stale view-1.
      harness.resolveList(1, [service2]);
      await expect(watch2).resolves.toEqual({
        services: [service2],
        forwards: [],
        forwarding: "allowed",
      });

      const service1 = makeService(REMOTE_OWNER, "thread-1", "svc-1");
      harness.resolveList(0, [service1]);
      await expect(watch1).resolves.toEqual({ services: [], forwards: [], cancelled: true });

      expect(harness.activeView(1)).toEqual({
        viewId: "view-2",
        instanceId: REMOTE_OWNER,
        thread: { backend: "codex", threadId: "thread-2" },
      });
    } finally {
      await harness.close();
    }
  });

  it("does not let a stale empty watch on the same thread disconnect the newer view's live forward", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const service = makeService(REMOTE_OWNER, "thread-1", "svc-1");
    try {
      // Initial view starts a watch that lags behind.
      const staleWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });

      // A newer view mounts on the same thread (e.g. remount) without waiting for leave.
      const freshWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(1, [service]);
      await expect(freshWatch).resolves.toMatchObject({ services: [service], forwards: [] });

      // User connects a forward on view-2.
      const connect = harness.handleCall(event, {
        action: "connect", viewId: "view-2", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      harness.resolveList(1, [service]);
      await flushMicrotasks();
      expect(harness.pendingConnects).toHaveLength(1);
      const forward = harness.resolveConnect(0, "ok")!;
      await expect(connect).resolves.toMatchObject({ forwards: [forward] });
      expect(harness.activeForwardIds()).toEqual([forward.forwardId]);

      // Stale watch from view-1 resolves with an empty list: must cancel without disconnecting view-2's forward.
      harness.resolveList(0, []);
      await expect(staleWatch).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      expect(harness.activeForwardIds()).toEqual([forward.forwardId]);
      expect(harness.activeView(1)?.viewId).toBe("view-2");
    } finally {
      await harness.close();
    }
  });

  it("treats a late rejection from a superseded watch as cancellation while preserving genuine active watch errors", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    try {
      // Active watch fails genuinely.
      const activeWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, new Error("RPC timed out."));
      await expect(activeWatch).rejects.toThrow("RPC timed out.");

      // Next watch gets superseded before its RPC rejects.
      const supersededWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      const newerWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-2", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(1, []);
      await expect(newerWatch).resolves.toEqual({ services: [], forwards: [] });

      harness.resolveList(0, new Error("Peer disconnected."));
      await expect(supersededWatch).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      expect(harness.activeView(1)?.viewId).toBe("view-2");
    } finally {
      await harness.close();
    }
  });

  it("preserves stale-view errors and forward cleanup for manual actions", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const service = makeService(REMOTE_OWNER, "thread-1", "svc-1");
    try {
      const watch1 = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await expect(watch1).resolves.toMatchObject({ services: [service] });

      // Start a manual connect on view-1, then switch to view-2 before connect finishes.
      const connect1 = harness.handleCall(event, {
        action: "connect", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      harness.resolveList(0, [service]);
      await flushMicrotasks();
      expect(harness.pendingConnects).toHaveLength(1);

      const watch2 = harness.handleCall(event, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-2", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, []);
      await expect(watch2).resolves.toEqual({ services: [], forwards: [] });

      // When stale connect finishes, it must reject and immediately tear down its orphaned forward.
      harness.resolveConnect(0, "ok");
      await expect(connect1).rejects.toThrow("Service viewer closed or changed thread.");
      expect(harness.activeForwardIds()).toEqual([]);

      // Manual actions from stale view-1 still reject with the stale-view guard.
      for (const action of ["list", "disconnect", "open", "remove"] as const) {
        await expect(harness.handleCall(event, {
          action,
          viewId: "view-1",
          backend: "codex",
          threadId: "thread-1",
          instanceId: REMOTE_OWNER,
          serviceId: service.serviceId,
          forwardId: "fwd-1",
        })).rejects.toThrow("Service viewer closed or changed thread.");
      }
      expect(harness.activeView(1)?.viewId).toBe("view-2");
    } finally {
      await harness.close();
    }
  });

  it("cancels background watches and leaves on destroyed windows while rejecting manual open without opening a browser", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const service = makeService(REMOTE_OWNER, "thread-1", "svc-1");
    try {
      const watch = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      event.sender.destroyed = true;
      harness.resolveList(0, [service]);
      await expect(watch).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      expect(harness.activeView(1)).toBeUndefined();

      // A late leave on a destroyed sender also settles cleanly.
      await expect(harness.handleCall(event, {
        action: "leave", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      })).resolves.toEqual({ services: [], forwards: [] });

      // A manual open when the sender is destroyed rejects and never calls shell.openExternal.
      const event2 = makeSender(2);
      const watch2 = harness.handleCall(event2, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await watch2;
      const connect2 = harness.handleCall(event2, {
        action: "connect", viewId: "view-2", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      harness.resolveList(0, [service]);
      await flushMicrotasks();
      expect(harness.pendingConnects).toHaveLength(1);
      const forward = harness.resolveConnect(0, "ok")!;
      await connect2;

      const open2 = harness.handleCall(event2, {
        action: "open", viewId: "view-2", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, forwardId: forward.forwardId,
      });
      event2.sender.destroyed = true;
      harness.resolveList(0, [service]);
      await expect(open2).rejects.toThrow("Service viewer closed.");
      expect(mock.openExternal).not.toHaveBeenCalled();
      expect(harness.activeForwardIds()).toEqual([]);

      // Rejected threadServiceAction racing a destroyed sender hits the IPC catch branch:
      // background watch cancels cleanly and cleans up; manual action rejects with "Service viewer closed." and cleans up.
      const event3 = makeSender(3);
      const rejectingWatch = harness.handleCall(event3, {
        action: "watch", viewId: "view-3", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      event3.sender.destroyed = true;
      harness.resolveList(0, new Error("RPC failed during teardown."));
      await expect(rejectingWatch).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      expect(harness.activeView(3)).toBeUndefined();

      const event4 = makeSender(4);
      const watch4 = harness.handleCall(event4, {
        action: "watch", viewId: "view-4", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await watch4;
      const connect4 = harness.handleCall(event4, {
        action: "connect", viewId: "view-4", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      harness.resolveList(0, [service]);
      await flushMicrotasks();
      expect(harness.pendingConnects).toHaveLength(1);
      const forward4 = harness.resolveConnect(0, "ok")!;
      await connect4;
      expect(harness.activeForwardIds()).toEqual([forward4.forwardId]);

      const rejectingOpen = harness.handleCall(event4, {
        action: "open", viewId: "view-4", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, forwardId: forward4.forwardId,
      });
      event4.sender.destroyed = true;
      harness.resolveList(0, new Error("RPC failed during teardown."));
      await expect(rejectingOpen).rejects.toThrow("Service viewer closed.");
      expect(mock.openExternal).not.toHaveBeenCalled();
      expect(harness.activeView(4)).toBeUndefined();
      expect(harness.activeForwardIds()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  type ModelOp =
    | { kind: "watch"; viewId: string; threadId: string; remote: boolean }
    | { kind: "leave"; viewId: string; threadId: string; remote: boolean }
    | { kind: "connect"; viewId: string; threadId: string; remote: boolean }
    | { kind: "list"; viewId: string; threadId: string; remote: boolean }
    | { kind: "stop" }
    | { kind: "resolveList"; pick: number; outcome: "service" | "empty" | "error" }
    | { kind: "resolveConnect"; pick: number; outcome: "ok" | "fail" };

  const viewIdArb = fc.constantFrom("v1", "v2", "v3");
  const threadIdArb = fc.constantFrom("t1", "t2");
  const modelOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
    fc.record({ kind: fc.constant("watch" as const), viewId: viewIdArb, threadId: threadIdArb, remote: fc.boolean() }),
    fc.record({ kind: fc.constant("leave" as const), viewId: viewIdArb, threadId: threadIdArb, remote: fc.boolean() }),
    fc.record({ kind: fc.constant("connect" as const), viewId: viewIdArb, threadId: threadIdArb, remote: fc.constant(true) }),
    fc.record({ kind: fc.constant("list" as const), viewId: viewIdArb, threadId: threadIdArb, remote: fc.boolean() }),
    fc.constant({ kind: "stop" as const }),
    fc.record({ kind: fc.constant("resolveList" as const), pick: fc.nat(8), outcome: fc.constantFrom("service" as const, "empty" as const, "error" as const) }),
    fc.record({ kind: fc.constant("resolveConnect" as const), pick: fc.nat(8), outcome: fc.constantFrom("ok" as const, "fail" as const) }),
  );

  async function replayModel(ops: ModelOp[]): Promise<void> {
    const harness = createHarness();
    const event = makeSender(1);

    type ModelView = { token: number; viewId: string; instanceId: string; threadId: string };
    type SettledCall =
      | { ok: true; value: ServiceUiResponse; superseded: boolean }
      | { ok: false; message: string; superseded: boolean };
    type TrackedCall = {
      action: "watch" | "list" | "connect";
      viewToken: number | undefined;
      promise: Promise<ServiceUiResponse>;
      listOutcome?: "service" | "empty" | "error";
      connectOutcome?: "ok" | "fail";
      settled?: SettledCall;
      verified?: boolean;
    };

    let nextToken = 1;
    let currentView: ModelView | undefined;
    const tracked: TrackedCall[] = [];
    // The runtime shares one in-flight list RPC among every call that
    // reaches it for the same owner and thread, so a list's outcome reaches
    // every call that joined it, in join order.
    const listOwners = new WeakMap<PendingList, TrackedCall[]>();
    const connectOwners = new WeakMap<PendingConnect, TrackedCall>();
    // Independently predicted forwards, by the thread they serve (never mirrors harness.forwards).
    // They outlive the view that opened them: a browser tab may still be using one.
    const ownedForwards = new Map<string, string>();
    const viewThread = (view: ModelView): string => `${view.instanceId}:${view.threadId}`;

    const track = (call: TrackedCall): void => {
      tracked.push(call);
      call.promise.then(
        (value) => {
          call.settled = {
            ok: true,
            value,
            superseded: call.viewToken === undefined || currentView?.token !== call.viewToken,
          };
        },
        (error: unknown) => {
          call.settled = {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
            superseded: call.viewToken === undefined || currentView?.token !== call.viewToken,
          };
        },
      );
    };

    const assertStateMatches = (step: string): void => {
      const actualView = harness.activeView(1);
      if (!currentView) {
        expect(actualView, `${step}: expected no active view`).toBeUndefined();
      } else {
        expect(actualView, `${step}: active view mismatch`).toEqual({
          viewId: currentView.viewId,
          instanceId: currentView.instanceId,
          thread: { backend: "codex", threadId: currentView.threadId },
        });
      }
      // Every live forward must match the model's independent forward ownership prediction.
      for (const [forwardId, entry] of harness.forwards) {
        const { ownerInstanceId, threadId } = entry.forward.service;
        expect(ownedForwards.get(forwardId), `${step}: forward ${forwardId} serves another thread`).toBe(`${ownerInstanceId}:${threadId}`);
      }
      expect(harness.activeForwardIds(), `${step}: forward set mismatch`).toEqual([...ownedForwards.keys()].sort());
    };

    const assertSettledCalls = (step: string): void => {
      for (const call of tracked) {
        if (!call.settled || call.verified) continue;
        call.verified = true;
        if (call.action === "watch") {
          if (call.settled.superseded) {
            expect(call.settled, `${step}: superseded watch must cancel cleanly`).toEqual({
              ok: true,
              superseded: true,
              value: { services: [], forwards: [], cancelled: true },
            });
          } else if (call.listOutcome === "error") {
            expect(call.settled, `${step}: active watch must surface list error`).toEqual({
              ok: false,
              superseded: false,
              message: "Synthetic list error.",
            });
          } else {
            expect(call.settled.ok, `${step}: active watch must resolve`).toBe(true);
            if (call.settled.ok) {
              expect(call.settled.value.cancelled, `${step}: active watch must not report cancelled`).toBeUndefined();
            }
          }
          continue;
        }
        // Manual actions ("list" / "connect"):
        if (call.listOutcome === "error") {
          expect(call.settled, `${step}: ${call.action} must surface list error`).toEqual({
            ok: false,
            superseded: call.settled.superseded,
            message: "Synthetic list error.",
          });
        } else if (call.connectOutcome === "fail") {
          expect(call.settled, `${step}: connect must surface lease error`).toEqual({
            ok: false,
            superseded: call.settled.superseded,
            message: "Owner refused lease.",
          });
        } else if (call.settled.superseded) {
          expect(call.settled, `${step}: superseded ${call.action} must reject with stale-view error`).toEqual({
            ok: false,
            superseded: true,
            message: "Service viewer closed or changed thread.",
          });
        } else if (call.action === "connect" && call.listOutcome === "empty") {
          expect(call.settled, `${step}: connect against empty inventory must reject`).toEqual({
            ok: false,
            superseded: false,
            message: "Service is no longer advertised.",
          });
        } else {
          expect(call.settled.ok, `${step}: active ${call.action} must resolve`).toBe(true);
          if (call.settled.ok) {
            expect(call.settled.value.cancelled, `${step}: manual ${call.action} must not report cancelled`).toBeUndefined();
          }
        }
      }
    };

    /**
     * Credits a call with the list RPC it waits on: a new one it issued, or
     * the newest in-flight one for its owner and thread when it reached the
     * list step without issuing one.
     */
    const attachList = (call: TrackedCall, listsBefore: number, reachesList: boolean, instanceId: string, threadId: string): void => {
      if (harness.pendingLists.length > listsBefore) {
        for (let i = listsBefore; i < harness.pendingLists.length; i++) {
          listOwners.set(harness.pendingLists[i]!, [call]);
        }
        return;
      }
      if (!reachesList) return;
      const joined = harness.pendingLists.findLast((pending) => pending.instanceId === instanceId && pending.thread.threadId === threadId);
      expect(joined, `${call.action} reached the list step with no list in flight`).toBeDefined();
      listOwners.get(joined!)!.push(call);
    };

    const resolvePendingList = async (index: number, outcome: "service" | "empty" | "error"): Promise<void> => {
      const pending = harness.pendingLists[index]!;
      const owners = listOwners.get(pending);
      expect(owners, "pending list must have an originating call").toBeDefined();
      for (const owner of owners!) owner.listOutcome = outcome;
      const connectsBefore = harness.pendingConnects.length;

      if (outcome === "error") {
        harness.resolveList(index, new Error("Synthetic list error."));
      } else if (outcome === "empty") {
        harness.resolveList(index, []);
      } else {
        harness.resolveList(index, [makeService(pending.instanceId, pending.thread.threadId)]);
      }

      // Predict forward cleanup independently from model view ownership.
      const viewing = (owner: TrackedCall) => owner.viewToken !== undefined && currentView?.token === owner.viewToken;
      if (outcome === "empty" && owners!.some(viewing)) {
        // The owner withdrew this thread's service. Other threads' forwards stay.
        for (const [forwardId, key] of ownedForwards) if (key === viewThread(currentView!)) ownedForwards.delete(forwardId);
      }
      // Each viewing connect that joined the list opens one lease, in join order.
      const connecting = outcome === "service" ? owners!.filter((owner) => owner.action === "connect" && viewing(owner)) : [];
      await flushMicrotasks();
      expect(harness.pendingConnects.length - connectsBefore, "one lease per viewing connect on the list").toBe(connecting.length);
      for (let i = connectsBefore; i < harness.pendingConnects.length; i++) {
        connectOwners.set(harness.pendingConnects[i]!, connecting[i - connectsBefore]!);
      }
    };

    const resolvePendingConnect = async (index: number, outcome: "ok" | "fail"): Promise<void> => {
      const pending = harness.pendingConnects[index]!;
      const owner = connectOwners.get(pending);
      expect(owner, "pending connect must have an originating call").toBeDefined();
      owner!.connectOutcome = outcome;

      const forward = harness.resolveConnect(index, outcome);
      // Predict forward ownership independently: only an active view's successful connect retains its forward.
      if (outcome === "ok" && forward && owner!.viewToken !== undefined && currentView?.token === owner!.viewToken) {
        ownedForwards.set(forward.forwardId, viewThread(currentView));
      }
      await flushMicrotasks();
    };

    try {
      for (const [stepIndex, op] of ops.entries()) {
        const label = `step ${stepIndex} (${op.kind})`;
        if (op.kind === "watch") {
          const instanceId = op.remote ? REMOTE_OWNER : LOCAL_OWNER;
          const matchesCurrent = currentView
            && currentView.viewId === op.viewId
            && currentView.instanceId === instanceId
            && currentView.threadId === op.threadId;
          if (!matchesCurrent) {
            currentView = { token: nextToken++, viewId: op.viewId, instanceId, threadId: op.threadId };
          }
          const viewToken = currentView!.token;
          const listsBefore = harness.pendingLists.length;
          const call: TrackedCall = {
            action: "watch",
            viewToken,
            promise: harness.handleCall(event, {
              action: "watch",
              viewId: op.viewId,
              backend: "codex",
              threadId: op.threadId,
              instanceId: op.remote ? REMOTE_OWNER : undefined,
            }),
          };
          track(call);
          attachList(call, listsBefore, op.remote, instanceId, op.threadId);
        } else if (op.kind === "leave") {
          if (currentView?.viewId === op.viewId) {
            currentView = undefined;
          }
          const result = await harness.handleCall(event, {
            action: "leave",
            viewId: op.viewId,
            backend: "codex",
            threadId: op.threadId,
            instanceId: op.remote ? REMOTE_OWNER : undefined,
          });
          expect(result, label).toEqual({ services: [], forwards: [] });
        } else if (op.kind === "list" || op.kind === "connect") {
          const instanceId = op.remote ? REMOTE_OWNER : LOCAL_OWNER;
          const matches = currentView
            && currentView.viewId === op.viewId
            && currentView.instanceId === instanceId
            && currentView.threadId === op.threadId;
          const listsBefore = harness.pendingLists.length;
          const call: TrackedCall = {
            action: op.kind,
            viewToken: matches ? currentView!.token : undefined,
            promise: harness.handleCall(event, {
              action: op.kind,
              viewId: op.viewId,
              backend: "codex",
              threadId: op.threadId,
              instanceId: op.remote ? REMOTE_OWNER : undefined,
              serviceId: op.kind === "connect" ? `svc-${op.threadId}` : undefined,
            }),
          };
          track(call);
          // Only a call on the current view gets past the viewing check.
          attachList(call, listsBefore, op.remote && Boolean(matches), instanceId, op.threadId);
        } else if (op.kind === "stop") {
          currentView = undefined;
          ownedForwards.clear();
          await harness.runtime.stop();
        } else if (op.kind === "resolveList" && harness.pendingLists.length > 0) {
          await resolvePendingList(op.pick % harness.pendingLists.length, op.outcome);
        } else if (op.kind === "resolveConnect" && harness.pendingConnects.length > 0) {
          await resolvePendingConnect(op.pick % harness.pendingConnects.length, op.outcome);
        }

        await flushMicrotasks();
        assertStateMatches(label);
        assertSettledCalls(label);
      }

      // Drain remaining pending promises and verify final invariants.
      while (harness.pendingLists.length > 0 || harness.pendingConnects.length > 0) {
        if (harness.pendingLists.length > 0) {
          await resolvePendingList(0, "service");
        } else {
          await resolvePendingConnect(0, "ok");
        }
        assertStateMatches("drain");
        assertSettledCalls("drain");
      }
      for (const call of tracked) {
        await call.promise.catch(() => undefined);
        expect(call.settled).toBeDefined();
      }
      assertSettledCalls("final");
      assertStateMatches("final");
    } finally {
      await harness.close();
    }
  }

  // Shrunk counterexample (model fix): a second watch on the same view joins
  // the first watch's in-flight list RPC, so that list's error reaches both
  // watches. The model credited the error only to the watch that issued it.
  it("surfaces a shared list error to every active watch that joined it", async () => {
    await replayModel([
      { kind: "watch", viewId: "v2", threadId: "t1", remote: true },
      { kind: "watch", viewId: "v2", threadId: "t1", remote: true },
      { kind: "resolveList", pick: 0, outcome: "error" },
      { kind: "connect", viewId: "v1", threadId: "t1", remote: true },
      { kind: "connect", viewId: "v1", threadId: "t1", remote: true },
    ]);
  });

  // A connect on the current view joins a watch's in-flight list and opens
  // its own lease from that list's inventory.
  it("opens a lease for a connect that joined a watch's in-flight list", async () => {
    await replayModel([
      { kind: "watch", viewId: "v1", threadId: "t1", remote: true },
      { kind: "connect", viewId: "v1", threadId: "t1", remote: true },
      { kind: "resolveList", pick: 0, outcome: "service" },
      { kind: "resolveConnect", pick: 0, outcome: "ok" },
    ]);
  });

  it.each(["watch", "list", "connect"] as const)("expects the shared inventory error for a concurrent %s", async (kind) => {
    await replayModel([
      { kind: "watch", viewId: "v1", threadId: "t1", remote: true },
      { kind, viewId: "v1", threadId: "t1", remote: true },
      { kind: "resolveList", pick: 0, outcome: "error" },
    ]);
  });

  it("never throws stale-view errors from superseded watches or lets stale completions mutate a newer view", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(modelOpArb, { minLength: 2, maxLength: 16, size: "max" }),
        replayModel,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("detaches window lifecycle listeners on dispose and avoids stale runtime capture across re-registration", async () => {
    const first = createHarness();
    const event = makeSender(7);
    try {
      const watch1 = first.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1",
      });
      first.resolveList(0, []);
      await watch1;
      expect(event.sender.listenerCount("destroyed")).toBe(1);
      expect(event.sender.listenerCount("render-process-gone")).toBe(1);
      expect(event.sender.listenerCount("did-start-navigation")).toBe(1);

      disposeFederationServicesIpc();
      expect(event.sender.listenerCount("destroyed")).toBe(0);
      expect(event.sender.listenerCount("render-process-gone")).toBe(0);
      expect(event.sender.listenerCount("did-start-navigation")).toBe(0);
    } finally {
      await first.close();
    }

    const second = createHarness();
    try {
      const watch2 = second.handleCall(event, {
        action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-2",
      });
      second.resolveList(0, []);
      await watch2;
      expect(event.sender.listenerCount("destroyed")).toBe(1);
      expect(event.sender.listenerCount("render-process-gone")).toBe(1);
      expect(event.sender.listenerCount("did-start-navigation")).toBe(1);

      // Main-frame non-in-place navigation tears down the current runtime's view once.
      const leaveSpy = vi.spyOn(second.runtime, "leaveThreadServices");
      event.sender.emit("did-start-navigation", {}, "https://example.invalid", false, true);
      expect(leaveSpy).toHaveBeenCalledTimes(1);
      expect(second.activeView(7)).toBeUndefined();
    } finally {
      await second.close();
    }
  });

  it("omits pending localPort 0 forwards from UI watch results and skips remote list after a stale remove", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const service = makeService(REMOTE_OWNER, "thread-1", "svc-1");
    try {
      const watch1 = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await watch1;

      // Simulate an in-progress FederationServiceForwarder.connect placeholder (localPort: 0).
      harness.forwards.set("fwd-pending", {
        windowId: 1,
        forward: { forwardId: "fwd-pending", service, localPort: 0, sentBytes: 0, receivedBytes: 0 },
      });
      const poll = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await expect(poll).resolves.toEqual({
        services: [service],
        forwards: [],
        forwarding: "allowed",
      });
      harness.forwards.clear();

      // A remote remove whose viewer switches away while remove is in flight must not send an extra list RPC.
      harness.setHoldNextRemove(true);
      const listBeforeRemove = harness.listRpcCount();
      const removePromise = harness.handleCall(event, {
        action: "remove", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      expect(harness.pendingRemoveResolvers).toHaveLength(1);
      await harness.handleCall(event, {
        action: "leave", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.pendingRemoveResolvers.shift()!.resolve();
      await expect(removePromise).rejects.toThrow("Service viewer closed or changed thread.");
      expect(harness.listRpcCount()).toBe(listBeforeRemove);
    } finally {
      await harness.close();
    }
  });

  it("bounds visiblePeers reads and indexes owner inbound peer labels linearly across services and peers", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const service = makeService(REMOTE_OWNER, "thread-1", "svc-1");
    try {
      // Remote watch with services reads visiblePeers once (not twice).
      harness.visiblePeersSpy.mockClear();
      const watch = harness.handleCall(event, {
        action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER,
      });
      harness.resolveList(0, [service]);
      await watch;
      expect(harness.visiblePeersSpy).toHaveBeenCalledTimes(1);

      // Remote connect reads visiblePeers once (not four times).
      harness.visiblePeersSpy.mockClear();
      const connect = harness.handleCall(event, {
        action: "connect", viewId: "view-1", backend: "codex", threadId: "thread-1", instanceId: REMOTE_OWNER, serviceId: service.serviceId,
      });
      harness.resolveList(0, [service]);
      await flushMicrotasks();
      harness.resolveConnect(0, "ok");
      await connect;
      expect(harness.visiblePeersSpy).toHaveBeenCalledTimes(1);

      // Owner watch with advertised services but zero lease holders skips visiblePeers entirely.
      harness.visiblePeersSpy.mockClear();
      const ownerWatch = harness.handleCall(event, {
        action: "watch", viewId: "view-owner-1", backend: "codex", threadId: "thread-owner",
      });
      harness.resolveList(0, [makeService(LOCAL_OWNER, "thread-owner", "svc-owner-1")]);
      await ownerWatch;
      expect(harness.visiblePeersSpy).toHaveBeenCalledTimes(0);

      // Owner watch with S services × H holders across P peers does O(P) id reads, not O(S × H × P).
      const S = 16;
      const P = 32;
      let peerIdReads = 0;
      const countedPeers = Array.from({ length: P }, (_, index) => {
        const peerId = `peer-${index}`;
        return {
          get id() {
            peerIdReads += 1;
            return peerId;
          },
          label: `Peer ${index}`,
          shortLabel: `P${index}`,
        };
      });
      const ownerServices = Array.from({ length: S }, (_, index) => makeService(LOCAL_OWNER, "thread-scale", `svc-${index}`));
      vi.spyOn(harness.runtime, "threadServices").mockReturnValue({
        list: async () => ownerServices,
        leaseHolders: () => [`peer-${P - 1}`, `peer-${P - 2}`],
      } as never);
      harness.visiblePeersSpy.mockReturnValue(countedPeers);
      harness.visiblePeersSpy.mockClear();

      const scaleWatch = await harness.handleCall(event, {
        action: "watch", viewId: "view-owner-scale", backend: "codex", threadId: "thread-scale",
      });
      expect(harness.visiblePeersSpy).toHaveBeenCalledTimes(1);
      expect(scaleWatch.inbound).toHaveLength(S);
      expect(scaleWatch.inbound![0]!.peerLabels).toEqual([`P${P - 1}`, `P${P - 2}`]);
      // Linear Map construction reads each peer.id once (P = 32), vs O(S × H × P) = ~1000 scans with peers.find().
      expect(peerIdReads).toBe(P);
    } finally {
      await harness.close();
    }
  });

  it("coalesces concurrent watches on the same viewId onto one RPC without cancelling or throwing", async () => {
    const harness = createHarness();
    try {
      const event = makeSender(101);
      const firstWatch = harness.handleCall(event, {
        action: "watch",
        viewId: "view-same",
        backend: "codex",
        threadId: "thread-1",
        instanceId: REMOTE_OWNER,
      });
      const secondWatch = harness.handleCall(event, {
        action: "watch",
        viewId: "view-same",
        backend: "codex",
        threadId: "thread-1",
        instanceId: REMOTE_OWNER,
      });
      expect(harness.listRpcCount()).toBe(1);
      while (harness.pendingLists.length > 0) {
        harness.resolveList(0, []);
      }
      const [firstResult, secondResult] = await Promise.all([firstWatch, secondWatch]);
      expect(firstResult.cancelled).toBeUndefined();
      expect(firstResult.services).toEqual([]);
      expect(secondResult.cancelled).toBeUndefined();
      expect(secondResult.services).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("cancels NavigationQueryPool reads and releases service leases for relayed peers on disconnectAdvertisedPeers even without an rpcByPeer entry", async () => {
    resetDesktopNavigationQueryPool();
    const harness = createHarness();
    const pool = getDesktopNavigationQueryPool();
    try {
      const servicesDisconnect = vi.fn();
      const internals = harness.runtime as unknown as {
        remotePeerDirectory: Map<string, unknown>;
        services?: { disconnect: (peerId: string) => void; dispose: () => void };
        serviceForwarder: { disconnectPeer: ReturnType<typeof vi.fn> };
        disconnectAdvertisedPeers: (reason: string) => void;
      };
      internals.services = { disconnect: servicesDisconnect, dispose: vi.fn() };
      internals.remotePeerDirectory.set("relayed-peer-1", {
        id: "relayed-peer-1",
        status: "connected",
        capabilities: [],
      });
      const read = pool.read({
        consumerId: "relayed-nav-consumer",
        request: {
          protocol: 2,
          consumer: "main-sidebar",
          query: { kind: "lens", lens: "inbox" },
          federationTarget: { scope: "remote", instanceId: "relayed-peer-1" },
        },
        load: ({ signal }) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      });
      internals.disconnectAdvertisedPeers("gateway disconnected");
      await expect(read).rejects.toThrow("gateway disconnected");
      expect(servicesDisconnect).toHaveBeenCalledWith("relayed-peer-1");
      expect(internals.serviceForwarder.disconnectPeer).toHaveBeenCalledWith("relayed-peer-1");
    } finally {
      pool.release("relayed-nav-consumer");
      resetDesktopNavigationQueryPool();
      await harness.close();
    }
  });

  it("asks an owner for running servers only when a visible window polls, at most every 10 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createHarness();
    const event = makeSender(1);
    const server = { serverId: "200:start", port: 3000, command: "node" };
    const calls: string[] = [];
    let answer: () => unknown = () => [server, { serverId: 1, port: "x" }];
    vi.spyOn(harness.internals, "rpcFor").mockReturnValue({
      request: async <T>({ method }: { method: string; params: unknown }): Promise<T> => {
        calls.push(method);
        return (method === FEDERATION_SERVICE_METHODS.listServers ? answer() : []) as T;
      },
    });
    const target = { viewId: "view-1", backend: "codex" as const, threadId: "thread-1", instanceId: REMOTE_OWNER };
    const scans = () => calls.filter((method) => method === FEDERATION_SERVICE_METHODS.listServers).length;
    try {
      const hidden = await harness.handleCall(event, { action: "watch", ...target, discover: false });
      expect([hidden, scans()]).toEqual([{ services: [], forwards: [] }, 0]);
      for (let second = 0; second < 30; second += 3) {
        await expect(harness.handleCall(event, { action: "watch", ...target, discover: true }))
          .resolves.toEqual({ services: [], forwards: [], servers: [server], forwarding: "allowed" });
        vi.setSystemTime(Date.now() + 3000);
      }
      expect(scans()).toBe(3);

      // Stopping one asks again at once.
      answer = () => [];
      await expect(harness.handleCall(event, { action: "stop_server", ...target, serverId: server.serverId, port: server.port }))
        .resolves.toEqual({ services: [], forwards: [], servers: [] });
      expect(calls).toContain(FEDERATION_SERVICE_METHODS.stopServer);
      expect(scans()).toBe(4);

      // An owner from before this feature still lists its declared ports.
      answer = () => { throw new Error("method_not_found"); };
      vi.setSystemTime(Date.now() + 10_000);
      await expect(harness.handleCall(event, { action: "watch", ...target, discover: true })).resolves.toEqual({ services: [], forwards: [] });
      await expect(harness.handleCall(event, { action: "stop_server", ...target })).rejects.toThrow("Select a server to stop.");
    } finally {
      vi.useRealTimers();
      await harness.close();
    }
  });

  it("never shows a stopped server again from a list asked for before the stop", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const server = { serverId: "200:start", port: 3000, command: "node" };
    const lists: PromiseWithResolvers<unknown>[] = [];
    let stopped = false;
    vi.spyOn(harness.internals, "rpcFor").mockReturnValue({
      request: async <T>({ method }: { method: string; params: unknown }): Promise<T> => {
        if (method === FEDERATION_SERVICE_METHODS.stopServer) stopped = true;
        if (method !== FEDERATION_SERVICE_METHODS.listServers) return [] as T;
        if (stopped) return [] as T;
        const list = Promise.withResolvers<unknown>();
        lists.push(list);
        return await list.promise as T;
      },
    });
    const target = { viewId: "view-1", backend: "codex" as const, threadId: "thread-1", instanceId: REMOTE_OWNER };
    const watch = () => harness.handleCall(event, { action: "watch", ...target, discover: true });
    try {
      const polling = watch();
      await vi.waitFor(() => expect(lists).toHaveLength(1));
      await expect(harness.handleCall(event, { action: "stop_server", ...target, serverId: server.serverId, port: server.port }))
        .resolves.toMatchObject({ servers: [] });
      lists[0]!.resolve([server]);
      await polling;
      await expect(watch()).resolves.toMatchObject({ servers: [] });
    } finally {
      await harness.close();
    }
  });

  it("shows declared ports without waiting for an owner that is slow to find servers", async () => {
    const harness = createHarness();
    const event = makeSender(1);
    const server = { serverId: "200:start", port: 3000, command: "node" };
    const list = Promise.withResolvers<unknown>();
    const asked = vi.fn();
    vi.spyOn(harness.internals, "rpcFor").mockReturnValue({
      request: async <T>({ method }: { method: string; params: unknown }): Promise<T> => {
        if (method !== FEDERATION_SERVICE_METHODS.listServers) return [] as T;
        asked();
        return await list.promise as T;
      },
    });
    const target = { viewId: "view-1", backend: "codex" as const, threadId: "thread-1", instanceId: REMOTE_OWNER };
    const watch = () => harness.handleCall(event, { action: "watch", ...target, discover: true });
    try {
      await expect(watch()).resolves.toEqual({ services: [], forwards: [] });
      list.resolve([server]);
      await expect(watch()).resolves.toMatchObject({ servers: [server] });
      expect(asked).toHaveBeenCalledOnce();
    } finally {
      await harness.close();
    }
  }, 4000);
});
