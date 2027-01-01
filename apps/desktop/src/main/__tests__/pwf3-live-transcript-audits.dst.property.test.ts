import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams, subscriptionMethod } from "@pwragent/federation/pwf3-transport/subscriptions";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, validatePwf3StreamItem, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { AcpRolloutStore, retainAntigravityHistoryUpdate } from "../acp/acp-rollout-store";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import { createKimiAcpRegistry } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

const { SUB_OPEN, EVENT_BATCH } = Pwf3FrameType.EventStream;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-pwf3-audit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PWF3 desktop event publisher DST + scaling audit", () => {
  type PublisherOp =
    | { kind: "delta"; text: string; turnId: string }
    | { kind: "turnStarted"; turnId: string }
    | { kind: "turnCompleted"; turnId: string }
    | { kind: "otherThreadDelta"; text: string };

  const chunkArb = fc.constantFrom("a", "λ", "🚀", "hello ", "world.", "Δβ");

  type ThreadBatch = {
    baseSeq: bigint;
    newSeq: bigint;
    events: Array<{ items: Array<{ itemId: string; offset: number; content: string }> }>;
  };

  function createPublisherFixture() {
    const abort = new AbortController();
    const server = new NativeSubscriptionServer({
      localId: "owner",
      authorize: (_, callerPath) => ({ caller: callerPath[0], grants: 8191n }),
    });
    type Authorized = Parameters<typeof createDesktopEventPublisher>[0]["authorized"];
    const authorized = vi.fn<Authorized>(() => true);
    const publisher = createDesktopEventPublisher({ owner: "owner", server, authorized });
    async function watch(peer: string, scope: { backend: "codex"; threadId: string }, resume: ReplayCursor) {
      const frames: Pwf3Frame[] = [];
      const session = {
        peer,
        role: PeerRole.owner,
        peerRole: PeerRole.client,
        receiveScopes: 8191n,
        features: 0xffffn,
        signal: abort.signal,
        send(frame: Pwf3Frame) {
          frames.push(frame);
        },
        async sendStream(frame: Pwf3Frame) {
          frames.push(frame);
        },
      } as unknown as Session;
      const params = openParams({ subId: 1, topic: "thread", scope, resume });
      await server.handle(eventFrame(SUB_OPEN, params), abort.signal, session);
      return {
        batches: (): ThreadBatch[] =>
          frames
            .filter((frame) => frame.frameType === EVENT_BATCH)
            .map(
              (frame) =>
                validatePwf3StreamItem(
                  subscriptionMethod("thread"),
                  params,
                  eventFields(frame),
                  session.features,
                ) as ThreadBatch,
            ),
      };
    }
    return { publisher, authorized, watch, signal: abort.signal };
  }

  it("DST: preserves every pre-start, placeholder, and in-turn UTF-8 delta with monotonic seq/offsets and replay parity", async () => {
    const opArb: fc.Arbitrary<PublisherOp> = fc.oneof(
      fc.record({ kind: fc.constant("delta" as const), text: chunkArb, turnId: fc.constant("turn-1") }),
      fc.record({ kind: fc.constant("turnStarted" as const), turnId: fc.constant("turn-1") }),
      fc.record({ kind: fc.constant("turnCompleted" as const), turnId: fc.constant("turn-1") }),
      fc.record({ kind: fc.constant("otherThreadDelta" as const), text: chunkArb }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(opArb, { minLength: 2, maxLength: 16, size: "max" }),
        fc.scheduler(),
        async (startWithCompactionPlaceholder, ops, scheduler) => {
          const { publisher, watch, signal } = createPublisherFixture();
          const targetScope = { backend: "codex" as const, threadId: "target" };
          const otherScope = { backend: "codex" as const, threadId: "unrelated" };
          const targetFeed = publisher.thread("viewer-a", targetScope, signal);
          const otherFeed = publisher.thread("viewer-b", otherScope, signal);
          const initial = targetFeed.cursor();
          const live = await watch("viewer-a", targetScope, initial);
          const otherLive = await watch("viewer-b", otherScope, otherFeed.cursor());

          let expectedText = "";
          let completed = false;
          let started = false;
          let pendingOps = 0;

          try {
            if (startWithCompactionPlaceholder) {
              publisher.agent("viewer-a", {
                backend: "codex",
                notification: {
                  method: "turn/started",
                  params: { threadId: "target", turn: { id: "pending:compact:target" } },
                },
              });
            }

            // Always schedule operations as leaf steps in order while letting replay watch interleave.
            let done = false;
            pendingOps = ops.length;
            const run = async () => {
              for (const op of ops) {
                await scheduler.schedule(Promise.resolve());
                if (op.kind === "otherThreadDelta") {
                  publisher.agent("viewer-a", {
                    backend: "codex",
                    notification: {
                      method: "item/agentMessage/delta",
                      params: { threadId: "unrelated", turnId: "t-other", itemId: "item-other", delta: op.text },
                    },
                  });
                } else if (op.kind === "delta" && !completed) {
                  expectedText += op.text;
                  publisher.agent("viewer-a", {
                    backend: "codex",
                    notification: {
                      method: "item/agentMessage/delta",
                      params: { threadId: "target", turnId: op.turnId, itemId: "ans-1", delta: op.text },
                    },
                  });
                } else if (op.kind === "turnStarted" && !started && !completed) {
                  started = true;
                  publisher.agent("viewer-a", {
                    backend: "codex",
                    notification: {
                      method: "turn/started",
                      params: { threadId: "target", turn: { id: op.turnId } },
                    },
                  });
                } else if (op.kind === "turnCompleted" && !completed) {
                  completed = true;
                  publisher.agent("viewer-a", {
                    backend: "codex",
                    notification: {
                      method: "turn/completed",
                      params: {
                        threadId: "target",
                        turnId: op.turnId,
                        turn: { id: op.turnId, status: "completed", output: [] },
                      },
                    },
                  });
                }
                pendingOps -= 1;
              }
              done = true;
            };
            const runPromise = run();
            await drainSchedulerUntil(scheduler, () => done && pendingOps === 0);
            await runPromise;

            const liveBatches = live.batches();
            // Monotonic contiguous sequence numbers.
            let prevSeq = initial.seq;
            let prevOffset = 0;
            let decodedText = "";
            for (const batch of liveBatches) {
              expect(batch.baseSeq).toBe(prevSeq);
              expect(batch.newSeq).toBe(prevSeq + 1n);
              prevSeq = batch.newSeq;
              for (const event of batch.events) {
                for (const item of event.items) {
                  if (item.itemId === "ans-1") {
                    expect(item.offset).toBe(prevOffset);
                    prevOffset += Buffer.byteLength(item.content, "utf8");
                    decodedText += item.content;
                  }
                }
              }
            }
            expect(decodedText).toBe(expectedText);
            // Replay from initial cursor matches live batches 1-to-1.
            const replay = await watch("viewer-a", targetScope, initial);
            await vi.waitFor(() => expect(replay.batches()).toHaveLength(liveBatches.length));
            expect(replay.batches()).toEqual(liveBatches);
            // Unrelated viewer received zero events.
            expect(otherLive.batches()).toEqual([]);
          } finally {
            publisher.dispose();
          }
        },
      ),
      { numRuns: dstRunCount(6) },
    );
  });

  it("scaling: delta authorization and batch fanout stay O(n) across n/2n/4n chunks with m unrelated feeds", async () => {
    const unrelatedFeeds = 16;
    const measurements: Array<{ n: number; authCalls: number; deliveredBytes: number; unrelatedBatches: number }> = [];

    for (const n of [32, 64, 128]) {
      const { publisher, authorized, watch, signal } = createPublisherFixture();
      try {
        const targetScope = { backend: "codex" as const, threadId: "hot-thread" };
        const targetFeed = publisher.thread("viewer-hot", targetScope, signal);
        const targetWatch = await watch("viewer-hot", targetScope, targetFeed.cursor());

        const unrelatedWatches = [];
        for (let i = 0; i < unrelatedFeeds; i += 1) {
          const scope = { backend: "codex" as const, threadId: `cold-${i}` };
          const feed = publisher.thread(`viewer-cold-${i}`, scope, signal);
          unrelatedWatches.push(await watch(`viewer-cold-${i}`, scope, feed.cursor()));
        }

        authorized.mockClear();
        for (let i = 0; i < n; i += 1) {
          publisher.agent("viewer-hot", {
            backend: "codex",
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId: "hot-thread", turnId: "turn-scale", itemId: "ans-scale", delta: "x" },
            },
          });
        }

        const readDeliveredBytes = () =>
          targetWatch.batches().reduce(
            (sum, batch) =>
              sum + batch.events.reduce(
                (evSum, event) => evSum + event.items.reduce((itemSum, item) => itemSum + item.content.length, 0),
                0,
              ),
            0,
          );
        await vi.waitFor(() => expect(readDeliveredBytes()).toBe(n));
        expect(authorized.mock.calls.every(([viewer]) => viewer === "viewer-hot")).toBe(true);
        measurements.push({
          n,
          authCalls: authorized.mock.calls.length,
          deliveredBytes: readDeliveredBytes(),
          unrelatedBatches: unrelatedWatches.reduce((sum, entry) => sum + entry.batches().length, 0),
        });
      } finally {
        publisher.dispose();
      }
    }

    for (const row of measurements) {
      // Strictly linear O(n): 1 publish check + 1 delivery check per delta (+1 synthetic turn start), independent of m unrelated feeds.
      expect(row.authCalls).toBe(2 * row.n + 1);
      expect(row.deliveredBytes).toBe(row.n);
      expect(row.unrelatedBatches).toBe(0);
    }
  });
});

describe("Cold Antigravity passive tail MBT + O(1) cache scaling audit", () => {
  type UpdateOp =
    | { kind: "userPrompt"; text: string }
    | { kind: "turnFinishedWithOutput" }
    | { kind: "turnFinishedEmpty" }
    | { kind: "syntheticNotice" };

  it("MBT: cold/warm/archived Antigravity passive tail matches independent provider-history oracle", async () => {
    const updateArb: fc.Arbitrary<UpdateOp> = fc.oneof(
      fc.record({ kind: fc.constant("userPrompt" as const), text: fc.constantFrom("Hi", "Check diff") }),
      fc.constant({ kind: "turnFinishedWithOutput" as const }),
      fc.constant({ kind: "turnFinishedEmpty" as const }),
      fc.constant({ kind: "syntheticNotice" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.array(updateArb, { minLength: 1, maxLength: 8, size: "max" }),
        async (hasConversationHistory, archived, hasArchiveReplay, warm, ops) => {
          const tempDir = makeTempDir();
          const store = new AcpRolloutStore(tempDir);
          const sessionId = "ag-mbt";
          const archivedAt = 1_700_000_000_000;
          const { registry, acpClient } = createKimiAcpRegistry({
            acpBackendId: "acp:antigravity",
            sessions: [
              {
                sessionId,
                backendId: "acp:antigravity",
                status: "idle",
                executionMode: "default",
                title: "AG MBT",
                titleSource: "explicit",
                createdAt: 1,
                updatedAt: 1,
                ...(hasConversationHistory ? { hasConversationHistory: true } : {}),
                ...(archived ? { archivedAt } : {}),
              },
            ],
            acpRolloutStore: store,
          });
          try {
            let rolloutMarksProviderOnly = false;
            let hasVisibleRolloutEntry = false;
            for (const [index, op] of ops.entries()) {
              let raw: Record<string, unknown>;
              if (op.kind === "userPrompt") {
                raw = { kind: "pwragent_user_prompt", turnId: `t-${index}`, prompt: op.text };
                rolloutMarksProviderOnly = true;
                hasVisibleRolloutEntry = true;
              } else if (op.kind === "turnFinishedWithOutput") {
                raw = { kind: "turn_finished", turnId: `t-${index}`, stopReason: "end_turn", outputText: "Answer" };
                rolloutMarksProviderOnly = true;
              } else if (op.kind === "turnFinishedEmpty") {
                raw = { kind: "turn_finished", turnId: `t-${index}`, stopReason: "cancelled" };
              } else {
                raw = {
                  kind: "pwragent_user_prompt",
                  turnId: `s-${index}`,
                  prompt: "System note",
                  _meta: { pwragentSynthetic: true },
                };
                hasVisibleRolloutEntry = true;
              }
              const retained = retainAntigravityHistoryUpdate(raw);
              if (retained) {
                store.appendUpdate({
                  backendId: "acp:antigravity",
                  sessionId,
                  receivedAt: 100 + index,
                  update: retained,
                });
              }
            }

            if (archived && hasArchiveReplay) {
              await store.writeArchiveReplay({
                backendId: "acp:antigravity",
                sessionId,
                archivedAt,
                replay: {
                  entries: [
                    {
                      type: "message",
                      id: "arch-assistant",
                      role: "assistant",
                      text: "Archived reply",
                      turn: { id: "t-arch", status: "completed" },
                    },
                  ],
                  messages: [{ id: "arch-assistant", role: "assistant", text: "Archived reply" }],
                  pagination: { supportsPagination: false, hasPreviousPage: false },
                  threadStatus: "idle",
                },
              });
            }

            if (warm) {
              await registry["acpBackend"].getClient("acp:antigravity");
              acpClient.readReplay.mockReturnValue({
                entries: [
                  {
                    type: "message",
                    id: "warm-assistant",
                    role: "assistant",
                    text: "Warm live reply",
                    turn: { id: "t-warm", status: "completed" },
                  },
                ],
                messages: [],
                pagination: { supportsPagination: false, hasPreviousPage: false },
                threadStatus: "idle",
              });
            }

            const signal = new AbortController().signal;
            const passive = await store.passiveSource({ backendId: "acp:antigravity", sessionId }, signal);
            expect(passive?.hasProviderOnlyHistory ?? false).toBe(rolloutMarksProviderOnly);

            const tail = await registry.readHistoryTail({
              backend: "acp:antigravity",
              threadId: sessionId,
              items: 20,
              bytes: 64 * 1024,
              signal,
            });

            const servedArchiveSnapshot = archived && hasArchiveReplay;
            const expectedUnsupported =
              !warm && !servedArchiveSnapshot && (hasConversationHistory || rolloutMarksProviderOnly);
            if (expectedUnsupported) {
              expect(tail).toEqual({ kind: "unavailable", reason: "unsupported" });
            } else if (warm || servedArchiveSnapshot || hasVisibleRolloutEntry) {
              expect(tail.kind).toBe("page");
            }
          } finally {
            await registry.close();
          }
        },
      ),
      { numRuns: dstRunCount(6) },
    );
  });

  it("scaling: incremental appendUpdate keeps hasProviderOnlyHistory cache O(1) without re-reading rollout file", async () => {
    const readCounts: Array<{ n: number; readCalls: number }> = [];

    for (const n of [40, 80, 160]) {
      const tempDir = makeTempDir();
      const store = new AcpRolloutStore(tempDir);
      const sessionId = `scale-${n}`;
      store.appendUpdate({
        backendId: "acp:antigravity",
        sessionId,
        receivedAt: 1,
        update: {
          kind: "pwragent_user_prompt",
          turnId: "t-0",
          prompt: "Bootstrap",
          _meta: { pwragentSynthetic: true },
        },
      });
      // Prime the in-memory rollout cache once.
      const signal = new AbortController().signal;
      const initial = await store.passiveSource({ backendId: "acp:antigravity", sessionId }, signal);
      expect(initial?.hasProviderOnlyHistory).toBe(false);

      const readFileSpy = vi.spyOn(fs.promises, "readFile");
      const readSyncSpy = vi.spyOn(fs, "readFileSync");
      for (let i = 0; i < n; i += 1) {
        const retained = retainAntigravityHistoryUpdate(
          i === n - 1
            ? { kind: "turn_finished", turnId: `t-${i}`, stopReason: "end_turn", outputText: "final" }
            : { kind: "turn_finished", turnId: `t-${i}`, stopReason: "cancelled" },
        );
        if (retained) {
          store.appendUpdate({
            backendId: "acp:antigravity",
            sessionId,
            receivedAt: 10 + i,
            update: retained,
          });
        }
        const source = await store.passiveSource({ backendId: "acp:antigravity", sessionId }, signal);
        expect(source?.hasProviderOnlyHistory).toBe(i === n - 1);
      }
      readCounts.push({
        n,
        readCalls: readFileSpy.mock.calls.length + readSyncSpy.mock.calls.length,
      });
      readFileSpy.mockRestore();
      readSyncSpy.mockRestore();
    }

    // Zero full-file re-reads after cache warm across n, 2n, 4n incremental appends.
    for (const row of readCounts) {
      expect(row.readCalls).toBe(0);
    }
  });
});

describe("PWF3 thread.window fallback DST + scaling audit", () => {
  const view = {
    threadId: "t",
    backend: "codex" as const,
    readReason: "thread-view" as const,
    display: { resource: "transcript" as const, deferActivityDetails: true, deferReasoningBodies: true },
  };

  type ReadOp = "head" | "anchored" | "flipUnsupported" | "delta";

  it("DST: preserves fallback/cursor invariants and zero legacy traffic across direct and relayed links", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(fc.constantFrom<ReadOp>("head", "anchored", "flipUnsupported", "delta"), {
          minLength: 2,
          maxLength: 8,
          size: "max",
        }),
        async (routed, ops) => {
          const graph = await network(routed);
          const { owner, client, backend, legacy } = graph;
          const tailMock = vi.mocked(owner.desktop.registry.readHistoryTail);
          const defaultTailImpl = tailMock.getMockImplementation();
          owner.entries.splice(
            0,
            owner.entries.length,
            { type: "message", role: "user", id: "u-1", text: "Prompt", turn: { id: "t-1", status: "completed" } },
            { type: "message", role: "assistant", id: "a-1", text: "Reply", turn: { id: "t-1", status: "completed" } },
          );

          let unsupported = false;
          const events: AgentEvent[] = [];
          const ready = Promise.withResolvers<void>();
          const watch = new NativeEventSubscriptionManager({
            onEvent: (event) => events.push(event),
            onStreamReady: () => ready.resolve(),
            onStreamCleared: () => undefined,
          });
          watch.sync("owner", client, {
            eventClasses: new Set(["transcript"]),
            threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "t" }] },
          });

          try {
            await ready.promise;
            let emittedDeltas = 0;
            for (const op of ops) {
              if (op === "flipUnsupported") {
                unsupported = !unsupported;
                if (unsupported) {
                  tailMock.mockResolvedValue({ kind: "unavailable", reason: "unsupported" });
                } else if (defaultTailImpl) {
                  tailMock.mockImplementation(defaultTailImpl);
                }
              } else if (op === "head") {
                const res = await backend.readThread(view);
                expect(res.replay.entries.some((entry) => entry.type === "message" && entry.text === "Reply")).toBe(true);
              } else if (op === "anchored") {
                await expect(backend.readThread({ ...view, before: "pwf3:window:stale" }))
                  .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
              } else {
                emittedDeltas += 1;
                const event = {
                  backend: "codex",
                  notification: {
                    method: "item/agentMessage/delta",
                    params: { threadId: "t", turnId: "active", itemId: "a-live", delta: "d" },
                  },
                } as AgentEvent;
                for (const listener of owner.listeners) void listener(event);
                ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
              }
            }
            if (emittedDeltas > 0) {
              await vi.waitFor(() => {
                const delivered = events
                  .flatMap((event) =>
                    event.notification.method === "item/agentMessage/delta"
                    && event.notification.params.itemId === "a-live"
                      ? [event.notification.params.delta]
                      : [],
                  )
                  .join("");
                expect(delivered).toBe("d".repeat(emittedDeltas));
              });
            }
            expect(legacy).not.toHaveBeenCalled();
          } finally {
            watch.clearAll();
          }
        },
      ),
      { numRuns: dstRunCount(4) },
    );
  });

  it("scaling: head read RPC count grows strictly linearly 1:1 with n (0 history when supported, 0 legacy always)", async () => {
    for (const unsupported of [false, true]) {
      const counts: Array<{ n: number; windowCalls: number; historyCalls: number }> = [];
      for (const n of [4, 8, 16]) {
        const graph = await network(false);
        graph.owner.entries.splice(
          0,
          graph.owner.entries.length,
          { type: "message", role: "user", id: "u-1", text: "Prompt", turn: { id: "t-1", status: "completed" } },
          { type: "message", role: "assistant", id: "a-1", text: "Reply", turn: { id: "t-1", status: "completed" } },
        );
        if (unsupported) {
          vi.mocked(graph.owner.desktop.registry.readHistoryTail).mockResolvedValue({
            kind: "unavailable",
            reason: "unsupported",
          });
        }
        graph.methods.length = 0;
        for (let i = 0; i < n; i += 1) {
          const res = await graph.backend.readThread(view);
          expect(res.replay.entries).toHaveLength(2);
        }
        counts.push({
          n,
          windowCalls: graph.methods.filter((method) => method === "thread.window").length,
          historyCalls: graph.methods.filter((method) => method === "thread.history").length,
        });
        expect(graph.legacy).not.toHaveBeenCalled();
      }
      for (const row of counts) {
        expect(row.windowCalls).toBe(row.n);
        expect(row.historyCalls).toBe(unsupported ? row.n : 0);
      }
    }
  });
});
