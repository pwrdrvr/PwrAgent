import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { CURRENT_STATE_DB_USER_VERSION, StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, openFreshStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const EPOCH = Date.UTC(2026, 10, 1, 12, 0, 0);

function walCommitFrameCount(wal: Buffer): number {
  let commits = 0;
  if (wal.length >= 32) {
    const frameSize = wal.readUInt32BE(8) + 24;
    for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
      if (wal.readUInt32BE(offset + 4) !== 0) commits += 1;
    }
  }
  return commits;
}

function writtenWalPages(wal: Buffer): number[] {
  const pages: number[] = [];
  if (wal.length >= 32) {
    const frameSize = wal.readUInt32BE(8) + 24;
    for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
      pages.push(wal.readUInt32BE(offset));
    }
  }
  return pages;
}

function makeLine(
  id: string,
  overrides: Partial<ThreadUsageLineRecord> = {},
): ThreadUsageLineRecord {
  return {
    usageLineId: id,
    provider: "openai",
    backend: "codex",
    threadId: "root-thread",
    turnId: `turn-${id}`,
    source: "live",
    scope: "turn",
    status: "pending",
    createdAt: EPOCH,
    model: "gpt-5.5",
    inputTokens: 100,
    cachedInputTokens: 20,
    uncachedInputTokens: 80,
    outputTokens: 30,
    reasoningOutputTokens: 5,
    totalTokens: 130,
    currency: "USD",
    priceStatus: "priced",
    pricingBasis: "provider-reported",
    uncachedInputCostMicros: 80,
    cachedInputCostMicros: 20,
    outputCostMicros: 30,
    totalCostMicros: 130,
    ...overrides,
  };
}

describe("thread_usage_lines v90 index and trigger cleanup", () => {
  it("drops idx_thread_usage_lines_identity, keeps root writes out of partial parent indexes, and preserves search plans", async () => {
    const fixture = createTempStateDb("usage-v90-parent-partial-");
    const db = openFreshStateDb(fixture.dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      expect(
        db.raw.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_thread_usage_lines_identity'").get(),
      ).toBeUndefined();

      const parentSql = db.raw
        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_thread_usage_lines_parent'")
        .get() as { sql: string } | undefined;
      const summaryParentSql = db.raw
        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_thread_usage_lines_summary_parent'")
        .get() as { sql: string } | undefined;
      expect(parentSql?.sql).toContain("parent_thread_id IS NOT NULL");
      expect(summaryParentSql?.sql).toContain("parent_thread_id IS NOT NULL");

      // Root-thread writes must leave both parent indexes completely empty.
      await store.upsertThreadUsageLines({
        lines: Array.from({ length: 8 }, (_, index) => makeLine(`root-${index}`)),
      });
      const rootParentStats = db.raw.prepare(
        "SELECT name, ncell FROM dbstat WHERE name IN ('idx_thread_usage_lines_parent', 'idx_thread_usage_lines_summary_parent') ORDER BY name",
      ).all() as Array<{ name: string; ncell: number }>;
      expect(rootParentStats.every((row) => row.ncell === 0)).toBe(true);

      // Child-thread writes populate both partial parent indexes.
      await store.upsertThreadUsageLines({
        lines: [makeLine("child-0", { threadId: "child-thread", parentThreadId: "root-thread" })],
      });
      const childParentStats = db.raw.prepare(
        "SELECT name, ncell FROM dbstat WHERE name IN ('idx_thread_usage_lines_parent', 'idx_thread_usage_lines_summary_parent') ORDER BY name",
      ).all() as Array<{ name: string; ncell: number }>;
      expect(childParentStats.every((row) => row.ncell === 1)).toBe(true);

      // Thread search lookup on (backend, thread_id) uses idx_thread_usage_lines_turn prefix.
      const searchPlan = (db.raw.prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM thread_usage_lines WHERE backend = ? AND thread_id = ? LIMIT 1",
      ).all("codex", "root-thread") as Array<{ detail: string }>).map((row) => row.detail);
      expect(searchPlan.some((detail) => detail.includes("idx_thread_usage_lines_turn"))).toBe(true);
      expect(searchPlan.some((detail) => /\bSCAN thread_usage_lines\b/.test(detail))).toBe(false);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });

  it("skips thread_pricing_summary_delta_update on updated_at-only and non-summary updates while preserving summary oracle", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("usage-v90-trigger-guard-");
    const db = openFreshStateDb(fixture.dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      db.raw.pragma("wal_autocheckpoint = 0");
      await store.upsertThreadUsageLine({ line: makeLine("line-1") });

      const summaryPages = new Set(
        (db.raw.prepare(
          "SELECT pageno FROM dbstat WHERE name IN ('thread_pricing_summaries', 'sqlite_autoindex_thread_pricing_summaries_1', 'idx_thread_pricing_summaries_thread')",
        ).all() as Array<{ pageno: number }>).map(({ pageno }) => pageno),
      );
      expect(summaryPages.size).toBeGreaterThan(0);

      // Pure updated_at touch must not dirty any thread_pricing_summaries page.
      db.raw.pragma("wal_checkpoint(TRUNCATE)");
      const touchWrites = await measureSqliteWrites(() => {
        db.raw.prepare("UPDATE thread_usage_lines SET updated_at = ? WHERE usage_line_id = 'line-1'").run(EPOCH + 5_000);
      });
      const touchPages = writtenWalPages(readFileSync(`${fixture.dbPath}-wal`));
      expect(touchWrites.writes.commits).toBe(1);
      expect(touchPages.filter((page) => summaryPages.has(page))).toEqual([]);

      // Multi-column UPDATE that leaves summary-relevant columns unchanged (e.g. pending -> finalized + updated_at)
      // must also skip firing the summary delta trigger.
      db.raw.pragma("wal_checkpoint(TRUNCATE)");
      db.raw.prepare(
        "UPDATE thread_usage_lines SET status = 'finalized', completed_at = ?, updated_at = ?, total_tokens = total_tokens WHERE usage_line_id = 'line-1'",
      ).run(EPOCH + 6_000, EPOCH + 6_000);
      const nonSummaryPages = writtenWalPages(readFileSync(`${fixture.dbPath}-wal`));
      expect(nonSummaryPages.filter((page) => summaryPages.has(page))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });

  it("maintains exact thread_pricing_summaries oracle parity across random summary and non-summary mutations", async () => {
    const db = openInMemoryStateDb();
    try {
      const store = new SqliteOverlayStore(db);
      const checkOracle = () => {
        const expected = db.raw.prepare(`
          SELECT provider, backend, COALESCE(parent_thread_id, thread_id) AS thread_id, currency,
            COUNT(*) AS usage_line_count,
            SUM(price_status = 'priced') AS priced_usage_line_count,
            SUM(price_status != 'priced') AS unpriced_usage_line_count,
            SUM(input_tokens) AS input_tokens,
            SUM(cached_input_tokens) AS cached_input_tokens,
            SUM(uncached_input_tokens) AS uncached_input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(reasoning_output_tokens) AS reasoning_output_tokens,
            SUM(total_tokens) AS total_tokens,
            SUM(CASE WHEN price_status = 'priced' THEN total_cost_micros ELSE 0 END) AS total_cost_micros
          FROM thread_usage_lines
          WHERE status != 'superseded'
          GROUP BY provider, backend, COALESCE(parent_thread_id, thread_id), currency
          ORDER BY provider, backend, COALESCE(parent_thread_id, thread_id), currency
        `).all();
        const actual = db.raw.prepare(`
          SELECT provider, backend, thread_id, currency,
            usage_line_count, priced_usage_line_count, unpriced_usage_line_count,
            input_tokens, cached_input_tokens, uncached_input_tokens,
            output_tokens, reasoning_output_tokens, total_tokens, total_cost_micros
          FROM thread_pricing_summaries
          ORDER BY provider, backend, thread_id, currency
        `).all();
        expect(actual).toEqual(expected);
      };

      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              kind: fc.constantFrom("touch", "finalize", "tokens", "reprice", "supersede", "revive", "reparent"),
              delta: fc.integer({ min: 1, max: 50 }),
            }),
            { minLength: 5, maxLength: 12 },
          ),
          async (ops) => {
            db.raw.exec("DELETE FROM thread_usage_lines; DELETE FROM thread_usage_turns; DELETE FROM thread_pricing_summaries;");
            await store.upsertThreadUsageLines({
              lines: [
                makeLine("root-a", { threadId: "root-a" }),
                makeLine("child-a", { threadId: "child-a", parentThreadId: "root-a" }),
                makeLine("root-b", { threadId: "root-b" }),
              ],
            });
            checkOracle();
            let tick = EPOCH + 1_000;
            for (const op of ops) {
              tick += 1_000;
              if (op.kind === "touch") {
                db.raw.prepare("UPDATE thread_usage_lines SET updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              } else if (op.kind === "finalize") {
                db.raw.prepare("UPDATE thread_usage_lines SET status = CASE WHEN status = 'superseded' THEN 'superseded' ELSE 'finalized' END, updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              } else if (op.kind === "tokens") {
                db.raw.prepare("UPDATE thread_usage_lines SET output_tokens = output_tokens + ?, total_tokens = total_tokens + ?, total_cost_micros = total_cost_micros + ?, updated_at = ? WHERE usage_line_id = 'child-a'").run(op.delta, op.delta, op.delta, tick);
              } else if (op.kind === "reprice") {
                db.raw.prepare("UPDATE thread_usage_lines SET price_status = CASE WHEN price_status = 'priced' THEN 'unpriced' ELSE 'priced' END, updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              } else if (op.kind === "supersede") {
                db.raw.prepare("UPDATE thread_usage_lines SET status = 'superseded', updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              } else if (op.kind === "revive") {
                db.raw.prepare("UPDATE thread_usage_lines SET status = 'pending', updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              } else {
                db.raw.prepare("UPDATE thread_usage_lines SET parent_thread_id = CASE WHEN parent_thread_id = 'root-a' THEN 'root-b' ELSE 'root-a' END, updated_at = ? WHERE usage_line_id = 'child-a'").run(tick);
              }
              checkOracle();
            }
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      db.close();
    }
  });

  it("eliminates full-table and unbounded open-index scans on readUsageActivity as finalized and live history grow 10x", async () => {
    const measureScan = async (historyCount: number) => {
      const db = openInMemoryStateDb();
      try {
        const store = new SqliteOverlayStore(db);
        const insertTurn = db.raw.prepare(`INSERT INTO thread_usage_turns
          (usage_turn_id, provider, backend, thread_id, started_at, completed_at, observed_at, updated_at)
          VALUES (?, 'openai', 'codex', ?, ?, ?, ?, ?)`);
        const insertLine = db.raw.prepare(`INSERT INTO thread_usage_lines
          (usage_line_id, usage_turn_id, backend, thread_id, parent_thread_id, provider, source, source_item_id,
           scope, status, created_at, completed_at, updated_at, input_tokens, cached_input_tokens,
           uncached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
           price_status, currency, uncached_input_cost_micros, cached_input_cost_micros,
           output_cost_micros, total_cost_micros)
          VALUES (?, ?, 'codex', ?, ?, 'openai', 'live', ?, ?, ?, ?, ?, ?,
            10, 2, 8, 3, 1, 13, 'priced', 'USD', 8, 2, 3, 13)`);
        db.raw.transaction(() => {
          // Seed a realistic mix of historical finalized turns, historical completed live root turns
          // (thread_usage_lines.completed_at IS NULL, thread_usage_turns.completed_at < EPOCH), and
          // historical live child turns (both completed_at NULL, updated_at < EPOCH).
          for (let i = 0; i < historyCount; i++) {
            const ts = EPOCH - (i + 120) * 60_000;
            const kind = i % 3;
            if (kind === 0) {
              insertLine.run(`hist-fin-${i}`, null, `thread-${i}`, null, `hist-fin-${i}`, "turn", "finalized", ts, ts + 1_000, ts + 1_000);
            } else if (kind === 1) {
              const turnId = `hist-live-turn-${i}`;
              insertTurn.run(turnId, `thread-${i}`, ts, ts + 1_000, ts, ts + 1_000);
              insertLine.run(`hist-live-${i}`, turnId, `thread-${i}`, null, `hist-live-${i}`, "turn", "pending", ts, null, ts + 500);
            } else {
              const turnId = `hist-child-turn-${i}`;
              insertTurn.run(turnId, `child-${i}`, ts, null, ts, ts + 500);
              insertLine.run(`hist-child-${i}`, turnId, `child-${i}`, `parent-${i}`, `hist-child-${i}`, "turn", "pending", ts, null, ts + 500);
            }
          }
          insertLine.run("in-window", null, "active-thread", null, "in-window", "turn", "finalized", EPOCH + 1_000, EPOCH + 2_000, EPOCH + 2_000);
          insertLine.run("open-live", null, "live-thread", null, "open-live", "turn", "pending", EPOCH - 60_000, null, EPOCH + 3_000);
          insertTurn.run("span-turn", "span-thread", EPOCH - 86_400_000, EPOCH + 5_000, EPOCH, EPOCH);
          insertLine.run("span-line", "span-turn", "span-thread", null, "span-line", "turn", "pending", EPOCH - 86_400_000, EPOCH - 86_400_000, EPOCH - 86_400_000);
          // Cross-identity late completion: line updated_at < EPOCH and thread_id differs from turn's thread_id,
          // while turn.completed_at >= EPOCH (requires idx_thread_usage_lines_completion_turn branch).
          insertTurn.run("cross-id-turn", "owner-thread", EPOCH - 120_000, EPOCH + 4_000, EPOCH - 120_000, EPOCH + 4_000);
          insertLine.run("cross-id-line", "cross-id-turn", "reassigned-thread", null, "cross-id-line", "turn", "pending", EPOCH - 120_000, null, EPOCH - 60_000);
        })();

        const plans: string[][] = [];
        const prepare = db.raw.prepare.bind(db.raw);
        let candidateRowCount = -1;
        vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
          const stmt = prepare(sql);
          if (/LIMIT 5001/.test(sql)) {
            const all = stmt.all.bind(stmt);
            vi.spyOn(stmt, "all").mockImplementation((...args: unknown[]) => {
              plans.push(
                (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((row) => row.detail),
              );
              // Measure the exact candidate_line_rowids cardinality produced by the dispatched SQL.
              const windowedIndex = sql.indexOf("windowed AS MATERIALIZED");
              expect(windowedIndex).toBeGreaterThan(0);
              const candidateSql = `${sql.slice(0, windowedIndex).replace(/,\s*$/, "")}\nSELECT COUNT(*) AS n FROM candidate_line_rowids`;
              const bindParam = (args[0] ?? {}) as Record<string, unknown>;
              candidateRowCount = (prepare(candidateSql).get({ from: bindParam.from }) as { n: number }).n;
              return all(...args);
            });
          }
          return stmt;
        });

        const snapshot = await store.readUsageActivity({ from: EPOCH, to: EPOCH + 10_000 });
        expect(snapshot.rows.map((row) => row.line.usageLineId).sort()).toEqual([
          "cross-id-line",
          "in-window",
          "open-live",
          "span-line",
        ]);
        expect(plans).toHaveLength(1);
        const plan = plans[0]!;
        expect(plan.some((d) => d.includes("SEARCH thread_usage_lines USING INDEX idx_thread_usage_lines_activity_completed"))).toBe(true);
        expect(plan.some((d) => d.includes("SEARCH thread_usage_lines USING INDEX idx_thread_usage_lines_activity_open (updated_at>?)"))).toBe(true);
        expect(plan.some((d) => d.includes("SEARCH thread_usage_turns USING COVERING INDEX idx_thread_usage_turns_activity_completed (completed_at>?)"))).toBe(true);
        expect(plan.some((d) => /\bSCAN (?:thread_usage_lines|l)\b/.test(d))).toBe(false);
        expect(plan.some((d) => /\bSCAN (?:thread_usage_turns|t)\b/.test(d))).toBe(false);
        return candidateRowCount;
      } finally {
        vi.restoreAllMocks();
        db.close();
      }
    };

    const candidates2k = await measureScan(2_000);
    const candidates20k = await measureScan(20_000);
    // Candidate set stays strictly bounded to in-window rows regardless of 10x finalized + live history growth.
    expect(candidates2k).toBe(4);
    expect(candidates20k).toBe(4);
  });

  it("matches the full-table-scan oracle for readUsageActivity across randomized ledger shapes", async () => {
    const db = openInMemoryStateDb();
    try {
      const store = new SqliteOverlayStore(db);
      const insertTurn = db.raw.prepare(`INSERT INTO thread_usage_turns
        (usage_turn_id, provider, backend, thread_id, started_at, completed_at, observed_at, updated_at)
        VALUES (@turnId, 'openai', 'codex', @threadId, @startedAt, @completedAt, @observedAt, @updatedAt)`);
      const insertLine = db.raw.prepare(`INSERT INTO thread_usage_lines
        (usage_line_id, usage_turn_id, backend, thread_id, parent_thread_id, provider, source, source_item_id,
         scope, status, created_at, completed_at, updated_at, input_tokens, cached_input_tokens,
         uncached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         price_status, currency, uncached_input_cost_micros, cached_input_cost_micros,
         output_cost_micros, total_cost_micros)
        VALUES (@id, @turnId, 'codex', @threadId, @parentId, 'openai', @source, @sourceItemId,
          @scope, @status, @createdAt, @completedAt, @updatedAt, 10, 2, 8, 3, 1, 13,
          'priced', 'USD', 8, 2, 3, 13)`);
      const window = { from: EPOCH, to: EPOCH + 10_000 };

      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              kind: fc.constantFrom("finalized", "live-root", "live-child", "monitor-helper", "superseded", "span-turn"),
              startOffset: fc.integer({ min: -30_000, max: 20_000 }),
              endOffset: fc.integer({ min: -30_000, max: 20_000 }),
              updateOffset: fc.integer({ min: -30_000, max: 20_000 }),
              hasTurnCompleted: fc.boolean(),
            }),
            { minLength: 4, maxLength: 20 },
          ),
          async (specs) => {
            db.raw.exec("DELETE FROM thread_usage_lines; DELETE FROM thread_usage_turns;");
            db.raw.transaction(() => {
              specs.forEach((spec, i) => {
                const id = `row-${i}`;
                const createdAt = EPOCH + spec.startOffset;
                const endAt = Math.max(createdAt, EPOCH + spec.endOffset);
                const updatedAt = EPOCH + spec.updateOffset;
                if (spec.kind === "finalized") {
                  insertLine.run({ id, turnId: null, threadId: `t-${i}`, parentId: null, source: "hydration", sourceItemId: id, scope: "turn", status: "finalized", createdAt, completedAt: endAt, updatedAt });
                } else if (spec.kind === "live-root" || spec.kind === "live-child") {
                  const turnId = `turn-${i}`;
                  const threadId = `t-${i}`;
                  insertTurn.run({ turnId, threadId, startedAt: createdAt, completedAt: spec.hasTurnCompleted ? endAt : null, observedAt: createdAt, updatedAt });
                  insertLine.run({ id, turnId, threadId, parentId: spec.kind === "live-child" ? "parent-0" : null, source: "live", sourceItemId: id, scope: "turn", status: "pending", createdAt, completedAt: null, updatedAt });
                } else if (spec.kind === "monitor-helper") {
                  insertLine.run({ id, turnId: null, threadId: `h-${i}`, parentId: "parent-0", source: "monitor", sourceItemId: `system:title:${i}`, scope: "monitor", status: "finalized", createdAt, completedAt: spec.hasTurnCompleted ? endAt : null, updatedAt });
                } else if (spec.kind === "superseded") {
                  insertLine.run({ id, turnId: null, threadId: `t-${i}`, parentId: null, source: "live", sourceItemId: id, scope: "turn", status: "superseded", createdAt, completedAt: endAt, updatedAt });
                } else {
                  const turnId = `span-${i}`;
                  const threadId = `t-${i}`;
                  insertTurn.run({ turnId, threadId, startedAt: createdAt, completedAt: endAt, observedAt: createdAt, updatedAt });
                  insertLine.run({ id, turnId, threadId, parentId: null, source: "live", sourceItemId: id, scope: "turn", status: "pending", createdAt, completedAt: EPOCH - 50_000, updatedAt: EPOCH - 50_000 });
                }
              });
            })();

            const actual = await store.readUsageActivity(window);
            const oracle = db.raw.prepare(`
              SELECT l.usage_line_id,
                (l.scope = 'monitor' AND l.status = 'finalized'
                  AND COALESCE(l.source_item_id, '') LIKE 'system:%'
                  AND COALESCE(t.started_at, l.created_at) >= @from
                  AND COALESCE(t.completed_at, l.completed_at, l.created_at) < @to) AS is_helper
              FROM thread_usage_lines l
              LEFT JOIN thread_usage_turns t ON t.usage_turn_id = l.usage_turn_id
              WHERE l.status != 'superseded'
                AND COALESCE(t.started_at, l.created_at) < @to
                AND CASE
                  WHEN COALESCE(t.completed_at, l.completed_at,
                    CASE WHEN l.scope = 'monitor' AND l.status = 'finalized' THEN l.created_at END) IS NULL
                  THEN l.updated_at >= @from
                  ELSE COALESCE(t.completed_at, l.completed_at,
                    CASE WHEN l.scope = 'monitor' AND l.status = 'finalized' THEN l.created_at END) >= @from
                END
              ORDER BY l.updated_at DESC, l.usage_line_id
            `).all(window) as Array<{ usage_line_id: string; is_helper: number }>;

            const expectedDirectIds = oracle.filter((row) => row.is_helper === 0).map((row) => row.usage_line_id);
            const expectedHelperCount = oracle.filter((row) => row.is_helper === 1).length;
            const actualDirectIds = actual.rows.filter((row) => !row.rollup).map((row) => row.line.usageLineId);
            const actualHelperCount = actual.rows
              .filter((row) => row.rollup)
              .reduce((sum, row) => sum + (row.rollup?.count ?? 0), 0);
            expect(actualDirectIds).toEqual(expectedDirectIds);
            expect(actualHelperCount).toBe(expectedHelperCount);
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      db.close();
    }
  });

  it("upgrades v89 and converges v91+ cross-branch profiles in one commit with zero reopen writes", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    for (const startVersion of [89, CURRENT_STATE_DB_USER_VERSION + 1]) {
      const fixture = createTempStateDb(`usage-v90-upgrade-${startVersion}-`);
      let db = openFreshStateDb(fixture.dbPath);
      try {
        db.raw.exec(`
          CREATE INDEX idx_thread_usage_lines_identity ON thread_usage_lines(backend, thread_id);
          DROP INDEX idx_thread_usage_lines_parent;
          CREATE INDEX idx_thread_usage_lines_parent ON thread_usage_lines(provider, backend, parent_thread_id, created_at DESC);
          DROP INDEX idx_thread_usage_lines_summary_parent;
          CREATE INDEX idx_thread_usage_lines_summary_parent ON thread_usage_lines(provider, backend, currency, parent_thread_id) WHERE status != 'superseded';
          DROP INDEX idx_thread_usage_lines_activity_completed;
          DROP INDEX idx_thread_usage_lines_activity_open;
          DROP INDEX idx_thread_usage_turns_activity_completed;
          DROP TRIGGER thread_pricing_summary_delta_update;
          CREATE TRIGGER thread_pricing_summary_delta_update AFTER UPDATE OF total_cost_micros, updated_at ON thread_usage_lines BEGIN SELECT 1; END;
          PRAGMA user_version = ${startVersion};
        `);
        db.raw.pragma("wal_checkpoint(TRUNCATE)");
        db.close();

        db = StateDb.open(fixture.dbPath);
        expect(walCommitFrameCount(readFileSync(`${fixture.dbPath}-wal`))).toBe(1);
        expect(db.raw.pragma("user_version", { simple: true })).toBe(Math.max(startVersion, CURRENT_STATE_DB_USER_VERSION));
        expect(db.raw.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_thread_usage_lines_identity'").get()).toBeUndefined();
        expect(
          (db.raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_thread_usage_lines_parent'").get() as { sql: string }).sql,
        ).toContain("parent_thread_id IS NOT NULL");
        expect(
          (db.raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_thread_usage_lines_summary_parent'").get() as { sql: string }).sql,
        ).toContain("parent_thread_id IS NOT NULL");
        expect(
          db.raw.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_thread_usage_lines_activity_completed'").get(),
        ).toBeDefined();
        expect(
          (db.raw.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_thread_usage_lines_activity_open'").get() as { sql: string }).sql,
        ).toContain("updated_at DESC");
        expect(
          db.raw.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_thread_usage_turns_activity_completed'").get(),
        ).toBeDefined();
        const triggerSql = (
          db.raw.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'thread_pricing_summary_delta_update'").get() as { sql: string }
        ).sql;
        expect(triggerSql).toContain("OLD.total_tokens IS NOT NEW.total_tokens");
        expect(triggerSql.split("ON thread_usage_lines")[0]).not.toContain("updated_at");
        db.close();

        const reopen = await measureSqliteWrites(() => StateDb.open(fixture.dbPath));
        db = reopen.result;
        expect(reopen.writes.commits).toBe(0);
        expect(reopen.writes.walBytes).toBe(0);
      } finally {
        db.close();
        removeTempStateDbDir(fixture.tempDir);
      }
    }
    vi.unstubAllEnvs();
  });
});
