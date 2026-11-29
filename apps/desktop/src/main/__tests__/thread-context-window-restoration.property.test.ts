import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createKimiAcpRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const baseTimestamp = Date.UTC(2026, 10, 29, 18, 0, 0);

function usageLine(
  backend: AppServerBackendKind,
  threadId: string,
  turnIndex: number,
  fields: Partial<ThreadUsageLineRecord> = {},
): ThreadUsageLineRecord {
  return {
    backend,
    threadId,
    usageLineId: `line-${backend}-${turnIndex}`,
    turnId: `turn-${turnIndex}`,
    createdAt: baseTimestamp + turnIndex * 1_000,
    provider: backend === "codex" ? "openai" : "google",
    source: "live",
    scope: "turn",
    status: "finalized",
    priceStatus: "priced",
    currency: "USD",
    pricingBasis: "configured-provider",
    cachedInputCostMicros: 0,
    uncachedInputCostMicros: 100,
    outputCostMicros: 100,
    totalCostMicros: 200,
    inputTokens: 10,
    cachedInputTokens: 0,
    uncachedInputTokens: 10,
    outputTokens: 2,
    reasoningOutputTokens: 0,
    totalTokens: 12,
    ...fields,
  };
}

function createCodexClient(threadId: string): MockBackendClient {
  const client = new MockBackendClient({});
  client.readThread = vi.fn(async () => ({
    entries: [],
    messages: [],
    pagination: { supportsPagination: false, hasPreviousPage: false },
  }));
  client.listThreads = vi.fn(async () => [{
    id: threadId,
    source: "codex" as const,
    title: "Codex thread",
    titleSource: "explicit" as const,
    linkedDirectories: [],
  }]);
  return client;
}

it("restores the persisted context window on ACP and Codex transcript reads after reload or eviction", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const acpThreadId = "37ef6d0e-f1af-4d1d-b692-cbf40ae0fd5f";
    const codexThreadId = "codex-thread-1";

    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", acpThreadId, 1, {
        finalContextTokens: 303_784,
        modelContextWindow: 1_048_576,
      }),
    });
    await store.upsertThreadUsageLine({
      line: usageLine("codex", codexThreadId, 1, {
        finalContextTokens: 120_000,
        modelContextWindow: 400_000,
      }),
    });

    const codexClient = createCodexClient(codexThreadId);
    const { registry } = createKimiAcpRegistry({
      acpBackendId: "acp:antigravity",
      sessionId: acpThreadId,
      sessions: [{
        backendId: "acp:antigravity",
        sessionId: acpThreadId,
        title: "Fix Thread Placement Order",
        createdAt: baseTimestamp,
        updatedAt: baseTimestamp,
        executionMode: "default",
        status: "idle",
      }],
      overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
      codexClient,
    });

    const acpRead = await registry.readThread({
      backend: "acp:antigravity",
      threadId: acpThreadId,
      display: { resource: "transcript" },
    });
    expect(acpRead.replay.contextWindow).toEqual({
      usedTokens: 303_784,
      modelContextWindow: 1_048_576,
    });

    const codexRead = await registry.readThread({
      backend: "codex",
      threadId: codexThreadId,
      display: { resource: "transcript" },
    });
    expect(codexRead.replay.contextWindow).toEqual({
      usedTokens: 120_000,
      modelContextWindow: 400_000,
    });

    // Older pagination pages and turnless reads do not restore a live meter reading.
    const acpOlderPage = await registry.readThread({
      backend: "acp:antigravity",
      threadId: acpThreadId,
      before: "turn-1",
      display: { resource: "transcript" },
    });
    expect(acpOlderPage.replay.contextWindow).toBeUndefined();

    const codexNoTurns = await registry.readThread({
      backend: "codex",
      threadId: codexThreadId,
      includeTurns: false,
    });
    expect(codexNoTurns.replay.contextWindow).toBeUndefined();

    // Verify the single-thread context-window lookup seeks the navigation context index.
    const plan = db.raw.prepare(`
      EXPLAIN QUERY PLAN
      SELECT final_context_tokens AS usedTokens,
             model_context_window AS modelContextWindow,
             observed_at AS observedAt
      FROM thread_usage_turns
      WHERE backend = ? AND thread_id = ?
        AND final_context_tokens >= 0 AND model_context_window > 0
      ORDER BY observed_at DESC, rowid DESC
      LIMIT 1
    `).all("acp:antigravity", acpThreadId) as Array<{ detail: string }>;
    const planText = plan.map(({ detail }) => detail).join("\n");
    expect(planText).toContain("idx_thread_usage_turns_navigation_context");
    expect(planText).not.toMatch(/SCAN thread_usage_turns\b|TEMP B-TREE/);
  } finally {
    db.close();
  }
});

it("matches the latest valid context reading observed strictly after any compaction or rewind", async () => {
  type TimelineEvent =
    | { kind: "turn"; usedTokens?: number; modelContextWindow?: number }
    | { kind: "compaction" }
    | { kind: "rewind" };

  const timelineEventArb: fc.Arbitrary<TimelineEvent> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant("turn" as const),
        usedTokens: fc.option(fc.nat({ max: 2_000_000 }), { nil: undefined }),
        modelContextWindow: fc.option(fc.integer({ min: 1, max: 2_000_000 }), { nil: undefined }),
      }),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "compaction" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "rewind" as const }) },
  );

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("acp:antigravity" as const, "codex" as const),
      fc.array(timelineEventArb, { minLength: 1, maxLength: 8 }),
      async (backend, events) => {
        const db = openInMemoryStateDb();
        try {
          const store = new SqliteOverlayStore(db);
          const threadId = `thread-${backend}`;
          let expected: { usedTokens: number; modelContextWindow: number } | undefined;

          for (let index = 0; index < events.length; index += 1) {
            const event = events[index]!;
            const observedAt = baseTimestamp + (index + 1) * 1_000;
            if (event.kind === "turn") {
              await store.upsertThreadUsageLine({
                line: usageLine(backend, threadId, index + 1, {
                  createdAt: observedAt,
                  ...(event.usedTokens !== undefined ? { finalContextTokens: event.usedTokens } : {}),
                  ...(event.modelContextWindow !== undefined ? { modelContextWindow: event.modelContextWindow } : {}),
                }),
              });
              if (event.usedTokens !== undefined && event.modelContextWindow !== undefined) {
                expected = { usedTokens: event.usedTokens, modelContextWindow: event.modelContextWindow };
              }
            } else if (event.kind === "compaction") {
              await store.recordThreadCompaction({
                compaction: {
                  backend,
                  threadId,
                  compactionId: `compaction-${index}`,
                  observedAt,
                  updatedAt: observedAt,
                },
              });
              expected = undefined;
            } else {
              await store.appendThreadRewind({
                backend,
                threadId,
                rewind: {
                  id: `rewind-${index}`,
                  occurredAt: observedAt,
                },
              });
              expected = undefined;
            }
          }

          const { registry } = createKimiAcpRegistry({
            acpBackendId: "acp:antigravity",
            sessionId: threadId,
            sessions: [{
              backendId: "acp:antigravity",
              sessionId: threadId,
              title: "ACP thread",
              createdAt: baseTimestamp,
              updatedAt: baseTimestamp,
              executionMode: "default",
              status: "idle",
            }],
            overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
            codexClient: createCodexClient(threadId),
          });

          const read = await registry.readThread({
            backend,
            threadId,
            display: { resource: "transcript" },
          });
          expect(read.replay.contextWindow).toEqual(expected);
        } finally {
          db.close();
        }
      },
    ),
    { numRuns: 5 },
  );
});
