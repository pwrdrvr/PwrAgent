import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadActivityStatus,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { pageThreadReplay } from "@pwragent/shared/thread-replay-paging";
import { extractThreadReplayFromReadResult } from "../codex-app-server/client";

type CompactionStatusInput =
  | undefined
  | "completed"
  | "COMPLETED"
  | "inProgress"
  | "in_progress"
  | "in-progress"
  | "running"
  | "failed"
  | "error"
  | "cancelled"
  | "canceled"
  | "interrupted"
  | "aborted";

type CompactionSpec = {
  kind: "compaction";
  typeName: "contextCompaction" | "ContextCompaction" | "context_compaction" | "context-compaction";
  wrapper: "direct" | "payload" | "item" | "responseItem" | "response_item";
  idMode: "unique" | "shared" | "missing" | "fallback-collision";
  status: CompactionStatusInput;
  statusOnOuterWrapper: boolean;
  detailMode: "none" | "short" | "whitespace" | "huge" | "error-object";
  timestampMode: "none" | "inner-ms" | "outer-ms" | "inner-sec";
};

type ItemSpec =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "command"; cmd: string }
  | { kind: "functionCallPair"; cmd: string; crossBoundaryOutput: boolean }
  | CompactionSpec;

type TurnSpec = {
  id: string;
  status: "completed" | "in_progress" | "failed" | "interrupted";
  items: ItemSpec[];
};

const MAX_EXPECTED_DETAIL_CHARS = 4_000;

const compactionSpecArb: fc.Arbitrary<CompactionSpec> = fc.record({
  kind: fc.constant("compaction" as const),
  typeName: fc.constantFrom(
    "contextCompaction",
    "ContextCompaction",
    "context_compaction",
    "context-compaction",
  ),
  wrapper: fc.constantFrom("direct", "payload", "item", "responseItem", "response_item"),
  idMode: fc.constantFrom("unique", "shared", "missing", "fallback-collision"),
  status: fc.constantFrom<CompactionStatusInput>(
    undefined,
    "completed",
    "COMPLETED",
    "inProgress",
    "in_progress",
    "in-progress",
    "running",
    "failed",
    "error",
    "cancelled",
    "canceled",
    "interrupted",
    "aborted",
  ),
  statusOnOuterWrapper: fc.boolean(),
  detailMode: fc.constantFrom("none", "short", "whitespace", "huge", "error-object"),
  timestampMode: fc.constantFrom("none", "inner-ms", "outer-ms", "inner-sec"),
});

const itemSpecArb: fc.Arbitrary<ItemSpec> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("user" as const), text: fc.constantFrom("hello", "continue") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("assistant" as const), text: fc.constantFrom("done", "working") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("command" as const), cmd: fc.constantFrom("ls", "pwd", "git status") }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("functionCallPair" as const),
      cmd: fc.constantFrom("echo one", "echo two"),
      crossBoundaryOutput: fc.boolean(),
    }),
  },
  { weight: 5, arbitrary: compactionSpecArb },
);

const turnsArb: fc.Arbitrary<TurnSpec[]> = fc.array(
  fc.record({
    id: fc.constant("turn"),
    status: fc.constantFrom("completed", "in_progress", "failed", "interrupted"),
    items: fc.array(itemSpecArb, { minLength: 1, maxLength: 8, size: "max" }),
  }),
  { minLength: 1, maxLength: 4, size: "max" },
).map((turns) =>
  turns.map((turn, index) => ({ ...turn, id: `turn-${index + 1}` })),
);

function expectedStatus(status: CompactionStatusInput): AppServerThreadActivityStatus {
  const normalized = status?.trim().replace(/[-_\s]/g, "").toLowerCase();
  if (normalized === "inprogress" || normalized === "running") return "in_progress";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (
    normalized === "cancelled"
    || normalized === "canceled"
    || normalized === "interrupted"
    || normalized === "aborted"
  ) {
    return "cancelled";
  }
  return "completed";
}

function expectedSummary(status: AppServerThreadActivityStatus): string {
  if (status === "completed") return "Compacted context";
  if (status === "failed") return "Context compaction failed";
  if (status === "cancelled") return "Context compaction stopped";
  return "Compacting context";
}

function expectedDefaultLabel(status: AppServerThreadActivityStatus): string {
  if (status === "completed") return "Older context was summarized";
  if (status === "failed") return "Context compaction failed";
  if (status === "cancelled") return "Context compaction stopped";
  return "Summarizing conversation history";
}

function materializeTurns(turns: readonly TurnSpec[]): {
  rawTurns: Record<string, unknown>[];
  expectedCompactionsByTurn: Array<Array<{
    status: AppServerThreadActivityStatus;
    expectedCreatedAt: number | undefined;
    expectedLabel: string;
  }>>;
  crossBoundaryCalls: Array<{ turnId: string; callId: string }>;
} {
  let seq = 0;
  const rawTurns: Record<string, unknown>[] = [];
  const expectedCompactionsByTurn: Array<Array<{
    status: AppServerThreadActivityStatus;
    expectedCreatedAt: number | undefined;
    expectedLabel: string;
  }>> = [];
  const crossBoundaryCalls: Array<{ turnId: string; callId: string }> = [];

  for (const [turnIndex, turn] of turns.entries()) {
    const rawItems: Record<string, unknown>[] = [];
    const turnCompactions: Array<{
      status: AppServerThreadActivityStatus;
      expectedCreatedAt: number | undefined;
      expectedLabel: string;
    }> = [];
    let pendingDelayedOutput: Record<string, unknown> | undefined;

    for (const [specIndex, spec] of turn.items.entries()) {
      seq += 1;
      if (spec.kind === "user") {
        rawItems.push({
          id: `u-${turnIndex}-${specIndex}-${seq}`,
          type: "userMessage",
          content: [{ type: "text", text: spec.text }],
        });
      } else if (spec.kind === "assistant") {
        rawItems.push({
          id: `a-${turnIndex}-${specIndex}-${seq}`,
          type: "agentMessage",
          text: spec.text,
        });
      } else if (spec.kind === "command") {
        rawItems.push({
          id: `cmd-${turnIndex}-${specIndex}-${seq}`,
          type: "commandExecution",
          command: spec.cmd,
          status: "completed",
        });
      } else if (spec.kind === "functionCallPair") {
        const callId = `call-${turnIndex}-${specIndex}-${seq}`;
        rawItems.push({
          id: callId,
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: spec.cmd }),
        });
        const outputItem = {
          type: "function_call_output",
          call_id: callId,
          output: `output-for-${callId}`,
        };
        if (spec.crossBoundaryOutput) {
          pendingDelayedOutput = outputItem;
          crossBoundaryCalls.push({ turnId: turn.id, callId });
        } else {
          rawItems.push(outputItem);
        }
      } else {
        const rawItemIndex = rawItems.length;
        const rawId =
          spec.idMode === "unique"
            ? `cmp-${turnIndex}-${specIndex}-${seq}`
            : spec.idMode === "shared"
              ? "c-shared"
              : spec.idMode === "fallback-collision"
                ? `${turn.id}-${rawItemIndex + 1}`
                : undefined;
        const status = expectedStatus(spec.status);
        const innerTsMs = 1_700_000_000_000 + seq * 1_000;
        const innerTsSec = 1_700_000_000 + seq;
        const outerTsMs = 1_700_000_500_000 + seq * 1_000;

        const detailFields: Record<string, unknown> =
          spec.detailMode === "short"
            ? { summary: `Summary ${seq}` }
            : spec.detailMode === "whitespace"
              ? { summary: "   \n\t  " }
              : spec.detailMode === "huge"
                ? { summary: "x".repeat(80_000) }
                : spec.detailMode === "error-object"
                  ? { error: { message: `Error ${seq}` } }
                  : {};

        const putStatusOnOuter = spec.wrapper !== "direct" && spec.statusOnOuterWrapper;
        const inner: Record<string, unknown> = {
          type: spec.typeName,
          ...(rawId !== undefined ? { id: rawId } : {}),
          ...(spec.status !== undefined && !putStatusOnOuter ? { status: spec.status } : {}),
          ...(!putStatusOnOuter ? detailFields : {}),
          ...(spec.timestampMode === "inner-ms" ? { createdAt: innerTsMs } : {}),
          ...(spec.timestampMode === "inner-sec" ? { createdAt: innerTsSec } : {}),
        };

        let expectedCreatedAt: number | undefined;
        let itemRecord: Record<string, unknown>;
        if (spec.wrapper === "direct") {
          itemRecord = {
            ...inner,
            ...(spec.timestampMode === "outer-ms" ? { createdAt: outerTsMs } : {}),
          };
          expectedCreatedAt =
            spec.timestampMode === "inner-ms"
              ? innerTsMs
              : spec.timestampMode === "inner-sec"
                ? innerTsSec * 1_000
                : spec.timestampMode === "outer-ms"
                  ? outerTsMs
                  : undefined;
        } else {
          itemRecord = {
            type: "response_item",
            ...(spec.status !== undefined && putStatusOnOuter ? { status: spec.status } : {}),
            ...(putStatusOnOuter ? detailFields : {}),
            ...(spec.timestampMode === "outer-ms" ? { createdAt: outerTsMs } : {}),
            [spec.wrapper]: inner,
          };
          expectedCreatedAt =
            spec.timestampMode === "outer-ms"
              ? outerTsMs
              : spec.timestampMode === "inner-ms"
                ? innerTsMs
                : spec.timestampMode === "inner-sec"
                  ? innerTsSec * 1_000
                  : undefined;
        }

        const expectedLabel =
          spec.detailMode === "short"
            ? `Summary ${seq}`
            : spec.detailMode === "huge"
              ? `${"x".repeat(MAX_EXPECTED_DETAIL_CHARS - 3)}...`
              : spec.detailMode === "error-object" && status === "failed"
                ? `Error ${seq}`
                : expectedDefaultLabel(status);

        rawItems.push(itemRecord);
        turnCompactions.push({ status, expectedCreatedAt, expectedLabel });

        if (pendingDelayedOutput) {
          rawItems.push(pendingDelayedOutput);
          pendingDelayedOutput = undefined;
        }
      }
    }

    rawTurns.push({
      id: turn.id,
      status: turn.status,
      startedAt: 1_700_000_000_000 + turnIndex * 10_000,
      completedAt: 1_700_000_005_000 + turnIndex * 10_000,
      items: rawItems,
    });
    expectedCompactionsByTurn.push(turnCompactions);
  }

  return { rawTurns, expectedCompactionsByTurn, crossBoundaryCalls };
}

function isCompactionActivity(entry: AppServerThreadEntry): entry is AppServerThreadActivityEntry {
  return entry.type === "activity" && entry.id.startsWith("context-compaction-");
}

function verifyReplayInvariants(turns: readonly TurnSpec[]): void {
  const { rawTurns, expectedCompactionsByTurn, crossBoundaryCalls } = materializeTurns(turns);
  const replay = extractThreadReplayFromReadResult({
    thread: { id: "codex-mbt", status: { type: "idle" }, turns: rawTurns },
  });

  // 1. Entry IDs are globally unique and every activity has well-formed details.
  const seenIds = new Set<string>();
  for (const entry of replay.entries) {
    expect(seenIds.has(entry.id), `duplicate entry id "${entry.id}"`).toBe(false);
    seenIds.add(entry.id);
    if (entry.type === "activity") {
      expect(entry.summary.trim().length).toBeGreaterThan(0);
      for (const detail of entry.details) {
        expect(detail.id.trim().length).toBeGreaterThan(0);
        expect(detail.label.trim().length).toBeGreaterThan(0);
      }
    }
  }

  // 2. Exact compaction projection per turn: count, order, status, tone, timestamp, bounded label.
  const expectedTotal = expectedCompactionsByTurn.flat();
  const actualCompactions = replay.entries.filter(isCompactionActivity);
  expect(actualCompactions).toHaveLength(expectedTotal.length);

  for (const [index, expected] of expectedTotal.entries()) {
    const actual = actualCompactions[index]!;
    expect(actual.status).toBe(expected.status);
    expect(actual.summary).toBe(expectedSummary(expected.status));
    expect(actual.tone).toBe(expected.status === "failed" ? "warning" : undefined);
    expect(actual.createdAt).toBe(expected.expectedCreatedAt);
    expect(actual.details).toHaveLength(1);
    expect(actual.details[0]!.kind).toBe("read");
    expect(actual.details[0]!.status).toBe(expected.status);
    expect(actual.details[0]!.label).toBe(expected.expectedLabel);
    expect(actual.details[0]!.label.length).toBeLessThanOrEqual(MAX_EXPECTED_DETAIL_CHARS);
  }

  // 3. Function call outputs after a compaction must never attach across the compaction boundary.
  const delayedCallIds = new Set(crossBoundaryCalls.map((c) => c.callId));
  for (const entry of replay.entries) {
    if (entry.type !== "activity" || entry.id.startsWith("context-compaction-")) continue;
    for (const detail of entry.details) {
      if (delayedCallIds.has(detail.id)) {
        expect(detail.command?.output).toBeUndefined();
      }
    }
  }

  // 4. Turn-local determinism: reading the last turn alone matches its compaction entries
  //    when none of its raw ids collided with earlier turns.
  if (rawTurns.length > 1) {
    const lastTurn = rawTurns.at(-1)!;
    const lastTurnId = String(lastTurn.id);
    const singleTurnReplay = extractThreadReplayFromReadResult({
      thread: { id: "codex-mbt", status: { type: "idle" }, turns: [lastTurn] },
    });
    const lastTurnSpecs = turns.at(-1)!.items.filter((i): i is CompactionSpec => i.kind === "compaction");
    const hasCrossTurnCollision = lastTurnSpecs.some((spec) => spec.idMode === "shared");
    if (!hasCrossTurnCollision) {
      const fullTurnCompactions = actualCompactions.filter((e) => e.turn?.id === lastTurnId);
      const singleTurnCompactions = singleTurnReplay.entries.filter(isCompactionActivity);
      expect(fullTurnCompactions).toEqual(singleTurnCompactions);
    }
  }

  // 5. Pagination round-trip reconstructs every entry in order without drops or duplicates.
  if (replay.entries.length > 0) {
    const collected: AppServerThreadEntry[] = [];
    let before: string | undefined;
    let guard = 0;
    while (guard < replay.entries.length + 5) {
      guard += 1;
      const page = pageThreadReplay(replay, { limit: 2, before });
      collected.unshift(...page.entries);
      if (!page.pagination.hasPreviousPage || !page.pagination.previousCursor) break;
      before = page.pagination.previousCursor;
    }
    expect(collected.map((entry) => entry.id)).toEqual(replay.entries.map((entry) => entry.id));
  }
}

describe("Codex contextCompaction replay properties and scaling", () => {
  // Pinned counterexample: hyphenated "in-progress" fell through to "completed".
  it("normalizes hyphenated and variant compaction statuses", () => {
    verifyReplayInvariants([
      {
        id: "turn-1",
        status: "in_progress",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "unique",
            status: "in-progress",
            statusOnOuterWrapper: false,
            detailMode: "none",
            timestampMode: "none",
          },
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "unique",
            status: "error",
            statusOnOuterWrapper: false,
            detailMode: "error-object",
            timestampMode: "none",
          },
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "unique",
            status: "aborted",
            statusOnOuterWrapper: false,
            detailMode: "none",
            timestampMode: "none",
          },
        ],
      },
    ]);
  });

  // Pinned counterexample: shared compaction IDs across turns violated entry-ids-unique and broke pagination.
  it("disambiguates duplicate and colliding compaction entry ids across turns", () => {
    verifyReplayInvariants([
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "shared",
            status: "completed",
            statusOnOuterWrapper: false,
            detailMode: "none",
            timestampMode: "none",
          },
        ],
      },
      {
        id: "turn-2",
        status: "completed",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "shared",
            status: "completed",
            statusOnOuterWrapper: false,
            detailMode: "none",
            timestampMode: "none",
          },
        ],
      },
    ]);
  });

  // Pinned counterexample: unnamed compactions previously keyed on thread-wide entries.length,
  // shifting entry IDs between full-thread reads and single-turn reads.
  it("keeps unnamed compaction entry ids stable between full-thread and single-turn reads", () => {
    verifyReplayInvariants([
      {
        id: "turn-1",
        status: "completed",
        items: [{ kind: "user", text: "hello" }, { kind: "assistant", text: "done" }],
      },
      {
        id: "turn-2",
        status: "completed",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "missing",
            status: "completed",
            statusOnOuterWrapper: false,
            detailMode: "none",
            timestampMode: "none",
          },
        ],
      },
    ]);
  });

  // Pinned counterexample: inline compaction rows are never deferred to detailsRef,
  // so oversized summary text must be bounded at normalization time.
  it("bounds oversized compaction summary labels", () => {
    verifyReplayInvariants([
      {
        id: "turn-1",
        status: "completed",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "direct",
            idMode: "unique",
            status: "completed",
            statusOnOuterWrapper: false,
            detailMode: "huge",
            timestampMode: "none",
          },
        ],
      },
    ]);
  });

  // Pinned counterexample: wrapped response_item envelopes carrying status/error on the outer object.
  it("preserves outer wrapper status and error fields when omitted on nested payload", () => {
    verifyReplayInvariants([
      {
        id: "turn-1",
        status: "failed",
        items: [
          {
            kind: "compaction",
            typeName: "contextCompaction",
            wrapper: "payload",
            idMode: "unique",
            status: "failed",
            statusOnOuterWrapper: true,
            detailMode: "error-object",
            timestampMode: "outer-ms",
          },
        ],
      },
    ]);
  });

  // Pinned counterexample: null/empty inner fields must not clobber outer wrapper status/error,
  // and inner detail text under another key (e.g. text) must beat outer summary.
  it("resolves wrapped compaction fields inner-before-outer without null clobbering or key inversion", () => {
    const replay = extractThreadReplayFromReadResult({
      thread: {
        id: "codex-wrapped-precedence",
        turns: [
          {
            id: "turn-1",
            status: "failed",
            items: [
              {
                type: "response_item",
                id: "outer-null-fallback",
                status: "failed",
                error: { message: "Outer failure reason" },
                payload: {
                  type: "contextCompaction",
                  status: null,
                  error: null,
                },
              },
              {
                type: "response_item",
                id: "outer-empty-fallback",
                status: "in-progress",
                summary: "Outer summary",
                payload: {
                  type: "contextCompaction",
                  status: "   ",
                  text: "Inner text wins",
                },
              },
            ],
          },
        ],
      },
    });

    const compactions = replay.entries.filter(isCompactionActivity);
    expect(compactions).toHaveLength(2);
    expect(compactions[0]).toMatchObject({
      id: "context-compaction-outer-null-fallback",
      status: "failed",
      tone: "warning",
      summary: "Context compaction failed",
      details: [
        {
          id: "context-compaction-outer-null-fallback:detail",
          kind: "read",
          label: "Outer failure reason",
          status: "failed",
        },
      ],
    });
    expect(compactions[1]).toMatchObject({
      id: "context-compaction-outer-empty-fallback",
      status: "in_progress",
      summary: "Compacting context",
      details: [
        {
          id: "context-compaction-outer-empty-fallback:detail",
          kind: "read",
          label: "Inner text wins",
          status: "in_progress",
        },
      ],
    });
  });

  it("preserves replay grammar, order, isolation, pagination, and turn-local determinism", () => {
    fc.assert(
      fc.property(turnsArb, verifyReplayInvariants),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("scales linearly across duplicate compaction IDs, multi-turn interleaving, and paging", () => {
    // 1. Adversarial duplicate-ID disambiguation: measure actual Set.has collision probes (O(n), never O(n^2)).
    const measureDuplicateIds = (count: number) => {
      let setHasProbes = 0;
      const originalHas = Set.prototype.has;
      const spy = vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, value) {
        if (typeof value === "string" && value.startsWith("context-compaction-shared-id")) {
          setHasProbes += 1;
        }
        return originalHas.call(this, value);
      });
      const items = Array.from({ length: count }, () => ({
        type: "contextCompaction",
        id: "shared-id",
        status: "completed",
      }));
      try {
        const replay = extractThreadReplayFromReadResult({
          thread: { id: "scaling", turns: [{ id: "turn-1", status: "completed", items }] },
        });
        return { replay, setHasProbes };
      } finally {
        spy.mockRestore();
      }
    };

    const s1 = measureDuplicateIds(128);
    const s2 = measureDuplicateIds(256);
    const s4 = measureDuplicateIds(512);
    expect(new Set(s4.replay.entries.map((entry) => entry.id)).size).toBe(512);
    expect(s1.setHasProbes).toBeGreaterThan(0);
    expect(s2.setHasProbes).toBeLessThanOrEqual(s1.setHasProbes * 2.2);
    expect(s4.setHasProbes).toBeLessThanOrEqual(s1.setHasProbes * 4.2);

    // 2. Joint scaling across turns x interleaved commands/compactions + multi-page traversal.
    const measureInterleaved = (turnCount: number, cyclesPerTurn: number) => {
      let extractionReads = 0;
      const wrapItem = (record: Record<string, unknown>) =>
        new Proxy(record, {
          get(target, key, receiver) {
            extractionReads += 1;
            return Reflect.get(target, key, receiver);
          },
        });
      const turns = Array.from({ length: turnCount }, (_, t) => ({
        id: `turn-${t}`,
        status: "completed",
        items: Array.from({ length: cyclesPerTurn }, (_, c) => [
          wrapItem({
            type: "commandExecution",
            id: `cmd-${t}-${c}`,
            command: `echo ${t}-${c}`,
            status: "completed",
          }),
          wrapItem({
            type: "contextCompaction",
            id: `cmp-${t}-${c}`,
            status: "completed",
          }),
        ]).flat(),
      }));
      const replay = extractThreadReplayFromReadResult({
        thread: { id: "scaling-turns", turns },
      });
      let pagingEntryReads = 0;
      const instrumentedEntries = new Proxy(replay.entries, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            pagingEntryReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const instrumentedReplay = { ...replay, entries: instrumentedEntries };
      let pageCount = 0;
      let collectedCount = 0;
      let before: string | undefined;
      while (pageCount < turnCount + 2) {
        pageCount += 1;
        // limit: 2 turns per page forces multi-page cursor resolution across turns.
        const page = pageThreadReplay(instrumentedReplay, { limit: 2, before });
        collectedCount += page.entries.length;
        if (!page.pagination.hasPreviousPage || !page.pagination.previousCursor) break;
        before = page.pagination.previousCursor;
      }
      return { replay, extractionReads, pagingEntryReads, collectedCount, pageCount };
    };

    const m1 = measureInterleaved(8, 16);
    const m2 = measureInterleaved(16, 32);
    expect(m1.pageCount).toBe(4);
    expect(m2.pageCount).toBe(8);
    expect(m1.collectedCount).toBe(8 * 16 * 2);
    expect(m2.collectedCount).toBe(16 * 32 * 2);
    expect(m1.extractionReads).toBeGreaterThan(0);
    expect(m1.pagingEntryReads).toBeGreaterThan(0);
    expect(m2.extractionReads).toBeLessThanOrEqual(m1.extractionReads * 4.2);
    expect(m2.pagingEntryReads).toBeLessThanOrEqual(m1.pagingEntryReads * 4.2);
  });
});
