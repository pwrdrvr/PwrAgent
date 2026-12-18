import { HistoryProjection } from "../app-server/pwf3-history-projection";
import { expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { searchProjection } from "../app-server/pwf3-search-projection";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";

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
    details: [{ kind: "command", id: "d", label: "capture", images: [image] }] });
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
