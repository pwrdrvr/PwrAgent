import fc from "fast-check";
import { rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { OpenAIDecisionsUsageBatcher } from "../openai-decisions/openai-decisions-usage-batcher";
import { buildOpenAIDecisionsUsageLine } from "../openai-decisions/openai-decisions-service";
import {
  FACTORY_DECISIONS_USAGE_CALLER,
  FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
} from "../factory/factory-review-coverage-runtime";
import { FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID } from "../factory/factory-review-triage-runtime";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { readUsageActivityInPieces } from "../../renderer/src/features/federation-activity/usage-activity-pieces";
import { summarizeUsageActivity } from "../../renderer/src/features/federation-activity/usage-activity-summary";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const HOUR_MS = 3_600_000;
const BASE_HOUR = Math.ceil(Date.UTC(2026, 10, 15, 12, 0, 0) / HOUR_MS) * HOUR_MS;

function makeHydrationTurnLine(threadId: string, index: number, tokens = 1_000): ThreadUsageLineRecord {
  const ts = BASE_HOUR + index * 10_000;
  return {
    usageLineId: `codex:${threadId}:turn-${index}:hydration`,
    provider: "openai",
    backend: "codex",
    threadId,
    turnId: `turn-${index}`,
    scope: "turn",
    source: "hydration",
    status: "finalized",
    turnUsageAttributed: true,
    createdAt: ts,
    startedAt: ts,
    completedAt: ts + 1_000,
    model: "gpt-5.4",
    inputTokens: tokens,
    cachedInputTokens: Math.floor(tokens / 2),
    uncachedInputTokens: tokens - Math.floor(tokens / 2),
    outputTokens: 100,
    reasoningOutputTokens: 0,
    totalTokens: tokens + 100,
    currency: "USD",
    priceStatus: "priced",
    uncachedInputCostMicros: 100,
    cachedInputCostMicros: 50,
    outputCostMicros: 20,
    totalCostMicros: 170,
  };
}

function makeLiveTurnLine(threadId: string, index: number, tokens = 800): ThreadUsageLineRecord {
  const ts = BASE_HOUR + index * 10_000;
  return {
    usageLineId: `codex:${threadId}:turn-${index}:live-token-usage`,
    provider: "openai",
    backend: "codex",
    threadId,
    turnId: `turn-${index}`,
    scope: "turn",
    source: "live",
    status: "pending",
    turnUsageAttributed: true,
    createdAt: ts,
    startedAt: ts,
    model: "gpt-5.4",
    inputTokens: tokens,
    cachedInputTokens: 0,
    uncachedInputTokens: tokens,
    outputTokens: 50,
    reasoningOutputTokens: 0,
    totalTokens: tokens + 50,
    currency: "USD",
    priceStatus: "priced",
    uncachedInputCostMicros: 80,
    cachedInputCostMicros: 0,
    outputCostMicros: 10,
    totalCostMicros: 90,
  };
}

function makeFactoryDecisionLine(params: {
  decisionId: string;
  ts: number;
  inputTokens: number;
  cachedTokens: number;
  id: string;
}): ThreadUsageLineRecord {
  return buildOpenAIDecisionsUsageLine({
    caller: FACTORY_DECISIONS_USAGE_CALLER,
    decisionId: params.decisionId,
    version: 1,
    attempt: {
      status: 200,
      model: "gpt-6-luna",
      usage: {
        input_tokens: params.inputTokens,
        input_tokens_details: { cached_tokens: params.cachedTokens },
        output_tokens: 1,
      },
    },
    accountKey: "acct-mbt-factory",
    now: params.ts,
    fallbackId: params.id,
  });
}

describe("usage collection and reporting MBT and scaling regressions", () => {
  // Pinned counterexample: repeat replay of an unchanged thread with previously
  // superseded live rows must write zero WAL bytes and zero rows changed.
  it("writes zero WAL bytes on repeat hydration replay, even when live rows were previously superseded", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("usage-replay-repeat-");
    const db = StateDb.open(fixture.dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      const liveLines = Array.from({ length: 20 }, (_, i) => makeLiveTurnLine("thread-replay", i));
      const hydrationLines = Array.from({ length: 20 }, (_, i) => makeHydrationTurnLine("thread-replay", i));

      await store.upsertThreadUsageLines({ lines: liveLines });

      const firstReplay = await measureSqliteWrites(() =>
        store.upsertThreadUsageLines({ lines: hydrationLines, fromReplay: true }),
      );
      expect(firstReplay.writes.commits).toBe(1);
      expect(firstReplay.writes.rowsChanged).toBeGreaterThan(0);

      // Repeat hydration replay of the exact same unchanged 20-turn thread.
      const repeatReplay = await measureSqliteWrites(() =>
        store.upsertThreadUsageLines({ lines: hydrationLines, fromReplay: true }),
      );
      expect(repeatReplay.writes.rowsChanged).toBe(0);
      expect(repeatReplay.writes.walBytes).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      db.close();
      rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  });

  // Pinned counterexample: OpenAIDecisionsUsageBatcher must not merge requests
  // across 15-minute/hour/midnight boundaries, or a single straddling batch
  // loses 49 contained calls on Today and leaks unrolled rows across piece cuts.
  it("never drops or unrolls batched Factory calls across hour boundaries", async () => {
    const db = openInMemoryStateDb();
    try {
      const store = new SqliteOverlayStore(db);
      const batcher = new OpenAIDecisionsUsageBatcher({
        write: async (lines) => { await store.upsertThreadUsageLines({ lines }); },
        flushAtCount: 50,
        flushAfterMs: 60_000,
      });
      const expectedAfterCalls: ThreadUsageLineRecord[] = [];
      for (let i = 0; i < 50; i += 1) {
        const ts = i === 0 ? BASE_HOUR - 5_000 : BASE_HOUR + 5_000 + i;
        const line = makeFactoryDecisionLine({
          decisionId: FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID,
          ts,
          inputTokens: 100,
          cachedTokens: 0,
          id: `boundary-${i}`,
        });
        if (ts >= BASE_HOUR) expectedAfterCalls.push(line);
        batcher.add({ decisionId: FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID, version: 1 }, line);
      }
      await batcher.flush();

      // Turn-less OpenAI Decisions batches must not insert dead thread_usage_turns rows.
      const turnRows = db.raw
        .prepare("SELECT COUNT(*) AS n FROM thread_usage_turns WHERE backend = 'system'")
        .get() as { n: number };
      expect(turnRows.n).toBe(0);

      // Window starting at BASE_HOUR must contain all 49 calls after the boundary.
      const after = await store.readUsageActivity({ from: BASE_HOUR, to: BASE_HOUR + HOUR_MS });
      const afterSummary = summarizeUsageActivity(
        after.rows.map((r) => ({ ...r, owner: "local", target: { scope: "local" as const } })),
        BASE_HOUR,
        BASE_HOUR + HOUR_MS,
      );
      expect(afterSummary.boundary).toBe(0);
      expect(afterSummary.contained).toBe(1);
      expect(afterSummary.groups[0]?.rows[0]?.rollup).toMatchObject({
        kind: "factory-review-triage",
        count: 49,
      });
      expect(afterSummary.groups[0]?.cost).toBe(
        expectedAfterCalls.reduce((sum, l) => sum + l.totalCostMicros, 0),
      );

      // Multi-piece read split directly on BASE_HOUR must preserve rollups in both pieces.
      const pieces = await readUsageActivityInPieces(
        async (win) => ({ ...(await store.readUsageActivity(win)), readAt: BASE_HOUR + HOUR_MS, rateLimits: [] }),
        { from: BASE_HOUR - HOUR_MS, to: BASE_HOUR + HOUR_MS },
        { maxSpan: HOUR_MS },
      );
      expect(pieces.rows.every((row) => row.rollup !== undefined)).toBe(true);
      const fullSummary = summarizeUsageActivity(
        pieces.rows.map((r) => ({ ...r, owner: "local", target: { scope: "local" as const } })),
        BASE_HOUR - HOUR_MS,
        BASE_HOUR + HOUR_MS,
      );
      expect(fullSummary.boundary).toBe(0);
      const totalRolledCalls = fullSummary.groups
        .flatMap((g) => g.rows)
        .reduce((sum, r) => sum + (r.rollup?.count ?? 0), 0);
      expect(totalRolledCalls).toBe(50);
    } finally {
      db.close();
    }
  });

  // Pinned counterexample: unrelated SQLite writes must not bust readUsageActivity
  // cache, multi-window reads must not evict each other, and relevant local or
  // external writes must invalidate immediately.
  it("preserves Usage Activity cache across unrelated writes and invalidates on relevant local or external writes", async () => {
    const fixture = createTempStateDb("usage-activity-cache-");
    const db = StateDb.open(fixture.dbPath);
    const peerDb = StateDb.open(fixture.dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      const peerStore = new SqliteOverlayStore(peerDb);
      await store.upsertThreadUsageLines({ lines: [makeHydrationTurnLine("thread-cache", 0)] });

      const spy = vi.spyOn(
        store as unknown as { materializeUsageActivity: (req: { from: number; to: number }) => unknown },
        "materializeUsageActivity",
      );

      const w1 = { from: BASE_HOUR - HOUR_MS, to: BASE_HOUR + HOUR_MS };
      const w2 = { from: BASE_HOUR, to: BASE_HOUR + 2 * HOUR_MS };

      await store.readUsageActivity(w1);
      await store.readUsageActivity(w2);
      expect(spy).toHaveBeenCalledTimes(2);

      // Both windows stay warm in the multi-window LRU.
      await store.readUsageActivity(w1);
      await store.readUsageActivity(w2);
      expect(spy).toHaveBeenCalledTimes(2);

      // Unrelated writes to meta and directory_overlay must NOT bust the cache.
      db.raw.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('unrelated-key', 'v1')").run();
      db.raw.prepare(
        "INSERT OR REPLACE INTO directory_overlay(directory_key, payload) VALUES ('/tmp/unrelated-dir', '{}')",
      ).run();
      await store.readUsageActivity(w1);
      await store.readUsageActivity(w2);
      expect(spy).toHaveBeenCalledTimes(2);

      // Relevant local raw SQL write to thread_usage_titles invalidates immediately.
      db.raw.prepare(
        "INSERT OR REPLACE INTO thread_usage_titles(identity_key, title) VALUES (?, ?)",
      ).run("codex:thread-cache", "Updated Title");
      const afterTitle = await store.readUsageActivity(w1);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(afterTitle.rows[0]?.title).toBe("Updated Title");

      // External connection write invalidates via PRAGMA data_version.
      await peerStore.upsertThreadUsageLines({ lines: [makeHydrationTurnLine("thread-cache", 1)] });
      const afterPeer = await store.readUsageActivity(w1);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(afterPeer.rows).toHaveLength(2);
    } finally {
      peerDb.close();
      db.close();
      rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  });

  // Model-based differential test across OpenAIDecisionsUsageBatcher,
  // SqliteOverlayStore, readUsageActivityInPieces, and summarizeUsageActivity.
  it("matches exact per-call oracle across clock boundaries, multi-piece reads, and unrelated writes", async () => {
    type CallSpec = {
      kind: "coverage" | "triage";
      offsetMs: number;
      inputTokens: number;
      cachedTokens: number;
    };
    const callArb: fc.Arbitrary<CallSpec> = fc.record({
      kind: fc.constantFrom("coverage" as const, "triage" as const),
      // Spans 3 hours including exact hour and 15-minute boundaries.
      offsetMs: fc.oneof(
        fc.constantFrom(-1, 0, 1, -5_000, 5_000, 900_000 - 1, 900_000, HOUR_MS - 1, HOUR_MS),
        fc.integer({ min: -HOUR_MS + 1, max: 2 * HOUR_MS - 1 }),
      ),
      inputTokens: fc.integer({ min: 50, max: 20_000 }),
      cachedTokens: fc.integer({ min: 0, max: 10_000 }),
    });

    const scenarioArb = fc.array(
      fc.oneof(
        { weight: 6, arbitrary: callArb.map((call) => ({ op: "call" as const, call })) },
        { weight: 1, arbitrary: fc.constant({ op: "flush" as const }) },
        { weight: 1, arbitrary: fc.constant({ op: "unrelatedWrite" as const }) },
      ),
      { minLength: 2, maxLength: 35, size: "max" },
    );

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (steps) => {
        const db = openInMemoryStateDb();
        try {
          const store = new SqliteOverlayStore(db);
          const batcher = new OpenAIDecisionsUsageBatcher({
            write: async (lines) => { await store.upsertThreadUsageLines({ lines }); },
            flushAtCount: 7,
            flushAfterMs: 60_000,
          });
          const oracle: Array<{ kind: "coverage" | "triage"; ts: number; line: ThreadUsageLineRecord }> = [];
          let seq = 0;

          for (const step of steps) {
            if (step.op === "call") {
              const decisionId = step.call.kind === "coverage"
                ? FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID
                : FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID;
              const ts = BASE_HOUR + step.call.offsetMs;
              const cached = Math.min(step.call.inputTokens, step.call.cachedTokens);
              const line = makeFactoryDecisionLine({
                decisionId,
                ts,
                inputTokens: step.call.inputTokens,
                cachedTokens: cached,
                id: `mbt-${seq++}`,
              });
              oracle.push({ kind: step.call.kind, ts, line });
              batcher.add({ decisionId, version: 1 }, line);
            } else if (step.op === "flush") {
              await batcher.flush();
            } else {
              db.raw.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('mbt-noise', ?)").run(String(seq++));
            }
          }
          await batcher.flush();

          // Verify zero dead thread_usage_turns rows for turn-less decisions batches.
          const turns = db.raw
            .prepare("SELECT COUNT(*) AS n FROM thread_usage_turns WHERE backend = 'system'")
            .get() as { n: number };
          expect(turns.n).toBe(0);

          // Check both a full multi-piece read (3 x 1-hour pieces) and the middle 1-hour window.
          const windows: Array<{ from: number; to: number; maxSpan: number }> = [
            { from: BASE_HOUR - HOUR_MS, to: BASE_HOUR + 2 * HOUR_MS, maxSpan: HOUR_MS },
            { from: BASE_HOUR, to: BASE_HOUR + HOUR_MS, maxSpan: HOUR_MS },
          ];
          for (const win of windows) {
            const response = await readUsageActivityInPieces(
              async (piece) => ({ ...(await store.readUsageActivity(piece)), readAt: win.to, rateLimits: [] }),
              { from: win.from, to: win.to },
              { maxSpan: win.maxSpan },
            );
            // Every returned system helper row in a clock-aligned window must stay rolled up.
            expect(response.rows.every((row) => row.rollup !== undefined)).toBe(true);
            const summary = summarizeUsageActivity(
              response.rows.map((r) => ({ ...r, owner: "local", target: { scope: "local" as const } })),
              win.from,
              win.to,
            );
            expect(summary.boundary).toBe(0);

            const expected = oracle.filter((entry) => entry.ts >= win.from && entry.ts < win.to);
            const expectedCost = expected.reduce((sum, entry) => sum + entry.line.totalCostMicros, 0);
            const expectedTokens = expected.reduce((sum, entry) => sum + entry.line.inputTokens, 0);
            const actualCost = summary.groups.reduce((sum, group) => sum + group.cost, 0);
            const actualTokens = summary.groups.reduce(
              (sum, group) => sum + group.uncached + group.cached,
              0,
            );
            const actualCalls = summary.groups
              .flatMap((group) => group.rows)
              .reduce((sum, row) => sum + (row.rollup?.count ?? 0), 0);

            expect({ actualCalls, actualCost, actualTokens }).toEqual({
              actualCalls: expected.length,
              actualCost: expectedCost,
              actualTokens: expectedTokens,
            });
          }
        } finally {
          db.close();
        }
      }),
      { numRuns: 5 },
    );
  });
});
