import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryEvidenceSnapshot, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import {
  countOpenDeliveryLoopIssues,
  selectScopedDeliveryLoopSnapshots,
} from "../factory-backlog-aggregation";
import {
  buildNextChunkActionReceipt,
  buildOpenPrActionReceipt,
  formatFactoryPrePrThreadCount,
  INITIAL_PREPR_READ_STATE,
  reduceFactoryPrePrReadState,
  resolveAcceptedActionReceipt,
  resolveFactoryLocalDrawerOwnerCopy,
  resolveFactoryPrePrHostLabels,
  shouldReceiptHoldBoardDrawer,
  shouldReceiptHoldQueueDrawer,
  type FactoryPrePrReadAction,
  type FactoryReceiptMatchCandidate,
} from "../factory-prepr-state";
import { buildFactoryQueueItem } from "../factory-queue-model";
import { formatCiProof, truncateCiCheckName } from "../FactoryProofStrip";

const NOW = 1_790_000_000_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = "b".repeat(40);

function stubLocalItem(key: string, peerLabel?: string): FactoryLocalItem {
  return {
    key: `thread:codex:${key}`,
    projectKey: "directory:/work/repo",
    projectLabel: "repo",
    threadId: key,
    backend: "codex",
    threadRef: `pwragent://thread/codex/${key}`,
    title: `Work ${key}`,
    branch: `feature/${key}`,
    baseBranch: "main",
    detached: false,
    lastActivityAt: NOW,
    agentRunning: false,
    workflowId: "pr-late",
    workflowName: "Reviewed PR",
    prMode: "late",
    ...(peerLabel ? { peer: { instanceId: `peer-${peerLabel}`, instanceLabel: peerLabel } } : {}),
    git: {
      dirtyFiles: 0,
      untrackedFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
      baseBehindCommitCount: 0,
      isBehindBase: false,
    },
    review: { status: "clean", open: 0, rounds: 1, headOid: HEAD_OID },
    plan: [],
    badges: [],
    disposition: {
      lane: "pre_pr",
      reasonRank: 2,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "Ready",
      auto: false,
    },
  };
}

function stubLoopSnapshot(
  projectKey: string,
  issues: FactoryDeliveryLoopIssueInput[],
): FactoryDeliveryLoopSnapshot {
  return {
    projectKey,
    linearConnected: false,
    githubConnected: true,
    liveExecutionAvailable: true,
    config: defaultFactoryDeliveryLoopConfig(projectKey),
    issues,
  };
}

function stubIssue(
  id: string,
  state: FactoryDeliveryLoopIssueInput["state"],
  source: FactoryDeliveryLoopIssueInput["source"] = "github",
  sourceTodoId?: string,
): FactoryDeliveryLoopIssueInput {
  return {
    id,
    key: id,
    title: `Issue ${id}`,
    source,
    ...(sourceTodoId ? { sourceTodoId } : {}),
    state,
    labels: [],
    updatedAt: NOW,
    blockedBy: [],
    preflightStatus: "none",
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

describe("Factory pilot walkthrough invariants (property tests)", () => {
  it("Bug 1: selectScopedDeliveryLoopSnapshots + countOpenDeliveryLoopIssues never omit a tracked project under All tracked", () => {
    const projectKeyArb = fc.constantFrom("dir:/a", "dir:/b", "dir:/c", "repo:gh/d");
    const issueArb = fc.record({
      id: fc.string({ minLength: 1, maxLength: 8 }),
      state: fc.constantFrom<FactoryDeliveryLoopIssueInput["state"]>(
        "todo",
        "in_progress",
        "pending_ci",
        "done",
        "canceled",
        "duplicate",
      ),
      source: fc.constantFrom<FactoryDeliveryLoopIssueInput["source"]>("github", "linear", "local_todo"),
    });
    const snapshotsArb = fc.uniqueArray(projectKeyArb, { minLength: 1, maxLength: 4 }).chain((keys) =>
      fc.tuple(
        ...keys.map((key) =>
          fc.array(issueArb, { minLength: 0, maxLength: 5 }).map((issues) =>
            stubLoopSnapshot(
              key,
              issues.map((item, idx) =>
                stubIssue(
                  `${key}:${item.id}:${idx}`,
                  item.state,
                  item.source,
                  item.source === "local_todo" ? `todo-${idx}` : undefined,
                ),
              ),
            ),
          ),
        ),
      ),
    );

    fc.assert(
      fc.property(snapshotsArb, (snapshots) => {
        const selected = selectScopedDeliveryLoopSnapshots({
          snapshots,
          scope: "all",
        });
        // Every distinct tracked project snapshot is preserved under "all".
        expect(selected.map((s) => s.projectKey)).toEqual(snapshots.map((s) => s.projectKey));

        const renderedTodos = new Set<string>(["todo-0"]);
        const expectedCount = snapshots.reduce((sum, snap) => (
          sum + snap.issues.filter((issue) => (
            issue.state !== "done"
            && issue.state !== "canceled"
            && issue.state !== "duplicate"
            && !(issue.source === "local_todo" && issue.sourceTodoId && renderedTodos.has(issue.sourceTodoId))
          )).length
        ), 0);
        expect(countOpenDeliveryLoopIssues(selected, renderedTodos)).toBe(expectedCount);
      }),
      { numRuns: 60 },
    );
  });

  it("Bug 2: reduceFactoryPrePrReadState preserves last known good rows on failure and ignores stale out-of-order responses", () => {
    const stepArb: fc.Arbitrary<FactoryPrePrReadAction> = fc.oneof(
      fc.integer({ min: 1, max: 12 }).map((seq) => ({ type: "start" as const, seq })),
      fc.record({
        seq: fc.integer({ min: 1, max: 12 }),
        count: fc.integer({ min: 0, max: 4 }),
        now: fc.integer({ min: NOW, max: NOW + 100_000 }),
      }).map(({ seq, count, now }) => ({
        type: "succeed" as const,
        seq,
        items: Array.from({ length: count }, (_, idx) => stubLocalItem(`item-${seq}-${idx}`)),
        now,
      })),
      fc.record({
        seq: fc.integer({ min: 1, max: 12 }),
        error: fc.string({ minLength: 1, maxLength: 32 }),
        now: fc.integer({ min: NOW, max: NOW + 100_000 }),
      }).map(({ seq, error, now }) => ({
        type: "fail" as const,
        seq,
        error,
        now,
      })),
    );

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 30 }), (actions) => {
        let state = INITIAL_PREPR_READ_STATE;
        for (const action of actions) {
          const prev = state;
          state = reduceFactoryPrePrReadState(prev, action);
          // Request sequence is monotonically non-decreasing.
          expect(state.requestSeq).toBeGreaterThanOrEqual(prev.requestSeq);
          if (action.type !== "reset" && action.type !== "prune" && action.seq < prev.requestSeq) {
            // Out-of-order older responses never clobber newer state.
            expect(state).toBe(prev);
          }
          if (action.type === "fail" && action.seq >= prev.requestSeq) {
            // Failures NEVER wipe previously confirmed items or lastSuccessAt.
            expect(state.items).toBe(prev.items);
            expect(state.lastSuccessAt).toBe(prev.lastSuccessAt);
            expect(state.error).toBe(action.error);
          }
          if (action.type === "succeed" && action.seq >= prev.requestSeq) {
            expect(state.error).toBeUndefined();
            expect(state.lastSuccessAt).toBe(action.now);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it("Bug 5: federated pre-PR labels never leak 'Local' when all items belong to remote peers", () => {
    const hostArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 -]{1,18}$/).filter(
      (s) => s.trim().length > 0 && !s.toLowerCase().includes("local"),
    );

    fc.assert(
      fc.property(
        fc.array(hostArb, { minLength: 1, maxLength: 5 }),
        (hosts) => {
          const items = hosts.map((host, idx) => stubLocalItem(`remote-${idx}`, host));
          const labels = resolveFactoryPrePrHostLabels(items);
          const uniqueHosts = new Set(hosts.map((h) => h.trim()));

          expect(labels.columnLabel.toLowerCase()).not.toContain("local");
          expect(labels.queueSectionLabel.toLowerCase()).not.toContain("local");
          expect(labels.emptyCopy.toLowerCase()).not.toContain("local");
          expect(labels.boardCountSuffix.toLowerCase()).not.toContain("local");
          if (uniqueHosts.size === 1) {
            const single = [...uniqueHosts][0]!;
            expect(labels.columnLabel).toBe(`${single} · pre-PR`);
            expect(labels.queueSectionLabel).toBe(`${single} · pre-PR`);
          }

          const drawerCopy = resolveFactoryLocalDrawerOwnerCopy(items[0]!);
          expect(drawerCopy.overviewHeading.toLowerCase()).not.toContain("local");
          expect(drawerCopy.blastRadiusSub.toLowerCase()).not.toContain("local");
          expect(drawerCopy.reviewTileTitle.toLowerCase()).not.toContain("local");
          expect(drawerCopy.commitLabel.toLowerCase()).not.toContain("local");
        },
      ),
      { numRuns: 60 },
    );
  });

  it("Bug 6: resolveAcceptedActionReceipt stays pending until matching PR/thread materializes, never matching unrelated PRs", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.array(fc.integer({ min: 1, max: 9999 }), { minLength: 0, maxLength: 8 }),
        fc.boolean(),
        (openedPrNumber, otherNumbers, inRail) => {
          const localItem = stubLocalItem("open-pr-1");
          const openReceipt = buildOpenPrActionReceipt({
            localItem,
            prNumber: openedPrNumber,
            prUrl: `https://github.com/pwrdrvr/repo/pull/${openedPrNumber}`,
            now: NOW,
          });

          const unrelated = otherNumbers
            .filter((n) => n !== openedPrNumber)
            .map<FactoryReceiptMatchCandidate>((n) => ({
              id: `pr-${n}`,
              projectKey: localItem.projectKey,
              section: "ready",
              prNumber: n,
              prUrl: `https://github.com/pwrdrvr/repo/pull/${n}`,
            }));
          const railSet = new Set(unrelated.map((c) => c.id));

          // Without the opened PR present, resolution MUST remain pending.
          expect(resolveAcceptedActionReceipt(openReceipt, unrelated, railSet)).toEqual({ status: "pending" });

          // Once the opened PR materializes, it resolves to that exact PR ID.
          const targetId = `pr-${openedPrNumber}`;
          const withOpened: FactoryReceiptMatchCandidate[] = [
            ...unrelated,
            {
              id: targetId,
              projectKey: localItem.projectKey,
              section: inRail ? "needs_you" : "background",
              prNumber: openedPrNumber,
              prUrl: `https://github.com/pwrdrvr/repo/pull/${openedPrNumber}`,
            },
          ];
          const nextRailSet = new Set(railSet);
          if (inRail) nextRailSet.add(targetId);
          expect(resolveAcceptedActionReceipt(openReceipt, withOpened, nextRailSet)).toEqual({
            status: inRail ? "materialized_in_rail" : "materialized_in_board",
            targetItemId: targetId,
          });

          // Continuation receipt stays pending while the old continuation prompt is still idle.
          const contReceipt = buildNextChunkActionReceipt({
            localItem,
            mergedPrNumber: openedPrNumber,
            waveCount: 2,
            now: NOW,
          });
          const staleCandidate: FactoryReceiptMatchCandidate = {
            id: `${localItem.projectKey}::${localItem.key}`,
            projectKey: localItem.projectKey,
            section: "needs_you",
            localThreadRef: localItem.threadRef,
            localHasPendingContinuation: true,
            localAgentRunning: false,
          };
          expect(resolveAcceptedActionReceipt(contReceipt, [staleCandidate], new Set([staleCandidate.id]))).toEqual({
            status: "pending",
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it("Bug 7: formatCiProof keeps CI proof text strictly bounded for arbitrary failing check counts and long names", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 200 }), { minLength: 1, maxLength: 40 }),
        (names) => {
          const receipts = names.map((name) => ({
            kind: "integration" as const,
            name,
            source: "github" as const,
            status: "failed" as const,
            required: true,
          }));
          const revision = { headOid: HEAD_OID, baseOid: BASE_OID };
          const pr: FactoryProjectProjection["pullRequests"][number] = {
            number: 42,
            title: "Long check test",
            url: "https://github.com/pwrdrvr/repo/pull/42",
            lifecycle: "open",
            firstParty: true,
            draft: false,
            revision,
            activity: { checks: "failed", updatedAt: NOW },
            localState: { threads: [], agentRunning: false, snoozed: false, settled: false },
          };
          const evidence: FactoryEvidenceSnapshot = {
            pullRequest: pr,
            revision,
            revisionState: "current",
            ci: "failed",
            review: "absent",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            receipts,
            digest: "ev-prop",
          };
          const item = buildFactoryQueueItem({
            projectKey: "directory:/work/repo",
            projectLabel: "repo",
            row: {
              key: "github:repo:42",
              title: pr.title,
              context: "#42",
              lane: "Needs you",
              reason: "Checks failed",
              pr,
              evidence,
            },
            evidence,
          });

          const proof = formatCiProof(item);
          expect(proof.tone).toBe("bad");
          if (names.length === 1) {
            expect(proof.value).toMatch(/^1 failed · /);
            expect(proof.value.length).toBeLessThanOrEqual(60);
          } else {
            expect(proof.value).toBe(`${names.length} failed`);
            expect((proof.detail ?? "").length).toBeLessThanOrEqual(60);
          }
          expect(truncateCiCheckName(names[0]!, 34).length).toBeLessThanOrEqual(34);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("Audit invariants: pre-PR pruning, scope-fenced receipt holding, and federated thread-count parity hold across arbitrary inputs", () => {
    const projectKeys = ["directory:/a", "directory:/b", "directory:/c"] as const;
    const itemArb = fc.record({
      key: fc.string({ minLength: 1, maxLength: 6 }),
      projectKey: fc.constantFrom(...projectKeys),
    }).map(({ key, projectKey }) => ({
      ...stubLocalItem(key),
      projectKey,
    }));

    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 8 }),
        fc.subarray([...projectKeys]),
        fc.boolean(),
        (items, activeProjects, thenFail) => {
          const activeSet = new Set<string>(activeProjects);
          let state = reduceFactoryPrePrReadState(INITIAL_PREPR_READ_STATE, {
            type: "succeed",
            seq: 1,
            items,
            now: NOW,
          });
          state = reduceFactoryPrePrReadState(state, {
            type: "prune",
            activeProjectKeys: activeSet,
          });
          if (thenFail) {
            state = reduceFactoryPrePrReadState(state, { type: "start", seq: 2 });
            state = reduceFactoryPrePrReadState(state, {
              type: "fail",
              seq: 2,
              error: "timeout",
              now: NOW + 1_000,
            });
          }
          for (const remaining of state.items) {
            expect(activeSet.has(remaining.projectKey)).toBe(true);
          }
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...projectKeys),
        fc.subarray([...projectKeys]),
        fc.constantFrom<"pending" | "materialized_in_rail" | "materialized_in_board">("pending", "materialized_in_rail", "materialized_in_board"),
        fc.boolean(),
        fc.boolean(),
        (receiptProject, scopedProjects, resolutionStatus, selectSource, hasSelectedInRail) => {
          const localItem = { ...stubLocalItem("k1"), projectKey: receiptProject };
          const receipt = buildOpenPrActionReceipt({ localItem, prNumber: 77, now: NOW });
          const scopedSet = new Set<string>(scopedProjects);
          const resolution = resolutionStatus === "pending"
            ? { status: "pending" as const }
            : { status: resolutionStatus, targetItemId: `${receiptProject}::pr:77` };

          const holdsQueue = shouldReceiptHoldQueueDrawer({
            receipt,
            resolution,
            scopedProjectKeys: scopedSet,
            selectedQueueId: selectSource ? receipt.sourceItemId : "other-id",
            hasSelectedInRail,
          });
          const holdsBoard = shouldReceiptHoldBoardDrawer({
            receipt,
            scopedProjectKeys: scopedSet,
            boardSelectedRowKey: selectSource ? receipt.sourceRowKey : "other-row",
          });

          if (!scopedSet.has(receiptProject)) {
            expect(holdsQueue).toBe(false);
            expect(holdsBoard).toBe(false);
          }
          if (resolutionStatus === "materialized_in_rail") {
            expect(holdsQueue).toBe(false);
          }
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("Mac Studio", "Lab Outpost", "Mini"), { minLength: 1, maxLength: 5 }),
        (peerLabels) => {
          const items = peerLabels.map((label, idx) => stubLocalItem(`p-${idx}`, label));
          const hostLabels = resolveFactoryPrePrHostLabels(items);
          const threadCount = formatFactoryPrePrThreadCount(items.length, hostLabels);
          expect(threadCount.toLowerCase()).not.toContain("local");
          expect(hostLabels.columnLabel.toLowerCase()).not.toContain("local");
          expect(hostLabels.emptyCopy.toLowerCase()).not.toContain("local");
          expect(hostLabels.queueSectionLabel.toLowerCase()).not.toContain("local");
        },
      ),
      { numRuns: 40 },
    );
  });
});
