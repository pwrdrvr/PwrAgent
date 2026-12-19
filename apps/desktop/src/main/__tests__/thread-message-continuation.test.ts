import { expect, it, vi } from "vitest";
import type { ReadThreadToolArgs } from "@pwragent/shared/contracts/thread-tools";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

function fixture(tagged = false) {
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ initializeResult: { methods: [] } }),
    overlayStore: createOverlayStoreMock(),
  });
  const source = { backend: "codex", threadId: "source" } as const;
  let current = "A".repeat(801);
  let history = 0;
  let units = 0;
  const peer = vi.fn(async () => {
    // Count message text returned by the owner across a complete logical read.
    units += current.length + history * 1000;
    return {
      instanceId: "pwr_peer", instanceLabel: "Peer",
      thread: { id: source.threadId, title: "Source", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [] },
      read: { ...source, fetchedAt: 1, replay: {
        messages: [
          ...Array.from({ length: history }, (_, i) => ({ id: String(i), role: "user" as const, text: "x".repeat(1000) })),
          { ...(tagged ? { type: "message" as const } : {}), id: "audit", role: "assistant" as const, text: current },
        ],
        entries: [], pagination: { supportsPagination: false, hasPreviousPage: false },
      } },
    };
  });
  registry.setFederatedThreadInspectionHandler(peer);
  const invoke = (args: Partial<ReadThreadToolArgs>, threadId = "caller", turnId?: string) =>
    registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "read_thread", context: { backend: "codex", threadId, turnId },
      args: { ...source, instanceId: "pwr_peer", maxCharsPerEntry: 200, ...args },
    });
  async function page(args: Partial<ReadThreadToolArgs> = {}) {
    const result = await invoke(args);
    if (!result.ok || !("read" in result.data)) throw new Error(JSON.stringify(result));
    return result.data.read.messages!.at(-1)!;
  }
  return {
    page, invoke, peer, units: () => units, close: () => registry.close(),
    update(text: string, rows = 0) { current = text; history = rows; },
  };
}

it("keeps two concurrent readers on their original versions even after a newer read finishes", async () => {
  const f = fixture();
  try {
    const first = await f.page();
    f.update("B".repeat(801));
    const second = await f.page();
    const resume = (item: typeof first) => f.page({
      itemId: item.id, textOffset: item.nextTextOffset, textCursor: item.textCursor,
    });
    const [recent, original, duplicate] = await Promise.all([resume(second), resume(first), resume(first)]);
    expect([recent.text[0], original.text[0], duplicate.text[0]]).toEqual(["B", "A", "A"]);
    expect(f.peer).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it("fetches a full peer page once across all text continuations", async () => {
  const f = fixture();
  try {
    f.update("🐙".repeat(800), 4);
    let item = await f.page({ itemId: "audit" });
    let text = item.text;
    for (let i = 0; item.nextTextOffset !== undefined && i < 8; i++) {
      item = await f.page({ itemId: item.id, textOffset: item.nextTextOffset, textCursor: item.textCursor });
      text += item.text;
    }
    expect(text === "🐙".repeat(800)).toBe(true);
    expect(f.units()).toBe(5600);
  } finally {
    await f.close();
  }
});

it("keeps a tagged message in the requested collection", async () => {
  const f = fixture(true);
  try {
    const item = await f.page({ includeEntries: false });
    const next = await f.page({
      includeEntries: false, itemId: item.id, textCursor: item.textCursor, textOffset: item.nextTextOffset,
    });
    expect(next.nextTextOffset).toBe(400);
  } finally {
    await f.close();
  }
});

it("rejects expired or mismatched cursors without looking up a new version", async () => {
  const f = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const item = await f.page();
    const args = { itemId: item.id, textCursor: item.textCursor, textOffset: item.nextTextOffset };
    const missing = { ok: false, error: { code: "not_found" } };
    expect(await f.invoke(args, "other")).toMatchObject(missing);
    expect(await f.invoke(args, "caller", "other-turn")).toMatchObject(missing);
    expect(await f.invoke({ ...args, instanceId: "other" })).toMatchObject(missing);
    expect(await f.invoke({ ...args, threadId: "other" })).toMatchObject(missing);
    expect(await f.invoke({ ...args, itemId: "other" })).toMatchObject(missing);
    expect(await f.invoke({ textCursor: item.textCursor })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(await f.invoke(args)).toMatchObject({ ok: true });
    vi.advanceTimersByTime(5 * 60_000);
    expect(await f.invoke(args)).toMatchObject(missing);
    expect(f.peer).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});

it("evicts old text at the memory budget and supports live offsets for oversized items", async () => {
  const f = fixture();
  try {
    const first = await f.page();
    const limit = 8 * 1024 * 1024;
    f.update("B".repeat(limit));
    const second = await f.page();
    expect(second.textCursor).toBeTruthy();
    expect(await f.invoke({ itemId: first.id, textCursor: first.textCursor })).toMatchObject({
      ok: false, error: { code: "not_found" },
    });
    f.update("C".repeat(limit + 1));
    const third = await f.page();
    expect(third.textCursor).toBeUndefined();
    expect((await f.page({ itemId: third.id, textOffset: third.nextTextOffset })).text[0]).toBe("C");
    expect((await f.page({ itemId: second.id, textCursor: second.textCursor })).text[0]).toBe("B");
  } finally {
    await f.close();
  }
});
