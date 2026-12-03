import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryBranchProjection,
  FactoryEvidenceSnapshot,
  FactoryLocalPullRequestState,
  FactoryProjectProjection,
  FactoryProjectPullRequest,
} from "@pwragent/shared/factory-projection";
import {
  FACTORY_KANBAN_COLUMNS,
  FACTORY_PRIMARY_KANBAN_COLUMNS,
  factoryCardStatus,
  factoryKanbanColumn,
  factoryKanbanRailColumn,
  factoryKanbanRailColumns,
  factoryRows,
  factoryTrack,
  partitionKanbanRows,
} from "../factory-board";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const POLICY: FactoryPolicy = {
  source: { ref: "refs/remotes/origin/main", commitOid: HEAD, path: ".pwragent/factory.toml", found: true },
  autopilot: { mode: "enforce", dailySpendUsd: 60, maxConcurrentRuns: 3 },
  intake: { label: "factory", redMain: true },
  triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
  verify: { commands: [], uiPaths: [] },
  review: { maxRounds: 3, laterRounds: "new_diff" },
  seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
};

const localStateArb: fc.Arbitrary<FactoryLocalPullRequestState | undefined> = fc.option(
  fc.record({
    runningThread: fc.boolean(),
    snoozed: fc.boolean(),
    settled: fc.boolean(),
    managedReview: fc.constantFrom(undefined, "running" as const, "settled" as const, "open_findings" as const),
  }).map((spec): FactoryLocalPullRequestState => {
    const agentRunning = spec.runningThread || spec.managedReview === "running";
    const settled = !agentRunning && spec.settled;
    const snoozed = !agentRunning && !settled && spec.snoozed;
    return {
      threads: [{
        threadRef: "pwragent://thread/t-1?backend=codex",
        running: spec.runningThread,
        snoozed,
        ...(snoozed ? { snoozedUntil: 2_000_000_000_000 } : {}),
        settled,
      }],
      agentRunning,
      snoozed,
      ...(snoozed ? { snoozedUntil: 2_000_000_000_000 } : {}),
      settled,
      ...(spec.managedReview ? { managedReview: spec.managedReview } : {}),
      ...(spec.managedReview === "open_findings" ? { openReviewFindings: 2 } : {}),
    };
  }),
  { nil: undefined },
);

const prArb = (number: number): fc.Arbitrary<FactoryProjectPullRequest> => fc.record({
  firstParty: fc.boolean(),
  lifecycle: fc.constantFrom("open" as const, "open" as const, "merged" as const, "closed" as const),
  draft: fc.boolean(),
  checks: fc.constantFrom(undefined, "passed" as const, "failed" as const, "pending" as const, "absent" as const),
  review: fc.constantFrom(undefined, "approved" as const, "changes_requested" as const, "review_required" as const),
  mergeable: fc.constantFrom(undefined, "mergeable" as const, "conflicting" as const, "unknown" as const),
  mergeQueueState: fc.constantFrom(
    undefined,
    "queued" as const,
    "group_checks_running" as const,
    "merging" as const,
    "unmergeable" as const,
    "removed" as const,
  ),
  localState: localStateArb,
}).map((spec): FactoryProjectPullRequest => {
  const localState = spec.localState || spec.mergeable || spec.mergeQueueState
    ? {
      threads: spec.localState?.threads ?? [],
      agentRunning: spec.localState?.agentRunning ?? false,
      snoozed: spec.localState?.snoozed ?? false,
      ...(spec.localState?.snoozedUntil !== undefined ? { snoozedUntil: spec.localState.snoozedUntil } : {}),
      settled: spec.localState?.settled ?? false,
      ...(spec.localState?.managedReview ? { managedReview: spec.localState.managedReview } : {}),
      ...(spec.localState?.openReviewFindings !== undefined ? { openReviewFindings: spec.localState.openReviewFindings } : {}),
      ...(spec.mergeable ? { mergeable: spec.mergeable } : {}),
      ...(spec.mergeQueueState ? { mergeQueueState: spec.mergeQueueState } : {}),
    }
    : undefined;
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/northwind-labs/Aster/pull/${number}`,
    firstParty: spec.firstParty,
    lifecycle: spec.lifecycle,
    draft: spec.draft,
    revision: { headOid: HEAD, baseOid: BASE },
    activity: {
      ...(spec.checks ? { checks: spec.checks } : {}),
      ...(spec.review ? { review: spec.review } : {}),
    },
    ...(localState ? { localState } : {}),
  };
});

const intakeRunArb: fc.Arbitrary<FactoryRun> = fc.record({
  id: fc.constantFrom("intake-1", "intake-2"),
  status: fc.constantFrom("waiting" as const, "active" as const, "needs_you" as const),
  stage: fc.constantFrom("triage" as const, "spec" as const, "build" as const, "verify" as const, "land" as const),
}).map((spec): FactoryRun => ({
  id: spec.id,
  projectKey: "directory:/example/aster",
  repository: "northwind-labs/Aster",
  sourceKey: `issue:linear:${spec.id}`,
  source: { kind: "issue", workItem: { provider: "linear", id: spec.id }, referenceLabel: `AST-${spec.id}` },
  title: `Issue ${spec.id}`,
  referenceLabel: `AST-${spec.id}`,
  policy: POLICY,
  stage: spec.stage,
  status: spec.status,
  activeRole: spec.status === "active" ? (spec.stage === "build" ? "Builder" : "Reviewer") : undefined,
  blockerKind: spec.status === "needs_you" ? "triage_human" : undefined,
  blockerReason: spec.status === "needs_you" ? "Needs operator triage" : undefined,
  changedFiles: [],
  spec: { required: spec.stage === "spec", approved: spec.stage !== "spec" },
  review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
  threads: {},
  steps: [],
  spendUsd: 0,
  revision: 1,
  createdAt: 1000,
  updatedAt: 2000,
}));

function makeProjection(pullRequests: FactoryProjectPullRequest[]): FactoryProjectProjection {
  return {
    projectKey: "directory:/example/aster",
    repository: { host: "github.com", id: "R_aster", owner: "northwind-labs", name: "Aster" },
    authority: { source: "local_owner_github", observedAt: 2000 },
    inventory: "observed",
    truncated: false,
    pullRequests,
  };
}

describe("Factory Kanban column classification", () => {
  it("requires review and passing checks before calling an open PR in the Land stage ready", () => {
    fc.assert(fc.property(intakeRunArb, (run) => {
      const pr: FactoryProjectPullRequest = {
        number: 7, title: "Candidate", url: "https://github.com/northwind-labs/Aster/pull/7",
        firstParty: true, lifecycle: "open", draft: false, revision: { headOid: HEAD, baseOid: BASE },
      };
      const row = factoryRows(makeProjection([pr]), undefined, new Map())[0]!;
      const landing = { ...row, run: { ...run, stage: "land", status: "active", activeRole: "Land" } } as const;
      expect(factoryKanbanColumn(landing)).toBe("Checks & Review");
      expect(factoryKanbanColumn({ ...landing, pr: { ...pr, activity: { checks: "passed", review: "approved" } } })).toBe("Ready to land");
    }), { numRuns: 5 });
  });

  it("assigns every row to exactly one deterministic column, keeps partition exact, and keeps track blocked invariant", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { maxLength: 6 }).chain((nums) =>
        fc.tuple(
          fc.tuple(...nums.map((n) => prArb(n))),
          fc.array(intakeRunArb, { maxLength: 2 }),
        ),
      ),
      ([prs, rawRuns]) => {
        const seenRuns = new Set<string>();
        const runs = rawRuns.filter((run) => {
          if (seenRuns.has(run.id)) return false;
          seenRuns.add(run.id);
          return true;
        });
        const rows = factoryRows(makeProjection(prs), undefined, new Map<number, FactoryEvidenceSnapshot>(), runs);
        const partitioned = partitionKanbanRows(rows);

        const seenKeys = new Set<string>();
        let total = 0;
        for (const column of FACTORY_KANBAN_COLUMNS) {
          for (const row of partitioned[column]) {
            expect(factoryKanbanColumn(row)).toBe(column);
            expect(seenKeys.has(row.key)).toBe(false);
            seenKeys.add(row.key);
            total += 1;
          }
        }
        expect(total).toBe(rows.length);
        expect(seenKeys.size).toBe(rows.length);

        for (const row of rows) {
          const column = factoryKanbanColumn(row);
          expect(FACTORY_KANBAN_COLUMNS).toContain(column);
          // Determinism: calling twice yields the exact same column.
          expect(factoryKanbanColumn(row)).toBe(column);

          const cardStatus = factoryCardStatus(row);
          expect(cardStatus.label.trim().length).toBeGreaterThan(0);

          // Track blocked <-> Needs you invariant still holds with localState & mergeability.
          const track = factoryTrack(row);
          expect(Object.values(track).includes("blocked")).toBe(row.lane === "Needs you");
        }
      },
    ), { numRuns: 100 });
  });

  it("never collapses green ready-to-land PRs with drafts", () => {
    fc.assert(fc.property(
      fc.constantFrom("approved" as const, "settled" as const, "mergeable" as const, "queued" as const),
      fc.boolean(),
      (readySignal, draftAgentRunning) => {
        const draftPr: FactoryProjectPullRequest = {
          number: 10,
          title: "WIP draft feature",
          url: "https://github.com/northwind-labs/Aster/pull/10",
          firstParty: true,
          lifecycle: "open",
          draft: true,
          revision: { headOid: HEAD, baseOid: BASE },
          activity: { checks: "passed", review: "approved" },
          localState: {
            threads: draftAgentRunning
              ? [{ threadRef: "pwragent://thread/d1?backend=codex", running: true, snoozed: false, settled: false }]
              : [],
            agentRunning: draftAgentRunning,
            snoozed: false,
            settled: false,
            mergeable: "mergeable",
          },
        };

        const greenPr: FactoryProjectPullRequest = {
          number: 11,
          title: "Green ready PR",
          url: "https://github.com/northwind-labs/Aster/pull/11",
          firstParty: true,
          lifecycle: "open",
          draft: false,
          revision: { headOid: HEAD, baseOid: BASE },
          activity: {
            checks: "passed",
            ...(readySignal === "approved" ? { review: "approved" as const } : {}),
          },
          ...(readySignal !== "approved" ? {
            localState: {
              threads: readySignal === "settled"
                ? [{ threadRef: "pwragent://thread/r1?backend=codex", running: false, snoozed: false, settled: false }]
                : [],
              agentRunning: false,
              snoozed: false,
              settled: false,
              ...(readySignal === "settled" ? { managedReview: "settled" as const } : {}),
              ...(readySignal === "mergeable" ? { mergeable: "mergeable" as const } : {}),
              ...(readySignal === "queued" ? { mergeQueueState: "queued" as const } : {}),
            },
          } : {}),
        };

        const rows = factoryRows(makeProjection([draftPr, greenPr]), undefined, new Map());
        const draftRow = rows.find((row) => row.pr?.number === 10)!;
        const greenRow = rows.find((row) => row.pr?.number === 11)!;

        expect(factoryKanbanColumn(draftRow)).toBe("Draft / Building");
        expect(factoryKanbanColumn(greenRow)).toBe(readySignal === "approved" || readySignal === "settled" ? "Ready to land" : "Checks & Review");
        expect(factoryKanbanColumn(draftRow)).not.toBe(factoryKanbanColumn(greenRow));
      },
    ), { numRuns: 30 });
  });

  it("places snoozed PRs in Snoozed / Intake unless reverted or an agent is running", () => {
    const snoozedPr: FactoryProjectPullRequest = {
      number: 20,
      title: "Deferred cleanup",
      url: "https://github.com/northwind-labs/Aster/pull/20",
      firstParty: true,
      lifecycle: "open",
      draft: false,
      revision: { headOid: HEAD, baseOid: BASE },
      activity: { checks: "failed" },
      localState: {
        threads: [{ threadRef: "pwragent://thread/s1?backend=codex", running: false, snoozed: true, snoozedUntil: 9_000_000, settled: false }],
        agentRunning: false,
        snoozed: true,
        snoozedUntil: 9_000_000,
        settled: false,
      },
    };
    const runningPr: FactoryProjectPullRequest = {
      number: 21,
      title: "Active local builder",
      url: "https://github.com/northwind-labs/Aster/pull/21",
      firstParty: true,
      lifecycle: "open",
      draft: false,
      revision: { headOid: HEAD, baseOid: BASE },
      activity: { checks: "passed", review: "approved" },
      localState: {
        threads: [{ threadRef: "pwragent://thread/a1?backend=codex", running: true, snoozed: false, settled: false }],
        agentRunning: true,
        snoozed: false,
        settled: false,
      },
    };
    const localBranch: FactoryBranchProjection = {
      outcomeId: "linear:10000000-0000-4000-a000-000000000099",
      workItem: { provider: "linear", id: "10000000-0000-4000-a000-000000000099" },
      authority: { source: "local_owner_git", runtimeInstanceId: "fixture", observedAt: 1, profile: "default" },
      branch: "feat/local-only",
      baseRef: "refs/heads/main",
      stage: "branch",
      publication: "unobserved",
      headOid: HEAD,
      baseOid: BASE,
      receipts: [],
    };

    const rows = factoryRows(
      makeProjection([snoozedPr, runningPr]),
      { key: localBranch.outcomeId, branch: localBranch },
      new Map(),
    );

    expect(factoryKanbanColumn(rows.find((row) => row.pr?.number === 20)!)).toBe("Snoozed / Intake");
    expect(factoryKanbanColumn(rows.find((row) => row.pr?.number === 21)!)).toBe("Draft / Building");
    expect(factoryKanbanColumn(rows.find((row) => row.key === localBranch.outcomeId)!)).toBe("Draft / Building");
    expect(FACTORY_PRIMARY_KANBAN_COLUMNS).not.toContain("Snoozed / Intake");
  });
});

describe("Factory Kanban rail beside the detail drawer", () => {
  it("shows the selected card's own column unless the operator picked another for this selection", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { maxLength: 6 }).chain((nums) =>
        fc.tuple(
          fc.tuple(...nums.map((n) => prArb(n))),
          fc.array(intakeRunArb, { maxLength: 2 }),
          fc.nat(8),
          fc.option(fc.tuple(fc.constantFrom(...FACTORY_KANBAN_COLUMNS), fc.boolean()), { nil: undefined }),
        ),
      ),
      ([prs, rawRuns, pick, rawChoice]) => {
        const runs = rawRuns.filter((run, index) => rawRuns.findIndex((other) => other.id === run.id) === index);
        const rows = factoryRows(makeProjection(prs), undefined, new Map<number, FactoryEvidenceSnapshot>(), runs);
        const columns = partitionKanbanRows(rows);
        const selected = rows[pick % Math.max(1, rows.length)];
        const selectedKey = selected?.key;
        const choice = rawChoice
          ? { column: rawChoice[0], selectedKey: rawChoice[1] ? selectedKey : `${selectedKey ?? ""}:earlier` }
          : undefined;
        const rail = factoryKanbanRailColumn(columns, selectedKey, choice);
        const switcher = factoryKanbanRailColumns(columns);

        // The switcher always offers every primary column, and Snoozed / Intake while it holds rows.
        expect(switcher.slice(0, FACTORY_PRIMARY_KANBAN_COLUMNS.length)).toEqual([...FACTORY_PRIMARY_KANBAN_COLUMNS]);
        expect(switcher.includes("Snoozed / Intake")).toBe(columns["Snoozed / Intake"].length > 0);

        if (choice && choice.selectedKey === selectedKey && switcher.includes(choice.column)) {
          expect(rail).toBe(choice.column);
        } else if (selected) {
          // The rail holds the selected card, so it and its column header sit beside the drawer.
          expect(rail).toBe(factoryKanbanColumn(selected));
          expect(columns[rail].some((row) => row.key === selectedKey)).toBe(true);
          expect(switcher).toContain(rail);
        } else {
          expect(FACTORY_PRIMARY_KANBAN_COLUMNS).toContain(rail);
        }
      },
    ), { numRuns: 100 });
  });
});
