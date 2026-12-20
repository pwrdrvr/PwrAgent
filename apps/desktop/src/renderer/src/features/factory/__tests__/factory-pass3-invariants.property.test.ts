import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { resolveConfirmedGoLiveTarget } from "../factory-backlog-aggregation";
import { factoryRows, localItemToFactoryRow } from "../factory-board";
import {
  buildFactoryQueueItem,
  factoryLocalQueueItemId,
  factoryPrQueueItemId,
  resolveFactoryReceiptTargetItem,
} from "../factory-queue-model";

const NOW = 1_790_000_000_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = (n: number) => `${n}`.padStart(40, "b");

function makeLocalItem(params: {
  projectKey: string;
  key: `thread:${string}`;
  threadId: string;
  title: string;
  pendingContinuation?: boolean;
  agentRunning?: boolean;
}): FactoryLocalItem {
  return {
    key: params.key,
    projectKey: params.projectKey,
    projectLabel: params.projectKey,
    threadId: params.threadId,
    backend: "codex",
    threadRef: `pwragent://thread/codex/${params.threadId}`,
    title: params.title,
    branch: "feat/work",
    baseBranch: "main",
    headOid: HEAD_OID(1),
    detached: false,
    lastActivityAt: NOW - 10_000,
    agentRunning: params.agentRunning ?? false,
    workflowId: "builtin:pr-early",
    workflowName: "PR Early",
    prMode: "early",
    git: {
      dirtyFiles: 1,
      dirtyAdditions: 5,
      dirtyDeletions: 2,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
    },
    review: { status: "none", open: 0, rounds: 0 },
    plan: [],
    ...(params.pendingContinuation
      ? {
        continuation: {
          status: "ready" as const,
          trigger: "plan_steps" as const,
          mergedPr: {
            prKey: "github.com/acme/repo#1",
            prNumber: 1,
            prUrl: "https://github.com/acme/repo/pull/1",
          },
          loopEnabled: true,
          waveCount: 1,
          autoEligible: false,
        },
      }
      : {}),
    disposition: {
      lane: "needs_you",
      reasonRank: 1,
      pill: "Commit",
      pillKind: "decision",
      reasonLine: "Ready",
      auto: false,
    },
    badges: [],
  };
}

function makeProjection(params: {
  projectKey: string;
  repositoryId: string;
  owner: string;
  name: string;
  prNumbers: readonly number[];
}): FactoryProjectProjection {
  return {
    projectKey: params.projectKey,
    repository: {
      id: params.repositoryId,
      host: "github.com",
      owner: params.owner,
      name: params.name,
    },
    authority: { source: "local_owner_github", observedAt: NOW },
    inventory: "observed",
    truncated: false,
    pullRequests: params.prNumbers.map((num) => ({
      number: num,
      title: `PR #${num} in ${params.name}`,
      url: `https://github.com/${params.owner}/${params.name}/pull/${num}`,
      lifecycle: "open",
      firstParty: true,
      draft: false,
      revision: { headOid: HEAD_OID(num), baseOid: BASE_OID },
      activity: {
        checks: "passed",
        review: "approved",
        updatedAt: NOW - 1_000,
        author: "dev",
        isBot: false,
        files: [{ path: "src/index.ts", additions: 4, deletions: 1 }],
        changedFiles: ["src/index.ts"],
      },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable",
      },
    })),
  };
}

describe("Factory Pass 3 invariants (property-based)", () => {
  it("Bug 1: resolveConfirmedGoLiveTarget always targets the exact confirmed project (never primaryProject) and rejects mismatches", () => {
    const projectArb = fc.uniqueArray(
      fc.stringMatching(/^[a-z][a-z0-9-]{2,12}$/),
      { minLength: 2, maxLength: 6 },
    ).map((names) => names.map((name) => ({ key: `directory:/work/${name}`, label: name })));

    fc.assert(
      fc.property(projectArb, fc.nat(), fc.nat(), (projects, targetSeed, otherSeed) => {
        const targetIdx = targetSeed % projects.length;
        const otherIdx = (targetIdx + 1 + (otherSeed % (projects.length - 1))) % projects.length;
        const target = projects[targetIdx]!;
        const other = projects[otherIdx]!;

        // Valid confirmation always resolves to the exact confirmed project, never projects[0] when targetIdx > 0.
        const resolved = resolveConfirmedGoLiveTarget({
          confirmedProjectKey: target.key,
          planProjectKey: target.key,
          projects,
        });
        expect(resolved).toEqual({
          ok: true,
          projectKey: target.key,
          projectLabel: target.label,
        });

        // Mismatched preview planProjectKey MUST be rejected.
        const mismatch = resolveConfirmedGoLiveTarget({
          confirmedProjectKey: target.key,
          planProjectKey: other.key,
          projects,
        });
        expect(mismatch.ok).toBe(false);

        // Missing confirmedProjectKey MUST be rejected (never defaulting to projects[0]).
        const missing = resolveConfirmedGoLiveTarget({
          confirmedProjectKey: undefined,
          planProjectKey: target.key,
          projects,
        });
        expect(missing.ok).toBe(false);

        // Untracked key MUST be rejected.
        const unknown = resolveConfirmedGoLiveTarget({
          confirmedProjectKey: "directory:/work/untracked-repo",
          planProjectKey: "directory:/work/untracked-repo",
          projects,
        });
        expect(unknown.ok).toBe(false);
      }),
    );
  });

  it("Bug 3: canonical queue IDs and ActionReceipt target resolution stay 1:1 with factory-queue-model across Commit, Open PR, and Start next chunk", () => {
    const slugArb = fc.stringMatching(/^[a-z][a-z0-9-]{1,10}$/);
    const prNumArb = fc.integer({ min: 1, max: 9999 });

    fc.assert(
      fc.property(
        slugArb,
        slugArb,
        slugArb,
        slugArb,
        prNumArb,
        prNumArb,
        (repoA, repoBSuffix, threadId, localKeySuffix, unrelatedPrNum, openedPrNumRaw) => {
          const repoB = `${repoA}-${repoBSuffix}`;
          const openedPrNum = openedPrNumRaw === unrelatedPrNum ? unrelatedPrNum + 1 : openedPrNumRaw;
          const projA = `directory:/work/${repoA}`;
          const projB = `directory:/work/${repoB}`;
          const repoIdA = `repo-${repoA}`;
          const repoIdB = `repo-${repoB}`;

          const projAProjection = makeProjection({
            projectKey: projA,
            repositoryId: repoIdA,
            owner: "acme",
            name: repoA,
            prNumbers: [unrelatedPrNum],
          });
          const projBProjection = makeProjection({
            projectKey: projB,
            repositoryId: repoIdB,
            owner: "acme",
            name: repoB,
            // Same PR number as openedPrNum in ANOTHER repo must never cross-match!
            prNumbers: [openedPrNum],
          });

          const localItem = makeLocalItem({
            projectKey: projA,
            key: `thread:codex:${threadId}:${localKeySuffix}`,
            threadId,
            title: "Local pre-PR work",
          });

          const prItemsBefore = [
            ...factoryRows(projAProjection, undefined, new Map()).map((row) =>
              buildFactoryQueueItem({ projectKey: projA, projectLabel: repoA, row })),
            ...factoryRows(projBProjection, undefined, new Map()).map((row) =>
              buildFactoryQueueItem({ projectKey: projB, projectLabel: repoB, row })),
          ];
          const localQueueItem = buildFactoryQueueItem({
            projectKey: projA,
            projectLabel: repoA,
            row: localItemToFactoryRow(localItem),
          });
          const itemsBeforeOpen = [...prItemsBefore, localQueueItem];

          // 1. Commit: canonical local ID matches buildFactoryQueueItem 1:1.
          const canonicalLocalId = factoryLocalQueueItemId(localItem);
          expect(canonicalLocalId).toBe(localQueueItem.id);
          // Confirm the pre-fix ad-hoc format (`local:${projectKey}:${threadId}`) did NOT match.
          expect(`local:${localItem.projectKey}:${localItem.threadId}`).not.toBe(localQueueItem.id);

          const resolvedCommit = resolveFactoryReceiptTargetItem(
            { projectKey: projA, itemId: canonicalLocalId, localThreadRef: localItem.threadRef },
            itemsBeforeOpen,
          );
          expect(resolvedCommit?.id).toBe(localQueueItem.id);

          // 2. Open PR BEFORE projection arrives: must stay unresolved (undefined), NEVER matching rail[0], a stale local row, or another project's PR!
          const openTarget = {
            projectKey: projA,
            prNumber: openedPrNum,
            prUrl: `https://github.com/acme/${repoA}/pull/${openedPrNum}`,
          };
          expect(resolveFactoryReceiptTargetItem(openTarget, itemsBeforeOpen)).toBeUndefined();
          expect(
            resolveFactoryReceiptTargetItem({ ...openTarget, itemId: localQueueItem.id }, itemsBeforeOpen),
          ).toBeUndefined();

          // 3. Open PR AFTER projection arrives: canonical PR ID matches buildFactoryQueueItem 1:1 and resolves strictly to openedPrNum in projA!
          const projAProjectionAfter = makeProjection({
            projectKey: projA,
            repositoryId: repoIdA,
            owner: "acme",
            name: repoA,
            prNumbers: [unrelatedPrNum, openedPrNum],
          });
          const itemsAfterOpen = [
            ...factoryRows(projAProjectionAfter, undefined, new Map()).map((row) =>
              buildFactoryQueueItem({ projectKey: projA, projectLabel: repoA, row })),
            ...factoryRows(projBProjection, undefined, new Map()).map((row) =>
              buildFactoryQueueItem({ projectKey: projB, projectLabel: repoB, row })),
          ];
          const expectedPrId = factoryPrQueueItemId({
            projectKey: projA,
            repositoryId: repoIdA,
            prNumber: openedPrNum,
          });
          // Confirm pre-fix ad-hoc format (`${projectKey}::pr:${prNumber}`) did NOT match canonical ID.
          expect(`${projA}::pr:${openedPrNum}`).not.toBe(expectedPrId);

          const resolvedOpen = resolveFactoryReceiptTargetItem(openTarget, itemsAfterOpen);
          expect(resolvedOpen?.id).toBe(expectedPrId);
          expect(resolvedOpen?.projectKey).toBe(projA);
          expect(resolvedOpen?.row.pr?.number).toBe(openedPrNum);

          // The scheduler can acknowledge an approval before a PR number exists.
          const pending = { projectKey: projA, publication: { threadRef: localItem.threadRef, headOid: HEAD_OID(openedPrNum) } };
          expect(resolveFactoryReceiptTargetItem(pending, itemsBeforeOpen)).toBeUndefined();
          expect(resolveFactoryReceiptTargetItem(pending, itemsAfterOpen)).toBeUndefined();
          const opened = itemsAfterOpen.find((item) => item.id === expectedPrId)!;
          const linked = { ...opened, row: { ...opened.row, linkedThread: {
            threadRef: localItem.threadRef, backend: localItem.backend, threadId, running: false,
            openPrCount: 1, canCloseAndSettle: true,
          } } };
          expect(resolveFactoryReceiptTargetItem(pending, [linked])?.id).toBe(expectedPrId);
          expect(resolveFactoryReceiptTargetItem({ ...pending, projectKey: projB }, [linked])).toBeUndefined();
          expect(resolveFactoryReceiptTargetItem({
            ...pending, publication: { ...pending.publication, headOid: HEAD_OID(unrelatedPrNum) },
          }, [linked])).toBeUndefined();

          // 4. Start next chunk: stays pending while stale continuation is still present and agent is idle; resolves once refreshed.
          const staleContItem = buildFactoryQueueItem({
            projectKey: projA,
            projectLabel: repoA,
            row: localItemToFactoryRow(makeLocalItem({
              projectKey: projA,
              key: `thread:codex:${threadId}:cont`,
              threadId,
              title: "Continuation work",
              pendingContinuation: true,
              agentRunning: false,
            })),
          });
          const contTarget = {
            projectKey: projA,
            itemId: staleContItem.id,
            localThreadRef: staleContItem.localItem!.threadRef,
            requireRefreshedContinuation: true,
          };
          expect(resolveFactoryReceiptTargetItem(contTarget, [...prItemsBefore, staleContItem])).toBeUndefined();

          const refreshedContItem = buildFactoryQueueItem({
            projectKey: projA,
            projectLabel: repoA,
            row: localItemToFactoryRow(makeLocalItem({
              projectKey: projA,
              key: `thread:codex:${threadId}:cont`,
              threadId,
              title: "Continuation work",
              pendingContinuation: false,
              agentRunning: true,
            })),
          });
          const resolvedCont = resolveFactoryReceiptTargetItem(contTarget, [...prItemsBefore, refreshedContItem]);
          expect(resolvedCont?.id).toBe(refreshedContItem.id);
        },
      ),
    );
  });
});
