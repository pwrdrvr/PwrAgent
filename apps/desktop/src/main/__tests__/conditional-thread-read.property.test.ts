import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildThreadPricingDisplay } from "@pwragent/shared/thread-pricing-display";
import type {
  AppServerPendingRequestNotification,
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  ThreadReplayPrefixCheckpoint,
} from "@pwragent/shared/contracts/normalized-app-server";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";

function makeEntry(
  id: string,
  turnId: string,
  turnStatus: "in_progress" | "completed",
  entryStatus: "in_progress" | "completed",
  payload: string,
): AppServerThreadEntry {
  return {
    type: "activity",
    id,
    summary: `Step ${id}`,
    status: entryStatus,
    turn: {
      id: turnId,
      status: turnStatus,
      startedAt: 100,
      ...(turnStatus === "completed" ? { completedAt: 200, durationMs: 100 } : {}),
    },
    details: [{
      id: `${id}:detail`,
      kind: "command",
      label: `Step ${id}`,
      command: { displayCommand: "echo ok", rawCommand: "echo ok", output: payload },
    }],
  };
}

function makeMessageEntry(id: string, turnId: string, turnStatus: "in_progress" | "completed", text: string): AppServerThreadEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    text,
    turn: { id: turnId, status: turnStatus, startedAt: 100 },
  };
}

/** Simulates the viewer's per-entry transform (e.g. rewriting local image URLs to federated URLs). */
function viewerTransformEntry(entry: AppServerThreadEntry): AppServerThreadEntry {
  if (entry.type !== "message") return entry;
  return { ...entry, text: entry.text.replaceAll("pwragent-image://file/", "pwragent-image://federation/owner/") };
}

function viewerTransformResponse(response: AppServerReadThreadResponse): AppServerReadThreadResponse {
  return {
    ...response,
    replay: {
      ...response.replay,
      entries: response.replay.entries.map(viewerTransformEntry),
    },
  };
}

/** Exact mirror of the renderer's `resolveConditionalThreadReadResponse` over transformed responses. */
function applyViewerConditionalResponse(
  fetched: AppServerReadThreadResponse,
  previous: AppServerReadThreadResponse | undefined,
): AppServerReadThreadResponse {
  if (fetched.unchanged) {
    if (!previous?.replayRevision || previous.replayRevision !== fetched.replayRevision) {
      throw new Error("unchanged mismatch");
    }
    return { ...previous, fetchedAt: fetched.fetchedAt, readDurationMs: fetched.readDurationMs, unchanged: false };
  }
  if (fetched.replayDelta) {
    const { preservedPrefixCount, prefixHash } = fetched.replayDelta;
    const matched = previous?.replayPrefixCheckpoints?.some(
      (cp) => cp.count === preservedPrefixCount && cp.hash === prefixHash,
    );
    if (!previous || !matched || preservedPrefixCount <= 0 || preservedPrefixCount > previous.replay.entries.length) {
      throw new Error("delta prefix mismatch");
    }
    const { replayDelta: _delta, ...rest } = fetched;
    return {
      ...rest,
      replay: {
        ...rest.replay,
        entries: [...previous.replay.entries.slice(0, preservedPrefixCount), ...rest.replay.entries],
      },
    };
  }
  return fetched;
}

function canonicalProjection(response: AppServerReadThreadResponse) {
  return {
    backend: response.backend,
    threadId: response.threadId,
    threadStatus: response.threadStatus,
    pendingRequest: response.pendingRequest,
    display: response.display,
    replay: response.replay,
  };
}

type Op =
  | { kind: "stable" }
  | { kind: "append"; payload: string; isMessage: boolean; entryInProgress: boolean }
  | { kind: "mutateTail"; payload: string; alsoAppend: boolean }
  | { kind: "settleActiveTurn" }
  | { kind: "togglePending"; prompt: string | null }
  | { kind: "changePagination"; cursor: string | null }
  | { kind: "slideWindow" }
  | { kind: "editEarlier"; payload: string }
  | { kind: "corruptClientPrefixes" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.constant({ kind: "stable" } as const),
  fc.record({
    kind: fc.constant("append" as const),
    payload: fc.string({ maxLength: 40 }),
    isMessage: fc.boolean(),
    entryInProgress: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("mutateTail" as const),
    payload: fc.string({ maxLength: 40 }),
    alsoAppend: fc.boolean(),
  }),
  fc.constant({ kind: "settleActiveTurn" } as const),
  fc.record({
    kind: fc.constant("togglePending" as const),
    prompt: fc.option(fc.string({ minLength: 1, maxLength: 24 }), { nil: null }),
  }),
  fc.record({
    kind: fc.constant("changePagination" as const),
    cursor: fc.option(fc.string({ minLength: 1, maxLength: 16 }), { nil: null }),
  }),
  fc.constant({ kind: "slideWindow" } as const),
  fc.record({
    kind: fc.constant("editEarlier" as const),
    payload: fc.string({ maxLength: 40 }),
  }),
  fc.constant({ kind: "corruptClientPrefixes" } as const),
);

describe("conditionalThreadRead prefix-verified delta model", () => {
  it("matches the full-read oracle across arbitrary transcript, pending input, and pagination transitions", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        fc.array(opArb, { minLength: 1, maxLength: 18, size: "max" }),
        (initialCount, ops) => {
          let nextId = 0;
          let turnCounter = 1;
          let entries: AppServerThreadEntry[] = Array.from({ length: initialCount }, (_, index) => {
            const turnId = index < Math.floor(initialCount / 2) ? "turn-0" : "turn-1";
            const turnStatus = turnId === "turn-0" ? "completed" : "in_progress";
            nextId += 1;
            return index % 4 === 0
              ? makeMessageEntry(`e-${nextId}`, turnId, turnStatus, `msg pwragent-image://file/a-${nextId}.png`)
              : makeEntry(`e-${nextId}`, turnId, turnStatus, "completed", `out-${nextId}`);
          });
          let pendingRequest: AppServerPendingRequestNotification | undefined;
          let threadStatus: "active" | "idle" = "active";
          let previousCursor: string | undefined = "cursor-0";
          let fetchedAt = 1_000;

          const buildOwnerResponse = (): AppServerReadThreadResponse => ({
            backend: "acp:antigravity",
            threadId: "thread-ag",
            fetchedAt,
            readDurationMs: 12,
            threadStatus,
            ...(pendingRequest ? { pendingRequest } : {}),
            display: { revision: "rev-1", pricing: buildThreadPricingDisplay({}) },
            replay: {
              entries: entries.map((e) => ({ ...e })),
              messages: [],
              pagination: {
                supportsPagination: true,
                hasPreviousPage: previousCursor !== undefined,
                ...(previousCursor ? { previousCursor } : {}),
              },
            },
          });

          // Initial read
          const initialOwner = buildOwnerResponse();
          const initialWire = conditionalThreadRead(initialOwner, "");
          let viewerCached = applyViewerConditionalResponse(viewerTransformResponse(initialWire), undefined);
          expect(canonicalProjection(viewerCached)).toEqual(canonicalProjection(viewerTransformResponse(initialOwner)));

          for (const op of ops) {
            fetchedAt += 100;
            const prevCount = entries.length;
            let sentPrefixes: ThreadReplayPrefixCheckpoint[] | undefined = viewerCached.replayPrefixCheckpoints;

            switch (op.kind) {
              case "stable":
                break;
              case "append": {
                nextId += 1;
                const turnId = `turn-${turnCounter}`;
                const turnStatus = threadStatus === "active" ? "in_progress" : "completed";
                entries = [
                  ...entries,
                  op.isMessage
                    ? makeMessageEntry(`e-${nextId}`, turnId, turnStatus, `${op.payload} pwragent-image://file/b.png`)
                    : makeEntry(`e-${nextId}`, turnId, turnStatus, op.entryInProgress ? "in_progress" : "completed", op.payload),
                ];
                break;
              }
              case "mutateTail": {
                if (entries.length > 0) {
                  const last = entries[entries.length - 1]!;
                  const updated: AppServerThreadEntry = last.type === "message"
                    ? { ...last, text: `${last.text}:${op.payload}` }
                    : last.type === "activity"
                      ? { ...last, status: "completed", summary: `${last.summary}:${op.payload}` }
                      : last;
                  entries = [...entries.slice(0, -1), updated];
                  if (op.alsoAppend) {
                    nextId += 1;
                    entries = [...entries, makeEntry(`e-${nextId}`, last.turn?.id ?? "turn-1", "in_progress", "completed", op.payload)];
                  }
                }
                break;
              }
              case "settleActiveTurn": {
                const lastTurn = entries[entries.length - 1]?.turn;
                if (lastTurn?.id && lastTurn.status === "in_progress") {
                  entries = entries.map((entry) =>
                    entry.turn?.id === lastTurn.id
                      ? {
                          ...entry,
                          ...(entry.type === "activity" ? { status: "completed" as const } : {}),
                          turn: { ...entry.turn, status: "completed" as const, completedAt: fetchedAt, durationMs: 50 },
                        }
                      : entry,
                  );
                  threadStatus = "idle";
                  turnCounter += 1;
                }
                break;
              }
              case "togglePending": {
                pendingRequest = op.prompt
                  ? { method: "item/tool/requestUserInput", params: { threadId: "thread-ag", requestId: `r-${fetchedAt}`, prompt: op.prompt } }
                  : undefined;
                break;
              }
              case "changePagination": {
                previousCursor = op.cursor ?? undefined;
                break;
              }
              case "slideWindow": {
                if (entries.length > 1) {
                  entries = entries.slice(1);
                  previousCursor = entries[0]!.id;
                }
                break;
              }
              case "editEarlier": {
                if (entries.length > 2) {
                  const idx = Math.floor(entries.length / 2) - 1;
                  const target = entries[idx]!;
                  entries = entries.map((entry, i) =>
                    i === idx
                      ? target.type === "message"
                        ? { ...target, text: `edited:${op.payload}` }
                        : target.type === "activity"
                          ? { ...target, summary: `edited:${op.payload}` }
                          : target
                      : entry,
                  );
                }
                break;
              }
              case "corruptClientPrefixes": {
                nextId += 1;
                const turnId = `turn-${turnCounter}`;
                const turnStatus = threadStatus === "active" ? "in_progress" : "completed";
                entries = [
                  ...entries,
                  makeEntry(`e-${nextId}`, turnId, turnStatus, "completed", "after-corrupt-prefix"),
                ];
                sentPrefixes = [
                  { count: prevCount, lastEntryId: entries[prevCount - 1]?.id ?? "x", hash: "0".repeat(64) },
                  { count: entries.length + 5, lastEntryId: "oob", hash: "f".repeat(64) },
                  { count: 0, lastEntryId: "zero", hash: "not-hex" },
                ];
                break;
              }
            }

            const oracleOwner = buildOwnerResponse();
            const wire = conditionalThreadRead(oracleOwner, viewerCached.replayRevision, sentPrefixes);

            if (op.kind === "stable") {
              expect(wire.unchanged).toBe(true);
              expect(wire.replay.entries).toHaveLength(0);
            } else if (op.kind === "append" && prevCount > 0) {
              expect(wire.unchanged).not.toBe(true);
              expect(wire.replayDelta?.preservedPrefixCount).toBe(prevCount);
              expect(wire.replay.entries).toHaveLength(1);
            } else if (op.kind === "togglePending" || op.kind === "changePagination") {
              if (!wire.unchanged) {
                expect(wire.replayDelta?.preservedPrefixCount).toBe(prevCount);
                expect(wire.replay.entries).toHaveLength(0);
              }
            } else if (op.kind === "slideWindow" && prevCount > 1) {
              expect(wire.replayDelta).toBeUndefined();
            } else if (op.kind === "corruptClientPrefixes") {
              expect(wire.unchanged).not.toBe(true);
              expect(wire.replayDelta).toBeUndefined();
              expect(wire.replay.entries).toHaveLength(entries.length);
            }

            viewerCached = applyViewerConditionalResponse(viewerTransformResponse(wire), viewerCached);
            expect(canonicalProjection(viewerCached)).toEqual(canonicalProjection(viewerTransformResponse(oracleOwner)));
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("keeps one-entry revisit payload O(1) as transcript length scales 50 -> 100 -> 200", () => {
    const wireBytesBySize: number[] = [];
    for (const count of [50, 100, 200]) {
      const entries = Array.from({ length: count }, (_, i) =>
        makeEntry(`call_${i}`, `turn-${Math.floor(i / 25)}`, "completed", "completed", "x".repeat(400)),
      );
      const base: AppServerReadThreadResponse = {
        backend: "acp:antigravity",
        threadId: "thread-scale",
        fetchedAt: 100,
        display: { revision: "rev", pricing: buildThreadPricingDisplay({}) },
        replay: { entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "call_0" } },
      };
      const initial = conditionalThreadRead(base, "");
      const appended: AppServerReadThreadResponse = {
        ...base,
        fetchedAt: 200,
        replay: {
          ...base.replay,
          entries: [...entries, makeEntry(`call_${count}`, "turn-next", "completed", "completed", "y".repeat(400))],
        },
      };
      const revisit = conditionalThreadRead(appended, initial.replayRevision, initial.replayPrefixCheckpoints);
      expect(revisit.replayDelta?.preservedPrefixCount).toBe(count);
      expect(revisit.replay.entries).toHaveLength(1);
      wireBytesBySize.push(Buffer.byteLength(JSON.stringify(revisit), "utf8"));
    }
    // Scaling 4x in transcript length does not grow one-entry revisit payload size.
    expect(wireBytesBySize[2]!).toBeLessThan(wireBytesBySize[0]! + 256);
    expect(wireBytesBySize[2]!).toBeLessThan(3_000);
  });
});
