import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { TestTokenMiserStore } from "./token-miser-test-store";

type Step =
  | { kind: "createGate"; backend: "claude" | "acp:antigravity"; underCap: boolean }
  | { kind: "contextUpdate"; backend: "claude" | "acp:antigravity"; delta: number; mode: "grow" | "dup" | "jitterDrop" | "sharpDrop" | "source" }
  | { kind: "explicitCompaction"; backend: "claude" | "acp:antigravity" }
  | { kind: "directRetrieval"; backend: "claude" | "acp:antigravity" };

type ModelGate = {
  objectId: string;
  backend: "claude" | "acp:antigravity";
  createdAt: number;
  underCap: boolean;
  stopped: boolean;
  observations: number;
  cachedReplayCount: number;
};

describe("Token Miser Claude/ACP replay + compaction state-machine model", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHarness() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pwragent-tm-compaction-mbt-"));
    dirs.push(dir);
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    const tokenMiserStore = new TestTokenMiserStore(path.join(dir, "token-miser"));
    const emitted: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore,
    });
    (registry as unknown as { tokenMiserStore?: TestTokenMiserStore }).tokenMiserStore = tokenMiserStore;
    const ledger = registryModules(registry).threadUsageLedger;
    const unsubscribe = registry.onEvent((event) => {
      emitted.push(event);
    });
    return {
      db,
      overlayStore,
      tokenMiserStore,
      registry,
      ledger,
      emitted,
      close: async () => {
        unsubscribe();
        await registry.close();
        db.close();
      },
    };
  }

  it("preserves replay tracking invariants across arbitrary gates, context updates, explicit compactions, and backend sharing", async () => {
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("createGate" as const),
        backend: fc.constantFrom("claude" as const, "acp:antigravity" as const),
        underCap: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("contextUpdate" as const),
        backend: fc.constantFrom("claude" as const, "acp:antigravity" as const),
        delta: fc.integer({ min: 500, max: 15_000 }),
        mode: fc.constantFrom("grow" as const, "dup" as const, "jitterDrop" as const, "sharpDrop" as const, "source" as const),
      }),
      fc.record({
        kind: fc.constant("explicitCompaction" as const),
        backend: fc.constantFrom("claude" as const, "acp:antigravity" as const),
      }),
      fc.record({
        kind: fc.constant("directRetrieval" as const),
        backend: fc.constantFrom("claude" as const, "acp:antigravity" as const),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 4, maxLength: 16 }),
        async (steps) => {
          let now = 1_770_000_000_000;
          vi.spyOn(Date, "now").mockImplementation(() => now);
          const harness = createHarness();
          const threadId = "shared-thread-id";
          const gates: ModelGate[] = [];
          const cursorByBackend = new Map<"claude" | "acp:antigravity", number | undefined>([
            ["claude", undefined],
            ["acp:antigravity", undefined],
          ]);
          const lastPreCompactionByBackend = new Map<"claude" | "acp:antigravity", number>([
            ["claude", 100_000],
            ["acp:antigravity", 100_000],
          ]);
          let gateSeq = 0;
          let compactionSeq = 0;

          try {
            for (const step of steps) {
              now += 100;
              if (step.kind === "createGate") {
                gateSeq += 1;
                const cap = step.backend === "claude" ? 30_720 : 10_240;
                const baselineCharacters = step.underCap ? Math.floor(cap / 2) : cap * 2;
                const stored = await harness.tokenMiserStore.store({
                  backend: step.backend,
                  threadId,
                  turnId: `turn-${gateSeq}`,
                  toolUseId: `tu-${gateSeq}`,
                  toolName: "Bash",
                  output: "x".repeat(baselineCharacters),
                  baselineCharacters,
                  baselineParentTokenCap: Math.ceil(cap / 4),
                  replacementCharacters: 400,
                  summary: { summary: "Digest.", usefulDetails: [] },
                  parentModel: step.backend === "claude" ? "claude-opus-5-5" : "gemini-3-pro",
                });
                harness.ledger.rememberActiveTokenMiserReplayEntry(stored);
                gates.push({
                  objectId: stored.objectId,
                  backend: step.backend,
                  createdAt: stored.createdAt,
                  underCap: step.underCap,
                  stopped: false,
                  observations: 0,
                  cachedReplayCount: 0,
                });
              } else if (step.kind === "explicitCompaction") {
                compactionSeq += 1;
                const prior = cursorByBackend.get(step.backend);
                if (prior !== undefined) {
                  lastPreCompactionByBackend.set(step.backend, prior);
                }
                const event: AgentEvent = {
                  backend: step.backend,
                  notification: {
                    method: "thread/compacted",
                    params: {
                      threadId,
                      itemId: `compact-${step.backend}-${compactionSeq}`,
                    },
                  } as never,
                };
                await harness.ledger.handleThreadCompactionReplayBoundary(event);
                // Model expectation: all gates for this backend created at/before compaction stop,
                // and cursor resets so post-compaction context growth counts replays even if smaller
                // than pre-compaction context.
                for (const g of gates) {
                  if (g.backend === step.backend && g.createdAt <= now) {
                    g.stopped = true;
                  }
                }
                cursorByBackend.set(step.backend, undefined);
              } else if (step.kind === "contextUpdate") {
                const prior = cursorByBackend.get(step.backend);
                let usedTokens: number;
                if (prior === undefined) {
                  // Start high initially (100k+), or drop to 35%–70% of pre-compaction fill after compaction
                  // so both <50% (sharp) and 30–45% (moderate) post-compaction shrinks are exercised.
                  const base = lastPreCompactionByBackend.get(step.backend) ?? 100_000;
                  usedTokens = compactionSeq > 0
                    ? Math.max(10_000, Math.floor(base * (step.mode === "sharpDrop" ? 0.3 : 0.6)))
                    : base + step.delta;
                } else if (step.mode === "grow") {
                  usedTokens = prior + step.delta;
                } else if (step.mode === "dup") {
                  usedTokens = prior;
                } else if (step.mode === "jitterDrop") {
                  // Non-compaction slight dip (<50% drop)
                  usedTokens = Math.max(1, Math.floor(prior * 0.75));
                } else if (step.mode === "sharpDrop") {
                  // >50% drop -> inferred context reset
                  usedTokens = Math.max(1, Math.floor(prior * 0.3));
                } else {
                  usedTokens = prior + step.delta;
                }

                const event: AgentEvent = {
                  backend: step.backend,
                  notification: {
                    method: "thread/contextWindow/updated",
                    params: {
                      threadId,
                      turnId: "turn-live",
                      usedTokens,
                      modelContextWindow: 1_000_000,
                      ...(step.mode === "source" ? { source: "hydrated" } : {}),
                    },
                  } as never,
                };

                // Drive the real hooks on ThreadUsageLedger via observeAcpContextWindow + recordTokenMiserParentModelRequest.
                (harness.ledger as unknown as { observeAcpContextWindow(e: AgentEvent): void }).observeAcpContextWindow(event);
                await harness.ledger.recordTokenMiserParentModelRequest(event);

                if (step.mode !== "source") {
                  if (prior === undefined || usedTokens > prior) {
                    cursorByBackend.set(step.backend, usedTokens);
                    for (const g of gates) {
                      if (g.backend === step.backend && !g.stopped) {
                        g.observations += 1;
                        if (g.observations >= 3) {
                          g.cachedReplayCount += 1;
                        }
                      }
                    }
                  } else if (usedTokens * 2 < prior) {
                    // >50% sharp drop stops active gates for this backend and re-anchors cursor.
                    for (const g of gates) {
                      if (g.backend === step.backend && g.createdAt <= now) {
                        g.stopped = true;
                      }
                    }
                    cursorByBackend.set(step.backend, usedTokens);
                  }
                }
              } else if (step.kind === "directRetrieval") {
                const candidate = gates.find((g) => g.backend === step.backend);
                if (candidate) {
                  await harness.tokenMiserStore.confirmDirectRetrieval({
                    objectId: candidate.objectId,
                    threadId,
                    backend: step.backend,
                    bytes: 128,
                    kind: "source",
                  });
                }
              }

              // Assert state matches model after EVERY step!
              for (const g of gates) {
                const actual = await harness.tokenMiserStore.readMetadata(g.objectId);
                expect(actual).toBeDefined();
                expect(Boolean(actual!.replayTrackingStoppedAt !== undefined)).toBe(g.stopped);
                expect(actual!.parentRequestsObservedAfterGate ?? 0).toBe(g.observations);
                expect(actual!.cachedReplayCount ?? 0).toBe(g.cachedReplayCount);
              }
            }
          } finally {
            await harness.close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("re-anchors Claude/ACP context-window cursor on explicit compaction so post-compaction gates count replays below pre-compaction peak and are never stopped by >50% drop (shrunk counterexamples)", async () => {
    let now = 1_770_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const harness = createHarness();
    try {
      const threadId = "claude-compaction-regression";
      const emitContext = async (usedTokens: number) => {
        now += 100;
        const event: AgentEvent = {
          backend: "claude",
          notification: {
            method: "thread/contextWindow/updated",
            params: { threadId, turnId: "turn-live", usedTokens, modelContextWindow: 1_000_000 },
          },
        };
        (harness.ledger as unknown as { observeAcpContextWindow(e: AgentEvent): void }).observeAcpContextWindow(event);
        await harness.ledger.recordTokenMiserParentModelRequest(event);
      };

      // Pre-compaction peak at 100k with an active gate.
      now += 100;
      const preGate = await harness.tokenMiserStore.store({
        backend: "claude",
        threadId,
        turnId: "turn-1",
        toolUseId: "tu-pre",
        toolName: "Bash",
        output: "x".repeat(40_000),
        baselineCharacters: 40_000,
        baselineParentTokenCap: 7_680,
        replacementCharacters: 500,
        summary: { summary: "Pre-compaction digest.", usefulDetails: [] },
        parentModel: "claude-opus-5-5",
      });
      harness.ledger.rememberActiveTokenMiserReplayEntry(preGate);
      await emitContext(100_000);

      // Explicit compaction shrinks context by 40% (100k -> 60k): must stop preGate and reset cursor.
      now += 100;
      await harness.ledger.handleThreadCompactionReplayBoundary({
        backend: "claude",
        notification: {
          method: "thread/compacted",
          params: { threadId, itemId: "compact-1" },
        } as never,
      });

      // New post-compaction gate created before post-compaction context updates arrive.
      now += 100;
      const postGateModerate = await harness.tokenMiserStore.store({
        backend: "claude",
        threadId,
        turnId: "turn-2",
        toolUseId: "tu-post-moderate",
        toolName: "Bash",
        output: "y".repeat(40_000),
        baselineCharacters: 40_000,
        baselineParentTokenCap: 7_680,
        replacementCharacters: 500,
        summary: { summary: "Post-compaction moderate digest.", usefulDetails: [] },
        parentModel: "claude-opus-5-5",
      });
      harness.ledger.rememberActiveTokenMiserReplayEntry(postGateModerate);

      // Post-compaction context grows 60k -> 65k -> 70k -> 75k (all below pre-compaction 100k).
      await emitContext(60_000);
      await emitContext(65_000);
      await emitContext(70_000);
      await emitContext(75_000);

      const preMeta = await harness.tokenMiserStore.readMetadata(preGate.objectId);
      const postModerateMeta = await harness.tokenMiserStore.readMetadata(postGateModerate.objectId);
      expect(preMeta?.replayTrackingStoppedAt).toBeDefined();
      expect(postModerateMeta?.replayTrackingStoppedAt).toBeUndefined();
      expect(postModerateMeta?.parentRequestsObservedAfterGate).toBe(4);
      expect(postModerateMeta?.cachedReplayCount).toBe(2);

      // Second explicit compaction with >50% shrink (75k -> 25k) where a new gate lands before the 25k update.
      now += 100;
      await harness.ledger.handleThreadCompactionReplayBoundary({
        backend: "claude",
        notification: {
          method: "thread/compacted",
          params: { threadId, itemId: "compact-2" },
        } as never,
      });
      now += 100;
      const postGateSharp = await harness.tokenMiserStore.store({
        backend: "claude",
        threadId,
        turnId: "turn-3",
        toolUseId: "tu-post-sharp",
        toolName: "Bash",
        output: "z".repeat(40_000),
        baselineCharacters: 40_000,
        baselineParentTokenCap: 7_680,
        replacementCharacters: 500,
        summary: { summary: "Post-compaction sharp digest.", usefulDetails: [] },
        parentModel: "claude-opus-5-5",
      });
      harness.ledger.rememberActiveTokenMiserReplayEntry(postGateSharp);

      await emitContext(25_000);
      await emitContext(28_000);
      await emitContext(31_000);

      const postSharpMeta = await harness.tokenMiserStore.readMetadata(postGateSharp.objectId);
      expect(postSharpMeta?.replayTrackingStoppedAt).toBeUndefined();
      expect(postSharpMeta?.parentRequestsObservedAfterGate).toBe(3);
      expect(postSharpMeta?.cachedReplayCount).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it("scales linearly in SQLite reads/writes and notifications across G open gates and U updates (n, 2n, 4n)", async () => {
    const metrics: Array<{
      g: number;
      sqliteWrites: number;
      subAgentEmits: number;
      toolAccountingEmits: number;
    }> = [];

    for (const g of [16, 32, 64]) {
      const harness = createHarness();
      try {
        const threadId = `scale-${g}`;
        const writeSpy = vi.spyOn(harness.tokenMiserStore["storage"], "writeMetadata");
        for (let i = 0; i < g; i++) {
          const stored = await harness.tokenMiserStore.store({
            backend: "claude",
            threadId,
            turnId: "turn-1",
            toolUseId: `tu-${i}`,
            toolName: "Bash",
            output: "x".repeat(40_000),
            baselineCharacters: 40_000,
            baselineParentTokenCap: 7_680,
            replacementCharacters: 600,
            summary: { summary: "Digest.", usefulDetails: [] },
            parentModel: "claude-opus-5-5",
          });
          harness.ledger.rememberActiveTokenMiserReplayEntry(stored);
        }
        writeSpy.mockClear();
        harness.emitted.length = 0;

        const updates = 10;
        for (let u = 1; u <= updates; u++) {
          const event: AgentEvent = {
            backend: "claude",
            notification: {
              method: "thread/contextWindow/updated",
              params: {
                threadId,
                turnId: "turn-1",
                usedTokens: 20_000 + u * 2_000,
                modelContextWindow: 1_000_000,
              },
            },
          };
          (harness.ledger as unknown as { observeAcpContextWindow(e: AgentEvent): void }).observeAcpContextWindow(event);
          await harness.ledger.recordTokenMiserParentModelRequest(event);
        }

        const subAgentEmits = harness.emitted.filter((e) => e.notification.method === "thread/subAgents/updated").length;
        const toolAccountingEmits = harness.emitted.filter((e) => e.notification.method === "thread/toolAccounting/updated").length;
        metrics.push({
          g,
          sqliteWrites: writeSpy.mock.calls.length,
          subAgentEmits,
          toolAccountingEmits,
        });
      } finally {
        await harness.close();
      }
    }

    for (const m of metrics) {
      // Replay updates must stay RAM-buffered (0 SQLite writes per contextWindow update).
      expect(m.sqliteWrites).toBe(0);
      // One notification per contextWindow update regardless of G open gates (O(U), not O(G * U)).
      expect(m.subAgentEmits).toBe(10);
      expect(m.toolAccountingEmits).toBe(10);
    }
  });
});
