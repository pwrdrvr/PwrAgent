import { HistoryProjection } from "../app-server/pwf3-history-projection";
import { expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse, AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { decodeCbor, encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { vectors } from "@pwragent/shared/contracts/pwf3-vectors";
import { desktopEntry } from "@pwragent/shared/contracts/pwf3-history-entry";
import { historyWindow } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { searchProjection } from "../app-server/pwf3-search-projection";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";
import { decodeEntry, entrySegments } from "../federation/pwf3-history-entry";

const thread = { backend: "codex", threadId: "allowed" } as const;
const project = { kind: "project", projectKey: "project" } as const;
const signal = new AbortController().signal;
function response(id: string, previousCursor?: string): AppServerReadThreadResponse {
  return {
    ...thread, fetchedAt: 0,
    replay: {
      entries: [{ type: "message", id, role: "assistant", text: "needle", turn: { id } }],
      messages: [], pagination: { supportsPagination: true, hasPreviousPage: !!previousCursor, previousCursor },
    },
  };
}

function setup() {
  const cursor = { epoch: 1n, seq: 1n };
  const readThread = vi.fn(async ({ before }: { before?: string }) => before ? response("a") : response("b", "older"));
  const host = createDesktopHistoryAdapter({
    registry: { readThread },
    cursor: () => cursor,
    visible: (viewer, key, id) => viewer === "viewer" && key.threadId === "allowed" && key.backend === "codex"
      && (!id || id === "project"),
    async *projectThreads() {
      yield { ...thread, threadId: "private" };
      yield { ...thread, backend: "claude" };
      yield thread;
    },
  });
  return { cursor, readThread, host, ...host("viewer")! };
}

it("reads through an entry-paged turn boundary before advertising its anchor", async () => {
  const { capture, readThread } = setup();
  const answer = response("t", "prompt");
  const prompt = response("t", "older");
  prompt.replay.entries = [{ type: "message", role: "user", text: "ask", id: "q", turn: { id: "t" } }];
  readThread.mockImplementation(async ({ before }) => !before ? answer : before === "prompt" ? prompt : response("older"));
  const projection = new HistoryProjection(capture);
  expect(await projection.read({ thread, limit: 1 }, signal)).toMatchObject({ ok: true, value: {
    earlierTurnId: "t", turns: [{ turnId: "t", items: [{ content: "ask" }, { content: "needle" }] }],
  } });
  expect(await projection.read({ thread, limit: 1, beforeTurnId: "t" }, signal)).toMatchObject({
    ok: true, value: { turns: [{ turnId: "older" }] },
  });
});

it("keeps the same gap across a larger cached history window", async () => {
  const { capture, readThread, cursor } = setup();
  readThread.mockImplementation(async ({ before }) => {
    if (before) return response(before, before === "a" ? undefined : "a");
    const page = response("c", "b");
    page.replay.entries = ["first", "inside", "last"].map(id => ({
      type: "message", role: "assistant", text: id, id, turn: { id: "c" },
    }));
    return page;
  });
  const projection = new HistoryProjection(capture, undefined, 2);
  const first = await projection.read({ thread, limit: 1 }, signal);
  if (!first.ok || !first.value.gapCursor) throw new Error("expected interior gap");
  const request = { thread, limit: 1, gapCursor: first.value.gapCursor };
  const fill = await projection.read(request, signal);
  expect(fill).toMatchObject({ ok: true, value: { turns: [{ items: [{ content: "inside" }] }] } });
  await projection.read({ thread, limit: 3 }, signal);
  expect(await projection.read(request, signal)).toEqual(fill);
  cursor.seq++;
  expect(await projection.read(request, signal)).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
});

it("captures a single replay generation and indexes oldest first", async () => {
  const { cursor, capture, readThread } = setup();
  const snapshot = await capture(thread, signal);
  expect(snapshot?.indexOf("a")).toBe(0);
  expect(snapshot?.at(1).turnId).toBe("b");
  expect(readThread).toHaveBeenCalledWith(expect.objectContaining({ viewOnly: true, countsAsActivity: false }));
  cursor.seq++;
  expect(snapshot?.snapshot.seq).toBe(1n);
  readThread.mockImplementationOnce(async () => { cursor.seq++; return response("c"); });
  await expect(capture(thread, signal)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("never reads an unauthorized candidate, including a matching ID on another backend", async () => {
  const { host, index, readThread } = setup();
  const request = { scope: project, query: "needle", limit: 1 };
  const consume = vi.fn();
  await searchProjection(host("other")!.index)(request, signal, consume);
  await searchProjection(index)({ ...request, scope: { ...project, projectKey: "other" } }, signal, consume);
  expect(readThread).not.toHaveBeenCalled();
  await searchProjection(index)(request, signal, consume);
  expect(readThread).toHaveBeenCalledTimes(2);
  expect(consume).toHaveBeenCalledExactlyOnceWith({ thread, turnId: "b", itemId: "b", excerpt: "needle" });
});

it("cancels even while a provider is unresponsive", async () => {
  const { index, readThread } = setup();
  readThread.mockImplementationOnce(() => new Promise(() => {}));
  const controller = new AbortController();
  const result = searchProjection(index)({ scope: { kind: "thread", thread }, query: "a", limit: 1 }, controller.signal, vi.fn());
  await vi.waitFor(() => expect(readThread).toHaveBeenCalledOnce());
  controller.abort();
  await expect(result).resolves.toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });
});

it("searches across history segment boundaries without duplicating an item", async () => {
  const { index, readThread } = setup();
  const page = response("large");
  const entry = page.replay.entries[0];
  if (entry.type !== "message") throw new Error("Expected a message");
  entry.text = "x".repeat(32766) + "needle";
  readThread.mockResolvedValue(page);
  const consume = vi.fn();
  await searchProjection(index)({ scope: project, query: "needle", limit: 2 }, signal, consume);
  expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: "large", excerpt: expect.stringContaining("needle") }));
});

it.each([40, 80, 160])("loads each provider page once while traversing %i turns", async count => {
  const { capture, cursor, readThread } = setup();
  readThread.mockImplementation(async ({ before }) => {
    const end = Number(before ?? count);
    const page = response(String(end), end > 20 ? String(end - 20) : undefined);
    page.replay.entries = Array.from({ length: 20 }, (_, i) => response(String(end - 19 + i)).replay.entries[0]!);
    return page;
  });
  const projection = new HistoryProjection(capture);
  let beforeTurnId: string | undefined;
  for (let end = count; end; end -= 20) {
    const result = await projection.read({ thread, limit: 20, ...(beforeTurnId ? { beforeTurnId } : {}) }, signal);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.turns).toHaveLength(20);
    expect(result.value.turns[0]?.turnId).toBe(String(end - 19));
    beforeTurnId = result.value.earlierTurnId;
  }
  expect(readThread).toHaveBeenCalledTimes(count / 20);
  cursor.epoch++;
  await capture(thread, signal);
  expect(readThread).toHaveBeenCalledTimes(count / 10);
});

it("projects authorized message and activity images with their original text", async () => {
  const page = response("a");
  const entry = page.replay.entries[0]!;
  if (entry.type !== "message") throw new Error();
  const image = { type: "image" as const, url: "file:///private.png" };
  entry.parts = [image];
  page.replay.entries.push({ type: "activity", id: "tool", turn: entry.turn, summary: "Captured",
    details: [{ kind: "command", id: "d", label: "capture", images: [image, { ...image, url: "file:///second.png" }] }] });
  let allowed = true;
  const host = createDesktopHistoryAdapter({
    registry: { readThread: async () => page }, cursor: () => ({ epoch: 1n, seq: 2n }), visible: () => true,
    media: {
      canRead: () => allowed,
      capture: () => async (_turn, itemId) => ({
        transferId: itemId, owner: "owner", purpose: "transcriptMedia", length: 1n,
        lifetime: BigInt(Date.now() + 60000), mediaType: "image/png", name: "image", digest: new Uint8Array(32),
      }),
    },
  })("viewer")!;
  const projection = new HistoryProjection(host.capture);
  const request = { thread, turnId: "a", text: "needle" };
  const result = await projection.readTurnAssistantReply(request, signal);
  expect(result).toMatchObject({ ok: true, value: [
    { content: "needle" }, { content: { transferId: "a" } }, { content: { transferId: "tool" } },
  ] });
  allowed = false;
  expect(await projection.readTurnAssistantReply(request, signal)).toEqual({
    ok: true, value: [expect.objectContaining({ content: "needle" })],
  });
});

it("checks visibility before cache hits and isolates viewers sharing a cursor", async () => {
  const readThread = vi.fn().mockResolvedValueOnce(response("first")).mockResolvedValueOnce(response("second"));
  let visible = true;
  const host = createDesktopHistoryAdapter({
    registry: { readThread }, cursor: () => ({ epoch: 1n, seq: 2n }), visible: () => visible,
  });
  const first = host("first")!;
  expect((await first.capture(thread, signal))?.at(0).turnId).toBe("first");
  visible = false;
  expect(await first.capture(thread, signal)).toBeUndefined();
  visible = true;
  expect((await host("second")!.capture(thread, signal))?.at(0).turnId).toBe("second");
  expect(readThread).toHaveBeenCalledTimes(2);
});

it("shares a cold generation across readers while isolating cancellation", async () => {
  const { capture, readThread } = setup();
  const gate = Promise.withResolvers<AppServerReadThreadResponse>();
  readThread.mockImplementation(({ before }) => before ? Promise.resolve(response("a")) : gate.promise);
  const first = new AbortController();
  const projection = new HistoryProjection(capture);
  const cancelled = capture(thread, first.signal);
  const sibling = projection.read({ thread, limit: 2 }, signal);
  first.abort();
  await expect(cancelled).rejects.toBe(first.signal.reason);
  gate.resolve(response("b", "older"));
  expect(await sibling).toMatchObject({ ok: true, value: { turns: [{ turnId: "a" }, { turnId: "b" }] } });
  expect(readThread).toHaveBeenCalledTimes(2);
});

it("starts fresh after the last reader aborts and never publishes the abandoned read", async () => {
  const { capture, readThread } = setup();
  const late = Promise.withResolvers<AppServerReadThreadResponse>();
  readThread.mockImplementationOnce(() => late.promise).mockResolvedValue(response("current"));
  const controller = new AbortController();
  const result = capture(thread, controller.signal);
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  const current = await capture(thread, signal);
  late.resolve(response("obsolete"));
  expect(current?.at(0).turnId).toBe("current");
  expect(await capture(thread, signal)).toBe(current);
  expect(readThread).toHaveBeenCalledTimes(2);
});

it("keeps in-flight generations separate and rejects a delayed stale page", async () => {
  const { capture, readThread, cursor } = setup();
  const late = Promise.withResolvers<AppServerReadThreadResponse>();
  readThread.mockImplementationOnce(() => late.promise).mockResolvedValue(response("new"));
  const old = capture(thread, signal);
  cursor.seq++;
  const current = await capture(thread, signal);
  late.resolve(response("old"));
  await expect(old).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(current?.at(0).turnId).toBe("new");
  expect(await capture(thread, signal)).toBe(current);
});

async function repeatedScreenshots(pages: number, copies: number, readers: number) {
  const resolve = vi.fn(async (turnId: string, itemId: string, index: number) => ({
    transferId: [turnId, itemId, index].join("-"), owner: "owner", purpose: "transcriptMedia" as const, length: 1n,
    lifetime: BigInt(Date.now() + 60000), mediaType: "image/png", name: "image", digest: new Uint8Array(32),
  }));
  const readThread = vi.fn(async ({ before }: { before?: string }) => {
    const n = Number(before ?? pages);
    const page = response(String(n), n > 1 ? String(n - 1) : undefined);
    const shot = { type: "image" as const, url: "file:///screen.png" };
    page.replay.entries.push({ type: "activity", id: "tool", turn: { id: String(n) }, summary: "capture",
      details: [{ kind: "command", id: "detail", label: "screenshot", images: Array(copies).fill(shot) }] });
    return page;
  });
  const host = createDesktopHistoryAdapter({
    registry: { readThread }, cursor: () => ({ epoch: 1n, seq: 2n }), visible: () => true,
    media: { canRead: () => true, capture: () => resolve },
  });
  const replies = await Promise.all(Array.from({ length: readers }, async () => {
    const projection = new HistoryProjection(host("viewer")!.capture);
    const reply = await projection.readTurnAssistantReply({ thread, turnId: "1", text: "needle" }, signal);
    if (!reply.ok) throw new Error("Could not read reply");
    return reply.value?.filter(item => typeof item.content !== "string").length;
  }));
  return { reads: readThread.mock.calls.length, images: resolve.mock.calls.length, replies };
}

it("resolves a repeated screenshot once per turn and attaches it once to the reply", async () => {
  expect(await repeatedScreenshots(2, 3, 1)).toEqual({ reads: 2, images: 2, replies: [1] });
});

it("reuses a thread index across incremental searches but invalidates on a new replay", async () => {
  const { index, readThread, cursor } = setup();
  const search = searchProjection(index);
  const consume = vi.fn();
  for (const query of ["n", "ne", "nee", "needle"]) {
    await search({ scope: { kind: "thread", thread }, query, limit: 1 }, signal, consume);
  }
  expect(consume).toHaveBeenCalledTimes(4);
  expect(readThread).toHaveBeenCalledTimes(2);
  cursor.seq++;
  readThread.mockResolvedValue(response("replacement"));
  await search({ scope: { kind: "thread", thread }, query: "needle", limit: 1 }, signal, consume);
  expect(consume).toHaveBeenLastCalledWith(expect.objectContaining({ turnId: "replacement" }));
  expect(readThread).toHaveBeenCalledTimes(3);
});

it("stops after one earlier window and lookbehind even when the provider honors an omitted limit", async () => {
  const { readThread, capture } = setup();
  const visits: number[] = [];
  readThread.mockImplementation(async ({ before, limit }: { before?: string; limit?: number }) => {
    const end = Number(before ?? 1000);
    const start = Math.max(0, end - (limit ?? end));
    visits.push(end - start);
    const page = response("unused", start ? String(start) : undefined);
    page.replay.entries = Array.from({ length: end - start }, (_, i) => response(String(start + i)).replay.entries[0]!);
    return page;
  });
  const history = new HistoryProjection(capture);
  for (const end of [1000, 980, 960]) {
    const page = await history.read({ thread, limit: 20, ...(end < 1000 && { beforeTurnId: String(end) }) }, signal);
    expect(page.ok && page.value.turns.map(turn => +turn.turnId)).toEqual(Array.from({ length: 20 }, (_, i) => end - 20 + i));
    expect(visits.at(-1)).toBeLessThanOrEqual(21);
  }
  expect(visits).toHaveLength(3);
});

it("stops an oversized entry-paged capture before accumulating every provider page", async () => {
  const { readThread, capture } = setup();
  const text = "x".repeat(1024 * 1024);
  readThread.mockImplementation(async ({ before }) => {
    const n = Number(before ?? 40);
    const page = response("large", n > 1 ? String(n - 1) : undefined);
    page.replay.entries = [{ id: String(n), type: "message", role: "assistant", turn: { id: "large" }, text }];
    return page;
  });
  const page = await new HistoryProjection(capture).read({ thread, limit: 1 }, signal);
  expect({ calls: readThread.mock.calls.length <= 33, ok: page.ok, code: !page.ok && page.error.code })
    .toEqual({ calls: true, ok: false, code: E.ERR_ITEM_TOO_LARGE });
});

it("keeps a turnless note between its two surrounding items across entry pages", async () => {
  const { readThread, capture } = setup();
  const pages = ["ask", "note", "answer"].map((id, index) => {
    const page = response(id, index ? String(index) : undefined);
    page.replay.entries[0]!.turn = id === "note" ? undefined : { id: "turn" };
    return page;
  });
  readThread.mockImplementation(async ({ before }) => pages[Number(before ?? 3) - 1]!);
  const result = await new HistoryProjection(capture).read({ thread, limit: 1 }, signal);
  expect(result.ok && result.value.turns.flatMap(turn => turn.items.map(item => item.itemId)))
    .toEqual(["ask", "note", "answer"]);
});

it("bounds in-flight rows across viewers and releases the reservation on cancellation", async () => {
  const entered = Promise.withResolvers<void>();
  const text = "x".repeat(9 * 1024 * 1024);
  const host = createDesktopHistoryAdapter({
    registry: {
      async readThread({ threadId, before }) {
        if (before) {
          entered.resolve();
          return new Promise<AppServerReadThreadResponse>(() => {});
        }
        const page = response("t", threadId === "holding" ? "more" : undefined);
        page.threadId = threadId;
        page.replay.entries = [{ type: "reasoning", id: "m", turn: { id: "t" }, summary: ["one"], content: [text] }];
        return page;
      },
    },
    visible: () => true, cursor: () => ({ epoch: 1n, seq: 0n }),
  });
  const controller = new AbortController();
  const holding = host("a")!.capture({ ...thread, threadId: "holding" }, controller.signal, 1);
  await entered.promise;
  const sibling = new HistoryProjection(host("b")!.capture);
  try {
    expect(await sibling.read({ thread, limit: 1 }, signal)).toMatchObject({
      ok: false, error: { code: E.ERR_OVERLOADED_BUSY },
    });
  } finally {
    controller.abort();
    await expect(holding).rejects.toBe(controller.signal.reason);
  }
  expect((await sibling.read({ thread, limit: 1 }, signal)).ok).toBe(true);
});

it.each([false, true])("bounds cold and prior work on turnless pages (alternating parents %s)", async mixed => {
  const { readThread, capture } = setup();
  readThread.mockImplementation(async ({ before }) => {
    const end = Number(before ?? 160);
    const start = end - 8;
    const page = response("unused", start ? String(start) : undefined);
    page.replay.entries = Array.from({ length: 8 }, (_, i) => {
      const id = String(start + i);
      return { type: "message", id, role: "assistant", text: id, turn: mixed && i % 2 ? { id: "t" + id } : undefined };
    });
    return page;
  });
  const history = new HistoryProjection(capture);
  let beforeTurnId: string | undefined;
  for (let end = 160; end; end -= 20) {
    const page = await history.read({ thread, limit: 20, ...(beforeTurnId && { beforeTurnId }) }, signal);
    if (!page.ok) throw new Error(JSON.stringify(page.error));
    expect(page.value.turns.flatMap(turn => turn.items.map(item => +item.itemId)))
      .toEqual(Array.from({ length: 20 }, (_, i) => end - 20 + i));
    expect(readThread.mock.calls.length).toBeLessThanOrEqual(3);
    readThread.mockClear();
    beforeTurnId = page.value.earlierTurnId;
    expect(!!beforeTurnId).toBe(end > 20);
  }
});

it("keeps a small latest window readable across an oversized boundary", async () => {
  const { capture, readThread } = setup();
  const page = response("latest");
  page.replay.entries.unshift({ type: "activity", id: "a", turn: { id: "prior" }, summary: "tool",
    details: [{ id: "d", kind: "command", label: "tool", markdown: "x".repeat(17 * 1024 * 1024) }] });
  readThread.mockResolvedValue(page);
  const projection = new HistoryProjection(capture);
  const request = { thread, limit: 1, desktop: true as const };
  expect(await projection.read(request, signal)).toMatchObject({
    ok: true, value: { turns: [{ turnId: "latest" }], earlierTurnId: "latest" },
  });
  expect(await projection.read({ ...request, beforeTurnId: "latest" }, signal))
    .toMatchObject({ ok: false, error: { code: E.ERR_ITEM_TOO_LARGE } });
});

it("keeps ordinary labels inline and round-trips 300 short labels that overflow a single header", () => {
  const activity: AppServerThreadActivityEntry = {
    type: "activity", id: "tool", turn: { id: "prior" }, summary: "tool",
    details: Array.from({ length: 300 }, (_, i) => ({ id: String(i), kind: "command", label: "x".repeat(1000) })),
  };
  const small = { ...activity, details: activity.details.slice(0, 1) };
  const inline = encodeCbor(encodeValue(desktopEntry, small));
  expect(Buffer.from(entrySegments(small)[0]!.entry!).subarray(4)).toEqual(inline);
  const pieces = entrySegments(activity);
  expect(Buffer.from(pieces[0]!.entry!).readUInt32BE()).toBeLessThanOrEqual(256 * 1024);
  expect(pieces.every(piece => piece.entry!.length <= 32768)).toBe(true);
  expect(decodeEntry("prior", pieces)).toEqual(activity);
});

it("emits the cross-language desktop window, keeping message text outside its entry header", async () => {
  const { capture, readThread, cursor } = setup();
  Object.assign(cursor, { epoch: 7n, seq: 9n });
  const page = response("turn");
  page.replay.entries = [{ type: "message", id: "i", role: "assistant", text: "a", phase: "final", turn: { id: "turn" } }];
  readThread.mockResolvedValue(page);
  const result = await new HistoryProjection(capture).read({ thread, limit: 1, desktop: true }, signal);
  if (!result.ok) throw new Error("history read failed");
  const example = vectors({ encodeCbor, decodeCbor }, revision).find(v => v.name === "thread.history.window")!;
  expect(encodeCbor(encodeValue(historyWindow, result.value))).toEqual(encodeCbor(encodeValue(example.schema, example.expected)));
});

it("keeps a small live read available when only a wider sibling exceeds the budget", async () => {
  const page = response("latest");
  page.replay.entries.unshift({ type: "message", id: "huge", turn: { id: "prior" }, role: "user",
    text: "x".repeat(16 * 1024 * 1024) });
  const readThread = vi.fn(async () => page);
  const owner = createDesktopHistoryAdapter({
    registry: { readThread, getActiveTurnForThread: () => ({ ...thread, turnId: "latest" }) },
    cursor: () => ({ epoch: 1n, seq: 0n }), visible: () => true,
  })("viewer")!;
  const history = new HistoryProjection(owner.capture);
  const [small, wide] = await Promise.all([1, 2].map(limit => history.read({ thread, limit, desktop: true }, signal)));
  expect(small).toMatchObject({ ok: true, value: { turns: [{ turnId: "latest" }] } });
  expect(wide).toMatchObject({ ok: false, error: { code: E.ERR_ITEM_TOO_LARGE } });
  expect(readThread.mock.calls.length).toBeLessThanOrEqual(2);
});

it("drops withdrawn demand before choosing the shared live depth", async () => {
  const readThread = vi.fn(async (_: { limit?: number }) => response("latest"));
  const owner = createDesktopHistoryAdapter({
    registry: { readThread, getActiveTurnForThread: () => ({ ...thread, turnId: "latest" }) },
    cursor: () => ({ epoch: 1n, seq: 0n }), visible: () => true,
  })("viewer")!;
  const abort = new AbortController();
  const abandoned = owner.capture(thread, abort.signal, 150, { desktop: true });
  const small = owner.capture(thread, signal, 1, { desktop: true });
  abort.abort();
  await expect(abandoned).rejects.toBe(abort.signal.reason);
  expect((await small)?.length).toBe(1);
  expect(readThread.mock.calls.map(([request]) => request.limit)).toEqual([2]);
});
