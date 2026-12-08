import { describe, expect, it } from "vitest";
import { buildThreadPricingDisplay } from "@pwragent/shared/thread-pricing-display";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveConditionalThreadReadResponse } from "../useThreadSessionState";

function makeDisplayResponse(entries: AppServerReadThreadResponse["replay"]["entries"]): AppServerReadThreadResponse {
  return {
    backend: "acp:antigravity",
    threadId: "ag-1",
    fetchedAt: 1_000,
    replayRevision: "a".repeat(64),
    replayPrefixCheckpoints: entries.length > 0
      ? [{ count: entries.length, lastEntryId: entries.at(-1)!.id, hash: "b".repeat(64) }]
      : undefined,
    display: {
      revision: "rev-1",
      pricing: buildThreadPricingDisplay({}),
    },
    replay: {
      entries,
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "e-0" },
    },
  };
}

describe("resolveConditionalThreadReadResponse", () => {
  it("reconstructs a delta revisit while preserving prefix entry references and fresh metadata", () => {
    const previous = resolveConditionalThreadReadResponse(
      makeDisplayResponse([
        { type: "message", id: "e-0", role: "user", text: "Hello" },
        { type: "activity", id: "e-1", summary: "Ran check", details: [] },
      ]),
      undefined,
    );
    const deltaResponse: AppServerReadThreadResponse = {
      ...makeDisplayResponse([{ type: "message", id: "e-2", role: "assistant", text: "Done" }]),
      fetchedAt: 2_000,
      replayRevision: "c".repeat(64),
      replayPrefixCheckpoints: [{ count: 3, lastEntryId: "e-2", hash: "d".repeat(64) }],
      pendingRequest: {
        method: "item/tool/requestUserInput",
        params: { threadId: "ag-1", requestId: "req-1", prompt: "Continue?" },
      },
      replayDelta: { preservedPrefixCount: 2, prefixHash: "b".repeat(64) },
    };

    const resolved = resolveConditionalThreadReadResponse(deltaResponse, previous);
    expect(resolved.replayDelta).toBeUndefined();
    expect(resolved.replay.entries.map((entry) => entry.id)).toEqual(["e-0", "e-1", "e-2"]);
    // Preserves object identity of cached prefix rows so memoized rows avoid re-rendering.
    expect(resolved.replay.entries[0]).toBe(previous.replay.entries[0]);
    expect(resolved.replay.entries[1]).toBe(previous.replay.entries[1]);
    expect(resolved.replay.messages.map((message) => message.id)).toEqual(["e-0", "e-2"]);
    expect(resolved.pendingRequest).toEqual(deltaResponse.pendingRequest);
    expect(resolved.replayRevision).toBe("c".repeat(64));
  });

  it("rejects a transcript delta whose prefix checkpoint does not match cached state", () => {
    const previous = resolveConditionalThreadReadResponse(
      makeDisplayResponse([{ type: "message", id: "e-0", role: "user", text: "Hello" }]),
      undefined,
    );
    const mismatched: AppServerReadThreadResponse = {
      ...makeDisplayResponse([]),
      replayDelta: { preservedPrefixCount: 1, prefixHash: "f".repeat(64) },
    };
    expect(() => resolveConditionalThreadReadResponse(mismatched, previous)).toThrow(
      /without a matching cached prefix/,
    );
    expect(() => resolveConditionalThreadReadResponse(mismatched, undefined)).toThrow(
      /without a matching cached prefix/,
    );
  });

  it("preserves replay array references on unchanged, metadata-only, and non-message delta revisits", () => {
    const previous = resolveConditionalThreadReadResponse(
      makeDisplayResponse([
        { type: "message", id: "e-0", role: "user", text: "Hello" },
        { type: "activity", id: "e-1", summary: "Ran check", details: [] },
      ]),
      undefined,
    );

    const unchanged = resolveConditionalThreadReadResponse(
      {
        backend: "acp:antigravity",
        threadId: "ag-1",
        fetchedAt: 2_000,
        replayRevision: previous.replayRevision,
        unchanged: true,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      previous,
    );
    expect(unchanged.replay.entries).toBe(previous.replay.entries);
    expect(unchanged.replay.messages).toBe(previous.replay.messages);

    const metadataOnly = resolveConditionalThreadReadResponse(
      {
        ...makeDisplayResponse([]),
        fetchedAt: 3_000,
        replayRevision: "c".repeat(64),
        replayPrefixCheckpoints: previous.replayPrefixCheckpoints,
        pendingRequest: {
          method: "item/tool/requestUserInput",
          params: { threadId: "ag-1", requestId: "req-meta", prompt: "Approve?" },
        },
        replayDelta: { preservedPrefixCount: 2, prefixHash: "b".repeat(64) },
      },
      previous,
    );
    expect(metadataOnly.replay.entries).toBe(previous.replay.entries);
    expect(metadataOnly.replay.messages).toBe(previous.replay.messages);
    expect(metadataOnly.pendingRequest?.params.requestId).toBe("req-meta");

    const activityDelta = resolveConditionalThreadReadResponse(
      {
        ...makeDisplayResponse([{ type: "activity", id: "e-2", summary: "Next check", details: [] }]),
        fetchedAt: 4_000,
        replayRevision: "d".repeat(64),
        replayPrefixCheckpoints: [{ count: 3, lastEntryId: "e-2", hash: "e".repeat(64) }],
        replayDelta: { preservedPrefixCount: 2, prefixHash: "b".repeat(64) },
      },
      previous,
    );
    expect(activityDelta.replay.entries.map((entry) => entry.id)).toEqual(["e-0", "e-1", "e-2"]);
    expect(activityDelta.replay.messages).toBe(previous.replay.messages);
  });
});
