import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadToolAccounting } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendClient } from "../app-server/backend-registry-types";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { disposeDesktopSettingsService, initializeDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { initializeDesktopConfigStore } from "../settings/config-store/desktop-config-store-singleton";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import {
  AutomaticCommandTokenMiser,
} from "../token-miser/automatic-command-reducer";
import {
  AUTOMATIC_HELPER_INPUT_MAX_BYTES,
  boundedCommandHelper,
} from "../token-miser/bounded-command-helper";
import { estimateTokenCount, utf8ByteLength } from "../token-miser/token-miser-types";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { TestTokenMiserStore as TokenMiserStore } from "./token-miser-test-store";

type TurnFixture = {
  schemaVersion: number;
  sourceDescription: string;
  backend: "acp:antigravity";
  model: string;
  modelContextWindow: number;
  threadId: string;
  turnId: string;
  providerCapBytes: number;
  requests: Array<{
    requestNumber: number;
    stepIndex: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    contextUsedTokens: number;
    toolCount: number;
  }>;
  gatedCommands: Array<{
    gateKey: string;
    stepIndex: number;
    launchedAtRequest: number;
    completedAtRequest: number;
    command: string;
    exitCode: number;
    originalBytes: number;
    jevScores: { miss: number; summary: number; noise: number };
    sampleKind: string;
  }>;
  retrievals: Array<{
    stepIndex: number;
    requestNumber: number;
    contextUsedTokens: number;
    gateKey: string;
    toolName: string;
    retrievedBytes: number;
    query: string | null;
  }>;
};

const FIXTURE_PATH = path.join(
  __dirname,
  "fixtures",
  "antigravity-token-miser-turn.json",
);
const RAW_FIXTURE_TEXT = readFileSync(FIXTURE_PATH, "utf8");
const TURN_FIXTURE = JSON.parse(RAW_FIXTURE_TEXT) as TurnFixture;

function buildSyntheticOutput(params: {
  gateKey: string;
  sampleKind: string;
  targetBytes: number;
}): { text: string; overCapSentinel: string; tailSentinel: string } {
  const overCapSentinel = `OVER_CAP_FINDING_${params.gateKey}_LINE_PAST_10KB`;
  const tailSentinel = `TAIL_SUMMARY_${params.gateKey}_FINAL_LINE`;
  const prefix = params.sampleKind === "vitest-failure"
    ? "FAIL apps/desktop/src/renderer/src/features/thread-detail/__tests__/transcript-list.test.tsx\nAssertionError: expected scrollTop 240 to equal 200\n"
    : params.sampleKind === "oxlint-warnings"
      ? "! eslint(no-unused-vars): unused binding in src/main/example.ts\n   ,-[apps/desktop/src/main/example.ts:14:7]\n"
      : params.sampleKind === "ripgrep-scroll-matches"
        ? "apps/desktop/src/renderer/src/features/thread-detail/__tests__/transcript-list.test.tsx:18: expect(el.scrollIntoView).toHaveBeenCalled();\n"
        : "Running 15 tests using 4 workers\n  ✓ renderer-layout/transcript.spec.ts:18 keeps reading anchor pinned\n";
  const fillerLine = params.sampleKind === "oxlint-warnings"
    ? "  help: prefix unused variables with an underscore or remove the binding in src/main/example.ts\n"
    : params.sampleKind === "ripgrep-scroll-matches"
      ? "apps/desktop/src/renderer/src/features/thread-detail/__tests__/transcript-list.test.tsx:188: // scroll anchor test assertion padding\n"
      : "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx:188: // scroll anchor check line\n";
  const parts: string[] = [prefix];
  let byteCount = utf8ByteLength(prefix);
  const sentinelLine = params.sampleKind === "oxlint-warnings"
    ? `   ,-[apps/desktop/src/main/unrelated-example.ts:412:5] ${overCapSentinel}\n`
    : `apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx:412: ${overCapSentinel}\n`;
  const tailLine = params.sampleKind === "oxlint-warnings"
    ? `Found 0 errors and 370 warnings. ${tailSentinel}\n`
    : params.sampleKind === "ripgrep-scroll-matches"
      ? `apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx:520: scrollToBottom(); // ${tailSentinel}\n`
      : `Summary: ${tailSentinel}\n`;
  const reservedTail = utf8ByteLength(tailLine);
  let insertedSentinel = false;

  while (byteCount + utf8ByteLength(fillerLine) + reservedTail < params.targetBytes) {
    if (!insertedSentinel && byteCount >= 11_000) {
      parts.push(sentinelLine);
      byteCount += utf8ByteLength(sentinelLine);
      insertedSentinel = true;
      continue;
    }
    parts.push(fillerLine);
    byteCount += utf8ByteLength(fillerLine);
  }
  if (!insertedSentinel) {
    parts.push(sentinelLine);
    byteCount += utf8ByteLength(sentinelLine);
  }
  const remaining = params.targetBytes - byteCount - reservedTail;
  if (remaining > 1) {
    parts.push(`${"x".repeat(remaining - 1)}\n`);
  }
  parts.push(tailLine);
  return { text: parts.join(""), overCapSentinel, tailSentinel };
}

function createHarnessShimBinDir(rootDir: string): string {
  const binDir = path.join(rootDir, "harness-bin");
  mkdirSync(binDir, { recursive: true });
  const stub = "#!/bin/sh\ncat \"$HARNESS_PAYLOAD_PATH\"\nexit \"${HARNESS_EXIT_CODE:-0}\"\n";
  for (const name of ["pnpm", "rg"]) {
    const filePath = path.join(binDir, name);
    writeFileSync(filePath, stub, { encoding: "utf8", mode: 0o755 });
    chmodSync(filePath, 0o755);
  }
  return binDir;
}

function runShellAsync(
  command: string,
  extraEnv?: Record<string, string>,
): Promise<{ stdout: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", command], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout: stdout + stderr, exitCode: code ?? 0 });
    });
  });
}

describe("Antigravity sanitized 56-request turn replay harness", () => {
  let directory: string;
  let registry: DesktopBackendRegistry;
  let stateDb: StateDb;
  let store: SqliteOverlayStore;
  let tokenMiserStore: TokenMiserStore;
  let reducer: AutomaticCommandTokenMiser;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ag-turn-harness-"));
    stateDb = openInMemoryStateDb();
    store = new SqliteOverlayStore(stateDb);
    tokenMiserStore = new TokenMiserStore(path.join(directory, "token-miser-objects"));
    registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
    });
    (registry as unknown as { tokenMiserStore?: TokenMiserStore }).tokenMiserStore = tokenMiserStore;
  });

  afterEach(async () => {
    await reducer?.close().catch(() => {});
    await registry.close().catch(() => {});
    stateDb.close();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("keeps the committed transcript fixture free of secrets, API keys, and local user paths", () => {
    const forbiddenPatterns = [
      /\/Users\//,
      /\bsk-[a-zA-Z0-9_-]{8,}\b/,
      /\bgh[pousr]_[a-zA-Z0-9_]{8,}\b/,
      /\bgithub_pat_/,
      /\bAIza[0-9A-Za-z_-]{10,}\b/,
      /\bxox[baprs]-/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bBearer\s+[A-Za-z0-9._-]{8,}\b/,
      /-----BEGIN\s+[A-Z ]*PRIVATE KEY/,
    ];
    for (const pattern of forbiddenPatterns) {
      expect(RAW_FIXTURE_TEXT).not.toMatch(pattern);
    }
    expect(TURN_FIXTURE.requests).toHaveLength(56);
    expect(TURN_FIXTURE.gatedCommands).toHaveLength(6);
    expect(TURN_FIXTURE.retrievals).toHaveLength(3);
  });

  it.skipIf(process.platform === "win32")("replays the 56-request turn with over-cap 48 KB summarization, live ACP context replays, single-charge parallel retrievals, and compaction freeze", async () => {
    const internals = registryModules(registry).threadUsageLedger;
    const helperCalls: Array<{ gateKey?: string; prompt: string; system: string; promptBytes: number }> = [];
    const jevQueue = [...TURN_FIXTURE.gatedCommands];
    let activeGateKey: string | undefined;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const next = jevQueue.shift();
      const scores = next?.jevScores ?? { miss: 0.05, summary: 0.4, noise: 0.7 };
      return Response.json({
        model: "jev-1.14.0",
        answers: {
          miss: { noul: scores.miss },
          summary: { noul: scores.summary },
          noise: { probabilities: { clear: 1 - scores.noise, noisy: scores.noise } },
        },
      });
    });

    const mockClaudeHelper = {
      generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
        async (request) => {
          helperCalls.push({
            gateKey: activeGateKey,
            prompt: request.prompt,
            system: request.system ?? "",
            promptBytes: utf8ByteLength(request.prompt),
          });
          return {
            status: "ok",
            model: "claude-haiku-4-5",
            object: {
              disposition: "summarize",
              summary: `Synthesized ${activeGateKey ?? "command"} findings across full output so no follow-up chunking is needed.`,
            },
            tokenUsage: {
              inputTokens: Math.min(12_000, estimateTokenCount(utf8ByteLength(request.prompt))),
              outputTokens: 60,
              totalTokens: Math.min(12_000, estimateTokenCount(utf8ByteLength(request.prompt))) + 60,
            },
          };
        },
      ),
    };

    const helper = boundedCommandHelper(
      {
        resolveTokenMiserGate: () => "jev",
        resolveTokenMiserSummarizer: () => "configured",
        resolveDecisionModelSettings: () => ({
          model: "jev",
          local: { model: "clef-test", endpoint: "http://localhost:8040" },
          jev: { model: "jev-latest" },
        }),
        resolveDecisionApiKey: async () => "synthetic-fixture-key",
        resolveHelperModelSettings: () => ({
          helpers: {
            token_miser_capture_antigravity: {
              backend: "claude",
              model: "haiku",
            },
          },
        }),
      },
      {},
      undefined,
      {
        origin: "acp:antigravity",
        threadId: TURN_FIXTURE.threadId,
        claude: mockClaudeHelper,
      },
    )!;

    const sentinelsByGate = new Map<string, { overCapSentinel: string; tailSentinel: string }>();
    const deliveredStdoutByGate = new Map<string, string>();
    const objectIdByGate = new Map<string, string>();
    const storedByToolUseId = new Map<string, string>();
    const shimBinDir = createHarnessShimBinDir(directory);
    const shimPath = `${shimBinDir}:${process.env.PATH ?? ""}`;

    reducer = new AutomaticCommandTokenMiser({
      store: tokenMiserStore,
      isEnabledForThread: async () => true,
      resolveParentModel: async () => ({ model: TURN_FIXTURE.model }),
      resolveHelper: () => helper,
      onInterceptionStored: async (entry) => {
        storedByToolUseId.set(entry.toolUseId, entry.objectId);
        internals.rememberActiveTokenMiserReplayEntry(entry);
        await internals.publishLiveTokenMiserLedgerEntryInOrder(entry);
      },
    });
    const gatesByCompletionReq = new Map<number, TurnFixture["gatedCommands"]>();
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const bucket = gatesByCompletionReq.get(gate.completedAtRequest) ?? [];
      bucket.push(gate);
      gatesByCompletionReq.set(gate.completedAtRequest, bucket);
    }
    const retrievalsByReq = new Map<number, TurnFixture["retrievals"]>();
    for (const retrieval of TURN_FIXTURE.retrievals) {
      const bucket = retrievalsByReq.get(retrieval.requestNumber) ?? [];
      bucket.push(retrieval);
      retrievalsByReq.set(retrieval.requestNumber, bucket);
    }

    const emitContextWindow = async (usedTokens: number, turnId = TURN_FIXTURE.turnId) => {
      const event: AgentEvent = {
        backend: TURN_FIXTURE.backend,
        notification: {
          method: "thread/contextWindow/updated",
          params: {
            threadId: TURN_FIXTURE.threadId,
            turnId,
            usedTokens,
            modelContextWindow: TURN_FIXTURE.modelContextWindow,
          },
        },
      };
      await registry.publishLocalEvent(event);
    };

    for (const req of TURN_FIXTURE.requests) {
      await emitContextWindow(req.contextUsedTokens);

      // Record active-turn edits matching the real Fix Flaky Lazy Image Test timeline
      // before Vitest/oxlint verification gates run.
      if (req.requestNumber === 40) {
        reducer.recordTouchedFiles({
          backend: TURN_FIXTURE.backend,
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          paths: [
            "apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
            "apps/desktop/e2e/renderer-layout/transcript.spec.ts",
          ],
        });
      }

      // Replay any retrievals invoked in this request.
      const reqRetrievals = retrievalsByReq.get(req.requestNumber) ?? [];
      for (let i = 0; i < reqRetrievals.length; i++) {
        const ret = reqRetrievals[i]!;
        const objectId = objectIdByGate.get(ret.gateKey)!;
        // Space parallel retrievals in req#45 by >250ms to prove single-charge
        // relies on context snapshot identity, not a fragile wall-clock timer.
        if (i > 0) {
          await new Promise((resolve) => setTimeout(resolve, 270));
        }
        const recorded = await tokenMiserStore.confirmDirectRetrieval({
          objectId,
          threadId: TURN_FIXTURE.threadId,
          backend: TURN_FIXTURE.backend,
          bytes: ret.retrievedBytes,
          kind: "source",
        });
        expect(recorded).toBe(true);
      }

      // Replay any gated commands completing during this request.
      for (const gate of gatesByCompletionReq.get(req.requestNumber) ?? []) {
        activeGateKey = gate.gateKey;
        const synthetic = buildSyntheticOutput({
          gateKey: gate.gateKey,
          sampleKind: gate.sampleKind,
          targetBytes: gate.originalBytes,
        });
        sentinelsByGate.set(gate.gateKey, {
          overCapSentinel: synthetic.overCapSentinel,
          tailSentinel: synthetic.tailSentinel,
        });
        const payloadPath = path.join(directory, `${gate.gateKey}.txt`);
        writeFileSync(payloadPath, synthetic.text, "utf8");
        // Execute the exact fixture command via our temp-PATH shim so search and
        // lint/test/build command classification runs identically to live turns.
        const toolUseId = `tool-${gate.gateKey}`;
        const prepared = await reducer.prepareCommand({
          backend: TURN_FIXTURE.backend,
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          toolUseId,
          toolName: "run_command",
          command: gate.command,
        });
        expect(prepared).toBeDefined();
        const ran = await runShellAsync(prepared!.wrappedCommand, {
          PATH: shimPath,
          HARNESS_PAYLOAD_PATH: payloadPath,
          HARNESS_EXIT_CODE: String(gate.exitCode),
        });
        expect(ran.exitCode).toBe(gate.exitCode);
        expect(ran.stdout).toContain(`Synthesized ${gate.gateKey} findings`);
        deliveredStdoutByGate.set(gate.gateKey, ran.stdout);
        const confirmed = await reducer.confirmToolCompletion({
          backend: TURN_FIXTURE.backend,
          threadId: TURN_FIXTURE.threadId,
          toolUseId,
          output: ran.stdout,
        });
        expect(confirmed).toBe(true);
        const storedObjectId = storedByToolUseId.get(toolUseId);
        expect(storedObjectId).toBeDefined();
        const storedMeta = await tokenMiserStore.readMetadata(storedObjectId!);
        expect(storedMeta?.disposition).toBe("summarized");
        objectIdByGate.set(gate.gateKey, storedObjectId!);
      }
    }

    // Antigravity emits one turn-end per-turn tokenUsage sum (~6M tokens).
    // That must NOT corrupt the ACP context-window cursor.
    await registry.publishLocalEvent({
      backend: TURN_FIXTURE.backend,
      notification: {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          tokenUsage: {
            total: {
              inputTokens: 6_198_491,
              cachedInputTokens: 5_968_774,
              outputTokens: 62_943,
              totalTokens: 6_261_434,
            },
          },
        },
      },
    });

    // 1. All 6 >10 KB commands invoked the cheap helper summarizer even though
    // every real Jev summary score in the turn was < 0.70 (0.28..0.65).
    expect(helperCalls).toHaveLength(6);
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const call = helperCalls.find((c) => c.gateKey === gate.gateKey)!;
      const sentinels = sentinelsByGate.get(gate.gateKey)!;
      expect(call).toBeDefined();
      expect(call.system).toContain("exceeds the parent agent's truncation cap");
      if (gate.originalBytes <= AUTOMATIC_HELPER_INPUT_MAX_BYTES) {
        // Commands <= 48 KB deliver 100% of raw output including text past AGY's 10 KB cap.
        expect(call.prompt).toContain(sentinels.overCapSentinel);
        expect(call.prompt).toContain(sentinels.tailSentinel);
      } else {
        // 312 KB oxlint output is bounded <= 48 KB + signals and keeps diagnostics + tail.
        expect(call.promptBytes).toBeLessThanOrEqual(AUTOMATIC_HELPER_INPUT_MAX_BYTES + 1_024);
        expect(call.prompt).toContain("bytes omitted from middle");
        expect(call.prompt).toContain(sentinels.tailSentinel);
      }
    }

    // 1b. PWR-266: verify rg gates receive structured production-first hits + __tests__/ summary
    // and the 312 KB oxlint gate receives touched-file confirmation before middle truncation.
    const rgAllCall = helperCalls.find((c) => c.gateKey === "gate-2-rg-all")!;
    expect(rgAllCall.system).toContain("list exact file:line matches for production files first");
    expect(rgAllCall.prompt).toContain("\"commandKind\":\"search\"");
    expect(rgAllCall.prompt).toContain("Production matches (2 hits across 1 file):");
    expect(rgAllCall.prompt).toContain("TranscriptList.tsx:412:");
    expect(rgAllCall.prompt).toContain("Test matches (__tests__/ & tests");
    const rgDelivered = deliveredStdoutByGate.get("gate-2-rg-all")!;
    expect(rgDelivered.indexOf("Production matches (2 hits across 1 file):"))
      .toBeLessThan(rgDelivered.indexOf("Test matches (__tests__/ & tests"));
    expect(rgDelivered).toContain("TranscriptList.tsx:412:");

    const oxlintCall = helperCalls.find((c) => c.gateKey === "gate-5-oxlint")!;
    expect(oxlintCall.system).toContain("Active-turn touched files are listed in touchedFiles");
    expect(oxlintCall.prompt).toContain("\"touchedFiles\":[\"TranscriptList.tsx\",\"transcript.spec.ts\"]");
    expect(oxlintCall.prompt).toContain("0 warnings/errors in touched files: [TranscriptList.tsx, transcript.spec.ts]");
    expect(deliveredStdoutByGate.get("gate-5-oxlint"))
      .toContain("0 warnings/errors in touched files: [TranscriptList.tsx, transcript.spec.ts]");

    // 2. Verify live ACP context-window replay counts match the exact oracle
    // and baselineParentTokens remains honestly capped at AGY's 10,240-byte cap.
    const totalRequests = TURN_FIXTURE.requests.length;
    let totalCachedReplays = 0;
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const objectId = objectIdByGate.get(gate.gateKey)!;
      const meta = (await tokenMiserStore.readMetadata(objectId))!;
      const expectedReplays = Math.max(0, (totalRequests - gate.completedAtRequest) - 2);
      expect(meta.baselineParentTokens).toBe(estimateTokenCount(TURN_FIXTURE.providerCapBytes));
      expect(meta.cachedReplayCount).toBe(expectedReplays);
      expect(meta.cachedBaselineTokens).toBe(expectedReplays * meta.baselineParentTokens);
      totalCachedReplays += meta.cachedReplayCount ?? 0;
    }
    expect(totalCachedReplays).toBe(149);

    // 3. Over-cap retrievals (18.4 KB rg and 312.7 KB oxlint) record revealed
    // bytes without charging a phantom extra parent round-trip, since AGY's own
    // 10 KB truncation cap would have forced a follow-up query anyway.
    const rgMeta = (await tokenMiserStore.readMetadata(objectIdByGate.get("gate-3-rg-src")!))!;
    expect(rgMeta.retrievedCharacters).toBe(7_621);
    expect(rgMeta.retrievalRequestCachedTokens).toBeUndefined();
    const oxlintMeta = (await tokenMiserStore.readMetadata(objectIdByGate.get("gate-5-oxlint")!))!;
    expect(oxlintMeta.retrievedCharacters).toBe(128);
    expect(oxlintMeta.retrievalRequestCachedTokens).toBeUndefined();

    // 4. Turn completion flushes all buffered ACP cached replays to SQLite so
    // a fresh store instance sees all 149 replays persisted immediately.
    await registry.publishLocalEvent({
      backend: TURN_FIXTURE.backend,
      notification: {
        method: "turn/completed",
        params: {
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          turn: { id: TURN_FIXTURE.turnId, status: "completed", output: [] },
        },
      },
    });
    const reopenedStore = new TokenMiserStore(path.join(directory, "token-miser-objects"));
    let persistedReplays = 0;
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const persisted = (await reopenedStore.readMetadata(objectIdByGate.get(gate.gateKey)!))!;
      const expectedReplays = Math.max(0, (totalRequests - gate.completedAtRequest) - 2);
      expect(persisted.cachedReplayCount).toBe(expectedReplays);
      persistedReplays += persisted.cachedReplayCount ?? 0;
    }
    expect(persistedReplays).toBe(149);

    // 4. Verify thread-level Token Miser accounting reflects live cached replays.
    const accountingHelper = internals as unknown as {
      withTokenMiserAccounting(params: {
        backend: "acp:antigravity";
        threadId: string;
        accounting: ThreadToolAccounting;
      }): Promise<ThreadToolAccounting>;
    };
    const accounting = (await accountingHelper.withTokenMiserAccounting({
      backend: TURN_FIXTURE.backend,
      threadId: TURN_FIXTURE.threadId,
      accounting: await store.readThreadToolAccounting({
        backend: TURN_FIXTURE.backend,
        threadId: TURN_FIXTURE.threadId,
      }),
    })).tokenMiser!;
    expect(accounting.cachedReplayCount).toBe(149);
    expect(accounting.cachedBaselineTokens).toBeGreaterThan(300_000);

    // 5. Turn 2 continues monotonically above 168,534 (proving turn-end 6M sum
    // did not poison the cursor), then compacts sharply (172,000 -> 35,000),
    // freezing pre-compaction gates while allowing a new post-compaction gate
    // to accrue replays cleanly.
    await emitContextWindow(172_000, "turn-2");
    const afterTurn2Step = (await tokenMiserStore.readMetadata(objectIdByGate.get("gate-6-repeat10")!))!;
    expect(afterTurn2Step.cachedReplayCount).toBe(7);

    // Compaction drop (>50% drop in context fill).
    await emitContextWindow(35_000, "turn-2");
    const frozenMeta = (await tokenMiserStore.readMetadata(objectIdByGate.get("gate-6-repeat10")!))!;
    expect(frozenMeta.replayTrackingStoppedAt).toEqual(expect.any(Number));

    // Create a post-compaction gate and advance 3 requests.
    const postCompactionGate = await tokenMiserStore.store({
      backend: TURN_FIXTURE.backend,
      threadId: TURN_FIXTURE.threadId,
      turnId: "turn-2",
      toolUseId: "tool-post-compaction",
      toolName: "run_command",
      output: "p".repeat(14_000),
      baselineCharacters: 14_000,
      baselineParentTokenCap: estimateTokenCount(TURN_FIXTURE.providerCapBytes),
      replacementCharacters: 1_200,
      summary: { summary: "Post-compaction summary.", usefulDetails: [] },
      parentModel: TURN_FIXTURE.model,
    });
    internals.rememberActiveTokenMiserReplayEntry(postCompactionGate);
    await emitContextWindow(40_000, "turn-2");
    await emitContextWindow(45_000, "turn-2");
    await emitContextWindow(50_000, "turn-2");

    // Pre-compaction gate stayed frozen at 7 replays; post-compaction gate accrued 1 replay.
    expect((await tokenMiserStore.readMetadata(objectIdByGate.get("gate-6-repeat10")!))?.cachedReplayCount).toBe(7);
    expect((await tokenMiserStore.readMetadata(postCompactionGate.objectId))?.cachedReplayCount).toBe(1);
  });

  it("replays the 56-request ACP context-window replay and compaction trajectory cross-platform", async () => {
    const internals = registryModules(registry).threadUsageLedger;
    const objectIdByGate = new Map<string, string>();
    const gatesByCompletionReq = new Map<number, TurnFixture["gatedCommands"]>();
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const bucket = gatesByCompletionReq.get(gate.completedAtRequest) ?? [];
      bucket.push(gate);
      gatesByCompletionReq.set(gate.completedAtRequest, bucket);
    }
    const retrievalsByReq = new Map<number, TurnFixture["retrievals"]>();
    for (const retrieval of TURN_FIXTURE.retrievals) {
      const bucket = retrievalsByReq.get(retrieval.requestNumber) ?? [];
      bucket.push(retrieval);
      retrievalsByReq.set(retrieval.requestNumber, bucket);
    }

    const emitContextWindow = async (usedTokens: number, turnId = TURN_FIXTURE.turnId) => {
      const event: AgentEvent = {
        backend: TURN_FIXTURE.backend,
        notification: {
          method: "thread/contextWindow/updated",
          params: {
            threadId: TURN_FIXTURE.threadId,
            turnId,
            usedTokens,
            modelContextWindow: TURN_FIXTURE.modelContextWindow,
          },
        },
      };
      await registry.publishLocalEvent(event);
    };

    for (const req of TURN_FIXTURE.requests) {
      await emitContextWindow(req.contextUsedTokens);
      for (const ret of retrievalsByReq.get(req.requestNumber) ?? []) {
        const recorded = await tokenMiserStore.confirmDirectRetrieval({
          objectId: objectIdByGate.get(ret.gateKey)!,
          threadId: TURN_FIXTURE.threadId,
          backend: TURN_FIXTURE.backend,
          bytes: ret.retrievedBytes,
          kind: "source",
        });
        expect(recorded).toBe(true);
      }
      for (const gate of gatesByCompletionReq.get(req.requestNumber) ?? []) {
        const stored = await tokenMiserStore.store({
          backend: TURN_FIXTURE.backend,
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          toolUseId: `xplat-${gate.gateKey}`,
          toolName: "run_command",
          output: "a".repeat(Math.min(gate.originalBytes, 16_000)),
          baselineCharacters: gate.originalBytes,
          baselineParentTokenCap: estimateTokenCount(TURN_FIXTURE.providerCapBytes),
          replacementCharacters: 1_200,
          summary: { summary: `Summary for ${gate.gateKey}.`, usefulDetails: [] },
          parentModel: TURN_FIXTURE.model,
        });
        internals.rememberActiveTokenMiserReplayEntry(stored);
        objectIdByGate.set(gate.gateKey, stored.objectId);
      }
    }

    let totalReplays = 0;
    for (const gate of TURN_FIXTURE.gatedCommands) {
      const meta = (await tokenMiserStore.readMetadata(objectIdByGate.get(gate.gateKey)!))!;
      const expectedReplays = Math.max(0, (TURN_FIXTURE.requests.length - gate.completedAtRequest) - 2);
      expect(meta.cachedReplayCount).toBe(expectedReplays);
      totalReplays += meta.cachedReplayCount ?? 0;
    }
    expect(totalReplays).toBe(149);
    // Over-cap retrievals record retrieved characters without phantom round-trip debit.
    expect((await tokenMiserStore.readMetadata(objectIdByGate.get("gate-5-oxlint")!))?.retrievedCharacters)
      .toBe(128);
    expect((await tokenMiserStore.readMetadata(objectIdByGate.get("gate-5-oxlint")!))?.retrievalRequestCachedTokens)
      .toBeUndefined();

    // Terminal turn notification persists buffered ACP replays to SQLite.
    await registry.publishLocalEvent({
      backend: TURN_FIXTURE.backend,
      notification: {
        method: "turn/completed",
        params: {
          threadId: TURN_FIXTURE.threadId,
          turnId: TURN_FIXTURE.turnId,
          turn: { id: TURN_FIXTURE.turnId, status: "completed", output: [] },
        },
      },
    });
    const reopened = new TokenMiserStore(path.join(directory, "token-miser-objects"));
    expect((await reopened.readMetadata(objectIdByGate.get("gate-2-rg-all")!))?.cachedReplayCount).toBe(42);
  });

  it("property: parallel retrievals on under-cap outputs in one ACP context snapshot charge retrievalRequestCachedTokens once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1_000, max: 500_000 }),
        fc.integer({ min: 1, max: 6 }),
        async (usedTokens, retrievalCount) => {
          const threadId = `prop-thread-${usedTokens}-${retrievalCount}`;
          const gate = await tokenMiserStore.store({
            backend: "acp:antigravity",
            threadId,
            turnId: "turn-prop",
            toolUseId: "tool-prop",
            toolName: "run_command",
            output: "z".repeat(8_000),
            baselineCharacters: 8_000,
            baselineParentTokenCap: estimateTokenCount(10_240),
            replacementCharacters: 1_200,
            summary: { summary: "Property test gate.", usefulDetails: [] },
          });
          tokenMiserStore.recordParentContextTokens({
            backend: "acp:antigravity",
            threadId,
            usedTokens,
          });
          for (let i = 0; i < retrievalCount; i++) {
            await tokenMiserStore.confirmDirectRetrieval({
              objectId: gate.objectId,
              threadId,
              backend: "acp:antigravity",
              bytes: 120,
              kind: "source",
            });
          }
          const meta = (await tokenMiserStore.readMetadata(gate.objectId))!;
          expect(meta.retrievalRequestCachedTokens).toBe(usedTokens);
          expect(meta.retrievedCharacters).toBe(120 * retrievalCount);
        },
      ),
      { numRuns: 5 },
    );
  });

  it.skipIf(process.platform === "win32")(
    "wires handleAntigravityPreToolUse and awaits item/completed confirmation before replay, turn/completed flush, and next turn/started",
    async () => {
      const profile = initializeAppState();
      profile.stateDb.stopGc();
      await profile.overlayStore.moveLegacyThreadUsageActivities();
      initializeDesktopConfigStore();
      initializeDesktopSettingsService();
      const liveRegistry = createDesktopBackendRegistry({
        overlayStore: profile.overlayStore,
        mcpConnectionService: null,
        resolveTokenMiserBoundedCommands: () => true,
        resolveTokenMiserEnabled: () => false,
      });
      try {
        const startup = liveRegistry as unknown as {
          subAgentStartupReconciliation: Promise<void>;
          usageTurnStartupRepair: Promise<void>;
        };
        await Promise.all([startup.subAgentStartupReconciliation, startup.usageTurnStartupRepair]);

        const internal = liveRegistry as unknown as {
          acpBackend: { resolveSessionIdForProtocolSessionId: (backend: string, id: string) => string | undefined };
          context: { turnState: { registerTurn: (turn: { backend: "acp:antigravity"; threadId: string; turnId: string }) => void } };
          tokenMiserHookBridge?: { options: { handleAntigravityPreToolUse?: (payload: unknown) => Promise<{ decision: string; overwrite?: { CommandLine?: string } }> } };
          tokenMiserStore?: TokenMiserStore;
        };
        const threadId = "thread-ag-wired-e2e";
        const turnId = "turn-ag-wired-1";
        const toolUseId = "call-ag-wired-1";
        vi.spyOn(internal.acpBackend, "resolveSessionIdForProtocolSessionId").mockImplementation(
          (backend, id) => (backend === "acp:antigravity" && id === "conv-ag-1" ? threadId : undefined),
        );
        internal.context.turnState.registerTurn({ backend: "acp:antigravity", threadId, turnId });

        // Start turn 1 via real registry event so TokenMiserStore tracks active turnId.
        await liveRegistry.publishLocalEvent({
          backend: "acp:antigravity",
          notification: {
            method: "turn/started",
            params: { threadId, turn: { id: turnId } },
          },
        });

        // Emit active-turn Antigravity file edits so DesktopBackendRegistry records
        // touched files in memory (zero SQLite writes) for the subsequent lint command.
        await liveRegistry.publishLocalEvent({
          backend: "acp:antigravity",
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "edit-ag-wired-1",
                type: "commandExecution",
                status: "completed",
                acpFileEdit: true,
                path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
              },
            },
          },
        });
        const liveReducer = (liveRegistry as unknown as {
          automaticCommandTokenMiser?: AutomaticCommandTokenMiser;
        }).automaticCommandTokenMiser!;
        expect(liveReducer.getTouchedFiles("acp:antigravity", threadId, turnId)).toEqual([
          "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
        ]);

        const shimBinDir = createHarnessShimBinDir(directory);
        const payloadPath = path.join(directory, "wired-ag-payload.txt");
        writeFileSync(
          payloadPath,
          "! eslint(no-unused-vars): unused var\n   ,-[apps/desktop/src/main/other.ts:10:5]\n".repeat(420),
          "utf8",
        );
        const bridgeHandler = internal.tokenMiserHookBridge?.options.handleAntigravityPreToolUse;
        expect(bridgeHandler).toBeDefined();
        const hookResponse = await bridgeHandler!({
          conversationId: "conv-ag-1",
          toolCall: {
            id: toolUseId,
            name: "run_command",
            args: {
              CommandLine: "OXLINT_THREADS=4 pnpm lint:oxlint",
              IsDaemon: false,
            },
          },
        });
        expect(hookResponse.overwrite?.CommandLine).toBeDefined();
        const ran = await runShellAsync(hookResponse.overwrite!.CommandLine!, {
          PATH: `${shimBinDir}:${process.env.PATH ?? ""}`,
          HARNESS_PAYLOAD_PATH: payloadPath,
          HARNESS_EXIT_CODE: "0",
        });
        expect(ran.exitCode).toBe(0);
        expect(ran.stdout).toContain("Output reference:");
        expect(ran.stdout).toContain("0 warnings/errors in touched files: [TranscriptList.tsx]");

        // Fire item/completed, 3 contextWindow replays, turn/completed, and next turn/started
        // concurrently to verify confirmation is awaited before replays, flush, and turn rollover.
        await Promise.all([
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: {
                  id: toolUseId,
                  type: "commandExecution",
                  status: "completed",
                  command: `sh -c 'cat "$1"' -- '${payloadPath}'`,
                  aggregatedOutput: ran.stdout,
                },
              },
            },
          }),
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "thread/contextWindow/updated",
              params: { threadId, turnId, usedTokens: 50_000, modelContextWindow: 512_000 },
            },
          }),
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "thread/contextWindow/updated",
              params: { threadId, turnId, usedTokens: 60_000, modelContextWindow: 512_000 },
            },
          }),
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "thread/contextWindow/updated",
              params: { threadId, turnId, usedTokens: 70_000, modelContextWindow: 512_000 },
            },
          }),
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "turn/completed",
              params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
            },
          }),
          liveRegistry.publishLocalEvent({
            backend: "acp:antigravity",
            notification: {
              method: "turn/started",
              params: { threadId, turn: { id: "turn-ag-wired-2" } },
            },
          }),
        ]);

        const stored = await internal.tokenMiserStore!.listMetadata(threadId);
        expect(stored).toHaveLength(1);
        expect(stored[0]?.disposition).toBe("summarized");
        expect(stored[0]?.cachedReplayCount).toBe(1);
        // Active-turn touched files were cleared on turn/completed.
        expect(liveReducer.getTouchedFiles("acp:antigravity", threadId, turnId)).toEqual([]);
      } finally {
        await liveRegistry.close();
        disposeDesktopSettingsService();
        disposeAppState();
      }
    },
  );
});
