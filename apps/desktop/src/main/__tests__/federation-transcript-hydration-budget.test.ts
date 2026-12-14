import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { describeLargeThreadReadResult } from "@pwragent/federation/federation-envelope-diagnostics";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type {
  AcpBackendId,
  AppServerBackendKind,
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReasoningEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { isBannedAcpRegistryId } from "../acp/acp-agent-allowlist";
import { ACP_LOCAL_AGENT_STRATEGIES } from "../acp/acp-local-strategies";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";
import { projectThreadDisplay } from "../app-server/thread-display";
import {
  materializeFederationThreadRead,
  projectFederationThreadRead,
} from "../federation/federation-thread-read";

// Keep this record keyed by the settings contract's `acpAgents` so adding a
// new ACP provider fails typecheck until it is included in hydration budgets.
const CONTRACT_ACP_AGENTS: Record<keyof DesktopSettingsSnapshot["acpAgents"], true> = {
  antigravity: true,
  gemini: true,
  grok: true,
  kimi: true,
  opencode: true,
  qwen: true,
};

const SUPPORTED_ACP_BACKENDS = (Object.keys(CONTRACT_ACP_AGENTS) as Array<keyof typeof CONTRACT_ACP_AGENTS>)
  .sort()
  .map((id): AcpBackendId => `acp:${id}`);

const ALL_HYDRATION_BACKENDS: readonly AppServerBackendKind[] = [
  ...SUPPORTED_ACP_BACKENDS,
  "codex",
  "claude",
];

type HydrationBudgetMetrics = {
  decodedBytes: number;
  gzipBytes: number;
  entriesSent: number;
  activityDetailsBytes: number;
  reasoningBodyBytes: number;
};

type HydrationScenarioId =
  | "acp-initial"
  | "codex-initial"
  | "revisit-stable"
  | "revisit-plus-one"
  | "revisit-metadata-only"
  | "revisit-active-turn-settle";

type HydrationScenarioResult = {
  id: HydrationScenarioId;
  label: string;
  backends: AppServerBackendKind[];
  observed: HydrationBudgetMetrics;
  ceilings: HydrationBudgetMetrics;
  deferrals: {
    activities: number;
    reasonings: number;
  };
};

// Deterministic varied text with realistic gzip entropy (roughly 3.5x-5.5x
// compression, matching real command logs, code reads, and reasoning blocks).
function deterministicLogBlock(seed: string, targetBytes: number): string {
  const lines: string[] = [];
  let bytes = 0;
  let lineIndex = 0;
  while (bytes < targetBytes) {
    const digest = createHash("sha256")
      .update(`${seed}:${lineIndex}`)
      .digest("hex");
    const modulePath = `apps/desktop/src/main/${digest.slice(0, 8)}/worker-${digest.slice(8, 12)}.ts`;
    const durationMs = parseInt(digest.slice(12, 16), 16) % 900;
    const status = lineIndex % 7 === 0 ? "WARN" : "INFO";
    const line = `[${status}] ${modulePath}:${(lineIndex * 13) + 17} check=${digest.slice(16, 36)} elapsed=${durationMs}ms token=${digest.slice(36, 52)}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line, "utf8");
    lineIndex += 1;
  }
  return lines.join("");
}

function buildRealisticFiveTurnFixture(
  backend: AppServerBackendKind,
  options?: {
    activeLastTurn?: boolean;
    extraTailMessage?: boolean;
    pendingRequest?: AppServerReadThreadResponse["pendingRequest"];
    settledActiveTurnTail?: boolean;
  },
): AppServerReadThreadResponse {
  const threadId = `budget-${backend.replace(":", "-")}-thread`;
  const entries: AppServerThreadEntry[] = [];
  const messages: AppServerThreadMessageEntry[] = [];
  const baseTime = 1_765_000_000_000;
  const totalTurns = 5;

  for (let turnIndex = 0; turnIndex < totalTurns; turnIndex += 1) {
    const isLastTurn = turnIndex === totalTurns - 1;
    const isActiveTurn = Boolean(options?.activeLastTurn && isLastTurn);
    const turnId = backend === "codex"
      ? `turn-${turnIndex + 1}`
      : `pending:${threadId}:${turnIndex + 1}`;
    const turnStartedAt = baseTime + (turnIndex * 120_000);
    const turnMeta = {
      id: turnId,
      status: isActiveTurn ? ("in_progress" as const) : ("completed" as const),
      startedAt: turnStartedAt,
      ...(isActiveTurn ? {} : { completedAt: turnStartedAt + 95_000, durationMs: 95_000 }),
    };

    const userText = `Investigate turn ${turnIndex + 1} federated hydration path and verify replay budgets across owner and viewer.`;
    const userMessage: AppServerThreadMessageEntry = {
      type: "message",
      id: `user-${turnIndex + 1}`,
      role: "user",
      text: userText,
      parts: [{ type: "text", text: userText }],
      createdAt: turnStartedAt,
      turn: turnMeta,
    };
    entries.push(userMessage);
    messages.push(userMessage);

    // Three reasoning blocks per turn (15 total).
    for (let r = 0; r < 3; r += 1) {
      const reasoning: AppServerThreadReasoningEntry = {
        type: "reasoning",
        id: `reasoning-${turnIndex + 1}-${r + 1}`,
        status: isActiveTurn && r === 2 ? "in_progress" : "completed",
        summary: [`Analyze hydration stage ${turnIndex + 1}.${r + 1} and compare wire frame budgets.`],
        content: [deterministicLogBlock(`reasoning:${turnIndex}:${r}`, 4_500)],
        createdAt: turnStartedAt + ((r + 1) * 3_000),
        turn: turnMeta,
      };
      entries.push(reasoning);
    }

    // Sixteen completed tool/command activities per turn (80 total), each with
    // realistic ~12-16 KB command output or tool markdown (~1.1 MB raw total).
    const activitiesPerTurn = isActiveTurn && !options?.settledActiveTurnTail ? 4 : 16;
    for (let a = 0; a < activitiesPerTurn; a += 1) {
      const idPrefix = backend === "codex" ? "activity-" : "call_";
      const entryId = `${idPrefix}t${turnIndex + 1}_a${a + 1}`;
      const isCommand = a % 2 === 0;
      const bodyBytes = 12_000 + ((a % 4) * 1_500);
      const activity: AppServerThreadActivityEntry = {
        type: "activity",
        id: entryId,
        summary: isCommand ? `Run verification slice ${turnIndex + 1}.${a + 1}` : `Read workspace file ${turnIndex + 1}.${a + 1}`,
        status: isActiveTurn && a === activitiesPerTurn - 1 ? "in_progress" : "completed",
        createdAt: turnStartedAt + 10_000 + (a * 1_000),
        turn: turnMeta,
        details: [{
          id: `${entryId}:detail`,
          kind: isCommand ? "command" : "read",
          label: isCommand ? `pnpm test slice-${turnIndex + 1}-${a + 1}` : `read_file segment ${turnIndex + 1}.${a + 1}`,
          status: isActiveTurn && a === activitiesPerTurn - 1 ? "in_progress" : "completed",
          ...(isCommand
            ? {
                command: {
                  displayCommand: `pnpm test --filter slice-${turnIndex + 1}-${a + 1}`,
                  rawCommand: `pnpm test --filter slice-${turnIndex + 1}-${a + 1}`,
                  output: deterministicLogBlock(`cmd:${turnIndex}:${a}`, bodyBytes),
                },
              }
            : {
                markdown: deterministicLogBlock(`tool:${turnIndex}:${a}`, bodyBytes),
              }),
        }],
      };
      entries.push(activity);
    }

    // Keep one compact file-diff edit inline per turn so edits stay usable.
    const editId = backend === "codex" ? `activity-edit-${turnIndex + 1}` : `call_edit_${turnIndex + 1}`;
    entries.push({
      type: "activity",
      id: editId,
      summary: `Edit file_${turnIndex + 1}.ts`,
      status: "completed",
      createdAt: turnStartedAt + 60_000,
      turn: turnMeta,
      details: [{
        id: `${editId}:diff`,
        kind: "write",
        label: `apps/desktop/src/main/example-${turnIndex + 1}.ts`,
        fileDiff: {
          kind: "update",
          diff: `@@ -1,2 +1,3 @@\n const a = ${turnIndex};\n+const b = ${turnIndex + 1};\n`,
          additions: 1,
          removals: 0,
        },
      }],
    });

    if (!isActiveTurn || options?.settledActiveTurnTail) {
      const assistantText = `Completed turn ${turnIndex + 1}: deferred oversized tool output and verified conditional replay checkpoints.`;
      const assistantMessage: AppServerThreadMessageEntry = {
        type: "message",
        id: `assistant-${turnIndex + 1}`,
        role: "assistant",
        text: assistantText,
        parts: [{ type: "text", text: assistantText }],
        createdAt: turnStartedAt + 90_000,
        turn: turnMeta,
      };
      entries.push(assistantMessage);
      messages.push(assistantMessage);
    }
  }

  if (options?.extraTailMessage) {
    const tailText = "Follow-up confirmation appended after initial federated transcript hydration.";
    const tailMessage: AppServerThreadMessageEntry = {
      type: "message",
      id: "assistant-tail-plus-one",
      role: "assistant",
      text: tailText,
      parts: [{ type: "text", text: tailText }],
      createdAt: baseTime + (totalTurns * 120_000) + 5_000,
      turn: {
        id: backend === "codex" ? "turn-5" : `pending:${threadId}:5`,
        status: "completed",
        startedAt: baseTime + ((totalTurns - 1) * 120_000),
        completedAt: baseTime + (totalTurns * 120_000) + 5_000,
        durationMs: 125_000,
      },
    };
    entries.push(tailMessage);
    messages.push(tailMessage);
  }

  return {
    backend,
    threadId,
    fetchedAt: baseTime + 700_000,
    threadStatus: options?.activeLastTurn ? "active" : "idle",
    ...(options?.pendingRequest ? { pendingRequest: options.pendingRequest } : {}),
    replay: {
      entries,
      messages,
      pagination: {
        supportsPagination: true,
        hasPreviousPage: true,
        previousCursor: "cursor-page-2",
      },
      threadStatus: options?.activeLastTurn ? "active" : "idle",
    },
  };
}

function runFederatedTranscriptRead(
  rawResponse: AppServerReadThreadResponse,
  request: AppServerReadThreadRequest,
) {
  const projected = projectThreadDisplay(rawResponse, request);
  const conditional = conditionalThreadRead(
    projected,
    request.knownRevision,
    request.knownPrefixes,
  );
  const wire = projectFederationThreadRead(conditional);
  const envelope: FederationProtocolEnvelope = {
    kind: "response",
    id: "hydration-budget",
    requestId: "hydration-budget-req",
    protocolVersion: 1,
    sourceInstanceId: "inst-owner",
    createdAt: 1_765_000_700_000,
    result: wire,
  };
  const serialized = JSON.stringify(envelope);
  const decodedBytes = Buffer.byteLength(serialized, "utf8");
  const gzipBytes = gzipSync(Buffer.from(serialized, "utf8")).byteLength;
  const diagnostics = describeLargeThreadReadResult(envelope);
  const materialized = materializeFederationThreadRead(wire);
  return {
    projected,
    conditional,
    wire,
    materialized,
    metrics: {
      decodedBytes,
      gzipBytes,
      entriesSent: diagnostics.replayEntryCount ?? 0,
      activityDetailsBytes: diagnostics.activityDetailsBytes ?? 0,
      reasoningBodyBytes: diagnostics.reasoningBodyBytes ?? 0,
    } satisfies HydrationBudgetMetrics,
    deferrals: {
      activities: diagnostics.deferredActivityCount ?? 0,
      reasonings: diagnostics.deferredReasoningCount ?? 0,
    },
  };
}

function maxMetrics(samples: HydrationBudgetMetrics[]): HydrationBudgetMetrics {
  return {
    decodedBytes: Math.max(...samples.map((sample) => sample.decodedBytes)),
    gzipBytes: Math.max(...samples.map((sample) => sample.gzipBytes)),
    entriesSent: Math.max(...samples.map((sample) => sample.entriesSent)),
    activityDetailsBytes: Math.max(...samples.map((sample) => sample.activityDetailsBytes)),
    reasoningBodyBytes: Math.max(...samples.map((sample) => sample.reasoningBodyBytes)),
  };
}

function minDeferrals(samples: Array<{ activities: number; reasonings: number }>) {
  return {
    activities: Math.min(...samples.map((sample) => sample.activities)),
    reasonings: Math.min(...samples.map((sample) => sample.reasonings)),
  };
}

// Ceilings sit tightly above current measured wire sizes so losing activity
// deferral, reasoning deferral, message-part dedup, or prefix-verified delta
// revisits fails CI immediately.
const SCENARIO_CEILINGS: Record<HydrationScenarioId, HydrationBudgetMetrics> = {
  "acp-initial": {
    decodedBytes: 72_000,
    gzipBytes: 8_400,
    entriesSent: 110,
    activityDetailsBytes: 11_000,
    reasoningBodyBytes: 96,
  },
  "codex-initial": {
    decodedBytes: 64_000,
    gzipBytes: 8_400,
    entriesSent: 110,
    activityDetailsBytes: 11_500,
    reasoningBodyBytes: 96,
  },
  "revisit-stable": {
    decodedBytes: 512,
    gzipBytes: 352,
    entriesSent: 0,
    activityDetailsBytes: 0,
    reasoningBodyBytes: 0,
  },
  "revisit-plus-one": {
    decodedBytes: 1_750,
    gzipBytes: 896,
    entriesSent: 1,
    activityDetailsBytes: 0,
    reasoningBodyBytes: 0,
  },
  "revisit-metadata-only": {
    decodedBytes: 1_550,
    gzipBytes: 820,
    entriesSent: 0,
    activityDetailsBytes: 0,
    reasoningBodyBytes: 0,
  },
  "revisit-active-turn-settle": {
    decodedBytes: 15_800,
    gzipBytes: 2_750,
    entriesSent: 22,
    activityDetailsBytes: 2_350,
    reasoningBodyBytes: 32,
  },
};

function assertBudget(label: string, observed: HydrationBudgetMetrics, ceilings: HydrationBudgetMetrics) {
  for (const key of Object.keys(ceilings) as Array<keyof HydrationBudgetMetrics>) {
    expect.soft(observed[key], `${label} ${key}`).toBeLessThanOrEqual(ceilings[key]);
  }
}

describe("federated transcript hydration size budgets", () => {
  it("covers every supported ACP provider in the settings contract and local strategy catalog", () => {
    const strategies = ACP_LOCAL_AGENT_STRATEGIES
      .map((strategy) => strategy.id)
      .filter((id) => !isBannedAcpRegistryId(id))
      .sort();
    expect(strategies).toEqual(Object.keys(CONTRACT_ACP_AGENTS).sort());
  });

  it("enforces initial read and revisit wire-size budgets across all ACP providers, Codex, and Claude", async () => {
    const rawBaseline = buildRealisticFiveTurnFixture("acp:antigravity");
    const rawSerialized = JSON.stringify({
      kind: "response",
      id: "hydration-budget-raw",
      result: rawBaseline,
    });
    const rawDecodedBytes = Buffer.byteLength(rawSerialized, "utf8");
    const rawGzipBytes = gzipSync(Buffer.from(rawSerialized, "utf8")).byteLength;
    expect(rawDecodedBytes).toBeGreaterThan(1_100_000);
    expect(rawGzipBytes).toBeGreaterThan(250_000);

    const displayDemand = {
      resource: "transcript" as const,
      deferActivityDetails: true,
      deferReasoningBodies: true,
    };

    // 1. Initial read: every supported ACP provider must defer activity details and reasoning bodies.
    const acpInitialSamples = SUPPORTED_ACP_BACKENDS.map((backend) => {
      const raw = buildRealisticFiveTurnFixture(backend);
      const read = runFederatedTranscriptRead(raw, {
        backend,
        threadId: raw.threadId,
        knownRevision: "",
        display: displayDemand,
      });
      expect(read.deferrals.activities, `${backend} deferredActivities`).toBe(80);
      expect(read.deferrals.reasonings, `${backend} deferredReasonings`).toBe(15);
      return read;
    });

    // 2. Initial read: Codex parity check.
    const codexRaw = buildRealisticFiveTurnFixture("codex");
    const codexInitial = runFederatedTranscriptRead(codexRaw, {
      backend: "codex",
      threadId: codexRaw.threadId,
      knownRevision: "",
      display: displayDemand,
    });
    expect(codexInitial.deferrals.activities, "codex deferredActivities").toBe(80);
    expect(codexInitial.deferrals.reasonings, "codex deferredReasonings").toBe(15);

    // 3-6. Revisit scenarios across all ACP providers, Codex, and Claude.
    const stableSamples: HydrationBudgetMetrics[] = [];
    const plusOneSamples: HydrationBudgetMetrics[] = [];
    const metadataSamples: HydrationBudgetMetrics[] = [];
    const settleSamples: HydrationBudgetMetrics[] = [];
    const settleDeferrals: Array<{ activities: number; reasonings: number }> = [];
    const deferringBackends: readonly AppServerBackendKind[] = [...SUPPORTED_ACP_BACKENDS, "codex"];

    for (const backend of ALL_HYDRATION_BACKENDS) {
      const initialRaw = buildRealisticFiveTurnFixture(backend);
      const initial = runFederatedTranscriptRead(initialRaw, {
        backend,
        threadId: initialRaw.threadId,
        knownRevision: "",
        display: displayDemand,
      });
      expect(initial.materialized.replayRevision).toBeTruthy();
      expect(initial.materialized.replayPrefixCheckpoints?.length).toBeGreaterThan(0);

      // 3. Stable revisit (unchanged).
      const stable = runFederatedTranscriptRead(initialRaw, {
        backend,
        threadId: initialRaw.threadId,
        display: displayDemand,
        knownRevision: initial.materialized.replayRevision,
        knownPrefixes: initial.materialized.replayPrefixCheckpoints,
      });
      expect(stable.materialized.unchanged, `${backend} stable revisit unchanged`).toBe(true);
      stableSamples.push(stable.metrics);

      // 4. +1 appended entry revisit via prefix-verified delta.
      const plusOneRaw = buildRealisticFiveTurnFixture(backend, { extraTailMessage: true });
      const plusOne = runFederatedTranscriptRead(plusOneRaw, {
        backend,
        threadId: plusOneRaw.threadId,
        display: displayDemand,
        knownRevision: initial.materialized.replayRevision,
        knownPrefixes: initial.materialized.replayPrefixCheckpoints,
      });
      expect(plusOne.materialized.replayDelta?.preservedPrefixCount, `${backend} +1 preserved prefix`).toBe(
        initial.materialized.replay.entries.length,
      );
      const reconstructedPlusOne = [
        ...initial.materialized.replay.entries.slice(0, plusOne.materialized.replayDelta!.preservedPrefixCount),
        ...plusOne.materialized.replay.entries,
      ];
      expect(reconstructedPlusOne).toEqual(plusOne.projected.replay.entries);
      plusOneSamples.push(plusOne.metrics);

      // 5. Metadata-only revisit (pendingRequest added, 0 entries changed).
      const metadataRaw = buildRealisticFiveTurnFixture(backend, {
        pendingRequest: {
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: initialRaw.threadId,
            requestId: "req-budget-1",
            prompt: "Approve command",
          },
        },
      });
      const metadata = runFederatedTranscriptRead(metadataRaw, {
        backend,
        threadId: metadataRaw.threadId,
        display: displayDemand,
        knownRevision: initial.materialized.replayRevision,
        knownPrefixes: initial.materialized.replayPrefixCheckpoints,
      });
      expect(metadata.materialized.replayDelta?.preservedPrefixCount, `${backend} metadata preserved prefix`).toBe(
        initial.materialized.replay.entries.length,
      );
      expect(metadata.materialized.pendingRequest?.params.requestId).toBe("req-budget-1");
      metadataSamples.push(metadata.metrics);

      // 6. Active-turn settlement revisit: earlier 4 turns stay preserved via turn-start checkpoint.
      const activeRaw = buildRealisticFiveTurnFixture(backend, { activeLastTurn: true });
      const activeRead = runFederatedTranscriptRead(activeRaw, {
        backend,
        threadId: activeRaw.threadId,
        knownRevision: "",
        display: displayDemand,
      });
      const settledRaw = buildRealisticFiveTurnFixture(backend, {
        activeLastTurn: false,
        settledActiveTurnTail: true,
      });
      const settled = runFederatedTranscriptRead(settledRaw, {
        backend,
        threadId: settledRaw.threadId,
        display: displayDemand,
        knownRevision: activeRead.materialized.replayRevision,
        knownPrefixes: activeRead.materialized.replayPrefixCheckpoints,
      });
      expect(settled.materialized.replayDelta?.preservedPrefixCount, `${backend} active-turn settle prefix`).toBeGreaterThan(
        Math.floor(activeRead.materialized.replay.entries.length * 0.7),
      );
      const reconstructedSettled = [
        ...activeRead.materialized.replay.entries.slice(0, settled.materialized.replayDelta!.preservedPrefixCount),
        ...settled.materialized.replay.entries,
      ];
      expect(reconstructedSettled).toEqual(settled.projected.replay.entries);
      if (deferringBackends.includes(backend)) {
        settleSamples.push(settled.metrics);
        settleDeferrals.push(settled.deferrals);
      }
    }

    const scenarios: HydrationScenarioResult[] = [
      {
        id: "acp-initial",
        label: "ACP initial read (5 turns)",
        backends: [...SUPPORTED_ACP_BACKENDS],
        observed: maxMetrics(acpInitialSamples.map((sample) => sample.metrics)),
        ceilings: SCENARIO_CEILINGS["acp-initial"],
        deferrals: minDeferrals(acpInitialSamples.map((sample) => sample.deferrals)),
      },
      {
        id: "codex-initial",
        label: "Codex initial read (5 turns)",
        backends: ["codex"],
        observed: codexInitial.metrics,
        ceilings: SCENARIO_CEILINGS["codex-initial"],
        deferrals: codexInitial.deferrals,
      },
      {
        id: "revisit-stable",
        label: "Revisit (unchanged)",
        backends: [...ALL_HYDRATION_BACKENDS],
        observed: maxMetrics(stableSamples),
        ceilings: SCENARIO_CEILINGS["revisit-stable"],
        deferrals: { activities: 0, reasonings: 0 },
      },
      {
        id: "revisit-plus-one",
        label: "Revisit (+1 entry delta)",
        backends: [...ALL_HYDRATION_BACKENDS],
        observed: maxMetrics(plusOneSamples),
        ceilings: SCENARIO_CEILINGS["revisit-plus-one"],
        deferrals: { activities: 0, reasonings: 0 },
      },
      {
        id: "revisit-metadata-only",
        label: "Revisit (metadata change)",
        backends: [...ALL_HYDRATION_BACKENDS],
        observed: maxMetrics(metadataSamples),
        ceilings: SCENARIO_CEILINGS["revisit-metadata-only"],
        deferrals: { activities: 0, reasonings: 0 },
      },
      {
        id: "revisit-active-turn-settle",
        label: "Revisit (active turn settles)",
        backends: [...deferringBackends],
        observed: maxMetrics(settleSamples),
        ceilings: SCENARIO_CEILINGS["revisit-active-turn-settle"],
        deferrals: minDeferrals(settleDeferrals),
      },
    ];

    const artifactPath = process.env.PWRAGENT_FEDERATION_HYDRATION_BENCH_RESULT;
    if (artifactPath) {
      const baseSha = process.env.PWRAGENT_MODEL_BENCH_BASE_SHA ?? null;
      await writeFile(artifactPath, JSON.stringify({
        version: 1,
        baseSha,
        fixture: {
          turns: 5,
          entries: rawBaseline.replay.entries.length,
          rawDecodedBytes,
          rawGzipBytes,
        },
        scenarios,
      }) + "\n");
    }

    for (const scenario of scenarios) {
      assertBudget(scenario.label, scenario.observed, scenario.ceilings);
    }
  });
});
