import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Session, type Port } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { HistoryProjection, historySegments, type HistorySegment } from "../app-server/pwf3-history-projection";
import { searchProjection, type SearchIndex, type SearchRequest } from "../app-server/pwf3-search-projection";
import {
  HistorySearchRpc, supportsHistorySearch, type HistorySearchOwner, type HistorySearchRelay,
} from "../federation/pwf3-history-search-rpc";

const thread = { backend: "codex", threadId: "thread" };
const snapshot = { epoch: 7n, seq: 9n };
const signal = new AbortController().signal;
const query: SearchRequest = { scope: { kind: "thread", thread }, query: "abc", limit: 200 };
const hit = (i: number) => ({ thread, turnId: "t", itemId: String(i), excerpt: "abc".repeat(1024) });
const item = (itemId: string, content = itemId): HistorySegment => ({
  itemId, content, role: "assistant", origin: "owner", offset: 0,
});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const denied = (code: E) => ({ ok: false, error: { code } });

function value<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw new Error(String(result.error.code));
  return result.value;
}

function fixture(items = [item("a"), item("b"), item("c")], cap = 512) {
  const turns = [{ turnId: "old", items: historySegments([item("a")]) }, { turnId: "new", items: historySegments(items) }];
  const at = vi.fn((i: number) => turns[i]!);
  const view = {
    snapshotId: "v1", snapshot: { ...snapshot }, length: turns.length,
    at, indexOf: (id: string) => turns.findIndex(t => t.turnId === id),
  };
  let now = 0;
  const capture = vi.fn(async () => view);
  const history = new HistoryProjection(capture, () => now, cap);
  return { history, view, turns, capture, expire: () => { now += 300001; } };
}

it("fills exactly the middle item of three and rejects stale, expired or foreign gaps", async () => {
  const { history, view, expire, turns } = fixture(undefined, 2);
  const page = value(await history.read({ thread, limit: 2 }, signal));
  expect(page.turns).toEqual([{ turnId: "new", items: [item("a"), item("c")], gapAfterOffset: 0 }]);
  expect(page.earlierTurnId).toBe("new");
  const fill = { thread, limit: 1, gapCursor: page.gapCursor! };
  const expected = { turns: [{ turnId: "new", items: [item("b")] }], snapshot };
  expect(value(await history.read(fill, signal))).toEqual(expected);
  expect(value(await history.read(fill, signal))).toEqual(expected);
  expect(value(await history.read({ thread, limit: 2, beforeTurnId: "new" }, signal)).turns).toEqual([turns[0]]);
  const expired = denied(E.ERR_CURSOR_EXPIRED);
  expect(await history.read({ ...fill, thread: { ...thread, backend: "claude" } }, signal)).toMatchObject(expired);
  expect(await fixture().history.read(fill, signal)).toMatchObject(expired);
  view.snapshotId = "v2";
  expect(await history.read(fill, signal)).toMatchObject(expired);
  view.snapshotId = "v1";
  view.snapshot.epoch++;
  expect(await history.read(fill, signal)).toMatchObject(expired);
  view.snapshot = { ...snapshot, seq: 10n };
  expect(await history.read(fill, signal)).toMatchObject(expired);
  view.snapshot = { ...snapshot };
  expire();
  expect(await history.read(fill, signal)).toMatchObject(expired);
});

it("captures one immutable read and targets only the named turn without side effects", async () => {
  const { history, view, turns, capture } = fixture([
    { ...item("u", "reply"), role: "user" }, item("x", "reply"), item("a", "other"),
  ]);
  const state = Object.freeze({ unread: true, seen: 0, archived: true, provider: "stopped", turns });
  const before = structuredClone(state);
  Object.assign(view, state);
  const page = value(await history.read({ thread, limit: 1 }, signal));
  expect(capture).toHaveBeenCalledOnce();
  view.snapshot.seq++;
  expect(page.snapshot).toEqual(snapshot);
  view.at.mockClear();
  const request = { thread, turnId: "new", text: " reply " };
  expect(value(await history.readTurnAssistantReply(request, signal))).toEqual([item("x", "reply")]);
  expect(value(await history.readTurnAssistantReply({ ...request, itemId: "a" }, signal))).toEqual([item("a", "other")]);
  expect(value(await history.readTurnAssistantReply({ ...request, text: "a" }, signal))).toBeNull();
  expect(view.at.mock.calls).toEqual([[1], [1], [1]]);
  expect(state).toEqual(before);
});

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const sessions: Session[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function link(from: string, to: string, owner?: HistorySearchOwner, relay?: HistorySearchRelay, scopes = 3n) {
  const viewer = identity(from);
  const host = identity(to);
  const options = {
    features: 0x1a8n, profiles: new Map([[1, 1], [2, 2]]), scopes, now: () => 0,
    supportsNative: supportsHistorySearch,
  };
  const port = (target: () => Session): Port => ({
    pause() {}, resume() {}, close() {},
    write(bytes, done) { queueMicrotask(() => { target().receive(bytes); done(); }); },
  });
  const server: Session = new Session(port(() => client), {
    ...options, identity: host, pins: () => [viewer],
    async handle(frame, abort) { await incoming.handle(frame, abort, owner, relay); },
  });
  const incoming = new HistorySearchRpc(server);
  const client: Session = new Session(port(() => server), {
    ...options, identity: viewer, pins: () => [host],
    async handle(frame, abort) { await outgoing.handle(frame, abort); },
  }, host);
  const outgoing = new HistorySearchRpc(client);
  sessions.push(client, server);
  return {
    outgoing, requests: vi.spyOn(client, "request"), sends: vi.spyOn(client, "send"),
    narrow() { viewer.scopes = 1n; server.refresh(); },
  };
}

async function network(routed: boolean, index: SearchIndex, scopes = 3n, history = fixture().history) {
  const owner = { history, search: searchProjection(index) };
  let authorized = true;
  const destination = { owner, authorized: () => authorized };
  const paths: string[][] = [];
  const last = routed ? link("gateway", "owner", undefined, {
    local: "owner",
    resolve(route) {
      paths.push(route.path);
      return { ok: true, value: destination };
    },
  }, scopes) : undefined;
  const first = last ? link("viewer", "gateway", undefined, {
    local: "gateway",
    resolve(route) {
      paths.push(route.path);
      return { ok: true, value: { next: last.outgoing, authorized: () => authorized } };
    },
  }) : link("viewer", "owner", owner, undefined, scopes);
  await tick();
  return {
    rpc: first.outgoing, paths, links: last ? [first, last] : [first],
    route: routed ? { target: "owner", path: ["viewer"] } : undefined,
    revoke: () => { authorized = false; },
  };
}

async function* matches() {
  for (let i = 0; i < 201; i++) yield hit(i);
}

it.each([false, true])("pages a byte-limited Unicode turn across native sessions (routed=%s)", async routed => {
  const content = "a".repeat(32767) + "😀".repeat(150000);
  const { history } = fixture([item("big", content)]);
  const { rpc, route, links, paths } = await network(routed, matches, 3n, history);
  const page = value(await rpc.read({ thread, limit: 200 }, 5000, signal, route));
  expect(page.snapshot).toEqual(snapshot);
  expect(page.earlierTurnId).toBe("new");
  const turn = page.turns[0]!;
  const parts = [...turn.items];
  expect(parts[0]!.offset).toBe(0);
  expect(parts.at(-1)!.offset).toBeGreaterThan(500000);
  let at = turn.gapAfterOffset! + 1;
  let cursor = page.gapCursor;
  expect(cursor).toBeDefined();
  while (cursor) {
    const fill = value(await rpc.read({ thread, limit: 1, gapCursor: cursor }, 5000, signal, route));
    const items = fill.turns[0]!.items;
    parts.splice(at, 0, ...items);
    at += items.length;
    cursor = fill.gapCursor;
  }
  let offset = 0;
  for (const part of parts) {
    expect(part.offset).toBe(offset);
    offset += Buffer.byteLength(part.content as string);
  }
  expect(parts.map(p => p.content).join("")).toBe(content);
  if (routed) expect(paths.slice(0, 2)).toEqual([["viewer"], ["viewer", "gateway"]]);
  for (const link of links) {
    expect(link.requests.mock.calls.every(args => args[1] === "thread.history")).toBe(true);
    expect(link.requests.mock.calls[0]![5]?.effectiveScopeMask).toBe(routed ? 3n : undefined);
  }
});

it("reads a relayed assistant reply inside a gap without walking earlier pages", async () => {
  const { history, view } = fixture(undefined, 2);
  const { rpc, route } = await network(true, matches, 3n, history);
  const request = { thread, turnId: "new", itemId: "b", text: "" };
  expect(value(await rpc.readTurnAssistantReply(request, 5000, signal, route))).toEqual([item("b")]);
  expect(view.at.mock.calls).toEqual([[1], [1]]);
  const older = { ...request, beforeTurnId: "new", turnId: "old", itemId: "a" };
  expect(value(await rpc.readTurnAssistantReply(older, 5000, signal, route))).toEqual([item("a")]);
});

it.each([false, true])("streams 200 ordered hits past initial credit on each link (routed=%s)", async routed => {
  const { rpc, route, links } = await network(routed, matches);
  const ids: string[] = [];
  const result = await rpc.callStream(query, 5000, signal, h => { ids.push(h.itemId); }, route);
  expect(value(result)).toEqual({ count: 200 });
  expect(ids).toEqual(Array.from({ length: 200 }, (_, i) => String(i)));
  await tick();
  for (const link of links) {
    expect(link.requests.mock.calls.map(args => args[1])).toEqual(["search.content"]);
    expect(link.sends.mock.calls.filter(([frame]) => frame.lane === 1 && frame.frameType === 6)
      .reduce((sum, [frame]) => sum + Number(body(frame.payload).get(3)), 0)).toBeGreaterThan(524288);
  }
});

it.each([false, true])("propagates RPC_CANCEL to a suspended iterator and closes it once (routed=%s)", async routed => {
  const closed = vi.fn();
  const { rpc, route, links } = await network(routed, async function* (_request, abort) {
    try {
      yield hit(0);
      if (!abort.aborted) await new Promise(resolve => abort.addEventListener("abort", resolve, { once: true }));
      abort.throwIfAborted();
      yield hit(1);
    } finally {
      closed();
    }
  });
  const controller = new AbortController();
  const consume = vi.fn(() => controller.abort());
  const result = await rpc.callStream(query, 5000, controller.signal, consume, route);
  expect(result).toMatchObject(denied(E.ERR_CANCELLED));
  await tick();
  expect(closed).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
  for (const link of links) {
    const cancels = link.sends.mock.calls.filter(([frame]) => frame.lane === 2 && frame.frameType === 4);
    expect(cancels).toHaveLength(1);
    expect(body(cancels[0]![0].payload).get(1)).toBe(E.ERR_CANCELLED);
  }
  expect(value(await rpc.read({ thread, limit: 1 }, 5000, signal, route)).turns).toHaveLength(1);
});

it("rejects bad anchors, missing gaps, conflicting cursors and invalid limits", async () => {
  const { rpc } = await network(false, matches);
  const request = { thread, limit: 1 };
  const gapCursor = new Uint8Array([1]);
  expect(await rpc.read({ ...request, gapCursor }, 5000, signal)).toMatchObject(denied(E.ERR_CURSOR_EXPIRED));
  expect(await rpc.read({ ...request, beforeTurnId: "gone" }, 5000, signal)).toMatchObject(denied(E.ERR_ANCHOR_NOT_FOUND));
  for (const invalid of [{ limit: 0 }, { limit: 201 }, { gapCursor, beforeTurnId: "new" }]) {
    expect(await rpc.read({ ...request, ...invalid }, 5000, signal)).toMatchObject(denied(E.ERR_INVALID_REQUEST));
  }
});

it.each([false, true])("requires both grant bits on every link (routed=%s)", async routed => {
  const { rpc, route } = await network(routed, matches, 1n);
  const error = denied(E.ERR_SCOPE_DENIED);
  expect(await rpc.read({ thread, limit: 1 }, 5000, signal, route)).toMatchObject(error);
  expect(await rpc.callStream(query, 5000, signal, vi.fn(), route)).toMatchObject(error);
});

it("refuses a late hit after the reverse route loses authorization", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { rpc, route, revoke } = await network(true, async function* () {
    yield hit(0);
    await gate;
    yield hit(1);
  });
  const consume = vi.fn(() => { revoke(); release(); });
  expect(await rpc.callStream(query, 5000, signal, consume, route)).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(consume).toHaveBeenCalledOnce();
});

it("stops owner work when the final link loses its transcript grant", async () => {
  const closed = vi.fn();
  const { rpc, route, links } = await network(true, async function* (_request, abort) {
    try {
      yield hit(0);
      if (!abort.aborted) await new Promise(resolve => abort.addEventListener("abort", resolve, { once: true }));
    } finally {
      closed();
    }
  });
  const result = await rpc.callStream(query, 5000, signal, () => links.at(-1)!.narrow(), route);
  expect(result).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(closed).toHaveBeenCalledOnce();
});

it("closes a project iterator at the requested limit and rejects cross-thread hits", async () => {
  const closed = vi.fn();
  const search = searchProjection(async function* () {
    try {
      yield hit(0);
      throw new Error("unexpected extra pull");
    } finally {
      closed();
    }
  });
  const consume = vi.fn();
  const project = { kind: "project" as const, projectKey: "work" };
  expect(value(await search({ ...query, scope: project, limit: 1 }, signal, consume))).toEqual({ count: 1 });
  const other = { kind: "thread" as const, thread: { ...thread, backend: "claude" } };
  expect(await search({ ...query, scope: other }, signal, consume)).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(closed).toHaveBeenCalledTimes(2);
  expect(consume).toHaveBeenCalledOnce();
});
