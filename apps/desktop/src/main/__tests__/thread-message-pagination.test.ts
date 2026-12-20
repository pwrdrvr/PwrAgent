import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ReadThreadToolArgs } from "@pwragent/shared/contracts/thread-tools";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { toThreadReadMessageSummary } from "../app-server/thread-inspection-summaries";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

const source = { backend: "codex", threadId: "source" } as const;
const message = { id: "audit", role: "assistant" as const, text: "" };

it("preserves a message consisting of a single CRLF", () => {
  expect(toThreadReadMessageSummary({ ...message, text: "\r\n" }, 2, source, undefined, 0).text).toBe("\r\n");
});

it("reassembles message pages without losing whitespace, adding ellipses or splitting Unicode", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom("a", " ", "\t", "\n", "\r\n", "🐙", "…", "é", "界", "𠮷", "\u3000"), { maxLength: 48, size: "max" }),
    fc.integer({ min: 2, max: 16 }),
    (tokens, size) => {
      const text = tokens.join("");
      let joined = "";
      do {
        const page = toThreadReadMessageSummary({ ...message, text }, size, source, undefined, joined.length);
        expect(page.text.length).toBeLessThanOrEqual(size);
        expect(() => encodeURIComponent(page.text)).not.toThrow();
        joined += page.text;
        if (page.nextTextOffset === undefined) {
          expect(page.truncated).toBeUndefined();
          break;
        }
        expect(page.text.length).toBeGreaterThan(0);
        expect(page.truncated).toBe(true);
        expect(page.nextTextOffset).toBe(joined.length);
        expect(page.nextTextOffset).toBeLessThan(text.length);
      } while (joined.length < text.length);
      expect(joined).toBe(text);
    },
  ));
});

it.each(["local", "peer"])("continues just the selected message from a %s history page", async (location) => {
  const text = "  # Heading\r\n".padEnd(19_999, "a") + "🐙\n\n" + "  line  \n".repeat(5000);
  const messages = [{ ...message, text }, { ...message, id: "later", text: "another reply" }];
  const replay = {
    messages,
    entries: messages.map((item) => ({
      ...item, type: "message" as const, phase: "final" as const, turn: { id: "turn-1" }, origin: { kind: "agent" as const },
    })),
    lastAssistantMessage: "another reply",
    pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" },
  };
  const read = { ...source, replay, fetchedAt: 1, tokenMiserEnabled: false };
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ initializeResult: { methods: [] } }),
    overlayStore: createOverlayStoreMock(),
  });
  const local = vi.spyOn(registry, "readThread").mockResolvedValue(read);
  const peer = vi.fn(async () => ({
    instanceId: "pwr_peer", instanceLabel: "Peer", read,
    thread: { id: "source", title: "Review", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [] },
  }));
  registry.setFederatedThreadInspectionHandler(peer);
  const invoke = (args: Partial<ReadThreadToolArgs>) =>
    registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "read_thread", context: { backend: "codex", threadId: "caller" },
      args: {
        ...source, ...(location === "peer" ? { instanceId: "pwr_peer" } : {}),
        before: "history", limit: 2, maxCharsPerEntry: 20_000, ...args,
      },
    });
  try {
    const legacy = await invoke({ maxCharsPerEntry: 200 });
    if (!legacy.ok || !("read" in legacy.data)) throw new Error("Missing legacy read");
    for (const item of [legacy.data.read.messages![0], legacy.data.read.entries![0]]) {
      expect(item).toMatchObject({ text: "# Heading " + "a".repeat(187) + "...", truncated: true });
      expect(item).not.toHaveProperty("nextTextOffset");
      expect(item).not.toHaveProperty("textCursor");
    }
    const initial = await invoke({ verbatim: true });
    if (!initial.ok || !("read" in initial.data)) throw new Error("Missing thread read");
    const first = initial.data.read.messages![0]!;
    expect(first.nextTextOffset).toBe(19_999);
    expect(initial.data.read.entries![0]).toMatchObject({ id: first.id, nextTextOffset: 19_999 });
    let result = first.text;
    let textOffset = first.nextTextOffset;
    for (let i = 0; textOffset !== undefined && i < 4; i++) {
      const next = await invoke({ itemId: first.id, textOffset });
      if (!next.ok || !("read" in next.data)) throw new Error("Missing message page");
      const page = next.data.read;
      expect(page.messages).toHaveLength(1);
      expect(page.entries).toBeUndefined();
      expect(page.lastAssistantMessage).toBeUndefined();
      expect(page.pagination).toEqual(replay.pagination);
      result += page.messages![0]!.text;
      textOffset = page.messages![0]!.nextTextOffset;
    }
    expect(textOffset).toBeUndefined();
    expect(result === text).toBe(true);
    const timeline = await invoke({ itemId: "audit", textOffset: 19_999, includeMessages: false });
    if (!timeline.ok || !("read" in timeline.data)) throw new Error("Missing timeline page");
    expect(timeline.data.read.messages).toBeUndefined();
    expect(timeline.data.read.entries).toMatchObject([{
      id: "audit", type: "message", text: text.slice(19_999, 39_999), nextTextOffset: 39_999,
    }]);
    const entry = initial.data.read.entries![0]!;
    if (entry.type !== "message" || !entry.textCursor) throw new Error("Missing timeline cursor");
    const cached = await invoke({ itemId: "audit", textOffset: 19_999, textCursor: entry.textCursor });
    if (!cached.ok || !("read" in cached.data)) throw new Error("Missing cached timeline page");
    expect(cached.data.read).toMatchObject({
      tokenMiserEnabled: false,
      ...(location === "peer" ? { instanceLabel: "Peer" } : {}),
      entries: [{ id: "audit", phase: "final", turn: { id: "turn-1" }, origin: { kind: "agent" }, nextTextOffset: 39_999 }],
    });
    expect(await invoke({ itemId: "audit", textOffset: text.length, includeMessages: false })).toMatchObject({
      ok: true, data: { read: { entries: [{ type: "message", id: "audit", text: "" }] } },
    });
    for (const invalid of [
      { textOffset: 1 }, { itemId: "" }, { itemId: "audit", textOffset: -1 },
      { itemId: "audit", includeMessages: false, includeEntries: false },
      { itemId: "audit", textOffset: 1.5 }, { itemId: "audit", textOffset: 20_000 },
      { itemId: "audit", textOffset: text.length + 1 },
    ]) {
      expect(await invoke(invalid)).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    }
    expect(await invoke({ itemId: "missing" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    messages.push({ ...message, text: "duplicate ID" });
    expect(await invoke({ itemId: "audit" })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(location === "peer" ? local : peer).not.toHaveBeenCalled();
    expect(location === "peer" ? peer : local).toHaveBeenLastCalledWith(expect.objectContaining({
      before: "history", limit: 2, includeTurns: true,
    }));
  } finally {
    await registry.close();
  }
});
