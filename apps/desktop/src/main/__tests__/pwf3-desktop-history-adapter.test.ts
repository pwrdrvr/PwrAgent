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
