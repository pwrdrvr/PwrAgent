import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryAutopilotMode,
  FactoryPolicy,
  FactoryRun,
  FactoryRunStatus,
} from "@pwragent/shared/factory-autopilot";
import {
  formatFactoryHarnessLabel,
  isRawFactoryIdentifier,
  type FactoryEvidenceSnapshot,
  type FactoryLinkedThreadSummary,
  type FactoryReceiptProjection,
  type FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "../factory-board";
import {
  applyRunBarControl,
  countFailingChecks,
  formatFactoryThreadTitle,
  resolveDrawerLandingGates,
  resolveDrawerMetrics,
  resolveDrawerRunBar,
  resolveDrawerThreads,
  sortCheckReceipts,
} from "../factory-drawer-model";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function makePolicy(mode: FactoryAutopilotMode): FactoryPolicy {
  return {
    source: { ref: "main", commitOid: BASE, path: ".pwragent/factory.toml", found: true },
    autopilot: { mode, dailySpendUsd: 30, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: false },
    triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" },
    seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
  };
}

function makeRun(mode: FactoryAutopilotMode, status: FactoryRunStatus, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return {
    id: "run-1",
    projectKey: "directory:/workspace/aster",
    repository: "northwind-labs/Aster-Factory-Fixture",
    sourceKey: "pr:42",
    source: {
      kind: "manual_pr",
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 42,
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
    },
    title: "Refactor streaming queue backpressure",
    referenceLabel: "#42",
    policy: makePolicy(mode),
    stage: "review",
    status,
    prNumber: 42,
    prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
    headOid: HEAD,
    baseOid: BASE,
    changedFiles: ["src/queue.ts"],
    spec: { required: false, approved: false },
    review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
    threads: {},
    steps: [],
    spendUsd: 1.25,
    revision: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe("factory-drawer-model properties and state machine", () => {
  it("enforces Run bar visibility and state-transition invariants across arbitrary command sequences", () => {
    const modeArb = fc.constantFrom<FactoryAutopilotMode>("off", "observe", "semi_auto", "enforce");
    const statusArb = fc.constantFrom<FactoryRunStatus>(
      "active", "needs_you", "waiting", "paused", "taken_over", "completed", "cancelled",
    );
    const actionArb = fc.constantFrom<"pause" | "resume" | "take_over">("pause", "resume", "take_over");

    fc.assert(fc.property(
      modeArb,
      statusArb,
      fc.array(actionArb, { maxLength: 16 }),
      (mode, initialStatus, actions) => {
        let status = initialStatus;
        let sawTerminal = mode === "off"
          || status === "taken_over"
          || status === "completed"
          || status === "cancelled";

        const assertBarInvariants = (currentStatus: FactoryRunStatus) => {
          const bar = resolveDrawerRunBar(makeRun(mode, currentStatus));
          const expectedControl = mode !== "off"
            && currentStatus !== "taken_over"
            && currentStatus !== "completed"
            && currentStatus !== "cancelled";
          expect(bar.canControl).toBe(expectedControl);
          expect(bar.canTakeOver).toBe(expectedControl);
          // Pause and Resume are strictly mutually exclusive.
          expect(bar.canPause && bar.canResume).toBe(false);
          expect(bar.canResume).toBe(expectedControl && currentStatus === "paused");
          expect(bar.canPause).toBe(expectedControl && currentStatus !== "paused");
          if (sawTerminal) {
            expect(bar.canControl).toBe(false);
          }
          if (mode === "off") {
            expect(bar.modeTitle).toBe("Autopilot off");
          } else if (currentStatus === "taken_over") {
            expect(bar.modeTitle).toBe("Taken over");
          }
        };

        assertBarInvariants(status);
        for (const action of actions) {
          const barBefore = resolveDrawerRunBar(makeRun(mode, status));
          const next = applyRunBarControl(status, mode, action);
          if (!barBefore.canControl) {
            expect(next).toBe(status);
          } else if (action === "take_over") {
            expect(next).toBe("taken_over");
            sawTerminal = true;
          } else if (action === "pause" && barBefore.canPause) {
            expect(next).toBe("paused");
          } else if (action === "resume" && barBefore.canResume) {
            expect(next).toBe("active");
          }
          status = next;
          assertBarInvariants(status);
        }
      },
    ), { numRuns: 100 });
  });

  it("never renders raw UUIDs, opaque hex IDs, or pwragent:// URLs as human thread titles", () => {
    const uuidArb = fc.uuid();
    const rawIdArb = fc.oneof(
      uuidArb,
      fc.constant("pwragent://thread/123e4567-e89b-12d3-a456-426614174000?backend=codex"),
      fc.constant("thr_0123456789abcdef0123"),
      fc.constant("a".repeat(32)),
      fc.constant("   "),
      fc.constant(undefined),
    );
    const backendArb = fc.constantFrom("codex", "claude", "acp:gemini", "acp:antigravity", "acp:kimi");

    fc.assert(fc.property(
      rawIdArb,
      uuidArb,
      backendArb,
      fc.option(fc.integer({ min: 1, max: 9999 }), { nil: undefined }),
      (title, threadUuid, backend, prNumber) => {
        const threadRef = `pwragent://thread/${threadUuid}?backend=${backend}`;
        const label = formatFactoryThreadTitle({ title, threadRef, prNumber });
        expect(label.length).toBeGreaterThan(0);
        expect(isRawFactoryIdentifier(label)).toBe(false);
        expect(label).not.toContain(threadUuid);
        expect(label).not.toContain("pwragent://");
        if (prNumber !== undefined) {
          expect(label.startsWith(`#${prNumber} · `)).toBe(true);
        }
      },
    ), { numRuns: 100 });
  });

  it("deduplicates threads across PR localState, linkedThread, run threads, and steps with at most one owner", () => {
    const threadIdsArb = fc.uniqueArray(fc.uuid(), { minLength: 1, maxLength: 5 });

    fc.assert(fc.property(
      threadIdsArb,
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 0, max: 4 }),
      (ids, hasLinkedThread, hasRun, ownerIdxRaw) => {
        const refs = ids.map((id, index) => ({
          id,
          ref: `pwragent://thread/${id}?backend=${index % 2 === 0 ? "codex" : "claude"}${index === 2 ? "&instanceId=peer-studio" : ""}`,
        }));
        const ownerEntry = refs[ownerIdxRaw % refs.length]!;
        const prThreads: FactoryLinkedThreadSummary[] = [
          ...refs.map((entry, index): FactoryLinkedThreadSummary => ({
            threadRef: entry.ref,
            running: index === 0,
            snoozed: false,
            settled: false,
            ...(index === 2 ? { instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "disconnected" } : {}),
            ...(index === 1 ? { title: entry.id } : { title: `Human thread ${index + 1}` }),
            harnessLabel: formatFactoryHarnessLabel(index % 2 === 0 ? "codex" : "claude", "gpt-5.5-codex"),
          })),
          // Intentional duplicate to verify deduplication.
          {
            threadRef: refs[0]!.ref,
            running: false,
            snoozed: false,
            settled: false,
          },
        ];

        const run = hasRun
          ? makeRun("semi_auto", "active", {
              threads: {
                builder: refs[0]!.ref,
                ...(refs[1] ? { reviewer: refs[1]!.ref } : {}),
              },
              steps: refs.map((entry, index) => ({
                id: `step-${index}`,
                stage: "build",
                kind: "builder_started",
                status: "done",
                title: `Step ${index}`,
                detail: "Executed",
                startedAt: 1000 + index,
                threadRef: entry.ref,
              })),
            })
          : undefined;

        const row: FactoryRow = {
          key: "github:R_aster:42",
          title: "Refactor streaming queue backpressure",
          context: "#42 · Pull request",
          lane: "Agents working",
          reason: "Agent working",
          pr: {
            number: 42,
            title: "Refactor streaming queue backpressure",
            url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD, baseOid: BASE },
            localState: {
              threads: prThreads,
              agentRunning: true,
              snoozed: false,
              settled: false,
            },
          },
          ...(hasLinkedThread
            ? {
                linkedThread: {
                  backend: "codex",
                  threadId: ownerEntry.id,
                  threadRef: ownerEntry.ref,
                  title: ownerEntry.id, // Raw UUID on linkedThread must still resolve to human label!
                  running: true,
                  openPrCount: 1,
                  canCloseAndSettle: true,
                },
              }
            : {}),
          ...(run ? { run } : {}),
        };

        const resolved = resolveDrawerThreads(row);
        const seenRefs = new Set(resolved.threads.map((item) => item.threadRef));
        // Zero duplicate thread references.
        expect(seenRefs.size).toBe(resolved.threads.length);

        const owners = resolved.threads.filter((item) => item.isOwner);
        expect(owners.length).toBeLessThanOrEqual(1);
        if (resolved.ownerThread) {
          expect(owners).toHaveLength(1);
          expect(resolved.threads[0]?.threadRef).toBe(resolved.ownerThread.threadRef);
          expect(owners[0]?.threadRef).toBe(resolved.ownerThread.threadRef);
        } else {
          expect(owners).toHaveLength(0);
        }

        // Strict owner precedence rule.
        if (hasLinkedThread) {
          expect(resolved.ownerThread?.threadRef).toBe(ownerEntry.ref);
        } else if (refs.length === 1) {
          expect(resolved.ownerThread?.threadRef).toBe(refs[0]!.ref);
        } else if (hasRun) {
          const expectedRunActive = run!.threads.reviewer ?? run!.threads.builder;
          expect(resolved.ownerThread?.threadRef).toBe(expectedRunActive);
        } else {
          expect(resolved.ownerThread).toBeUndefined();
        }

        // Zero raw UUIDs in any display title.
        for (const item of resolved.threads) {
          expect(isRawFactoryIdentifier(item.displayTitle)).toBe(false);
          for (const rawId of ids) {
            expect(item.displayTitle).not.toContain(rawId);
          }
        }

        // Metrics and landing gates always produce fixed structural shapes.
        const metrics = resolveDrawerMetrics({ row, ownerThread: resolved.ownerThread, now: 600_000 });
        expect(metrics.elapsedValue.length).toBeGreaterThan(0);
        expect(metrics.costValue.length).toBeGreaterThan(0);

        const gates = resolveDrawerLandingGates({ row });
        expect(gates.map((gate) => gate.key)).toEqual(["ci", "review", "approval"]);
      },
    ), { numRuns: 80 });
  });

  it("sorts required checks ahead of optional checks and counts failing checks accurately", () => {
    const statusArb = fc.constantFrom<FactoryReceiptStatus>(
      "current", "failed", "conflict", "pending", "stale_head", "inconclusive", "absent",
    );
    const receiptArb: fc.Arbitrary<FactoryReceiptProjection> = fc.record({
      kind: fc.constantFrom("test" as const, "integration" as const),
      name: fc.string({ minLength: 1, maxLength: 24 }),
      source: fc.constant("github" as const),
      status: statusArb,
      required: fc.boolean(),
    });

    fc.assert(fc.property(
      fc.array(receiptArb, { maxLength: 16 }),
      (receipts) => {
        const sorted = sortCheckReceipts(receipts);
        expect(sorted).toHaveLength(receipts.length);
        let seenOptional = false;
        for (const item of sorted) {
          if (!item.required) seenOptional = true;
          else expect(seenOptional).toBe(false);
        }

        const expectedFailing = receipts.filter(
          (item) => item.status === "failed" || item.status === "conflict",
        ).length;
        const evidence: FactoryEvidenceSnapshot = {
          pullRequest: {
            number: 1,
            title: "Test PR",
            url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/1",
            lifecycle: "open",
            draft: false,
            firstParty: true,
          },
          revision: { headOid: HEAD, baseOid: BASE },
          revisionState: "current",
          ci: expectedFailing > 0 ? "failed" : "passed",
          review: "absent",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          receipts,
          digest: "d",
        };
        const row: FactoryRow = {
          key: "k",
          title: "Test PR",
          context: "#1 · Pull request",
          lane: expectedFailing > 0 ? "Needs you" : "Waiting",
          reason: "Test",
          pr: evidence.pullRequest,
        };
        expect(countFailingChecks(evidence, row)).toBe(expectedFailing);
      },
    ), { numRuns: 100 });
  });

  it("treats duplicate entries for the same sole PR thread as a single owner thread (shrunk counterexample)", () => {
    const ref = "pwragent://thread/00000000-0000-1000-8000-000000000000?backend=codex";
    const row: FactoryRow = {
      key: "github:R_aster:42",
      title: "Refactor streaming queue backpressure",
      context: "#42 · Pull request",
      lane: "Agents working",
      reason: "Agent working",
      pr: {
        number: 42,
        title: "Refactor streaming queue backpressure",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        localState: {
          threads: [
            { threadRef: ref, running: true, snoozed: false, settled: false, title: "Fix queue" },
            { threadRef: ref, running: false, snoozed: false, settled: false },
          ],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
    };
    const resolved = resolveDrawerThreads(row);
    expect(resolved.threads).toHaveLength(1);
    expect(resolved.ownerThread?.threadRef).toBe(ref);
    expect(resolved.threads[0]?.isOwner).toBe(true);
  });
});
