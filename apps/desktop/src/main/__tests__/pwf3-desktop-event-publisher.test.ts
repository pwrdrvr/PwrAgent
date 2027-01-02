import { EventEmitter } from "node:events";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams, subscriptionMethod } from "@pwragent/federation/pwf3-transport/subscriptions";
import { Pwf3CollectionId as Id, Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, validatePwf3StreamItem, type Receipt, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { OperatorRequestService } from "../operator-requests/operator-request-service";
import type { OwnerQueueEvents } from "../owner-queue-services";
import { createDesktopPlatformHandlers, type DesktopPlatformServices } from "../federation/pwf3-desktop-platform-handlers";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { historySegments } from "../app-server/pwf3-history-projection";

const { SUB_OPEN, SUB_RESET, EVENT_BATCH, SUB_ACK } = Pwf3FrameType.EventStream;
const thread = { backend: "codex", threadId: "same" } as const;

function fixture(onAccess?: () => void, sources: Pick<Parameters<typeof createDesktopEventPublisher>[0],
  "queueEvents" | "registry"> = {}) {
  const abort = new AbortController();
  const server = new NativeSubscriptionServer({
    localId: "owner",
    authorize: (_, path) => {
      onAccess?.();
      return { caller: path[0], grants: 8191n };
    },
  });
  type Authorized = Parameters<typeof createDesktopEventPublisher>[0]["authorized"];
  const authorized = vi.fn<Authorized>(() => true);
  const publisher = createDesktopEventPublisher({ owner: "owner", server, authorized, ...sources });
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
      reasons: () => frames.filter(frame => frame.frameType === SUB_RESET).map(frame => eventFields(frame).get(3)),
      types: () => frames.map(frame => frame.frameType),
      batches: () => frames.filter(frame => frame.frameType === EVENT_BATCH).map(frame =>
        validatePwf3StreamItem(subscriptionMethod(topic), params, eventFields(frame), session.features)),
    };
  }
  return { server, publisher, authorized, watch, signal: abort.signal };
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

it("ends each live stream once with linear work during disposal", async () => {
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

it("expires live and replay cursors on rewind or undo for just the replaced history", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const other = publisher.thread("b", thread, signal);
  const unaffected = other.cursor();
  for (const updatedAt of [1, 2]) {
    const before = feed.cursor();
    const live = await watch("a", "thread", thread, before);
    publisher.agent("a", { backend: "codex", notification: {
      method: "thread/rewound", params: { threadId: thread.threadId, updatedAt },
    } });
    expect(live.types()).toEqual([SUB_ACK, SUB_RESET]);
    expect((await watch("a", "thread", thread, before)).types()).toEqual([SUB_RESET]);
  }
  expect(other.cursor()).toEqual(unaffected);
  publisher.dispose();
});

it("continues the same item after a mid-turn snapshot refresh", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turn: { id: "t" } } } });
  const send = (delta: string) => publisher.agent("a", { backend, notification: {
    method: "item/agentMessage/delta", params: { threadId, itemId: "i", turnId: "t", delta },
  } });
  send("λ");
  publisher.agent("a", { backend, notification: { method: "agentNotifications/updated", params: { threadId } } });
  const refreshed = await watch("a", "thread", thread, feed.cursor());
  send("more");
  expect(refreshed.batches()).toMatchObject([{ events: [{ turnId: "t", items: [{ offset: 2, content: "more" }] }] }]);
  publisher.dispose();
});

it.each([0, 1, 2, 3])("sends all the text of a turn whose start is reported after %s pieces", async before => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread, from = feed.cursor();
  const started = (id: string) => publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turnId: id, turn: { id } } } });
  const text = (turnId: string, delta: string) => publisher.agent("a", { backend, notification: {
    method: "item/agentMessage/delta", params: { threadId, itemId: "i-" + turnId, turnId, delta },
  } });
  // The turn before this one has ended. Its late text never takes the new turn's place.
  started("old");
  publisher.agent("a", { backend, notification: { method: "turn/completed", params: { threadId, turnId: "old", turn: { id: "old", status: "completed", output: [] } } } });
  started("pending:" + threadId);
  text("old", "late");
  for (const [i, piece] of ["λ", "two", "three"].entries()) {
    if (i === before) started("t");
    text("t", piece);
  }
  if (before === 3) started("t");
  const live = await watch("a", "thread", thread, from);
  const { seq } = feed.cursor();
  await vi.waitFor(() => expect((live.batches().at(-1) as { newSeq: bigint } | undefined)?.newSeq).toBe(seq));
  const events = live.batches().flatMap(batch => (batch as { events: { turnId: string; status?: string; items: { offset: number; content?: string }[] }[] }).events);
  expect(events.flatMap(({ turnId, items }) => items.map(item => [turnId, item.offset, item.content])))
    .toEqual([["t", 0, "λ"], ["t", 2, "two"], ["t", 5, "three"]]);
  expect(events.filter(({ turnId, status }) => turnId === "t" && status)).toMatchObject([{ status: "inProgress" }]);
  expect(live.reasons()).toEqual([]);
  publisher.dispose();
});

// A follower rereads a row that changed in an earlier turn while the running
// turn continues. The running turn then ends without a second reset.
it.each([
  ["a tool row", { id: "call", type: "mcpToolCall", status: "completed" }, "turn/completed", 1],
  ["a tool row, then another turn", { id: "call", type: "mcpToolCall", status: "completed" }, "turn/started", 1],
  ["a delivery receipt", { id: "correspondence:1", type: "agentMessage", text: "Failed to send",
    origin: { kind: "pwragent", systemReason: "thread-correspondence" } }, "turn/completed", 1],
  ["text", { id: "answer", type: "agentMessage", text: "late" }, "turn/completed", 0],
] as const)("resets during the running turn when an earlier turn completes %s", async (_, item, method, resets) => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const send = (notification: object) => publisher.agent("a", { backend, notification } as AgentEvent);
  send({ method: "turn/started", params: { threadId, turnId: "new", turn: { id: "new" } } });
  const running = await watch("a", "thread", thread, feed.cursor());
  send({ method: "item/completed", params: { threadId, turnId: "old", item } });
  await new Promise(resolve => setImmediate(resolve));
  expect(running.reasons()).toHaveLength(resets);
  const ending = await watch("a", "thread", thread, feed.cursor());
  const id = method === "turn/started" ? "next" : "new";
  send({ method, params: { threadId, turnId: id, turn: { id, status: "completed" } } });
  await new Promise(resolve => setImmediate(resolve));
  expect(ending.reasons()).toEqual([]);
  publisher.dispose();
});

type Late = "text" | "start" | "end";
type AdmittedTurn = { end: "turn/completed" | "turn/failed" | "turn/cancelled"; pieces: number; started: number; late: Late[]; refused?: boolean };

// Each turn is admitted under one shared placeholder. The provider's own
// start can be reported between any two pieces of text, or after the end.
// Whatever the previous turn still sends, a follower sees this turn's text
// once, in order, and nothing of the turn that is over. An admission before it
// can also be refused, which ends the placeholder itself.
async function replayAdmissions(turns: AdmittedTurn[]) {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const send = (method: "turn/started" | AdmittedTurn["end"], id: string) => publisher.agent("a", { backend, notification: {
    method, params: { threadId, turnId: id, turn: { id, status: method.slice(5), output: [] } },
  } } as AgentEvent);
  const text = (turnId: string, delta: string) => publisher.agent("a", { backend, notification: {
    method: "item/agentMessage/delta", params: { threadId, itemId: "i-" + turnId, turnId, delta },
  } });
  let previous: { id: string; end: AdmittedTurn["end"] } | undefined;
  try {
    for (const [index, { end, pieces, started, late, refused }] of turns.entries()) {
      if (refused) for (const method of ["turn/started", "turn/failed"] as const) send(method, "pending:" + threadId);
      const id = "t" + index, from = feed.cursor();
      const live = await watch("a", "thread", thread, from);
      send("turn/started", "pending:" + threadId);
      for (const event of previous ? late : []) {
        if (event === "text") text(previous!.id, "late");
        else send(event === "start" ? "turn/started" : previous!.end, previous!.id);
      }
      for (let piece = 0; piece < pieces; piece++) {
        if (piece === started) send("turn/started", id);
        text(id, "λ" + piece);
      }
      if (started === pieces) send("turn/started", id);
      expect({ index, epoch: feed.cursor().epoch }).toEqual({ index, epoch: from.epoch });
      const { seq } = feed.cursor();
      await vi.waitFor(() => expect((live.batches().at(-1) as { newSeq: bigint } | undefined)?.newSeq).toBe(seq), { interval: 1 });
      const events = live.batches().flatMap(batch => (batch as { events: { turnId: string; items: { offset: number; content?: string }[] }[] }).events);
      expect({ index, text: events.flatMap(event => event.items.map(item => [event.turnId, item.offset, item.content])) })
        .toEqual({ index, text: Array.from({ length: pieces }, (_, piece) => [id, piece * 3, "λ" + piece]) });
      expect(events.filter(event => event.turnId !== id && event.turnId !== "pending:" + threadId)).toEqual([]);
      send(end, id);
      // A failure or cancellation asks for a fresh read. A completion is sent.
      const after = feed.cursor();
      expect({ index, reread: after.epoch !== from.epoch }).toEqual({ index, reread: end !== "turn/completed" });
      if (started > pieces) send("turn/started", id);
      expect(feed.cursor()).toEqual(after);
      previous = { id, end };
    }
  } finally {
    publisher.dispose();
  }
}

const ended = (end: AdmittedTurn["end"], late: Late[]): AdmittedTurn[] => [
  { end, pieces: 1, started: 0, late: [] }, { end: "turn/completed", pieces: 2, started: 1, late },
];
it.each<[string, AdmittedTurn[]]>([
  ["late text of a failed turn", ended("turn/failed", ["text"])],
  ["late text of a cancelled turn", ended("turn/cancelled", ["text"])],
  ["a repeated completion", ended("turn/completed", ["end"])],
  ["a failure before the start", [{ end: "turn/failed", pieces: 0, started: 1, late: [] }]],
  ["a refused admission", [{ end: "turn/completed", pieces: 2, started: 1, late: [], refused: true }]],
  ["a start after the end", [{ end: "turn/completed", pieces: 1, started: 2, late: [] }]],
])("follows the admitted turn through %s", (_, turns) => replayAdmissions(turns));

it("follows admitted turns whose events arrive late, twice or out of order", async () => {
  const turn: fc.Arbitrary<AdmittedTurn> = fc.integer({ min: 0, max: 3 }).chain(pieces => fc.record({
    end: fc.constantFrom("turn/completed" as const, "turn/failed" as const, "turn/cancelled" as const),
    pieces: fc.constant(pieces),
    started: fc.integer({ min: 0, max: pieces + 1 }),
    late: fc.array(fc.constantFrom<Late>("text", "start", "end"), { maxLength: 3 }),
    refused: fc.boolean(),
  }));
  await fc.assert(fc.asyncProperty(fc.array(turn, { minLength: 2, maxLength: 4, size: "max" }), replayAdmissions), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("starts the admitted turn from a message that arrives whole", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turn: { id: "pending:" + threadId } } } });
  const live = await watch("a", "thread", thread, feed.cursor());
  publisher.agent("a", { backend, notification: { method: "item/completed", params: {
    threadId, turnId: "t", item: { id: "i", type: "agentMessage", text: "whole" },
  } } });
  expect(live.types()).toContain(SUB_RESET);
  // The message made the turn active, so its next text needs no other read.
  const from = feed.cursor(), next = await watch("a", "thread", thread, from);
  publisher.agent("a", { backend, notification: { method: "item/agentMessage/delta", params: { threadId, turnId: "t", itemId: "j", delta: "next" } } });
  expect(next.batches()).toMatchObject([{ events: [{ turnId: "t", items: [{ offset: 0, content: "next" }] }] }]);
  publisher.dispose();
});

it.each([false, true])("requires a fresh snapshot for recovered terminal output without deltas, pending=%s", async pending => {
  const start = "pending:" + thread.threadId;
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  if (pending) publisher.agent("a", { backend: "codex", notification: { method: "turn/started", params: {
    threadId: thread.threadId, turn: { id: start },
  } } });
  const live = await watch("a", "thread", thread, feed.cursor());
  publisher.agent("a", { backend: "codex", notification: { method: "turn/completed", params: {
    threadId: thread.threadId, turnId: "t",
    turn: { id: "t", status: "completed", output: [{ type: "text", text: "Recovered" }] },
  } } });
  expect(live.types()).toEqual([SUB_ACK, SUB_RESET]);
  publisher.dispose();
});

it("refreshes only interested exact rows on seen, queue and question changes", () => {
  const { publisher, signal } = fixture();
  const scope = { collectionId: Id.THREAD_LIST, scope: { kind: "exact", projection: "compact", selector: thread } } as const;
  const a = publisher.collection("a", scope, signal, todoPage);
  const b = publisher.collection("b", scope, signal, todoPage);
  const { backend, threadId } = thread;
  publisher.agent("a", { backend, notification: { method: "navigation/thread/seen", params: { threadId } } });
  publisher.agent("a", { backend, notification: { method: "thread/turnQueue/updated", params: {
    threadId, queueEntryId: "q", origin: "manual", status: "queued",
  } } });
  publisher.agent("a", { backend, notification: { method: "thread/operatorQuestions/changed", params: thread } });
  expect([a.cursor().seq, b.cursor().seq]).toEqual([3n, 0n]);
  publisher.dispose();
});

it.each(["λβ", "λδ"])("compares streamed text with the full terminal output %s", async answer => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turn: { id: "t" } } } });
  for (const delta of ["λ", "β"]) {
    publisher.agent("a", { backend, notification: {
      method: "item/agentMessage/delta", params: { threadId, itemId: "i", turnId: "t", delta },
    } });
  }
  const live = await watch("a", "thread", thread, feed.cursor());
  publisher.agent("a", { backend, notification: { method: "turn/completed", params: {
    threadId, turnId: "t", turn: { id: "t", status: "completed", output: [{ type: "text", text: answer }] },
  } } });
  expect(live.types()).toEqual([SUB_ACK, answer === "λβ" ? EVENT_BATCH : SUB_RESET]);
  publisher.dispose();
});

it("ignores a delayed delta without changing the live cursor or current turn offsets", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const send = (turnId: string, delta: string) => publisher.agent("a", { backend, notification: {
    method: "item/agentMessage/delta", params: { threadId, itemId: "i", turnId, delta },
  } });
  for (const id of ["previous", "current"]) {
    publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turn: { id } } } });
  }
  send("current", "λ");
  const before = feed.cursor();
  const live = await watch("a", "thread", thread, before);
  send("previous", "late");
  expect(feed.cursor()).toEqual(before);
  send("current", "next");
  expect(live.batches()).toMatchObject([{ events: [{ turnId: "current", items: [{ offset: 2, content: "next" }] }] }]);
  publisher.dispose();
});

it("refreshes only the affected exact row when setting and clearing a parent", () => {
  const { publisher, signal } = fixture();
  const row = (viewer: string, threadId: string) => publisher.collection(viewer, {
    collectionId: Id.THREAD_LIST, scope: { kind: "exact", projection: "compact", selector: { ...thread, threadId } },
  }, signal, todoPage);
  const { backend, threadId } = thread;
  const child = row("a", threadId);
  const unrelated = row("a", "other");
  const peer = row("b", threadId);
  publisher.agent("a", { backend, notification: { method: "thread/parent/set", params: { threadId, parentThreadId: "p" } } });
  expect(child.cursor().seq).toBe(1n);
  publisher.agent("a", { backend, notification: { method: "thread/parent/cleared", params: { threadId } } });
  expect([child.cursor().seq, unrelated.cursor().seq, peer.cursor().seq]).toEqual([2n, 0n, 0n]);
  publisher.dispose();
});

it("publishes owner changes without an open thread or active command", async () => {
  const { publisher, watch, signal } = fixture();
  const operator = publisher.operator("a", signal);
  const notifications = publisher.notifications("a", signal);
  const scope = { owner: "owner" };
  const requests = await watch("a", "operator", scope, operator.cursor());
  const notices = await watch("a", "notifications", scope, notifications.cursor());
  publisher.agent("a", { backend: "codex", notification: {
    method: "thread/operatorRequests/changed", params: { reason: "requests" },
  } });
  publisher.agent("a", { backend: "codex", notification: { method: "agentNotifications/updated", params: {} } });
  expect(requests.batches()).toMatchObject([{ events: [{ ...scope, kind: "requests" }] }]);
  expect(notices.batches()).toMatchObject([{ events: [{ ...scope, kind: "updated" }] }]);
  publisher.dispose();
});

it("checks inbox visibility on owner bus delivery and after a replay race", async () => {
  const { publisher, authorized, watch, signal } = fixture();
  const operator = publisher.operator("a", signal);
  const notices = publisher.notifications("a", signal);
  const before = operator.cursor();
  const scope = { owner: "owner" };
  const changed = { backend: "codex", notification: {
    method: "thread/operatorQuestions/changed", params: thread,
  } } as const;
  publisher.agent("a", { ...changed, federationLocalOnly: true });
  publisher.agent("a", { ...changed, backend: "claude" });
  expect(operator.cursor()).toEqual(before);
  publisher.agent("a", changed);
  expect(operator.cursor().seq).toBe(1n);
  expect((await watch("a", "operator", scope, before)).batches()).toMatchObject([
    { events: [{ owner: "owner", kind: "questions", thread }] },
  ]);
  authorized.mockImplementation((_, target) => !("thread" in target));
  publisher.agent("a", changed);
  publisher.notificationsChanged("a", thread);
  expect([operator.cursor().seq, notices.cursor().seq]).toEqual([1n, 0n]);
  const replay = await watch("a", "operator", scope, before);
  expect(replay.types()).toEqual([SUB_ACK, SUB_RESET]);
  publisher.dispose();
});

it.each(["factory", "checkout"] as const)("isolates %s by caller and target, expiring only revoked interest", async topic => {
  const { publisher, authorized, watch, signal } = fixture();
  const factory = topic === "factory";
  const scope = { owner: "owner", ...(factory ? { projectKey: "p" } : { resourceId: "p" }) };
  const emit = () => factory ? publisher.factoryChanged("a", "p", "policies") : publisher.checkoutChanged("a", "p", "status");
  const feed = publisher[topic]("a", "p", signal);
  const before = feed.cursor();
  expect((await watch("stranger", topic, scope, before)).types()).toEqual([SUB_RESET]);
  expect((await watch("a", topic, { ...scope, owner: "foreign" }, before)).types()).toEqual([SUB_RESET]);
  emit();
  const live = await watch("a", topic, scope, before);
  expect(live.batches()).toMatchObject([{ baseSeq: 0n, newSeq: 1n, events: [
    { ...scope, kind: factory ? "policies" : "status" },
  ] }]);
  authorized.mockReturnValue(false);
  expect(() => publisher[topic]("b", "p", signal)).toThrow();
  emit();
  expect(live.types()).toEqual([SUB_ACK, EVENT_BATCH, SUB_RESET]);
  expect(feed.cursor().seq).toBe(1n);
  authorized.mockReturnValue(true);
  publisher[topic]("a", "p", signal);
  expect((await watch("a", topic, scope, before)).types()).toEqual([SUB_RESET]);
  publisher.dispose();
});

it("routes owner bus changes and resource callbacks only to the affected project or resource", () => {
  let notify!: (event: import("@pwragent/shared/contracts/agent").AgentEvent) => void;
  const authorized = vi.fn(() => true);
  const publisher = createDesktopEventPublisher({
    owner: "owner", authorized,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
    registry: { onEvent(listener) { notify = listener; return () => {}; } },
  });
  const { signal } = new AbortController();
  const feeds = ["a", "b"].map(viewer => ({
    project: publisher.factory(viewer, "p", signal),
    resource: publisher.checkout(viewer, "p", signal),
  }));
  for (let i = 0; i < 32; i++) {
    publisher.factory("a", String(i), signal);
    publisher.checkout("a", String(i), signal);
    if (![7, 15, 31].includes(i)) continue;
    authorized.mockClear();
    notify({ backend: "codex", notification: {
      method: "factory/reviewCoverage/updated", params: { projectKey: "p", prKey: "k", prNumber: 1 },
    } });
    expect(authorized).toHaveBeenCalledTimes(2);
    publisher.checkoutChanged(undefined, "p", "discovery");
    expect(authorized).toHaveBeenCalledTimes(4);
  }
  for (const { project, resource } of feeds) {
    expect([project.cursor().seq, resource.cursor().seq]).toEqual([3n, 3n]);
  }
  publisher.dispose();
});

it("wakes only the matching live caller and projection across mixed changes and removals", () => {
  const step = fc.record({
    index: fc.integer({ min: 0, max: 11 }),
    remove: fc.boolean(),
  });
  fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 20, size: "max" }), steps => {
    const { publisher, authorized, signal } = fixture();
    function interests(viewer: string) {
      return [
        [publisher.operator(viewer, signal), () => publisher.operatorChanged(viewer, "seen")],
        [publisher.notifications(viewer, signal), () => publisher.notificationsChanged(viewer)],
        ...["x", "y"].flatMap(key => [
          [publisher.factory(viewer, key, signal), () => publisher.factoryChanged(viewer, key, "items")],
          [publisher.checkout(viewer, key, signal), () => publisher.checkoutChanged(viewer, key, "status")],
        ] as const),
      ] as const;
    }
    const entries = [...interests("a"), ...interests("b")];
    const expected = entries.map(() => 0n);
    const closed = new Set<number>();
    try {
      for (const { index, remove } of steps) {
        const [feed, emit] = entries[index];
        if (remove) {
          closed.add(index);
          feed.close();
        }
        authorized.mockClear();
        emit();
        expect(authorized).toHaveBeenCalledTimes(closed.has(index) ? 0 : 1);
        if (!closed.has(index)) expected[index]++;
      }
      expect(entries.map(([feed]) => feed.cursor().seq)).toEqual(expected);
    } finally {
      publisher.dispose();
    }
  }), { numRuns: 20 });
});

it("resets an expired change cursor and synchronously detaches a cancelled source", async () => {
  const { publisher, watch } = fixture();
  const abort = new AbortController();
  const scope = { owner: "owner", resourceId: "cpu" };
  const feed = publisher.checkout("a", "cpu", abort.signal);
  const before = feed.cursor();
  for (let i = 0; i < 65; i++) publisher.checkoutChanged("a", "cpu", "status");
  expect((await watch("a", "checkout", scope, before)).types()).toEqual([SUB_RESET]);
  const live = await watch("a", "checkout", scope, feed.cursor());
  abort.abort();
  publisher.checkoutChanged("a", "cpu", "discovery");
  expect(live.types()).toEqual([SUB_ACK, SUB_RESET]);
  expect(feed.cursor().seq).toBe(65n);
  publisher.dispose();
});

it("rejects malformed owner markers before committing a replay cursor", () => {
  const { publisher, signal } = fixture();
  const feed = publisher.operator("a", signal);
  const before = feed.cursor();
  publisher.agent("a", { backend: "codex", notification: {
    method: "thread/operatorRequests/changed", params: { threadId: "t", requestId: "r", reason: "other" },
  } });
  expect(() => publisher.operatorChanged("a", "requests", { ...thread, threadId: "x".repeat(513) })).toThrow();
  expect(feed.cursor()).toEqual(before);
  publisher.dispose();
});

type InboxStep = "question" | "notification" | "seen" | "request" | "deny" | "restore" | "reopen";

async function replayInbox(steps: InboxStep[]) {
  const { server, publisher, authorized, signal, watch } = fixture();
  const operator = publisher.operator("a", signal);
  const notices = publisher.notifications("a", signal);
  const history = publisher.thread("a", thread, signal);
  const before = history.cursor();
  const open = () => watch("a", "operator", { owner: "owner" }, operator.cursor());
  let live = await open();
  let allowed = true;
  let denied = false;
  let requests = 0n;
  let updates = 0n;
  authorized.mockImplementation((_, target) => target.topic !== "operator" || allowed);
  try {
    for (const step of steps) {
      if (step === "deny" || step === "restore") {
        allowed = step === "restore";
        if (!allowed) denied = true;
        server.refresh();
      } else if (step === "reopen") {
        live = await open();
        denied = !allowed;
      } else if (step === "notification") {
        publisher.agent("a", { backend: "codex", notification: {
          method: "agentNotifications/updated", params: { threadId: thread.threadId },
        } });
        updates++;
      } else {
        // A revoked producer can be retired until the owner registers fresh interest.
        if (!allowed) continue;
        if (step === "question") {
          publisher.agent("a", { backend: "codex", notification: { method: "thread/operatorQuestions/changed", params: thread } });
        } else {
          publisher.agent("a", { backend: "codex", notification: {
            method: "thread/operatorRequestDetails/changed", params: { ...thread, reason: step === "seen" ? "seen" : "requests" },
          } });
        }
        requests++;
      }
      expect({
        step, resets: live.reasons(), history: history.cursor(), requests: operator.cursor().seq, updates: notices.cursor().seq,
      }).toEqual({ step, resets: denied ? [E.ERR_SCOPE_DENIED] : [], history: before, requests, updates });
    }
  } finally {
    publisher.dispose();
  }
}

it("keeps a request detail change off the transcript", () => replayInbox(["request"]));
it("keeps an unsolicited question off the transcript", () => replayInbox(["question"]));
it("keeps a notification off the transcript", () => replayInbox(["notification"]));
it("revokes an idle desktop stream before the next publication", () => replayInbox(["deny", "restore", "request"]));
it("models independent inbox delivery across policy changes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<InboxStep>(
    "request", "question", "notification", "seen", "deny", "restore", "reopen",
  ), { minLength: 1, maxLength: 16, size: "max" }), replayInbox), { numRuns: 5 });
});

it("denies a revoked open without prompting a new snapshot", async () => {
  const { publisher, authorized, signal, watch } = fixture();
  const feed = publisher.checkout("a", "r", signal);
  authorized.mockReturnValue(false);
  const live = await watch("a", "checkout", { owner: "owner", resourceId: "r" }, feed.cursor());
  expect(live.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  publisher.dispose();
});

it("does not let a stale inbox replay evict a current subscriber", async () => {
  const { publisher, authorized, signal, watch } = fixture();
  const feed = publisher.operator("a", signal);
  const before = feed.cursor();
  publisher.operatorChanged("a", "questions", thread);
  const open = (resume: ReplayCursor) => watch("a", "operator", { owner: "owner" }, resume);
  const fresh = await open(feed.cursor());
  authorized.mockImplementation((_, target) => !("thread" in target));
  const stale = await open(before);
  publisher.operatorChanged("a", "seen");
  expect(fresh.types()).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(stale.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  expect(stale.batches()).toEqual([]);
  publisher.dispose();
});

it("bounds inbox work independently of transcript viewers and burst size", () => {
  let notify!: (event: typeof changed) => void;
  const changed = { backend: "codex", notification: {
    method: "agentNotifications/updated", params: { threadId: thread.threadId },
  } } as const;
  const authorized = vi.fn(() => true);
  const publisher = createDesktopEventPublisher({
    owner: "owner", authorized,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
    registry: { onEvent(listener) { notify = listener; return () => {}; } },
  });
  const { signal } = new AbortController();
  const inbox = publisher.notifications("a", signal);
  const counts: number[][] = [];
  try {
    for (let i = 1; i <= 32; i++) {
      publisher.thread(String(i), thread, signal);
      if (![8, 16, 32].includes(i)) continue;
      counts.push([1, 2, 4].map(burst => {
        authorized.mockClear();
        for (let j = 0; j < burst; j++) notify(changed);
        return authorized.mock.calls.length;
      }));
    }
    expect(inbox.cursor().seq).toBe(21n);
    expect(counts).toEqual([[2, 4, 8], [2, 4, 8], [2, 4, 8]]);
  } finally {
    publisher.dispose();
  }
});

it("publishes pending, seen and question changes from the owner queue exactly once", async () => {
  const queueEvents: OwnerQueueEvents = new EventEmitter();
  let notify!: (event: AgentEvent) => void;
  const { publisher, signal, watch } = fixture(undefined, {
    queueEvents,
    registry: { onEvent(listener) { notify = listener; return () => {}; } },
  });
  const feed = publisher.operator("a", signal);
  const live = await watch("a", "operator", { owner: "owner" }, feed.cursor());
  const requests = new OperatorRequestService({
    registry: {
      getThreadInfo: () => undefined,
      listPendingServerRequests: () => [{
        backend: thread.backend,
        notification: { method: "permission", params: { threadId: thread.threadId, requestId: "r" } },
      }],
      onEvent: () => () => {},
    },
    store: {
      markSeen: () => 1, dismissQuestion: () => true, listOpenQuestions: () => [], prune() {},
      insertQuestion: vi.fn(), resolveQuestions: vi.fn(), dismissQuestionsForThread: vi.fn(),
      listDismissedQuestionMessageIds: vi.fn(), listSeenKeys: vi.fn(), listTodoItemKeys: vi.fn(),
    },
    broadcast(event) {
      // The owner also echoes a thread-specific question to navigation.
      if (event.reason === "questions") notify({ backend: thread.backend,
        notification: { method: "thread/operatorRequests/changed", params: event } });
      queueEvents.emit("operatorRequestsChanged", event);
    },
  });
  try {
    requests.start();
    requests.markSeen(["key"]);
    requests.dismissQuestion({ ...thread, messageId: "question" });
    queueEvents.emit("operatorRequestsChanged", { reason: "seen", federationTarget: { scope: "remote", instanceId: "other" } });
    expect(feed.cursor().seq).toBe(3n);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(live.batches()).toMatchObject([
      { events: [{ kind: "requests" }] }, { events: [{ kind: "seen" }] }, { events: [{ kind: "questions", thread }] },
    ]);
  } finally {
    requests.stop();
    publisher.dispose();
  }
  expect(queueEvents.listenerCount("operatorRequestsChanged")).toBe(0);
});

it("detaches a throwing owner projection without invoking its callback again", async () => {
  const { publisher, signal, watch, authorized, server } = fixture();
  const failed = publisher.operator("a", signal);
  const healthy = publisher.operator("b", signal);
  const a = await watch("a", "operator", { owner: "owner" }, failed.cursor());
  const b = await watch("b", "operator", { owner: "owner" }, healthy.cursor());
  authorized.mockClear();
  authorized.mockImplementation(viewer => {
    if (viewer === "a") throw new Error("Projection unavailable");
    return true;
  });
  publisher.operatorChanged(undefined, "requests");
  expect(a.types()).toEqual([SUB_ACK, SUB_RESET]);
  expect(a.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  expect(b.types()).toEqual([SUB_ACK, EVENT_BATCH]);
  server.refresh();
  expect(authorized.mock.calls.filter(([viewer]) => viewer === "a")).toHaveLength(1);
  publisher.dispose();
});

it("fails closed on a throwing source at open and refresh without skipping later revocations", async () => {
  const { publisher, signal, watch, authorized, server } = fixture();
  const open = (viewer: string, resume: ReplayCursor) => watch(viewer, "notifications", { owner: "owner" }, resume);
  const first = publisher.notifications("a", signal);
  const second = publisher.notifications("b", signal);
  const a = await open("a", first.cursor());
  const b = await open("b", second.cursor());
  authorized.mockImplementation(viewer => {
    if (viewer === "a") throw new Error("Projection unavailable");
    return false;
  });
  server.refresh();
  expect(a.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  expect(b.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  expect((await open("a", first.cursor())).reasons()).toEqual([E.ERR_SCOPE_DENIED]);
  publisher.dispose();
});

it.each([undefined, 0, 7])("encodes empty and segmented transcript batches with gap %s", async gapAfterOffset => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("viewer", thread, signal);
  const cursor = feed.cursor();
  const live = await watch("viewer", "thread", thread, cursor);
  const item = { itemId: "id", content: "a", role: "assistant" as const, origin: "owner", offset: 0 };
  const second = { ...item, itemId: "next" };
  const gap = gapAfterOffset === undefined ? {} : { gapAfterOffset };
  publisher.transcript("viewer", thread, { turnId: "empty", items: [], ...gap });
  publisher.transcript("viewer", thread, { turnId: "t", items: [item, second], ...gap });
  const replay = await watch("viewer", "thread", thread, cursor);
  for (const receiver of [live, replay]) {
    await vi.waitFor(() => expect(receiver.types().length).toBeGreaterThan(1));
    expect(receiver.reasons()).toEqual([]);
    await vi.waitFor(() => expect(receiver.batches()).toHaveLength(3));
    expect(receiver.batches()).toMatchObject([
      { events: [{ turnId: "empty", items: [], ...gap }] },
      { events: [{ turnId: "t", items: [item] }] },
      { events: [{ turnId: "t", items: [second], ...gap }] },
    ]);
    expect(receiver.batches()[1]).not.toHaveProperty("events.0.gapAfterOffset");
  }
  publisher.dispose();
});

it.each(["operator", "notifications", "factory", "checkout"] as const)(
  "pairs %s state only with a stable, registered viewer cursor", async topic => {
    const { publisher, watch, authorized, signal } = fixture();
    const link = new AbortController();
    const caller = { authenticatedOrigin: "a", grants: 8191n, role: PeerRole.client, signal };
    const owner = "owner";
    const scope = { owner, ...(topic === "factory" && { projectKey: "p" }), ...(topic === "checkout" && { resourceId: "r" }) };
    const change = (viewer: string) => {
      switch (topic) {
        case "operator": return publisher.operatorChanged(viewer, "requests");
        case "notifications": return publisher.notificationsChanged(viewer);
        case "factory": return publisher.factoryChanged(viewer, "p", "items");
        case "checkout": return publisher.checkoutChanged(viewer, "r", "status");
      }
    };
    const pending = vi.fn(async () => {});
    const state = topic === "factory" ? { items: [], policies: [], prStates: [] }
      : topic === "checkout" ? { resource: { id: "r", name: "CPU" }, allocations: [] } : { items: [] };
    const { reads } = createDesktopPlatformHandlers({ snapshots: {
      publisher, lifetime: () => link.signal, [topic]: async () => { await pending(); return state; },
    } } as unknown as DesktopPlatformServices);
    function read() {
      switch (topic) {
        case "operator": return reads.operatorState({ owner }, caller);
        case "notifications": return reads.notificationsState({ owner }, caller);
        case "factory": return reads.factoryState({ owner, projectKey: "p" }, caller);
        case "checkout": return reads.checkoutState({ owner, resourceId: "r" }, caller);
      }
    }
    const first = await read();
    expect(first.typedState).toEqual(state);
    expect(first.snapshot.seq).toBe(0n);
    change("a");
    const open = (resume: ReplayCursor) => watch("a", topic, scope, resume);
    const live = await open(first.snapshot);
    expect(live.types()).toEqual([SUB_ACK, EVENT_BATCH]);
    pending.mockImplementationOnce(async () => change("b"));
    expect((await read()).snapshot.seq).toBe(1n);
    pending.mockImplementationOnce(async () => change("a"));
    await expect(read()).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
    for (let i = 0; i < 65; i++) change("a");
    expect((await open(first.snapshot)).types()).toEqual([SUB_RESET]);
    const recovered = await read();
    expect(recovered.snapshot.seq).toBe(67n);
    const fresh = await open(recovered.snapshot);
    expect(fresh.types()).toEqual([SUB_ACK]);
    pending.mockImplementationOnce(async () => { authorized.mockReturnValue(false); });
    await expect(read()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(fresh.reasons()).toEqual([E.ERR_SCOPE_DENIED]);
    authorized.mockReturnValue(true);
    const next = await read();
    expect(next.snapshot.epoch).not.toEqual(first.snapshot.epoch);
    link.abort();
    expect((await open(next.snapshot)).types()).toEqual([SUB_RESET]);
    publisher.dispose();
  });

it("uses the already registered change log and isolates the returned snapshot from later mutations", async () => {
  const { publisher, signal } = fixture();
  const feed = publisher.operator("a", signal);
  publisher.operatorChanged("a", "requests");
  const rows = ["one"];
  const captured = await publisher.capture("a", { topic: "operator", scope: { owner: "owner" } },
    signal, signal, async () => rows);
  expect(captured.snapshot).toEqual(feed.cursor());
  rows.push("two");
  publisher.operatorChanged("a", "questions");
  expect(captured.typedState).toEqual(["one"]);
  expect(captured.snapshot.seq).toBe(1n);
  publisher.dispose();
});

it("publishes exactly twenty owner batches per second of tiny registry fragments", async () => {
  vi.useFakeTimers();
  let emit!: (event: AgentEvent) => void;
  const { publisher, watch, signal, authorized } = fixture(undefined, {
    registry: { onEvent(listener) { emit = listener; return () => {}; } },
  });
  try {
    const feed = publisher.thread("a", thread, signal);
    emit({ backend: "codex", notification: { method: "turn/started", params: { threadId: "same", turn: { id: "t" } } } });
    const receiver = await watch("a", "thread", thread, feed.cursor());
    authorized.mockClear();
    for (let ms = 0; ms < 1000; ms++) {
      emit({ backend: "codex", notification: {
        method: "item/agentMessage/delta", params: { threadId: "same", turnId: "t", itemId: "i", delta: "λ" },
      } });
      await vi.advanceTimersByTimeAsync(1);
      if (ms % 50 >= 48) expect(receiver.types().length - 1).toBe(Math.floor((ms + 1) / 50));
    }
    expect(receiver.types().length - 1).toBe(20);
    expect(receiver.batches()).toEqual(Array.from({ length: 20 }, (_, i) => expect.objectContaining({
      events: [{ turnId: "t", items: [{ itemId: "i", role: "assistant", origin: "message", offset: 100 * i, content: "λ".repeat(50) }] }],
    })));
    expect(authorized.mock.calls.length).toBeLessThanOrEqual(60);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    publisher.dispose();
    vi.useRealTimers();
  }
});

// A streamed answer's completion must not cost every follower a snapshot.
async function completeAnswer(final: string, output = final) {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const receiver = await watch("a", "thread", thread, feed.cursor());
  publisher.agent("a", { backend, notification: { method: "turn/started", params: { threadId, turn: { id: "t" } } } });
  for (const delta of ["λ", "ab"]) {
    publisher.agent("a", { backend, notification: {
      method: "item/agentMessage/delta", params: { threadId, turnId: "t", itemId: "i", delta },
    } });
  }
  const completed = { backend, notification: { method: "item/completed", params: {
    threadId, turnId: "t", item: { type: "agentMessage", id: "i", text: final },
  } } } as unknown as AgentEvent;
  publisher.agent("a", completed);
  publisher.agent("a", completed);
  // A provider page that still lags behind the completion.
  const view = feed.capture({
    length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: () => 0,
    at: () => ({ turnId: "t", items: historySegments([{ itemId: "i", role: "assistant", origin: "message", offset: 0, content: "λ" }]) }),
  });
  publisher.agent("a", { backend, notification: { method: "turn/completed", params: {
    threadId, turnId: "t", turn: { id: "t", status: "completed", output: [{ type: "text", text: output }] },
  } } });
  // Every committed record reaches the follower before dispose ends it.
  const expected = Number(feed.cursor().seq);
  await vi.waitFor(() => expect(receiver.batches().length + receiver.reasons().length).toBeGreaterThanOrEqual(
    receiver.reasons().length ? 1 : expected));
  const types = receiver.types();
  type Batch = { events: { turnId: string; items: { itemId: string; offset: number; content: unknown }[] }[] };
  const batches = receiver.batches() as Batch[];
  const live = batches.flatMap(batch => batch.events).flatMap(event => event.items)
    .map(item => item.content).join("");
  const snapshot = view.at(0).items.filter(item => item.itemId === "i").map(item => item.content).join("");
  publisher.dispose();
  return { types, batches, live, snapshot };
}

it("keeps the feed live when a streamed answer completes with exactly its streamed text", async () => {
  const { types, batches, live, snapshot } = await completeAnswer("λab");
  expect(types.filter(type => type === SUB_RESET)).toEqual([]);
  expect(live).toBe("λab");
  expect(snapshot).toBe(live);
  expect(batches.at(-1)).toMatchObject({ events: [{ turnId: "t", items: [] }] });
});

it("appends a completion's unstreamed remainder at its byte offset and keeps parity with a lagging snapshot", async () => {
  const { types, batches, live, snapshot } = await completeAnswer("λab, done");
  expect(types.filter(type => type === SUB_RESET)).toEqual([]);
  expect(batches.flatMap(batch => batch.events).flatMap(event => event.items).at(-1))
    .toMatchObject({ itemId: "i", offset: 4, content: ", done" });
  expect(live).toBe("λab, done");
  expect(snapshot).toBe(live);
});

it("still requires a snapshot when a completion rewrites streamed text", async () => {
  const { types } = await completeAnswer("Different");
  expect(types).toContain(SUB_RESET);
});

// A model of one turn of sequential assistant messages. The provider streams
// deltas, completes each message with exactly its streamed text or an
// extension of it, and serves history pages that may lag by any suffix. The
// oracle: a follower folding every batch through cursor s holds exactly what
// a snapshot captured at s shows, and in the end the provider's text. Turn
// completion compares its output with every streamed byte in arrival order,
// so interleaved messages and rewriting completions still rotate; examples
// above cover those, and this model excludes them.
type AnswerOp =
  | { kind: "delta"; text: string }
  | { kind: "complete"; extra: string }
  | { kind: "read"; lag: number[] }
  | { kind: "end" };
const answerOp: fc.Arbitrary<AnswerOp> = fc.oneof(
  fc.record({ kind: fc.constant("delta" as const), text: fc.constantFrom("x", "λ", "😀", " ") }),
  fc.record({ kind: fc.constant("complete" as const), extra: fc.constantFrom("", ".", "é!") }),
  fc.record({ kind: fc.constant("read" as const), lag: fc.array(fc.nat(4), { minLength: 4, maxLength: 4 }) }),
  fc.constant({ kind: "end" as const }),
);

async function replayAnswers(ops: AnswerOp[]) {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const receiver = await watch("a", "thread", thread, feed.cursor());
  const send = (method: string, params: object) =>
    publisher.agent("a", { backend, notification: { method, params: { threadId, ...params } } } as unknown as AgentEvent);
  send("turn/started", { turn: { id: "t" } });
  const provider = new Map<string, string>();
  let current = 0;
  const captures: { seq: bigint; items: Map<string, string> }[] = [];
  try {
    for (const op of ops) {
      if (op.kind === "end") break;
      const itemId = "m" + current;
      if (op.kind === "delta") {
        provider.set(itemId, (provider.get(itemId) ?? "") + op.text);
        send("item/agentMessage/delta", { turnId: "t", itemId, delta: op.text });
      } else if (op.kind === "complete") {
        if (!provider.has(itemId)) continue;
        const text = provider.get(itemId)! + op.extra;
        provider.set(itemId, text);
        send("item/completed", { turnId: "t", item: { type: "agentMessage", id: itemId, text } });
        current++;
      } else {
        // The page holds each message's provider text minus a lagging suffix.
        const segments = [...provider].map(([id, text], index) => {
          const chars = [...text];
          return { itemId: id, role: "assistant" as const, origin: "message" as const, offset: 0,
            content: chars.slice(0, Math.max(0, chars.length - (op.lag[index] ?? 0))).join("") };
        });
        const view = feed.capture({
          length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: () => 0,
          at: () => ({ turnId: "t", items: historySegments(segments) }),
        });
        const items = new Map<string, string>();
        for (const item of view.at(0).items) {
          if (typeof item.content === "string") items.set(item.itemId, (items.get(item.itemId) ?? "") + item.content);
        }
        captures.push({ seq: view.snapshot.seq, items });
      }
    }
    send("turn/completed", { turnId: "t", turn: { id: "t", status: "completed",
      output: [{ type: "text", text: [...provider.values()].join("") }] } });
    const target = feed.cursor().seq;
    type Batch = { newSeq: bigint; events: { items: { itemId: string; offset: number; content: unknown }[] }[] };
    await vi.waitFor(() => expect((receiver.batches() as Batch[]).at(-1)?.newSeq).toBe(target));
    expect(receiver.types().filter(type => type === SUB_RESET)).toEqual([]);
    const fold = (through: bigint) => {
      const text = new Map<string, string>();
      for (const batch of receiver.batches() as Batch[]) {
        if (batch.newSeq > through) break;
        for (const item of batch.events.flatMap(event => event.items)) {
          const known = text.get(item.itemId) ?? "";
          // Every append starts exactly at the follower's byte length.
          expect({ item: item.itemId, offset: item.offset }).toEqual({ item: item.itemId, offset: Buffer.byteLength(known) });
          if (typeof item.content === "string") text.set(item.itemId, known + item.content);
        }
      }
      return text;
    };
    for (const capture of captures) expect({ seq: capture.seq, items: capture.items }).toEqual({ seq: capture.seq, items: fold(capture.seq) });
    expect(fold(target)).toEqual(provider);
  } finally {
    publisher.dispose();
  }
}

it("keeps a lagging snapshot equal to the live fold across sequential completions", () => replayAnswers([
  { kind: "delta", text: "λ" },
  { kind: "complete", extra: "é!" },
  { kind: "read", lag: [3, 0, 0, 0] },
  { kind: "delta", text: "x" },
  { kind: "delta", text: "😀" },
  { kind: "read", lag: [0, 1, 0, 0] },
  { kind: "complete", extra: "" },
  { kind: "read", lag: [2, 2, 0, 0] },
]));

it("models live completions against snapshot parity", async () => {
  await fc.assert(fc.asyncProperty(fc.array(answerOp, { minLength: 4, maxLength: 24, size: "max" }), replayAnswers), {
    numRuns: Number(process.env.MBT_RUNS ?? 10),
  });
});

// Completed answers stay in the live window so a lagging page cannot shorten
// them, but they must never cost a still-streaming answer its window: a new
// reader would then need a provider page that has caught up with it.
it("keeps a streaming answer readable after earlier completions fill the live window", () => {
  const { publisher, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const send = (method: string, params: object) =>
    publisher.agent("a", { backend, notification: { method, params: { threadId, ...params } } } as unknown as AgentEvent);
  try {
    send("turn/started", { turn: { id: "t" } });
    const done = "d".repeat(100 * 1024);
    for (const itemId of ["a", "b"]) {
      send("item/agentMessage/delta", { turnId: "t", itemId, delta: done });
      send("item/completed", { turnId: "t", item: { type: "agentMessage", id: itemId, text: done } });
    }
    const streaming = "s".repeat(80 * 1024);
    send("item/agentMessage/delta", { turnId: "t", itemId: "c", delta: streaming });
    // The provider has the completed answers but not yet the streaming one.
    const view = feed.capture({
      length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: () => 0,
      at: () => ({ turnId: "t", items: historySegments(["a", "b"].map(itemId => ({
        itemId, role: "assistant", origin: "message", offset: 0, content: done,
      }))) }),
    });
    const text = (id: string) => view.at(0).items.filter(item => item.itemId === id).map(item => item.content).join("");
    expect({ a: text("a").length, b: text("b").length, c: text("c").length })
      .toEqual({ a: done.length, b: done.length, c: streaming.length });
  } finally {
    publisher.dispose();
  }
});

it("holds one cut across a slow provider, then invalidates once without waiting for another item", async () => {
  vi.useFakeTimers();
  const { publisher, watch, signal } = fixture();
  try {
    const feed = publisher.thread("a", thread, signal, "live");
    let id = 0;
    const tool = () => publisher.agent("a", { backend: "codex", notification: {
      method: "item/completed", params: { threadId: thread.threadId, turnId: "live",
        item: { id: String(++id), type: "commandExecution", command: "cmd", status: "completed" } },
    } });
    tool();
    tool();
    const start = feed.cursor();
    const viewer = await watch("a", "thread", thread, start);
    const first = feed.finishRead("live")!;
    const second = feed.finishRead("live")!;
    for (let i = 0; i < 16; i++) {
      vi.advanceTimersByTime(101);
      tool();
    }
    expect(feed.cursor()).toEqual(start);
    first.release();
    second.release();
    vi.advanceTimersByTime(749);
    expect(viewer.types()).toEqual([SUB_ACK]);
    vi.advanceTimersByTime(1);
    expect(viewer.types()).toEqual([SUB_ACK, SUB_RESET]);
    const reset = feed.cursor();
    expect(reset.epoch).not.toBe(start.epoch);
    vi.advanceTimersByTime(5000);
    expect(feed.cursor()).toEqual(reset);
  } finally {
    publisher.dispose();
    vi.useRealTimers();
  }
});

it("does not carry an unfinished reader's hold past a turn boundary", () => {
  const { publisher, signal } = fixture();
  try {
    const feed = publisher.thread("a", thread, signal, "old");
    const finish = feed.finishRead("old")!;
    const emit = (method: string, params: object) => publisher.agent("a", { backend: thread.backend,
      notification: { method, params: { threadId: thread.threadId, ...params } } } as AgentEvent);
    emit("item/completed", { turnId: "old", item: { id: "first", type: "commandExecution" } });
    const initial = feed.cursor();
    emit("turn/completed", { turnId: "old", turn: { id: "old", status: "completed", output: [] } });
    expect(feed.cursor().epoch).not.toBe(initial.epoch);
    expect(feed.finishRead("old")).toBeUndefined();
    emit("turn/started", { turn: { id: "next" } });
    const next = feed.cursor();
    emit("item/completed", { turnId: "next", item: { id: "second", type: "commandExecution" } });
    expect(feed.cursor().epoch).not.toBe(next.epoch);
    const after = feed.cursor();
    finish.release();
    expect(feed.cursor()).toEqual(after);
  } finally {
    publisher.dispose();
  }
});

it("keeps followers moving when later reads continuously overlap an older cut", () => {
  vi.useFakeTimers();
  const { publisher, signal } = fixture();
  try {
    const feed = publisher.thread("a", thread, signal, "live");
    const initial = feed.cursor();
    let release = feed.finishRead("live")!;
    for (let i = 0; i < 12; i++) {
      publisher.agent("a", { backend: "codex", notification: {
        method: "item/completed", params: { threadId: thread.threadId, turnId: "live",
          item: { id: String(i), type: "commandExecution", command: "cmd", status: "completed" } },
      } });
      vi.advanceTimersByTime(250);
      const later = feed.finishRead("live")!;
      expect(release.epoch).toBe(feed.cursor().epoch);
      release.release();
      release = later;
    }
    expect(feed.cursor().epoch).not.toBe(initial.epoch);
    const beforeLast = feed.cursor();
    release.release();
    vi.advanceTimersByTime(750);
    expect(feed.cursor().epoch).not.toBe(beforeLast.epoch);
  } finally {
    publisher.dispose();
    vi.useRealTimers();
  }
});

it("streams first text deltas arriving before turn/started from an idle feed or compact placeholder without resetting", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const from = feed.cursor();
  const live = await watch("a", "thread", thread, from);
  const emit = (method: string, params: object) => publisher.agent("a", {
    backend,
    notification: { method, params: { threadId, ...params } },
  } as AgentEvent);
  try {
    // Feed is idle (active === undefined). Provider emits delta before turn/started.
    emit("item/agentMessage/delta", { turnId: "t-idle", itemId: "m1", delta: "first " });
    emit("turn/started", { turnId: "t-idle", turn: { id: "t-idle", status: "in_progress" } });
    emit("item/agentMessage/delta", { turnId: "t-idle", itemId: "m1", delta: "second" });
    emit("turn/completed", {
      turnId: "t-idle",
      turn: { id: "t-idle", status: "completed", output: [{ type: "text", text: "first second" }] },
    });
    // Late delta for the already-ended turn while idle must be ignored without resetting.
    const afterEnd = feed.cursor();
    emit("item/agentMessage/delta", { turnId: "t-idle", itemId: "m1", delta: "stale" });
    expect(feed.cursor()).toEqual(afterEnd);

    // Compaction placeholder followed by concrete turn delta before provider turn/started.
    emit("turn/started", { turnId: "pending:compact:" + threadId, turn: { id: "pending:compact:" + threadId } });
    emit("item/agentMessage/delta", { turnId: "t-compact", itemId: "m2", delta: "compacted" });
    emit("turn/started", { turnId: "t-compact", turn: { id: "t-compact" } });
    emit("turn/completed", {
      turnId: "t-compact",
      turn: { id: "t-compact", status: "completed", output: [{ type: "text", text: "compacted" }] },
    });

    const { seq } = feed.cursor();
    await vi.waitFor(() => expect((live.batches().at(-1) as { newSeq: bigint } | undefined)?.newSeq).toBe(seq));
    expect(live.reasons()).toEqual([]);
    expect(feed.cursor().epoch).toBe(from.epoch);
    const events = live.batches().flatMap(batch =>
      (batch as { events: { turnId: string; status?: string; items: { offset: number; content?: string }[] }[] }).events);
    expect(events.flatMap(({ turnId, items }) => items.map(item => [turnId, item.offset, item.content]))).toEqual([
      ["t-idle", 0, "first "],
      ["t-idle", 6, "second"],
      ["t-compact", 0, "compacted"],
    ]);
    expect(events.filter(({ turnId, status }) => turnId === "t-idle" && status).map(({ status }) => status))
      .toEqual(["inProgress", "completed"]);
    expect(events.filter(({ turnId, status }) => turnId === "t-compact" && status).map(({ status }) => status))
      .toEqual(["inProgress", "completed"]);
  } finally {
    publisher.dispose();
  }
});

it("does not emit spurious ERR_CURSOR_EXPIRED SUB_RESETs on redundant status echoes, renames, or reactions", async () => {
  const { publisher, watch, signal } = fixture();
  const feed = publisher.thread("a", thread, signal);
  const { backend, threadId } = thread;
  const from = feed.cursor();
  const live = await watch("a", "thread", thread, from);
  const emit = (method: string, params: object) => publisher.agent("a", {
    backend,
    notification: { method, params: { threadId, ...params } },
  } as AgentEvent);
  try {
    // Idle metadata / status echoes must not rotate the transcript epoch.
    emit("thread/status/changed", { status: { type: "idle" } });
    emit("thread/name/updated", { threadName: "Renamed" });
    emit("thread/reactions/updated", { reactions: ["👀"] });

    // Normal active turn lifecycle with matching active/idle status echoes.
    emit("turn/started", { turnId: "t-1", turn: { id: "t-1", status: "in_progress" } });
    emit("thread/status/changed", { status: { type: "active" } });
    emit("item/agentMessage/delta", { turnId: "t-1", itemId: "m-1", delta: "Option A" });
    emit("turn/completed", {
      turnId: "t-1",
      turn: { id: "t-1", status: "completed", output: [{ type: "text", text: "Option A" }] },
    });
    emit("thread/status/changed", { status: { type: "idle" } });
    emit("thread/reactions/updated", { reactions: ["🚀"] });

    const { seq } = feed.cursor();
    await vi.waitFor(() => expect((live.batches().at(-1) as { newSeq: bigint } | undefined)?.newSeq).toBe(seq));
    expect(live.reasons()).toEqual([]);
    expect(feed.cursor().epoch).toBe(from.epoch);

    // A mismatched status change (active without turn/started) still rotates to recover.
    emit("thread/status/changed", { status: { type: "active" } });
    await vi.waitFor(() => expect(live.reasons()).toEqual([E.ERR_CURSOR_EXPIRED]));
  } finally {
    publisher.dispose();
  }
});
