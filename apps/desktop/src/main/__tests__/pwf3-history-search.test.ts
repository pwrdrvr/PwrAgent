import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { vectors } from "@pwragent/shared/contracts/pwf3-vectors";
import { findAssistantMessageForText } from "../messaging/find-assistant-reply-message";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Session, type Port } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { HistoryProjection, historySegments, type HistorySegment, type HistoryWindow } from "../app-server/pwf3-history-projection";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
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
  expect(page.turns).toEqual([{ turnId: "new", items: [item("a"), item("c")], gapAfterOffset: 1 }]);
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
    pause() {}, resume() {}, close() { queueMicrotask(() => target().close()); },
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
  const bytes: number[] = [];
  server.observeFrames({
    selected() {}, received() {},
    sent(lane, type, size) { if (lane === 2 && type === 5) bytes.push(size); },
  });
  sessions.push(client, server);
  return {
    bytes, queued: vi.spyOn(server, "sendStream"), outgoing, requests: vi.spyOn(client, "request"), sends: vi.spyOn(client, "send"),
    narrow() { viewer.scopes = 1n; server.refresh(); },
  };
}

async function network(routed: boolean, index: SearchIndex, scopes = 3n, history = fixture().history) {
  const owner = { history, search: searchProjection(index) };
  let permitted = true;
  const gateway = new AbortController();
  const destination = new AbortController();
  const paths: string[][] = [];
  const last = routed ? link("gateway", "owner", undefined, {
    local: "owner",
    resolve(route) {
      paths.push(route.path);
      return { ok: true, value: { owner, invalidated: destination.signal, authorized: () => !destination.signal.aborted } };
    },
  }, scopes) : undefined;
  const first = last ? link("viewer", "gateway", undefined, {
    local: "gateway",
    resolve(route) {
      paths.push(route.path);
      return { ok: true, value: {
        next: last.outgoing, invalidated: gateway.signal, authorized: () => permitted && !gateway.signal.aborted,
      } };
    },
  }) : link("viewer", "owner", owner, undefined, scopes);
  await tick();
  return {
    rpc: first.outgoing, paths, links: last ? [first, last] : [first],
    route: routed ? { target: "owner", path: ["viewer"] } : undefined,
    deny: () => { permitted = false; },
    revoke: () => gateway.abort(), revokeOwner: () => destination.abort(),
  };
}

it.each([false, true])("contains an oversized owner reply to the history request (routed %s)", async routed => {
  const { history } = fixture();
  const { rpc, route } = await network(routed, matches, 3n, history);
  // Each item is legal. A projection that underestimated its final envelope
  // must not disconnect every other reader using this link.
  const items = Array.from({ length: 10 }, (_, i) => item(String(i), "x".repeat(32768)));
  vi.spyOn(history, "read").mockResolvedValueOnce({ ok: true, value: {
    turns: [{ turnId: "new", items }], snapshot,
  } });
  resetPwf3Telemetry();
  const read = () => rpc.read({ thread, limit: 1 }, 5000, signal, route);
  expect(await read()).toMatchObject(denied(E.ERR_ITEM_TOO_LARGE));
  expect(snapshotPwf3Telemetry().history["tooLarge.response"]).toBe(1);
  expect(await read()).toMatchObject({ ok: true, value: { turns: [{ turnId: "new" }] } });
});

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
  let at = turn.gapAfterOffset!;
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

it("rechecks reverse-route policy before a late hit even before invalidation arrives", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { rpc, route, deny } = await network(true, async function* () {
    yield hit(0);
    await gate;
    yield hit(1);
  });
  const consume = vi.fn(() => { deny(); release(); });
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

it("splices the registry interiorGap vector at its declared boundary", async () => {
  const registered = vectors({ encodeCbor, decodeCbor }, data => createHash("sha256").update(data).digest());
  const window = registered.find(v => v.name === "thread.history.interiorGap")!.expected as HistoryWindow;
  const { history } = fixture();
  const middle = { ...window.turns[0]!.items[0]!, offset: 1, content: "123456789" };
  vi.spyOn(history, "read").mockResolvedValueOnce({ ok: true, value: window })
    .mockResolvedValueOnce({ ok: true, value: { turns: [{ turnId: "turn", items: [middle] }], snapshot } });
  const { rpc } = await network(false, matches, 3n, history);
  const reply = value(await rpc.readTurnAssistantReply({ thread, turnId: "turn", text: "a123456789a" }, 5000, signal));
  expect(reply?.map(part => part.offset)).toEqual([0, 1, 10]);
});

it("locates the named reply before a newer split turn without fetching that turn's interior", async () => {
  const { history } = fixture(undefined, 2);
  const reads = vi.spyOn(history, "read");
  const { rpc, route } = await network(true, matches, 3n, history);
  const request = { thread, turnId: "old", itemId: "a", text: "" };
  expect(await rpc.readTurnAssistantReply(request, 5000, signal, route))
    .toEqual(await history.readTurnAssistantReply(request, signal));
  expect(reads.mock.calls.map(([r]) => r.beforeTurnId)).toEqual([undefined, "new"]);
});

it("matches messaging's same-turn tool preview selection across the native relay", async () => {
  const turn = { id: "new" };
  const message = { id: "reply", role: "assistant" as const, text: "done" };
  const image = { type: "image" as const, url: "screenshot" };
  const local = findAssistantMessageForText({
    messages: [message], pagination: { supportsPagination: false, hasPreviousPage: false },
    entries: [
      { type: "message", ...message, turn },
      { type: "activity", id: "tool", turn, summary: "capture",
        details: [{ kind: "command", id: "d", label: "capture", images: [image, image] }] },
    ],
  }, message.text, message.id, turn.id);
  const preview: HistorySegment = {
    ...item("tool"), role: "tool", content: {
      transferId: image.url, owner: "owner", name: "capture.png", length: 42n, lifetime: 20n,
      mediaType: "image/png", purpose: "transcriptMedia", digest: new Uint8Array(32),
    },
  };
  const { history } = fixture([preview, item(message.id, message.text), { ...preview, itemId: "repeat" }], 2);
  const { rpc, route } = await network(true, matches, 3n, history);
  const request = { thread, turnId: turn.id, itemId: message.id, text: message.text };
  const reply = value(await rpc.readTurnAssistantReply(request, 5000, signal, route));
  expect(reply?.map(({ content }) => typeof content === "string" ? { type: "text", text: content }
    : { type: "image", url: content.transferId })).toEqual(local?.parts);
});

it("reports scope denial when route retirement interrupts an in-flight write", async () => {
  const { rpc, route, revoke } = await network(true, matches);
  const consume = vi.fn(() => revoke());
  expect(await rpc.callStream(query, 5000, signal, consume, route)).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(consume).toHaveBeenCalledOnce();
});

it.each(["gateway", "owner"])("aborts an idle owner iterator when the %s route expires", async hop => {
  const closed = vi.fn();
  const { rpc, route, revoke, revokeOwner } = await network(true, async function* (_request, abort) {
    try {
      yield hit(0);
      if (!abort.aborted) await new Promise(resolve => abort.addEventListener("abort", resolve, { once: true }));
    } finally {
      closed();
    }
  });
  const controller = new AbortController();
  const result = rpc.callStream(query, 5000, controller.signal, () => {}, route);
  await tick();
  if (hop === "gateway") revoke();
  else revokeOwner();
  await tick();
  controller.abort();
  expect(await result).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(closed).toHaveBeenCalledOnce();
});

it.each([false, true])("cannot flush a revoked hit after credit returns (downstream narrowed=%s)", async narrowed => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { rpc, route, links, revoke } = await network(true, matches);
  const link = links[0]!;
  const result = rpc.callStream(query, 5000, signal, () => gate, route);
  await tick();
  const sent = link.bytes.length;
  expect(sent).toBeGreaterThan(0);
  expect(link.queued.mock.calls.length).toBe(sent + 1);
  if (narrowed) {
    // A downstream denial ends the relay handler while its upstream send still waits for credit.
    links[1]!.narrow();
    await tick();
    expect(link.bytes).toHaveLength(sent);
  }
  revoke();
  release();
  await tick();
  expect(link.bytes).toHaveLength(sent);
  expect(await result).toMatchObject(denied(E.ERR_SCOPE_DENIED));
});

it("revokes only the routed search when two searches are blocked on the same link", async () => {
  const owner = { history: fixture().history, search: searchProjection(matches) };
  const route = { target: "owner", path: ["viewer"] };
  const binding = new AbortController();
  const { outgoing, bytes, queued } = link("viewer", "owner", owner, {
    local: "owner",
    resolve: () => ({ ok: true, value: {
      owner, invalidated: binding.signal, authorized: () => !binding.signal.aborted,
    } }),
  });
  await tick();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const revoked = vi.fn(() => gate);
  const direct = vi.fn(() => gate);
  const routedResult = outgoing.callStream(query, 5000, signal, revoked, route);
  const directResult = outgoing.callStream(query, 5000, signal, direct);
  await tick();
  // Identical hits fill both windows. Each producer has one unsent hit.
  const sent = bytes.length / 2;
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThan(query.limit);
  for (const id of [1, 2]) {
    expect(queued.mock.calls.filter(([frame]) => frame.streamId === id)).toHaveLength(sent + 1);
  }
  binding.abort();
  release();
  expect(await routedResult).toMatchObject(denied(E.ERR_SCOPE_DENIED));
  expect(value(await directResult)).toEqual({ count: query.limit });
  expect(revoked).toHaveBeenCalledTimes(sent);
  expect(direct).toHaveBeenCalledTimes(query.limit);
  expect(bytes).toHaveLength(sent + query.limit);
  expect(value(await outgoing.read({ thread, limit: 1 }, 5000, signal)).turns).toHaveLength(1);
});

it("returns all consumed credit on abort without waiting for the blocked consumer", async () => {
  const controller = new AbortController();
  const { rpc, links } = await network(false, matches);
  const link = links[0]!;
  const consume = vi.fn(() => new Promise<void>(() => {}));
  const result = rpc.callStream(query, 5000, controller.signal, consume);
  await tick();
  expect(consume).toHaveBeenCalledOnce();
  controller.abort();
  expect(await result).toMatchObject(denied(E.ERR_CANCELLED));
  await tick();
  const returned = link.sends.mock.calls.filter(([frame]) => frame.lane === 1 && frame.frameType === 6)
    .reduce((sum, [frame]) => sum + Number(body(frame.payload).get(3)), 0);
  expect(returned).toBe(link.bytes.reduce((sum, size) => sum + size, 0));
  expect(consume).toHaveBeenCalledOnce();
});

async function walkHistory(length: number, fills: number) {
  const turns = Array.from({ length }, (_, i) => ({
    turnId: String(i), items: historySegments(Array.from(
      { length: i === length - 1 ? 4 * (fills + 1) : 1 }, (_, j) => item(String(j)))),
  }));
  let visits = 0;
  const history = new HistoryProjection(async () => ({
    snapshotId: "stable", snapshot, length,
    indexOf: id => turns.findIndex(t => { visits++; return t.turnId === id; }),
    at: i => { visits++; return turns[i]!; },
  }), () => 0, 4);
  const { rpc, links } = await network(false, matches, 3n, history);
  const reply = (i: number) => rpc.readTurnAssistantReply({ thread, turnId: String(i), text: "0" }, 5000, signal);
  expect(value(await reply(length - 1))).toEqual([item("0")]);
  expect(value(await reply(0))).toEqual([item("0")]);
  return { visits, requests: links[0]!.requests.mock.calls.length };
}

it("resumes the only turn's single gap without looking up the turn again", async () => {
  const { history, view, turns } = fixture([item("a"), item("b"), item("c"), item("d")], 2);
  turns.shift();
  view.length--;
  const lookup = vi.spyOn(view, "indexOf");
  const page = value(await history.read({ thread, limit: 1 }, signal));
  const fill = value(await history.read({ thread, limit: 1, gapCursor: page.gapCursor! }, signal));
  expect(fill.turns[0]!.items).toEqual([item("b"), item("c")]);
  expect(lookup).not.toHaveBeenCalled();
});

it("visits history in linear work across earlier pages and repeated gap fills", async () => {
  const { visits, requests } = await walkHistory(42, 4);
  expect(requests).toBe(9);
  // Includes the two latest-window reads and the lookahead at page boundaries.
  expect(visits).toBeLessThanOrEqual(42 + 4 + 4);
});

it("does not resplit the payload of an already indexed segment", () => {
  const first = item("a", "a".repeat(32769));
  let reads = 0;
  const replay = { ...first, get content() { reads++; return first.content; } };
  expect(historySegments([first, replay])).toEqual(historySegments([first]));
  expect(reads).toBe(0);
});

it("does not splice the suffix of a replay into a different first delivery", () => {
  const first = item("a");
  expect(historySegments([first, item("a", "b".repeat(32769))])).toEqual([first]);
});

it("invalidates remembered anchors when owner order or thread changes", async () => {
  const { turns, history, view } = fixture();
  const read = () => history.read({ thread, limit: 1 }, signal);
  expect(value(await read()).earlierTurnId).toBe("new");
  turns.unshift({ turnId: "older", items: historySegments([]) });
  view.length++;
  view.snapshot.seq++;
  const before = { thread, beforeTurnId: "new", limit: 1 };
  expect(value(await history.read(before, signal)).turns[0]?.turnId).toBe("old");
  await read();
  turns.shift();
  view.length--;
  expect(value(await history.read({ ...before, thread: { ...thread, backend: "claude" } }, signal))
    .turns[0]?.turnId).toBe("old");
});

it("stops a two-page anchor cycle before requesting a repeated page", async () => {
  const { history } = fixture();
  const { rpc } = await network(false, matches, 3n, history);
  const reads = vi.spyOn(history, "read").mockResolvedValue({ ok: true, value: { turns: [], snapshot } });
  for (const turnId of ["a", "b", "a"]) {
    reads.mockResolvedValueOnce({ ok: true, value: {
      turns: [{ turnId, items: [] }], earlierTurnId: turnId, snapshot,
    } });
  }
  const result = await rpc.readTurnAssistantReply({ thread, turnId: "target", text: "" }, 5000, signal);
  expect(reads).toHaveBeenCalledTimes(3);
  expect(result).toMatchObject(denied(E.ERR_INVALID_REQUEST));
});

it("stops a non-advancing interior cursor without requesting it twice", async () => {
  const { history } = fixture();
  const { rpc, route } = await network(true, matches, 3n, history);
  const gapCursor = Uint8Array.of(7);
  const reads = vi.spyOn(history, "read").mockResolvedValue({ ok: true, value: { turns: [], snapshot } })
    .mockResolvedValueOnce({ ok: true, value: {
      turns: [{ turnId: "t", items: [item("a"), item("c")], gapAfterOffset: 1 }], snapshot, gapCursor,
    } })
    .mockResolvedValueOnce({ ok: true, value: { turns: [{ turnId: "t", items: [item("b")] }], gapCursor, snapshot } });
  const result = await rpc.readTurnAssistantReply({ thread, turnId: "t", text: "b" }, 5000, signal, route);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject(denied(E.ERR_INVALID_REQUEST));
});

it("deduplicates overlapping offsets in the received reply before text selection", async () => {
  const { history } = fixture();
  const { rpc, route } = await network(true, matches, 3n, history);
  const a = item("i", "a");
  const b = { ...item("i", "b"), offset: 1 };
  const c = { ...item("i", "c"), offset: 2 };
  vi.spyOn(history, "read")
    .mockResolvedValueOnce({ ok: true, value: {
      turns: [{ turnId: "t", items: [a, c], gapAfterOffset: 1 }], snapshot, gapCursor: Uint8Array.of(1),
    } })
    .mockResolvedValueOnce({ ok: true, value: { turns: [{ turnId: "t", items: [a, b, c] }], snapshot } });
  expect(value(await rpc.readTurnAssistantReply({ thread, turnId: "t", text: "abc" }, 5000, signal, route))).toEqual([a, b, c]);
});

it("agrees with the owner when exhaustive paging finds no named turn", async () => {
  const { history } = fixture(undefined, 2);
  const { rpc, route } = await network(true, matches, 3n, history);
  const request = { thread, turnId: "absent", text: "a" };
  expect(await rpc.readTurnAssistantReply(request, 5000, signal, route))
    .toEqual(await history.readTurnAssistantReply(request, signal));
});

it("never returns a partial assistant reply for a gap without a cursor", async () => {
  const { history } = fixture();
  const { rpc } = await network(false, matches, 3n, history);
  vi.spyOn(history, "read").mockResolvedValueOnce({ ok: true, value: {
    turns: [{ turnId: "t", items: [item("a"), item("c")], gapAfterOffset: 1 }], snapshot,
  } });
  const request = { thread, turnId: "t", itemId: "a", text: "" };
  expect(await rpc.readTurnAssistantReply(request, 5000, signal)).toMatchObject(denied(E.ERR_INVALID_REQUEST));
});
