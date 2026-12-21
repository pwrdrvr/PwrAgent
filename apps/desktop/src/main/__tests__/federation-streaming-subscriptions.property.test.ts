import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationThreadSelection } from "@pwragent/shared/contracts/federation";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";

function fixture() {
  const runtime = new DesktopFederationRuntime();
  const owner = runtime as unknown as {
    localInstanceId: string;
    router: FederationRouter;
    localEventStream: { flush(): void };
    forwardLocalBackendEvent(event: AgentEvent): void;
    applyEventSubscription(envelope: Parameters<FederationRouter["sendToPeer"]>[1], peer: string): boolean;
    flushSubscriptionsForRoute(peer: string): void;
    removeEventSubscriptionsForPeer(peer: string): void;
    incomingEventSubscriptions: Map<string, { threadSelection: FederationThreadSelection }>;
  };
  owner.localInstanceId = "owner";
  owner.router = new FederationRouter({ localInstanceId: "owner" });
  const deliveries = new Map<string, string[]>();
  let dataFrames = 0;
  function subscribe(peer: string, ids: "all" | readonly string[] | "navigation", via = peer) {
    if (!deliveries.has(peer)) deliveries.set(peer, []);
    if (!owner.router.getConnection(via)) {
      owner.router.registerConnection({
        peerId: via,
        capabilities: ["event_subscriptions", "thread_navigation", "thread_detail", "gateway_relay"],
        sendEnvelope(envelope) {
          if (envelope.kind !== "notification" || envelope.method !== "backend.event") return;
          const received = deliveries.get(envelope.targetInstanceId!)!;
          const { notification } = envelope.params as AgentEvent;
          const { delta, threadId } = notification.params as { delta?: string; threadId: string };
          if (typeof delta === "string") {
            dataFrames++;
            for (const char of delta) received.push(threadId + char);
          } else if (notification.method === "item/reasoning/summaryPartAdded") {
            received.push(threadId + "|");
          }
        },
      });
    }
    const selection = Array.isArray(ids) ? { kind: "threads", threads: ids.map((threadId) => ({ backend: "codex", threadId })) }
      : { kind: "all" };
    owner.applyEventSubscription({ id: "subscribe", kind: "notification", method: "federation.eventSubscription",
      params: { eventClasses: [ids === "navigation" ? "navigation" : "transcript"], threadSelection: selection },
      createdAt: 1, protocolVersion: 1, sourceInstanceId: peer, targetInstanceId: "owner",
      ...(peer === via ? {} : { hopCount: 1 }),
    }, via);
  }
  function emit(threadId: string, text: string) {
    const params = { threadId, turnId: "turn", itemId: "item" };
    owner.forwardLocalBackendEvent({ backend: "codex", notification: text === "|"
      ? { method: "item/reasoning/summaryPartAdded", params: { ...params, summaryIndex: 0 } }
      : { method: "item/agentMessage/delta", params: { ...params, delta: text } } });
  }
  return { owner, subscribe, deliveries, emit, dataFrames: () => dataFrames };
}

type Command = {
  event: "delta" | "barrier" | "select" | "all" | "navigation" | "disconnect" | "flush";
  thread: string;
  peer: string;
  text: string;
};

const command: fc.Arbitrary<Command> = fc.record({
  event: fc.constantFrom("delta", "delta", "barrier", "select", "all", "navigation", "disconnect", "flush"),
  thread: fc.constantFrom("a", "b", "c"),
  peer: fc.constantFrom("peer0", "peer1", "peer2"),
  text: fc.constantFrom("x", "🔥"),
});

function replay(commands: readonly Command[]) {
  const { owner, subscribe, deliveries, emit } = fixture();
  const selection = new Map<string, string>();
  const expected = new Map<string, string[]>();
  try {
    for (const { event, thread, peer, text } of commands) {
      if (event === "delta" || event === "barrier") {
        const token = event === "barrier" ? "|" : text;
        emit(thread, token);
        for (const [viewer, interest] of selection) {
          if (interest === "all" || interest === thread) expected.get(viewer)!.push(thread + token);
        }
      } else if (event === "flush") {
        owner.localEventStream.flush();
      } else if (event === "disconnect") {
        owner.removeEventSubscriptionsForPeer(peer);
        selection.delete(peer);
      } else {
        const interest = event === "select" ? thread : event;
        subscribe(peer, interest === "all" || interest === "navigation" ? interest : [interest]);
        selection.set(peer, interest);
        if (!expected.has(peer)) expected.set(peer, []);
      }
    }
    owner.localEventStream.flush();
    // Different threads may be batched independently. A viewer's text and
    // barriers within each thread must match eligibility at event arrival.
    for (const [peer, tokens] of expected) {
      for (const thread of ["a", "b", "c"]) {
        expect(deliveries.get(peer)?.filter((token) => token.startsWith(thread)))
          .toEqual(tokens.filter((token) => token.startsWith(thread)));
      }
    }
  } finally {
    owner.localEventStream.flush();
  }
}

it("matches raw per-peer delivery across overlapping selections, replay and disconnect", () => {
  fc.assert(fc.property(fc.array(command, { minLength: 12, maxLength: 64, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("keeps four active streams batched across unrelated sidebar changes", () => {
  const { owner, subscribe, emit, dataFrames } = fixture();
  const ids = ["a", "b", "c", "d"];
  subscribe("active", ids);
  for (let i = 0; i < 4; i++) {
    for (const id of ids) emit(id, "x");
    subscribe("sidebar", i % 2 ? "navigation" : ["other"]);
  }
  owner.localEventStream.flush();
  expect(dataFrames()).toBe(ids.length);
});

it("does not revisit unrelated transcript selections on subscription updates or deliveries", () => {
  const { owner, subscribe, emit } = fixture();
  let reads = 0;
  for (let i = 0; i < 4; i++) subscribe("peer" + i, ["quiet" + i]);
  for (const record of owner.incomingEventSubscriptions.values()) {
    const selection = record.threadSelection;
    Object.defineProperty(record, "threadSelection", { get() { reads++; return selection; } });
  }
  for (let i = 0; i < 4; i++) {
    subscribe("changing", [String(i)]);
    emit(String(i), "x");
    owner.localEventStream.flush();
  }
  expect(reads).toBe(0);
});

it("sends a private thread's notice delta once to each matching viewer", () => {
  const { owner, subscribe, deliveries } = fixture();
  subscribe("direct", ["private"]);
  subscribe("parent", ["visible"]);
  subscribe("both", ["private", "visible"]);
  subscribe("broad", "all");
  subscribe("other", ["unrelated"]);
  owner.forwardLocalBackendEvent({
    backend: "codex",
    errorNoticeContext: { backend: "codex", threadId: "visible" },
    notification: { method: "item/agentMessage/delta", params: { threadId: "private", itemId: "msg", delta: "x" } },
  });
  expect(Object.fromEntries(deliveries)).toEqual({
    direct: ["privatex"], parent: ["privatex"], both: ["privatex"], broad: ["privatex"], other: [],
  });
});

it("replaces an unrelated route without enumerating subscribers or splitting an active run", () => {
  const { owner, subscribe, emit, dataFrames } = fixture();
  subscribe("active", ["a"]);
  subscribe("sidebar", "navigation");
  const scan = vi.spyOn(owner.incomingEventSubscriptions, Symbol.iterator);
  try {
    emit("a", "x");
    owner.flushSubscriptionsForRoute("sidebar");
    owner.removeEventSubscriptionsForPeer("sidebar");
    emit("a", "y");
    owner.localEventStream.flush();
    expect({ frames: dataFrames(), scans: scan.mock.calls.length }).toEqual({ frames: 1, scans: 0 });
  } finally {
    scan.mockRestore();
    owner.localEventStream.flush();
  }
});

it("drains the old relay before moving a viewer and removes only viewers still using the disconnected relay", () => {
  const { owner, subscribe, emit, deliveries } = fixture();
  subscribe("moving", ["a"], "first-relay");
  subscribe("staying", ["a"], "first-relay");
  emit("a", "x");
  subscribe("moving", ["b"], "second-relay");
  emit("a", "y");
  emit("b", "z");
  owner.removeEventSubscriptionsForPeer("first-relay");
  expect(deliveries.get("staying")).toEqual(["ax", "ay"]);
  expect(deliveries.get("moving")).toEqual(["ax"]);
  owner.flushSubscriptionsForRoute("second-relay");
  expect(deliveries.get("moving")).toEqual(["ax", "bz"]);
  emit("a", "x");
  owner.localEventStream.flush();
  expect(deliveries.get("staying")).toEqual(["ax", "ay"]);
});

it("preserves unsequenced queued text through a sidebar-only change", () => {
  const { owner, subscribe, emit } = fixture();
  subscribe("peer", ["a"]);
  const pending: (() => unknown)[] = [];
  owner.router.getConnection("peer")!.sendEnvelope = (envelope, hooks) => {
    if (!hooks) return;
    hooks.onQueued?.();
    pending.push(() => hooks.beforeWrite?.(envelope));
  };
  emit("a", "first");
  owner.localEventStream.flush();
  emit("a", "tail");
  owner.applyEventSubscription({ id: "s", kind: "notification", method: "federation.eventSubscription",
    params: { eventClasses: ["transcript", "navigation"], threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "a" }] } },
    createdAt: 1, protocolVersion: 1, sourceInstanceId: "peer", targetInstanceId: "owner",
  }, "peer");
  owner.localEventStream.flush();
  expect(pending.map(write => write())).toMatchObject(["first", "tail"].map(delta => ({ params: { notification: { params: { delta } } } })));
});

it("reauthorizes dirty text at dispatch and exposes a bounded gap under pressure", () => {
  const { owner, subscribe, emit } = fixture();
  subscribe("peer", ["a"]);
  const link = owner.router.getConnection("peer")!;
  const pending: (() => unknown)[] = [];
  link.sendEnvelope = (envelope, hooks) => {
    if (!hooks) return;
    hooks.onQueued?.();
    pending.push(() => hooks.beforeWrite?.(envelope));
  };
  owner.applyEventSubscription({ id: "s", kind: "notification", method: "federation.eventSubscription",
    params: { eventClasses: ["transcript"], eventStream: { protocol: 1, subscriptionId: "s" } },
    createdAt: 1, protocolVersion: 1, sourceInstanceId: "peer", targetInstanceId: "owner",
  }, "peer");
  const send = () => { emit("a", "x"); owner.localEventStream.flush(); };
  send();
  const caps = link.capabilities;
  link.capabilities = ["event_subscriptions"];
  expect(pending.shift()!()).toBeUndefined();
  link.capabilities = caps;
  for (let i = 0; i < 256; i++) send();
  expect(pending).toHaveLength(64);
  expect(pending.splice(0).map(write => write()).filter(Boolean)).toMatchObject([{ params: { stream: { sequence: 65 } } }]);
  // Revocation can also race the one queued frame retained to signal a gap.
  for (let i = 0; i < 65; i++) send();
  link.capabilities = ["event_subscriptions"];
  expect(pending.splice(0).map(write => write()).filter(Boolean)).toEqual([]);
  link.capabilities = caps;
  send();
  expect(pending).toHaveLength(1);
  owner.removeEventSubscriptionsForPeer("peer");
  expect(pending.shift()!()).toBeUndefined();
});
