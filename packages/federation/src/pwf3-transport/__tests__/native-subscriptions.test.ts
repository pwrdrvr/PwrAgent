import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, reset, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { Pwf3Frame } from "../../pwf3/codec";
import { MobileTranscripts, NativeSubscriptionClient } from "../native-subscriptions-client";
import { NativeSubscriptionServer } from "../native-subscriptions-server";
import { ReplayLog } from "../replay-log";
import { fields, Session } from "../session";
import { eventFields, eventFrame, handleSubscriptionReply, openParams, subscriptionReset } from "../subscriptions";

const { SUB_OPEN, SUB_RESET, SUB_CLOSE, EVENT_BATCH, SUB_ACK } = Pwf3FrameType.EventStream;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const thread = { backend: "codex", threadId: "t" };
const target = { owner: "A", topic: "thread", scope: thread };
const turn = (turnId: string) => ({ turnId, items: [] });
type Turn = ReturnType<typeof turn>;
const log = (limit = 8) => new ReplayLog<Turn, string[]>([], (s, t) => [...s, t.turnId], limit, 7n);
const sessions: Session[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

function link(from: string, to: string, destination: NativeSubscriptionServer, source?: NativeSubscriptionServer, scopes = 8191n) {
  const left = identity(from);
  const right = identity(to);
  const received: Pwf3Frame[] = [];
  const sent: Pwf3Frame[] = [];
  let bytes = 0;
  let blocked = false;
  const completions: (() => void)[] = [];
  const port = (other: () => Session, publisher = false) => ({
    pause() {}, resume() {}, close() {},
    write(data: Buffer, done: () => void) {
      bytes += data.length;
      queueMicrotask(() => {
        other().receive(data);
        if (blocked && publisher) completions.push(done);
        else done();
      });
    },
  });
  const options = {
    now: () => 0, profiles: new Map([[1, 1], [2, 1], [8, 1], [10, 1], [12, 1]]), features: 0x1a8n, scopes,
  };
  const server: Session = new Session(port(() => client, true), {
    ...options, identity: right, pins: () => [left], ready: destination.ready,
    role: to.startsWith("G") ? PeerRole.gateway : PeerRole.owner,
    async handle(frame, signal, session) {
      sent.push(frame);
      await destination.handle(frame, signal, session);
    },
  });
  const client: Session = new Session(port(() => server), {
    ...options, identity: left, pins: () => [right], ready: source?.ready,
    role: source ? PeerRole.gateway : PeerRole.client,
    async handle(frame, signal, session) {
      received.push(frame);
      if (source) await source.handle(frame, signal, session);
      else handleSubscriptionReply(frame, session);
    },
  }, right);
  sessions.push(server, client);
  return {
    client, server, sent, received, bytes: () => bytes,
    block() { blocked = true; },
    release() {
      blocked = false;
      for (const done of completions.splice(0)) done();
    },
    narrow(scopes: bigint) { left.scopes = scopes; server.refresh(); },
  };
}

function router(localId: string, next?: Session, grants = () => 8191n) {
  return new NativeSubscriptionServer({
    localId, routes: () => next ? [next] : [],
    authorize: (session, path) => path[0] === "C" && path.at(-1) === session.peer
      ? { caller: "phone:C", grants: grants() } : undefined,
  });
}

function transcript(source: ReturnType<typeof log>, scope = thread, owner = "A") {
  const read = vi.fn(async () => source.snapshot());
  const failed = vi.fn();
  const view = new NativeSubscriptionClient<string[], Turn>({
    ...target, scope, owner, caller: "C", read, failed,
    apply: (state, batch) => state.concat(batch.events.map(t => t.turnId)),
  });
  return { view, read, failed };
}

it("captures a point-in-time projection and replays strictly after it, even during ACK", () => {
  const source = log(2);
  source.append(turn("one"));
  const snapshot = source.snapshot();
  source.append(turn("two"));
  const delivered: string[] = [];
  const expired = vi.fn();
  source.follow(snapshot.cursor, new AbortController().signal, () => source.append(turn("three")),
    update => { delivered.push(update.event.turnId); }, expired);
  expect(snapshot).toEqual({ state: ["one"], cursor: { epoch: 7n, seq: 1n } });
  expect(delivered).toEqual(["two", "three"]);
  expect(source.replay(snapshot.cursor)).toMatchObject({ ok: true, value: [{ seq: 2n }, { seq: 3n }] });
  for (const cursor of [{ epoch: 7n, seq: 0n }, { epoch: 7n, seq: 4n }, { epoch: 6n, seq: 3n }]) {
    expect(source.replay(cursor)).toMatchObject({ ok: false, error: { code: 0x0401 } });
  }
  source.rotate();
  source.append(turn("four"));
  expect(expired).toHaveBeenCalledWith({ epoch: 8n, seq: 0n });
  expect(delivered).toEqual(["two", "three"]);
  expect(Buffer.from(subscriptionReset(1, E.ERR_CURSOR_EXPIRED, { epoch: 8n, seq: 10n }).payload).toString("hex"))
    .toBe("a3010102a20108020a03190401");
});

it("installs before open, replays snapshot races, resets on rotation and rejects late data", async () => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const { client, sent, received } = link("C", "A", owner);
  const { view, read } = transcript(source);
  await tick();
  const started = view.resume(client);
  source.append(turn("a"));
  expect(sent).toHaveLength(0);
  await started;
  expect(view.cursor?.seq).toBe(0n);
  await tick();
  expect(received.map(f => f.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(view.current).toEqual(source.snapshot());
  const old = received[1];
  source.rotate();
  source.append(turn("b"));
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  expect(view.current).toEqual(source.snapshot());
  expect(handleSubscriptionReply(old, client)).toBe(false);
  expect(sent.filter(f => f.frameType === SUB_OPEN)).toHaveLength(2);
  view.suspend();
  for (let i = 0; i < 9; i++) source.append(turn(String(i)));
  await view.resume(client);
  await tick();
  expect(read).toHaveBeenCalledTimes(3);
  expect(view.current).toEqual(source.snapshot());
});

it("rejects an entire malformed batch and a sequence gap without committing a prefix", async () => {
  const source = log();
  const owner = router("A");
  owner.register("phone:C", target, source);
  const { client, received } = link("C", "A", owner);
  await tick();
  const { view, read } = transcript(source);
  await view.resume(client);
  source.append(turn("one"));
  await tick();
  const good = received[1];
  const fields = eventFields(good);
  const events = fields.get(4);
  if (!Array.isArray(events)) throw new Error("Missing events");
  fields.set(2, 1).set(3, 3).set(4, [...events, new Map()]);
  handleSubscriptionReply(eventFrame(EVENT_BATCH, fields), client);
  expect(view.current).toEqual(source.snapshot());
  await tick();
  const gap = eventFields(good).set(1, eventFields(received.at(-1)!).get(1)!).set(2, 2).set(3, 3);
  handleSubscriptionReply(eventFrame(EVENT_BATCH, gap), client);
  await tick();
  expect(read).toHaveBeenCalledTimes(3);
  expect(view.current).toEqual(source.snapshot());
});

it("routes C → G1 → G2 → A, excludes unrelated producers and tears down every hop", async () => {
  const owner = router("A");
  const source = log();
  const other = log();
  const busy = log();
  const independent = log();
  owner.register("phone:C", target, source);
  owner.register("phone:C", { ...target, scope: { ...thread, backend: "other" } }, other);
  owner.register("another caller", target, independent);
  router("B").register("phone:C", { ...target, owner: "B" }, busy);
  const last = link("G2", "A", owner, router("G2"));
  const g2 = router("G2", last.client);
  const middle = link("G1", "G2", g2, router("G1"));
  const first = link("C", "G1", router("G1", middle.client));
  const hops = [first, middle, last];
  const bytes = () => hops.map(h => h.bytes());
  await tick();
  const { view } = transcript(source);
  await view.resume(first.client);
  await tick();
  expect(hops.map(h => (eventFields(h.sent[0]).get(5) as Map<number, string[]>).get(2)))
    .toEqual([["C"], ["C", "G1"], ["C", "G1", "G2"]]);
  const initial = bytes();
  for (let i = 0; i < 100; i++) {
    for (const unrelated of [other, busy, independent]) unrelated.append(turn(String(i)));
  }
  await tick();
  expect(bytes()).toEqual(initial);
  source.append(turn("live"));
  await tick();
  expect(view.current).toEqual(source.snapshot());
  view.suspend();
  await tick();
  expect(hops.map(h => h.sent.at(-1)?.frameType)).toEqual([SUB_CLOSE, SUB_CLOSE, SUB_CLOSE]);
  const closed = bytes();
  source.append(turn("late"));
  await tick();
  expect(bytes()).toEqual(closed);
});

it.each(["session", "owner"])("stops delivery immediately on %s grant loss", async kind => {
  let grants = 3n;
  const owner = router("A", undefined, () => grants);
  const source = log();
  owner.register("phone:C", target, source);
  const hop = link("C", "A", owner);
  const { view, failed } = transcript(source);
  await tick();
  await view.resume(hop.client);
  await tick();
  if (kind === "session") hop.narrow(1n);
  else {
    grants = 1n;
    owner.refresh();
  }
  source.append(turn("forbidden"));
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
  expect(hop.received.some(f => f.frameType === EVENT_BATCH)).toBe(false);
  expect(hop.received.at(-1)?.frameType).toBe(SUB_RESET);
  expect(view.cursor?.seq).toBe(0n);
});

it("rejects forged paths, caller attestations and masks before selecting a producer", async () => {
  const hop = link("C", "G1", router("G1"));
  await tick();
  for (const [i, route] of [{ path: ["X"] }, { delegatedCaller: "admin" }, { effectiveScopeMask: 1n }].entries()) {
    hop.client.send(eventFrame(SUB_OPEN, openParams({
      subId: i, topic: "thread", scope: thread, resume: { epoch: 1n, seq: 0n },
      route: { destination: "A", path: ["C"], effectiveScopeMask: 3n, ...route },
    })));
  }
  await tick();
  expect(hop.received.map(f => decodeValue(reset, eventFields(f)).reasonCode)).toEqual(Array(3).fill(E.ERR_SCOPE_DENIED));
});

it.each([2, 3, 4] as const)("retains cached cursors across LRU eviction and background at cap %i", async cap => {
  const owner = router("A");
  const logs = new Map<string, ReturnType<typeof log>>();
  const keys: ThreadKey[] = Array.from({ length: cap + 1 }, (_, i) => ({ ...thread, threadId: String(i) }));
  for (const scope of keys) {
    const source = log();
    logs.set(scope.threadId, source);
    owner.register("phone:C", { ...target, scope }, source);
  }
  const hop = link("C", "A", owner);
  const reads = vi.fn();
  const mobile = new MobileTranscripts<string[], Turn>(cap, (id, scope) => {
    const source = logs.get(scope.threadId)!;
    const result = transcript(source, scope, id);
    result.read.mockImplementation(async () => { reads(); return source.snapshot(); });
    return result.view;
  });
  await tick();
  const select = (scope: ThreadKey) => mobile.select(hop.client, "A", scope);
  await select(keys[0]);
  expect(mobile.interest.liveTranscriptsLru).toHaveLength(1);
  for (const key of keys.slice(1, cap)) await select(key);
  await select(keys[0]);
  await select(keys[cap]);
  await tick();
  expect(mobile.interest.liveTranscriptsLru).toHaveLength(cap);
  expect(hop.sent.map(f => f.frameType)).toEqual([...Array(cap).fill(SUB_OPEN), SUB_CLOSE, SUB_OPEN]);
  expect(eventFields(hop.sent[cap]).get(1)).toBe(eventFields(hop.sent[1]).get(1));
  const evicted = logs.get("1")!;
  evicted.append(turn("cold"));
  const view = await select(keys[1]);
  await tick();
  expect(view.current).toEqual(evicted.snapshot());
  mobile.background();
  await tick();
  expect(mobile.interest.liveTranscriptsLru).toHaveLength(0);
  evicted.append(turn("background"));
  await select(keys[1]);
  await tick();
  expect(view.current).toEqual(evicted.snapshot());
  expect(reads).toHaveBeenCalledTimes(cap + 1);
});

it("filters events.subscribe by topic and refuses a different lifecycle owner", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const lifecycle = { owner: "A", topic: "update", scope: { owner: "A" } };
  type Progress = { state: "running"; progress: number };
  const make = () => new ReplayLog<Progress, number>(0, (_, event) => event.progress);
  const updates = make();
  const shutdown = make();
  owner.register("phone:C", lifecycle, updates);
  owner.register("phone:C", { ...lifecycle, topic: "shutdown" }, shutdown);
  const view = new NativeSubscriptionClient<number, Progress>({
    ...lifecycle, caller: "C", read: async () => updates.snapshot(), failed: vi.fn(),
    apply: (_, batch) => batch.events[0].progress,
  });
  await tick();
  await view.resume(hop.client);
  await tick();
  const before = hop.bytes();
  shutdown.append({ state: "running", progress: 70 });
  await tick();
  expect(hop.bytes()).toBe(before);
  updates.append({ state: "running", progress: 50 });
  await tick();
  expect(view.current).toEqual(updates.snapshot());
  hop.client.send(eventFrame(SUB_OPEN, openParams({
    subId: 1, topic: "update", scope: { owner: "B" }, resume: updates.current,
  })));
  await tick();
  expect(decodeValue(reset, eventFields(hop.received.at(-1)!)).reasonCode).toBe(E.ERR_SCOPE_DENIED);
});

it("moves a warm transcript to a replacement session using its applied cursor", async () => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const old = link("C", "A", owner);
  const replacement = link("C", "A", owner);
  const { view, read } = transcript(source);
  const mobile = new MobileTranscripts(2, () => view);
  await tick();
  await mobile.select(old.client, "A", thread);
  source.append(turn("first"));
  await tick();
  old.client.close();
  old.server.close();
  source.append(turn("missed"));
  await mobile.select(replacement.client, "A", thread);
  await tick();
  expect(view.current).toEqual(source.snapshot());
  expect(read).toHaveBeenCalledTimes(1);
});

it("tears down the surviving legs when an intermediate grant narrows", async () => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const last = link("G2", "A", owner, router("G2"));
  const middle = link("G1", "G2", router("G2", last.client), router("G1"));
  const first = link("C", "G1", router("G1", middle.client));
  const { view, failed } = transcript(source);
  await tick();
  await view.resume(first.client);
  await tick();
  middle.narrow(1n);
  await tick();
  expect(last.sent.at(-1)?.frameType).toBe(SUB_CLOSE);
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
  const before = last.bytes();
  source.append(turn("after loss"));
  await tick();
  expect(last.bytes()).toBe(before);
});

it("ignores a superseded snapshot and never commits a failed reducer's partial state", async () => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const hop = link("C", "A", owner);
  const stale = source.snapshot();
  function pendingRead() {
    let resolve!: (snapshot: typeof stale) => void;
    const promise = new Promise<typeof stale>(done => { resolve = done; });
    return { promise, resolve };
  }
  const first = pendingRead();
  const recovery = pendingRead();
  const read = vi.fn(() => recovery.promise)
    .mockReturnValueOnce(first.promise)
    .mockImplementationOnce(async () => source.snapshot());
  const view = new NativeSubscriptionClient<string[], Turn>({
    ...target, caller: "C", read, failed: vi.fn(),
    apply(state) {
      state.push("partial");
      throw new Error("failed apply");
    },
  });
  await tick();
  const obsolete = view.resume(hop.client);
  source.append(turn("one"));
  await view.resume(hop.client);
  first.resolve(stale);
  await obsolete;
  await tick();
  expect(hop.sent).toHaveLength(1);
  const committed = view.current;
  source.append(turn("two"));
  await tick();
  expect(view.current).toEqual(committed);
  expect(read).toHaveBeenCalledTimes(3);
  recovery.resolve(source.snapshot());
  await tick();
  expect(view.current).toEqual(source.snapshot());
});

it("leaves inventory closes with the existing numeric EventStream handler", async () => {
  const owner = router("A");
  const { server } = link("C", "A", owner);
  await tick();
  const close = eventFrame(SUB_CLOSE, new Map([[1, 123]]));
  expect(await owner.handle(close, server.streamSignal(1n), server)).toBe(false);
});

function largeTurn(items = 1) {
  return {
    turnId: "t",
    items: Array.from({ length: items }, (_, i) => ({
      itemId: String(i), role: "assistant", content: "x".repeat(20480), origin: "owner", offset: 0,
    })),
  };
}

it.each([20, 256])("bounds replay of %i large events without disconnecting", async count => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const source = new ReplayLog<ReturnType<typeof largeTurn>, number>(0, n => n + 1);
  owner.register("phone:C", target, source);
  const view = new NativeSubscriptionClient<number, unknown>({
    ...target, caller: "C", read: async () => source.snapshot(),
    apply: (n, batch) => n + batch.events.length, failed: vi.fn(),
  });
  await tick();
  const opening = view.resume(hop.client);
  for (let i = 0; i < count; i++) source.append(largeTurn());
  await opening;
  await tick();
  expect(hop.server.closeCode).toBeUndefined();
  expect(hop.received.filter(f => f.frameType === EVENT_BATCH)).toHaveLength(count);
  expect(hop.received.some(f => f.frameType === SUB_RESET)).toBe(false);
  expect(view.current).toEqual(source.snapshot());
});

it("accepts a crossed close after reset on a terminal-only session", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner, undefined, 64n);
  const terminal = { owner: "A", topic: "terminal", scope: { sessionId: "s", lease: "lease" } };
  const source = log();
  const unregister = owner.register("phone:C", terminal, source);
  const view = new NativeSubscriptionClient<string[], unknown>({
    ...terminal, caller: "C", read: async () => source.snapshot(), apply: s => s, failed: vi.fn(),
  });
  await tick();
  await view.resume(hop.client);
  await tick();
  expect(hop.received[0].frameType).toBe(SUB_ACK);
  unregister();
  view.suspend();
  await tick();
  expect(hop.server.closeCode).toBeUndefined();
});

it.each([E.ERR_RESOURCE_NOT_FOUND, E.ERR_CURSOR_EXPIRED])("reinstalls a missing command feed only once before progress (%s)", async reason => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const read = vi.fn(async () => ({ cursor: { epoch: 7n, seq: 1n }, state: null }));
  const failed = vi.fn();
  const view = new NativeSubscriptionClient({
    caller: "C", owner: "A", topic: "command",
    scope: { owner: "A", tag: "thread.rename", target: thread, requestId: "edit" },
    read, failed, apply: () => null,
  });
  let attempts = 0;
  vi.spyOn(owner, "handle").mockImplementation(async (frame, _, session) => {
    // Bound the fault itself so a broken retry guard cannot hang the test.
    if (frame.frameType === SUB_OPEN && ++attempts <= 3) {
      session.send(subscriptionReset(eventFields(frame).get(1) as number, reason));
    }
    return true;
  });
  await tick();
  await view.resume(hop.client);
  await tick();
  expect(attempts).toBe(2);
  expect(read).toHaveBeenCalledTimes(2);
  expect(failed).toHaveBeenCalledExactlyOnceWith(reason);
});

it("stops a rejected open instead of retrying a permanently invalid request", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const { view, read, failed } = transcript(log());
  let attempts = 0;
  vi.spyOn(owner, "handle").mockImplementation(async (frame, _, session) => {
    if (frame.frameType === SUB_OPEN && ++attempts <= 3) {
      session.send(subscriptionReset(eventFields(frame).get(1) as number, E.ERR_INVALID_REQUEST));
    }
    return true;
  });
  await tick();
  await view.resume(hop.client);
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_INVALID_REQUEST);
  expect(read).toHaveBeenCalledTimes(2);
  expect(attempts).toBe(2);
});

it("reads past an oversized replay event on the next explicit selection", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const source = new ReplayLog<ReturnType<typeof largeTurn>, number>(0, n => n + 1);
  owner.register("phone:C", target, source);
  const failed = vi.fn();
  const view = new NativeSubscriptionClient<number, unknown>({
    ...target, caller: "C", read: async () => source.snapshot(), apply: n => n + 1, failed,
  });
  await tick();
  await view.resume(hop.client);
  await tick();
  source.append(largeTurn(4));
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_ITEM_TOO_LARGE);
  await view.resume(hop.client);
  await tick();
  expect(view.current).toEqual(source.snapshot());
  expect(failed).toHaveBeenCalledTimes(1);
});

it("preserves denial when a gateway receives grant renewal before the queued reset", async () => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const last = link("G", "A", owner, router("G"));
  const first = link("C", "G", router("G", last.client));
  const { view, failed } = transcript(source);
  await tick();
  last.block();
  await view.resume(first.client);
  await tick();
  last.narrow(1n);
  last.release();
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
});

it("discards the oldest cold projection and keeps recently evicted cursors", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const sources = new Map<string, ReturnType<typeof log>>();
  const create = vi.fn((id: string, scope: ThreadKey) => transcript(sources.get(scope.threadId)!, scope, id).view);
  const mobile = new MobileTranscripts(2, create);
  const keys = Array.from({ length: 5 }, (_, i) => ({ ...thread, threadId: String(i) }));
  for (const scope of keys) {
    const source = log();
    sources.set(scope.threadId, source);
    owner.register("phone:C", { ...target, scope }, source);
  }
  const select = (i: number) => mobile.select(hop.client, "A", keys[i]);
  await tick();
  const oldest = await select(0);
  await select(1);
  const recent = await select(2);
  await select(3);
  await select(4);
  expect(await select(2)).toBe(recent);
  sources.get("0")!.append(turn("new"));
  const restored = await select(0);
  expect(restored).not.toBe(oldest);
  expect(restored.current?.state).toEqual(["new"]);
  mobile.background();
  await tick();
  expect(create).toHaveBeenCalledTimes(6);
});

it("drops queued publications when policy removes interest behind a blocked ACK", async () => {
  let grants = 3n;
  const owner = router("A", undefined, () => grants);
  const source = log();
  owner.register("phone:C", target, source);
  const hop = link("C", "A", owner);
  const { view, failed } = transcript(source);
  await tick();
  hop.block();
  await view.resume(hop.client);
  await tick();
  source.append(turn("queued"));
  grants = 0n;
  owner.refresh();
  hop.release();
  await tick();
  expect(hop.received.map(f => f.frameType)).toEqual([SUB_ACK, SUB_RESET]);
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
});

it.each(["policy", "detach", "rotate"])("removes only the queued publication invalidated by %s", async cause => {
  let grants = 3n;
  const other = { ...thread, threadId: "other" };
  const owner = new NativeSubscriptionServer({
    localId: "A",
    authorize: (_, __, request) => ({
      caller: "C", grants: (request.scope as ThreadKey).threadId === other.threadId ? 3n : grants,
    }),
  });
  const source = log();
  const independent = log();
  owner.register("C", target, source);
  owner.register("C", { ...target, scope: other }, independent);
  const hop = link("C", "A", owner);
  const { view } = transcript(source);
  const keep = transcript(independent, other).view;
  await tick();
  await view.resume(hop.client);
  await keep.resume(hop.client);
  await tick();
  hop.block();
  independent.append(turn("holds writer"));
  await tick();
  source.append(turn("withdrawn"));
  await tick();
  if (cause === "policy") {
    grants = 0n;
    owner.refresh();
  } else if (cause === "detach") view.suspend();
  else source.rotate([]);
  await tick();
  independent.append(turn("survives"));
  hop.release();
  await tick();
  expect(view.current?.state).toEqual([]);
  expect(keep.current).toEqual(independent.snapshot());
  expect(hop.received.filter(f => f.frameType === EVENT_BATCH)).toHaveLength(2);
  expect(hop.server.closeCode).toBeUndefined();
});

it("paces gateway replay against the blocked downstream writer and returns credit on drain", async () => {
  const owner = router("A");
  const last = link("G", "A", owner, router("G"));
  const first = link("C", "G", router("G", last.client));
  const source = new ReplayLog<ReturnType<typeof largeTurn>, number>(0, n => n + 1);
  owner.register("phone:C", target, source);
  const read = vi.fn(async () => source.snapshot());
  const view = new NativeSubscriptionClient<number, unknown>({
    ...target, caller: "C", read, apply: (n, batch) => n + batch.events.length, failed: vi.fn(),
  });
  await tick();
  first.block();
  const opening = view.resume(first.client);
  for (let i = 0; i < 256; i++) source.append(largeTurn());
  await opening;
  await tick();
  expect(first.received.map(f => f.frameType)).toEqual([SUB_ACK]);
  expect(last.received.map(f => f.frameType)).toEqual([SUB_ACK]);
  first.release();
  await tick();
  expect(view.current).toEqual(source.snapshot());
  expect(read).toHaveBeenCalledTimes(1);
  expect(last.received.filter(f => f.frameType === EVENT_BATCH)).toHaveLength(256);
});

it.each(["queued ACK", "queued batch"])("purges a %s when a gateway route is replaced", async stage => {
  const owner = router("A");
  const source = log();
  owner.register("phone:C", target, source);
  const original = link("G", "A", owner, router("G"));
  const alternative = link("G", "A", owner, router("G"));
  let selected = original.client;
  const gateway = new NativeSubscriptionServer({
    localId: "G", routes: () => [selected],
    authorize: () => ({ caller: "phone:C", grants: 3n }),
  });
  const first = link("C", "G", gateway);
  const { view, failed } = transcript(source);
  await tick();
  if (stage === "queued batch") {
    await view.resume(first.client);
    await tick();
  }
  // Hold an unrelated control write so the next publication sits in the
  // downstream mux. The old owner must be released before the writer drains.
  first.block();
  first.server.send({ lane: 1, frameType: Pwf3FrameType.Control.GRANT_RENEW,
    streamId: 0, flags: 0, payload: fields(8191n) });
  await tick();
  if (stage === "queued ACK") await view.resume(first.client);
  else source.append(turn("old route"));
  await tick();
  expect(original.received.at(-1)?.frameType).toBe(stage === "queued ACK" ? SUB_ACK : EVENT_BATCH);
  selected = alternative.client;
  gateway.refresh();
  await tick();
  expect(original.sent.at(-1)?.frameType).toBe(SUB_CLOSE);
  first.release();
  await tick();
  expect(first.received.map(f => f.frameType)).toEqual(stage === "queued ACK" ? [SUB_RESET] : [SUB_ACK, SUB_RESET]);
  expect(failed).toHaveBeenCalledWith(E.ERR_PEER_DISCONNECTED);
  expect(view.current?.state).toEqual([]);
  expect(first.server.closeCode).toBeUndefined();
});

it("expires a paused replay as soon as the next undispatched event is evicted", async () => {
  const source = log(1);
  let release!: () => void;
  const blocked = new Promise<void>(done => { release = done; });
  const expired = vi.fn();
  const deliver = vi.fn();
  source.follow(source.current, new AbortController().signal, () => blocked, deliver, expired);
  source.append(turn("one"));
  expect(expired).not.toHaveBeenCalled();
  source.append(turn("two"));
  expect(expired).toHaveBeenCalledWith(source.current);
  release();
  await blocked;
  expect(deliver).not.toHaveBeenCalled();
  expect(expired).toHaveBeenCalledTimes(1);
});

it("keeps the link alive when simultaneous feeds fill the outbound lane", async () => {
  const owner = router("A");
  const hop = link("C", "A", owner);
  const source = new ReplayLog<ReturnType<typeof largeTurn>, number>(0, n => n + 1);
  owner.register("phone:C", target, source);
  const failed = vi.fn();
  const viewers = Array.from({ length: 70 }, () => new NativeSubscriptionClient<number, unknown>({
    ...target, caller: "C", read: async () => source.snapshot(), apply: n => n + 1, failed,
  }));
  await tick();
  await Promise.all(viewers.map(view => view.resume(hop.client)));
  await tick();
  hop.block();
  source.append(largeTurn(3));
  await tick();
  hop.release();
  await tick();
  expect(hop.server.closeCode).toBeUndefined();
  const applied = viewers.filter(view => view.current?.state === 1).length;
  expect(applied).toBeGreaterThan(0);
  expect(applied + failed.mock.calls.length).toBe(viewers.length);
  for (const [code] of failed.mock.calls) expect(code).toBe(E.ERR_OVERLOADED_BUSY);
});

it("unregisters only followers of that registration and keeps global policy refresh", async () => {
  const authorize = vi.fn(() => ({ caller: "C", grants: 8191n }));
  const owner = new NativeSubscriptionServer({ localId: "A", authorize });
  const source = log();
  const removals = [];
  const resets: number[] = [];
  const session = {
    peer: "C", role: PeerRole.owner, peerRole: PeerRole.client, receiveScopes: 8191n, features: 0x1a8n,
    async sendStream() {},
    send(frame: Pwf3Frame) {
      if (frame.frameType === SUB_RESET) resets.push(Number(eventFields(frame).get(1)));
    },
  } as unknown as Session;
  async function open(subId: number, scope: ThreadKey) {
    const abort = new AbortController();
    const params = openParams({ subId, topic: "thread", scope, resume: source.current });
    await owner.handle(eventFrame(SUB_OPEN, params), abort.signal, session);
    return abort;
  }
  // Sharing a replay log must not conflate separately registered projections.
  const count = 8;
  for (let i = 1; i <= count; i++) {
    const scope = { ...thread, threadId: String(i) };
    removals.push(owner.register("C", { ...target, scope }, source));
    await open(i, scope);
  }
  const first = { ...thread, threadId: "1" };
  await open(count + 1, first);
  (await open(count + 2, first)).abort();
  authorize.mockClear();
  for (const remove of removals) remove();
  expect(resets).toEqual([1, count + 1, ...Array.from({ length: count - 1 }, (_, i) => i + 2)]);
  expect(authorize.mock.calls.length).toBeLessThanOrEqual(count + 1);
  authorize.mockClear();
  owner.refresh();
  expect(authorize).not.toHaveBeenCalled();
});

it("ignores stale unregister handles when reusing the same replay log", async () => {
  const owner = router("A");
  const source = log();
  const stale = owner.register("phone:C", target, source);
  stale();
  const remove = owner.register("phone:C", target, source);
  const hop = link("C", "A", owner);
  const { view } = transcript(source);
  await tick();
  await view.resume(hop.client);
  await tick();
  stale();
  source.append(turn("new"));
  await tick();
  expect(hop.received.map(frame => frame.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(view.current).toEqual(source.snapshot());
  view.suspend();
  remove();
});

const changes = [
  { topic: "operator", scope: { owner: "A" }, kind: "questions", grant: 3n },
  { topic: "notifications", scope: { owner: "A" }, kind: "updated", grant: 3n },
  { topic: "factory", scope: { owner: "A", projectKey: "p" }, kind: "prStates", grant: 1024n },
  { topic: "checkout", scope: { owner: "A", resourceId: "r" }, kind: "status", grant: 1024n },
] as const;

it.each(changes.flatMap(change => [false, true].map(relay => ({ ...change, relay }))))(
  "replays and revokes independent $topic changes (relay=$relay)", async ({ topic, scope, kind, grant, relay }) => {
    let grants: bigint = grant;
    const owner = router("A", undefined, () => grants);
    const event = { ...scope, kind };
    const source = new ReplayLog<typeof event, (typeof event)[]>([], (state, item) => [...state, item]);
    const target = { owner: "A", topic, scope };
    owner.register("phone:C", target, source);
    const foreign = { ...scope, owner: "B" };
    expect(() => owner.register("phone:C", { ...target, scope: foreign }, source)).toThrow(RangeError);
    const last = relay ? link("G", "A", owner, router("G"), grant) : undefined;
    const first = link("C", relay ? "G" : "A", last ? router("G", last.client) : owner, undefined, grant);
    await tick();
    first.client.send(eventFrame(SUB_OPEN, openParams({
      subId: 1, topic, scope: foreign, resume: source.current,
      ...(relay && { route: { destination: "A", path: ["C"], effectiveScopeMask: grant } }),
    })));
    await tick();
    expect(decodeValue(reset, eventFields(first.received.at(-1)!)).reasonCode).toBe(E.ERR_SCOPE_DENIED);
    expect(last?.sent.length ?? 0).toBe(0);

    const failed = vi.fn();
    const view = new NativeSubscriptionClient<(typeof event)[], typeof event>({
      ...target, caller: "C", failed, read: async () => source.snapshot(),
      apply: (state, batch) => state.concat(batch.events),
    });
    const opening = view.resume(first.client);
    source.append(event);
    await opening;
    await tick();
    expect(view.current).toEqual(source.snapshot());
    source.append(event);
    await tick();
    expect(view.current).toEqual(source.snapshot());
    const before = view.current;
    grants = grant === 3n ? 1n : 0n;
    owner.refresh();
    source.append(event);
    await tick();
    expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
    expect(first.received.filter(f => f.frameType === EVENT_BATCH)).toHaveLength(2);
    expect(view.current).toEqual(before);
    await view.resume(first.client);
    await tick();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(first.received.at(-1)?.frameType).toBe(SUB_RESET);
    expect(first.received.filter(f => f.frameType === EVENT_BATCH)).toHaveLength(2);
  },
);

it("drops an in-flight inbox marker when thread visibility is revoked behind another writer", async () => {
  const owner = router("A");
  const independent = log();
  owner.register("phone:C", target, independent);
  const inbox = { owner: "A", topic: "operator", scope: { owner: "A" } };
  const marker = { owner: "A", kind: "questions", thread };
  type Marker = typeof marker;
  const changes = new ReplayLog<Marker, number>(0, count => count + 1);
  let visible = true;
  owner.register("phone:C", inbox, {
    authorized: (event?: Marker) => !event || visible,
    get current() { return changes.current; },
    follow: changes.follow.bind(changes),
  });
  const hop = link("C", "A", owner);
  const keep = transcript(independent).view;
  const failed = vi.fn();
  const view = new NativeSubscriptionClient<number, Marker>({
    ...inbox, caller: "C", read: async () => changes.snapshot(), failed,
    apply: (state, batch) => state + batch.events.length,
  });
  await tick();
  await keep.resume(hop.client);
  await view.resume(hop.client);
  await tick();
  hop.block();
  independent.append(turn("hold"));
  await tick();
  changes.append(marker);
  await tick();
  visible = false;
  owner.refresh();
  hop.release();
  await tick();
  expect(view.current?.state).toBe(0);
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
  expect(keep.current).toEqual(independent.snapshot());
  expect(hop.received.filter(frame => frame.frameType === EVENT_BATCH)).toHaveLength(1);
});
