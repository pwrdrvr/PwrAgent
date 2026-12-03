import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryAutopilotMode,
  FactoryPolicy,
  FactoryRun,
  FactoryRunRole,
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

        // Monotonic merge: refs[0] was reported running=true & titled "Human thread 1"
        // before a trailing duplicate with running=false and no title.
        const firstMerged = resolved.threads.find((item) => item.threadRef === refs[0]!.ref);
        expect(firstMerged?.running).toBe(true);
        expect(firstMerged?.displayTitle).toBe("Human thread 1");

        // Zero raw UUIDs in any display title, and offline/local hostLabel invariant.
        for (const item of resolved.threads) {
          expect(isRawFactoryIdentifier(item.displayTitle)).toBe(false);
          for (const rawId of ids) {
            expect(item.displayTitle).not.toContain(rawId);
          }
          if (item.instanceId && !item.instanceLabel) {
            expect(item.hostLabel).not.toBe("Local");
          }
        }
      },
    ), { numRuns: 80 });
  });

  it("merges duplicate threads monotonically, ignores expired snooze, and labels raw remote peers as Peer", () => {
    const uuidArb = fc.uuid();
    fc.assert(fc.property(
      uuidArb,
      uuidArb,
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 0, max: 2000 }),
      (threadUuid, rawPeerUuid, linkedRunning, summaryRunning, snoozeOffset) => {
        const now = 1_000_000;
        const threadRef = `pwragent://thread/${threadUuid}?backend=codex&instanceId=${rawPeerUuid}`;
        const snoozedUntil = now + (snoozeOffset - 1000);
        const row: FactoryRow = {
          key: "github:R_aster:42",
          title: "Merge test",
          context: "#42 · Pull request",
          lane: "Agents working",
          reason: "Working",
          pr: {
            number: 42,
            title: "Merge test",
            url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
            lifecycle: "open",
            draft: false,
            firstParty: true,
            localState: {
              threads: [
                {
                  threadRef,
                  title: threadUuid, // Raw UUID must NOT clobber linkedThread's human title.
                  running: summaryRunning,
                  snoozed: false,
                  settled: false,
                  instanceId: rawPeerUuid,
                  peerStatus: "connected",
                },
                {
                  threadRef,
                  running: false,
                  snoozed: false,
                  settled: false,
                },
              ],
              agentRunning: linkedRunning || summaryRunning,
              snoozed: false,
              settled: false,
            },
          },
          linkedThread: {
            backend: "codex",
            threadId: threadUuid,
            threadRef,
            title: "Human linked title",
            running: linkedRunning,
            snoozedUntil,
            openPrCount: 1,
            canCloseAndSettle: true,
          },
        };

        const resolved = resolveDrawerThreads(row, now);
        expect(resolved.threads).toHaveLength(1);
        const merged = resolved.threads[0]!;
        expect(merged.displayTitle).toBe("Human linked title");
        expect(merged.running).toBe(linkedRunning || summaryRunning);
        expect(merged.hostLabel).toBe("Peer");
        const expectedSnoozed = !merged.running && now < snoozedUntil;
        expect(merged.snoozed).toBe(expectedSnoozed);
      },
    ), { numRuns: 80 });
  });

  it("attributes the metric strip host and harness to run.activeRole thread when present, else ownerThread", () => {
    const activeRoleArb = fc.constantFrom<FactoryRunRole>(
      "Builder", "Reviewer", "Verifier", "Steward", "Spec", "Triage", "Intake",
    );
    const hasActiveThreadArb = fc.boolean();

    fc.assert(fc.property(
      activeRoleArb,
      hasActiveThreadArb,
      (activeRole, hasActiveThread) => {
        const ownerRef = "pwragent://thread/11111111-1111-4111-8111-111111111111?backend=codex";
        const peerRef = "pwragent://thread/22222222-2222-4222-8222-222222222222?backend=claude&instanceId=peer-linux";
        const roleKeyMap: Partial<Record<FactoryRunRole, keyof FactoryRun["threads"]>> = {
          Builder: "builder",
          Reviewer: "reviewer",
          Verifier: "verifier",
          Steward: "steward",
          Spec: "spec",
        };
        const slot = roleKeyMap[activeRole];
        const runThreads: FactoryRun["threads"] = {
          builder: ownerRef,
          ...(slot && slot !== "builder" && hasActiveThread ? { [slot]: peerRef } : {}),
        };
        const run = makeRun("semi_auto", "active", {
          activeRole,
          threads: runThreads,
        });
        const row: FactoryRow = {
          key: "github:R_aster:42",
          title: "Role attribution test",
          context: "#42 · Pull request",
          lane: "Agents working",
          reason: "Active",
          pr: {
            number: 42,
            title: "Role attribution test",
            url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
            lifecycle: "open",
            draft: false,
            firstParty: true,
            localState: {
              threads: [
                {
                  threadRef: ownerRef,
                  title: "Owner builder thread",
                  running: true,
                  snoozed: false,
                  settled: false,
                  harnessLabel: "Codex · gpt-5.5-codex",
                },
                {
                  threadRef: peerRef,
                  title: "Remote role thread",
                  running: true,
                  snoozed: false,
                  settled: false,
                  instanceId: "peer-linux",
                  instanceLabel: "Linux Outpost",
                  peerStatus: "connected",
                  harnessLabel: "Claude · sonnet-4.6",
                },
              ],
              agentRunning: true,
              snoozed: false,
              settled: false,
            },
          },
          linkedThread: {
            backend: "codex",
            threadId: "11111111-1111-4111-8111-111111111111",
            threadRef: ownerRef,
            title: "Owner builder thread",
            running: true,
            openPrCount: 1,
            canCloseAndSettle: true,
          },
          run,
        };

        const resolved = resolveDrawerThreads(row, 600_000);
        const threadsByRef = new Map(resolved.threads.map((item) => [item.threadRef, item]));
        const metrics = resolveDrawerMetrics({
          row,
          ownerThread: resolved.ownerThread,
          threadsByRef,
          now: 600_000,
        });

        expect(metrics.agentLabel).toBe(activeRole);
        const usesPeerThread = Boolean(slot && slot !== "builder" && hasActiveThread);
        if (usesPeerThread) {
          expect(metrics.host?.instanceId).toBe("peer-linux");
          expect(metrics.host?.instanceLabel).toBe("Linux Outpost");
          expect(metrics.agentSub).toBe("Claude · sonnet-4.6");
        } else {
          expect(metrics.host?.instanceId).toBeUndefined();
          expect(metrics.agentSub).toBe("Codex · gpt-5.5-codex");
        }
      },
    ), { numRuns: 50 });
  });

  it("enforces authoritative evidence.review and revisionState precedence in Agent review landing gate", () => {
    const evidenceReviewArb = fc.constantFrom<FactoryEvidenceSnapshot["review"]>(
      "absent", "stale_head", "inconclusive", "blocked", "conflict",
    );
    const revisionStateArb = fc.constantFrom<FactoryEvidenceSnapshot["revisionState"]>(
      "current", "absent", "head_changed", "base_changed", "head_and_base_changed", "outside_scope",
    );
    const managedReviewArb = fc.constantFrom<undefined | "running" | "open_findings" | "settled">(
      undefined, "running", "open_findings", "settled",
    );

    fc.assert(fc.property(
      evidenceReviewArb,
      revisionStateArb,
      managedReviewArb,
      fc.boolean(),
      (evidenceReview, revisionState, managedReview, runSettled) => {
        const pr = {
          number: 42,
          title: "Gate precedence test",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
          lifecycle: "open" as const,
          draft: false,
          firstParty: true,
          localState: {
            threads: [],
            agentRunning: managedReview === "running",
            snoozed: false,
            settled: false,
            ...(managedReview ? { managedReview } : {}),
            ...(managedReview === "open_findings" ? { openReviewFindings: 2 } : {}),
          },
        };
        const row: FactoryRow = {
          key: "github:R_aster:42",
          title: pr.title,
          context: "#42 · Pull request",
          lane: "Needs you",
          reason: "Gate check",
          pr,
          run: makeRun("semi_auto", "active", {
            review: {
              round: 1,
              maxRounds: 3,
              postedFindingKeys: [],
              settled: runSettled,
              openBlockers: 0,
              roundCapHit: false,
              stewardPushes: 0,
            },
          }),
        };
        const evidence: FactoryEvidenceSnapshot = {
          pullRequest: pr,
          revision: { headOid: HEAD, baseOid: BASE },
          revisionState,
          ci: "passed",
          review: evidenceReview,
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          receipts: [],
          digest: "d",
        };

        const gates = resolveDrawerLandingGates({ row, evidence });
        const metrics = resolveDrawerMetrics({ row, evidence, now: 600_000 });
        expect(gates.map((gate) => gate.key)).toEqual(["ci", "review", "approval"]);
        const ciGate = gates[0]!;
        const reviewGate = gates[1]!;

        if (revisionState !== "current") {
          expect(ciGate.ok).toBe(false);
        }

        if (evidenceReview === "conflict" || evidenceReview === "blocked") {
          expect(reviewGate.ok).toBe(false);
          expect(reviewGate.status).toBe("fail");
          expect(reviewGate.value).not.toBe("Settled at head");
          expect(metrics.reviewSub).not.toBe("review settled");
        } else if (revisionState !== "current" || evidenceReview === "stale_head") {
          expect(reviewGate.ok).toBe(false);
          expect(reviewGate.status).toBe("wait");
          expect(reviewGate.value).not.toBe("Settled at head");
          expect(metrics.reviewSub).not.toBe("review settled");
        } else if (managedReview === "open_findings") {
          expect(reviewGate.ok).toBe(false);
          expect(reviewGate.status).toBe("fail");
        } else if (managedReview === "running") {
          expect(reviewGate.ok).toBe(false);
          expect(reviewGate.status).toBe("run");
        } else if (managedReview === "settled" || runSettled) {
          expect(reviewGate.ok).toBe(true);
          expect(reviewGate.status).toBe("pass");
          expect(reviewGate.value).toBe("Settled at head");
        } else {
          expect(reviewGate.ok).toBe(false);
        }
      },
    ), { numRuns: 100 });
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
    expect(resolved.threads[0]?.running).toBe(true);
    expect(resolved.threads[0]?.displayTitle).toBe("Fix queue");
  });

  it("is permutation-invariant over duplicate prThreads with raw labels, URL-only instanceId, expired snooze, and overlapping run roles", () => {
    const rawPeerUuid = "550e8400-e29b-41d4-a716-446655440000";
    const threadRef = `pwragent://thread/123e4567-e89b-12d3-a456-426614174000?backend=claude&instanceId=${rawPeerUuid}`;
    const entryA: FactoryLinkedThreadSummary = {
      threadRef,
      running: false,
      snoozed: true,
      snoozedUntil: 50_000, // expired at now=60_000
      settled: false,
      // instanceId intentionally omitted here to verify URL extraction.
      instanceLabel: rawPeerUuid,
      peerStatus: "disconnected",
      title: "123e4567-e89b-12d3-a456-426614174000",
      harnessLabel: rawPeerUuid,
    };
    const entryB: FactoryLinkedThreadSummary = {
      threadRef,
      running: true,
      snoozed: false,
      settled: false,
      instanceId: rawPeerUuid,
      instanceLabel: "Linux Outpost",
      peerStatus: "connected",
      title: "Fix queue deadlock",
      harnessLabel: "Claude · sonnet-4.6",
    };

    const buildRow = (threads: FactoryLinkedThreadSummary[]): FactoryRow => ({
      key: "github:R_aster:42",
      title: "Permutation test",
      context: "#42 · Pull request",
      lane: "Agents working",
      reason: "Working",
      pr: {
        number: 42,
        title: "Permutation test",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/42",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        activity: { author: "alice" },
        localState: { threads, agentRunning: true, snoozed: false, settled: false },
      },
      run: makeRun("semi_auto", "active", {
        activeRole: "Reviewer",
        threads: { builder: threadRef, reviewer: threadRef },
      }),
    });

    const ab = resolveDrawerThreads(buildRow([entryA, entryB]), 60_000);
    const ba = resolveDrawerThreads(buildRow([entryB, entryA]), 60_000);
    expect(ab.ownerThread).toEqual(ba.ownerThread);
    expect(ab.ownerThread?.instanceId).toBe(rawPeerUuid);
    expect(ab.ownerThread?.hostLabel).toBe("Linux Outpost");
    expect(ab.ownerThread?.displayTitle).toBe("Fix queue deadlock");
    expect(ab.ownerThread?.harnessLabel).toBe("Claude · sonnet-4.6");
    expect(ab.ownerThread?.offline).toBe(false);
    expect(ab.ownerThread?.running).toBe(true);
    expect(ab.ownerThread?.snoozed).toBe(false);
    expect(ab.ownerThread?.role).toBe("Reviewer");

    // When a remote active-role thread lacks harnessLabel, metrics falls back to backend name (never @author).
    const noHarnessRow = buildRow([{ ...entryA, running: false, peerStatus: "connected", instanceLabel: undefined, harnessLabel: undefined }]);
    const resolvedNoHarness = resolveDrawerThreads(noHarnessRow, 60_000);
    const metricsNoHarness = resolveDrawerMetrics({
      row: noHarnessRow,
      ownerThread: resolvedNoHarness.ownerThread,
      threadsByRef: new Map(resolvedNoHarness.threads.map((item) => [item.threadRef, item])),
      now: 60_000,
    });
    expect(resolvedNoHarness.ownerThread?.hostLabel).toBe("Peer");
    expect(resolvedNoHarness.ownerThread?.snoozed).toBe(false);
    expect(metricsNoHarness.agentSub).toBe("Claude");
  });
});
