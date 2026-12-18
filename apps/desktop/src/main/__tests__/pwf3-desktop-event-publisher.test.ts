import { expect, it, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams, subscriptionMethod } from "@pwragent/federation/pwf3-transport/subscriptions";
import { Pwf3CollectionId as Id, Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, validatePwf3StreamItem, type Receipt, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";

const { SUB_OPEN, SUB_RESET, EVENT_BATCH, SUB_ACK } = Pwf3FrameType.EventStream;
const thread = { backend: "codex", threadId: "same" } as const;

function fixture(onAccess?: () => void) {
  const abort = new AbortController();
  const server = new NativeSubscriptionServer({
    localId: "owner",
    authorize: (_, path) => {
      onAccess?.();
      return { caller: path[0], grants: 8191n };
    },
  });
  const authorized = vi.fn((_viewer: string) => true);
  const publisher = createDesktopEventPublisher({ owner: "owner", server, authorized });
  async function watch(peer: string, topic: string, scope: unknown, resume: ReplayCursor) {
    const frames: Pwf3Frame[] = [];
    const session = {
      peer, role: PeerRole.owner, peerRole: PeerRole.client, receiveScopes: 8191n, features: 0xffffn,
      signal: abort.signal,
      send(frame: Pwf3Frame) { frames.push(frame); },
      async sendStream(frame: Pwf3Frame) { frames.push(frame); },
    } as unknown as Session;
    const params = openParams({ subId: 1, topic, scope, resume });
    await server.handle(eventFrame(SUB_OPEN, params), abort.signal, session);
    return {
      types: () => frames.map(frame => frame.frameType),
      batches: () => frames.filter(frame => frame.frameType === EVENT_BATCH).map(frame =>
        validatePwf3StreamItem(subscriptionMethod(topic), params, eventFields(frame), session.features)),
    };
  }
  return { publisher, authorized, watch, signal: abort.signal };
}

it("routes only the exact viewer, backend and thread, with ordered UTF-8 offsets and replay", async () => {
  const { publisher, watch, authorized, signal } = fixture();
  const feeds = [];
  for (const viewer of ["a", "b"]) {
    for (const backend of ["codex", "claude"]) {
      for (const threadId of ["same", "other"]) {
        const scope = { backend, threadId };
        const feed = publisher.thread(viewer, scope, signal);
        feeds.push({ feed, receiver: await watch(viewer, "thread", scope, feed.cursor()) });
      }
    }
  }
  const initial = feeds[0].feed.cursor();
  authorized.mockClear();
  publisher.agent("a", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: "same", turn: { id: "turn" } },
  } });
  for (const delta of ["λ", "abc"]) {
    publisher.agent("a", { backend: "codex", notification: {
      method: "item/agentMessage/delta", params: { threadId: "same", turnId: "turn", itemId: "i", delta },
    } });
  }
  publisher.agent("a", { backend: "codex", federationLocalOnly: true, notification: {
    method: "item/agentMessage/delta", params: { threadId: "same", turnId: "turn", itemId: "i", delta: "private" },
  } });
  expect(authorized.mock.calls.every(([viewer]) => viewer === "a")).toBe(true);
  const replay = await watch("a", "thread", thread, initial);
  await vi.waitFor(() => expect(replay.batches()).toHaveLength(3));
  expect(replay.batches()).toEqual(feeds[0].receiver.batches());
  expect(replay.batches()).toMatchObject([
    { epoch: initial.epoch, baseSeq: 0n, newSeq: 1n, events: [{ turnId: "turn", items: [] }] },
    { baseSeq: 1n, newSeq: 2n, events: [{ items: [{ offset: 0, content: "λ" }] }] },
    { baseSeq: 2n, newSeq: 3n, events: [{ items: [{ offset: 2, content: "abc" }] }] },
  ]);
  for (const { receiver, feed } of feeds.slice(1)) {
    expect(receiver.types()).toEqual([SUB_ACK]);
    expect(feed.cursor().seq).toBe(0n);
  }
  publisher.dispose();
});

it.each(["operator", "notifications", "thread"] as const)("invalidates only the changed %s view", async domain => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const other = publisher.thread("b", thread, signal);
  const receiver = await watch("a", "thread", thread, feed.cursor());
  const before = other.cursor();
  publisher.changed("a", thread, domain);
  expect(receiver.types()).toEqual([SUB_ACK, SUB_RESET]);
  expect(other.cursor()).toEqual(before);
});

it("scopes terminal exits by lease and stops sending after revocation", async () => {
  const { publisher, watch, authorized, signal } = fixture();
  const scope = { sessionId: "s", lease: "l" };
  const feed = publisher.terminal("a", scope, signal);
  const receiver = await watch("a", "terminal", scope, feed.cursor());
  for (const peer of ["a", "b"]) {
    for (const lease of ["l", "other"]) {
      for (const sessionId of ["s", "other"]) publisher.exit(peer, lease, { sessionId, exitCode: 1 });
    }
  }
  expect(receiver.batches()).toMatchObject([{ events: [{ state: "exit", sessionId: "s", exitCode: 1 }] }]);
  authorized.mockReturnValue(false);
  publisher.exit("a", "l", { sessionId: "s", exitCode: 2 });
  expect(receiver.types()).toEqual([SUB_ACK, EVENT_BATCH, SUB_RESET]);
  expect((await watch("a", "terminal", scope, feed.cursor())).types()).toEqual([SUB_RESET]);
});

it("does no projection work for a different collection, run, thread or viewer", async () => {
  const { publisher, watch, signal } = fixture();
  const scope = { collectionId: Id.THREAD_TODOS, scope: { kind: "thread", thread } } as const;
  const read = vi.fn((_viewer, _scope, snapshot) => ({
    kind: 3 as const, items: [{ id: "id", thread, title: "approve", status: "open" }],
    collectionRev: new Uint8Array(32), rangeRev: new Uint8Array(32), baselineToken: new Uint8Array(16), snapshot,
  }));
  const feed = publisher.collection("a", scope, signal, read);
  const receiver = await watch("a", "collection", scope, feed.cursor());
  publisher.collectionChanged("a", { collectionId: Id.PROJECT_DIRS, scope: { kind: "roots" } });
  publisher.collectionChanged("b", scope);
  publisher.collectionChanged("a", { ...scope, scope: { kind: "thread", thread: { ...thread, threadId: "other" } } });
  expect(read).not.toHaveBeenCalled();
  publisher.collectionChanged("a", scope);
  expect(read).toHaveBeenCalledOnce();
  expect(receiver.batches()).toMatchObject([{ newSeq: 1n, events: [{ snapshot: feed.cursor() }] }]);
  const run = publisher.research("a", "run", signal);
  const research = await watch("a", "research", { runId: "run" }, run.cursor());
  const event = { runId: "run", itemId: "i", title: "title", text: "text", updatedAtMs: 7n };
  publisher.researchItem("a", { ...event, runId: "another" });
  publisher.researchItem("b", event);
  publisher.researchItem("a", event);
  expect(research.batches()).toMatchObject([{ events: [event] }]);
});

it("retains the command receipt cursor across a late checkout subscription and resets on gaps", async () => {
  const { publisher, watch, signal } = fixture();
  const lookup = { tag: "checkout.cancel", target: { owner: "owner" }, owner: "owner", requestId: "r" } as const;
  let seq = 5n;
  const read = vi.fn((): Receipt => ({
    ...lookup, state: "completed", outcome: "completed", payloadHash: new Uint8Array(32),
    acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 100n, snapshot: { epoch: 8n, seq },
  }));
  const feed = publisher.command("a", lookup, signal, read);
  const receiver = await watch("a", "command", lookup, feed.cursor());
  seq++;
  publisher.commandChanged("b", lookup);
  publisher.commandChanged("a", { ...lookup, requestId: "unrelated" });
  expect(read).toHaveBeenCalledOnce();
  publisher.commandChanged("a", lookup);
  expect(receiver.batches()).toMatchObject([{ baseSeq: 5n, newSeq: 6n, events: [{ snapshot: feed.cursor() }] }]);
  seq += 2n;
  publisher.commandChanged("a", lookup);
  expect(receiver.types()).toEqual([SUB_ACK, EVENT_BATCH, SUB_RESET]);
});

it("indexes owner bus changes by exact projection and releases the listener", () => {
  const off = vi.fn();
  let notify!: (event: import("@pwragent/shared/contracts/agent").AgentEvent) => void;
  const publisher = createDesktopEventPublisher({
    owner: "owner", authorized: () => true,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
    registry: { onEvent(listener) { notify = listener; return off; } },
  });
  const { signal } = new AbortController();
  const page = vi.fn((_viewer, _scope, snapshot) => ({
    kind: 3 as const, items: [], collectionRev: new Uint8Array(32), rangeRev: new Uint8Array(32),
    baselineToken: new Uint8Array(16), snapshot,
  }));
  const other = vi.fn((): never => { throw new Error("Unrelated projection"); });
  const scope = { collectionId: Id.THREAD_TODOS, scope: { kind: "thread", thread } } as const;
  const feed = publisher.collection("alice", scope, signal, page);
  publisher.collection("bob", {
    ...scope, scope: { kind: "thread", thread: { ...thread, threadId: "different" } },
  }, signal, other);
  const history = publisher.thread("alice", thread, signal);
  const before = history.cursor();
  const event = { backend: "codex", notification: { method: "thread/todos/changed", params: { ...thread, at: 1 } } } as const;
  notify(event);
  expect(page).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(history.cursor()).toEqual(before);
  feed.close();
  notify(event);
  expect(page).toHaveBeenCalledOnce();
  publisher.dispose();
  expect(off).toHaveBeenCalledOnce();
});

type Delivery = "start" | "cancel" | "previous" | "empty" | "text";

async function replayDeliveries(deliveries: Delivery[]) {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const initial = feed.cursor();
  const receiver = await watch("a", "thread", thread, initial);
  const expected = [{ turnId: "current", items: [] as { offset: number; content: string }[] }];
  let text = "";
  try {
    for (const step of ["start", "text", ...deliveries, "text"] as const) {
      if (step === "start") {
        publisher.agent("a", { backend: "codex", notification: {
          method: "turn/started", params: { threadId: thread.threadId, turn: { id: "current" } },
        } });
      } else if (step === "cancel") {
        publisher.agent("a", { backend: "codex", notification: {
          method: "turn/cancelled", params: {
            threadId: thread.threadId, turnId: "old", turn: { id: "old", status: "cancelled" },
          },
        } });
      } else if (step === "previous") {
        publisher.agent("a", { backend: "codex", notification: {
          method: "turn/completed", params: {
            threadId: thread.threadId, turnId: "old", turn: { id: "old", status: "completed", output: [] },
          },
        } });
      } else {
        const delta = step === "text" ? "λ" : "";
        publisher.agent("a", { backend: "codex", notification: {
          method: "item/agentMessage/delta", params: {
            threadId: thread.threadId, turnId: "current", itemId: "i", delta,
          },
        } });
        if (delta) expected.push({ turnId: "current", items: [{ offset: Buffer.byteLength(text), content: delta }] });
        text += delta;
      }
    }
    expect(feed.cursor()).toEqual({ ...initial, seq: BigInt(expected.length) });
    const replay = await watch("a", "thread", thread, initial);
    await vi.waitFor(() => expect(replay.batches()).toHaveLength(expected.length));
    expect(receiver.batches()).toEqual(replay.batches());
    expect(receiver.batches()).toMatchObject(expected.map(event => ({ events: [event] })));
  } finally {
    publisher.dispose();
  }
}

it("preserves UTF-8 offsets across duplicate starts", () => replayDeliveries(["start"]));
it("keeps the current stream alive after a delayed completion", () => replayDeliveries(["previous"]));
it("keeps the current stream alive after a delayed cancellation", () => replayDeliveries(["cancel"]));
it("does not consume an item offset for an empty delta", () => replayDeliveries(["empty"]));

const todoScope = { collectionId: Id.THREAD_TODOS, scope: { kind: "thread", thread } } as const;
const todoEvent = { backend: "codex", notification: {
  method: "thread/todos/changed", params: { ...thread, at: 1 },
} } as const;
const todoPage = (_viewer: string, _scope: unknown, snapshot: ReplayCursor) => ({
  kind: 3 as const, items: [], collectionRev: new Uint8Array(32), rangeRev: new Uint8Array(32),
  baselineToken: new Uint8Array(16), snapshot,
});

it("isolates a throwing viewer projection from other owner bus subscribers", () => {
  let notify!: (event: typeof todoEvent) => void;
  const publisher = createDesktopEventPublisher({
    owner: "owner", authorized: () => true,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
    registry: { onEvent(listener) { notify = listener; return () => {}; } },
  });
  const { signal } = new AbortController();
  const broken = vi.fn((): never => { throw new Error("Expired page"); });
  publisher.collection("a", todoScope, signal, broken);
  const healthy = publisher.collection("b", todoScope, signal, todoPage);
  try {
    notify(todoEvent);
    notify(todoEvent);
    expect(broken).toHaveBeenCalledOnce();
    expect(healthy.cursor().seq).toBe(2n);
  } finally {
    publisher.dispose();
  }
});

it("bounds viewer-specific lookup work independently of other viewers on the same thread", () => {
  const { publisher, signal } = fixture();
  const target = publisher.collection("target", todoScope, signal, todoPage);
  function lookups() {
    // Count synchronous lookups, including skipped feeds that never authorize or project.
    const get = vi.spyOn(Map.prototype, "get");
    try {
      publisher.agent("target", todoEvent);
      return get.mock.calls.length;
    } finally {
      get.mockRestore();
    }
  }
  try {
    const baseline = lookups();
    for (let i = 0; i < 8; i++) publisher.collection(String(i), todoScope, signal, todoPage);
    expect(lookups()).toBe(baseline);
    expect(target.cursor().seq).toBe(2n);
  } finally {
    publisher.dispose();
  }
});

it("ends live streams once before unregistering their sources during disposal", async () => {
  const access = vi.fn();
  const { publisher, watch, signal } = fixture(access);
  const receivers = [];
  for (let i = 0; i < 8; i++) {
    const viewer = String(i);
    const feed = publisher.thread(viewer, thread, signal);
    receivers.push(await watch(viewer, "thread", thread, feed.cursor()));
  }
  access.mockClear();
  publisher.dispose();
  publisher.dispose();
  for (const receiver of receivers) expect(receiver.types()).toEqual([SUB_ACK, SUB_RESET]);
  expect(access.mock.calls.length).toBeLessThanOrEqual(receivers.length);
});
