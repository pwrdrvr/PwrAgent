import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryProjectOption, FactoryProjectProjection, FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { factoryKanbanColumn, prStatus, type FactoryRow } from "../../renderer/src/features/factory/factory-board";
import { classifyTimelineGroup } from "../../renderer/src/features/factory/factory-dwell";
import {
  buildFactoryQueueItem,
  factoryRowsWaitingOnHumanPrs,
  partitionFactoryQueue,
  projectQueueItemToBoardRow,
} from "../../renderer/src/features/factory/factory-queue-model";

// One Factory project's open PRs flow through both readers of the decision queue: the renderer
// (Queue, Batch Merge, Board, Timeline) and read_factory_state (what agents and voice read).
// The oracle states the queue's promises from the file list alone, without the classifiers.

const HEAD = "a".repeat(40);
const BASE = "1".repeat(40);
const NOW = 1_800_000_000_000;
const PROJECT_KEY = "directory:/example/aster";
const project: FactoryProjectOption = {
  key: PROJECT_KEY,
  path: "/example/aster",
  label: "Aster",
  repositoryKey: "github.com/northwind-labs/aster",
  origin: { owner: "northwind-labs", repository: "aster" },
};
const basePolicy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true });

type Rollback = "clean" | "deps" | "migration" | "irreversible";
const FILES: Record<string, { rollback: Rollback; protectedPath?: true; manifestOrConfig?: true }> = {
  "src/app.ts": { rollback: "clean" },
  "docs/guide.md": { rollback: "clean" },
  "AGENTS.md": { rollback: "clean", protectedPath: true },
  "package.json": { rollback: "deps", manifestOrConfig: true },
  "pnpm-lock.yaml": { rollback: "deps", manifestOrConfig: true },
  "packages/schema/package.json": { rollback: "deps", manifestOrConfig: true },
  "packages/auth/package.json": { rollback: "deps", manifestOrConfig: true },
  "db/migrations/package.json": { rollback: "deps", manifestOrConfig: true },
  ".github/workflows/ci.yml": { rollback: "clean", protectedPath: true, manifestOrConfig: true },
  ".github/workflows/publish.yml": { rollback: "irreversible", protectedPath: true, manifestOrConfig: true },
  "db/migrations/0042_owner.sql": { rollback: "migration" },
};
const ROLLBACK_RANK: Rollback[] = ["clean", "deps", "migration", "irreversible"];

const prSpec = fc.record({
  bot: fc.boolean(),
  lifecycle: fc.constantFrom<"open" | "merged" | "closed">("open", "open", "open", "open", "merged", "closed"),
  firstParty: fc.constantFrom(true, true, true, false),
  draft: fc.constantFrom(false, false, false, true),
  checks: fc.constantFrom<"passed" | "failed" | "pending">("passed", "passed", "failed", "pending"),
  reviewed: fc.boolean(),
  approved: fc.boolean(),
  conflicting: fc.constantFrom(false, false, false, true),
  owned: fc.constantFrom(false, false, true),
  running: fc.constantFrom(false, false, false, false, true),
  mergeQueued: fc.constantFrom(false, false, false, false, true),
  truncated: fc.constantFrom(false, false, false, false, true),
  files: fc.uniqueArray(fc.constantFrom(...Object.keys(FILES)), { minLength: 1, maxLength: 4 }),
});
type PrSpec = typeof prSpec extends fc.Arbitrary<infer T> ? T : never;
type Scenario = [exactHeadReview: boolean, specs: PrSpec[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(fc.boolean(), fc.array(prSpec, { minLength: 1, maxLength: 10, size: "max" }));

function toPullRequest(spec: PrSpec, index: number): FactoryProjectPullRequest {
  const number = 100 + index;
  return {
    number,
    title: spec.bot ? `chore(deps): bump package ${number}` : `feat: change ${number}`,
    url: `https://github.com/northwind-labs/aster/pull/${number}`,
    lifecycle: spec.lifecycle,
    draft: spec.draft,
    firstParty: spec.firstParty,
    revision: { headOid: HEAD, baseOid: BASE },
    activity: {
      checks: spec.checks,
      ...(spec.approved ? { review: "approved" as const } : {}),
      author: spec.bot ? "dependabot[bot]" : "operator",
      isBot: spec.bot,
      updatedAt: NOW - index * 60_000,
      changedFiles: spec.files,
      ...(spec.truncated ? { changedFilesTruncated: true } : {}),
    },
    localState: {
      mergeable: spec.conflicting ? "conflicting" : "mergeable",
      ...(spec.mergeQueued ? { mergeQueueState: "queued" as const } : {}),
      agentRunning: spec.running,
      snoozed: false,
      settled: false,
      openReviewFindings: 0,
      ...(spec.reviewed
        ? {
          managedReview: "settled" as const,
          reviewCoverage: {
            verdict: "covered" as const, mode: "substantial" as const, currentHead: HEAD, reviewedHead: HEAD,
            reasonCode: "exact_head" as const, reason: "Reviewed at head", judgedBy: "exact" as const,
          },
        }
        : {}),
      threads: spec.owned || spec.running
        ? [{ threadRef: `pwragent://thread/owner-${number}?backend=codex`, running: spec.running, snoozed: false, settled: false }]
        : [],
    },
  };
}

function oracle(specs: readonly PrSpec[]) {
  const rollback = (spec: PrSpec) => spec.files
    .map((file) => FILES[file]!.rollback)
    .reduce((worst, next) => (ROLLBACK_RANK.indexOf(next) > ROLLBACK_RANK.indexOf(worst) ? next : worst), "clean" as Rollback);
  const protectedPath = (spec: PrSpec) => spec.files.some((file) => FILES[file]!.protectedPath);
  const waitingOn = specs.map((spec) => {
    if (!spec.bot || spec.lifecycle !== "open" || spec.owned || spec.running || spec.truncated
      || !spec.files.every((file) => FILES[file]!.manifestOrConfig)) return undefined;
    const humans = specs.flatMap((other, otherIndex) => !other.bot && other.lifecycle === "open" && other.firstParty && !other.truncated
      && other.files.some((file) => spec.files.includes(file)) ? [100 + otherIndex] : []);
    return humans.length ? Math.min(...humans) : undefined;
  });
  return { rollback, protectedPath, waitingOn };
}

async function readFactoryState(projection: FactoryProjectProjection, policy: typeof basePolicy) {
  const handler = createFactoryAgentToolsHandler({
    listProjects: async () => [project],
    readProject: async () => projection,
    readPolicy: async () => policy,
    readFocus: () => undefined,
    sendUiCommand: vi.fn(),
    readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    resolveDecisionAuthority: vi.fn(),
    invokeFactoryAssessment: vi.fn(),
    dispatchFollowUp: vi.fn(),
    mergePullRequest: vi.fn(),
  });
  const response = await handler({ operation: "read_factory_state", context: { now: NOW }, args: { projectKey: PROJECT_KEY, limit: 50 } });
  if (!response.ok) throw new Error(`read_factory_state failed: ${JSON.stringify(response)}`);
  return response.data.queue as {
    readyToLand: Array<{ number: number }>;
    needsYou: Array<{ number: number; tag: string; reason: string }>;
  };
}

async function replay([exactHeadReview, specs]: Scenario) {
  const policy = exactHeadReview
    ? { ...basePolicy, review: { ...basePolicy.review, coverage: "exact_head" as const } }
    : basePolicy;
  const pullRequests = specs.map(toPullRequest);
  const projection: FactoryProjectProjection = {
    projectKey: PROJECT_KEY,
    authority: { source: "local_owner_github", observedAt: NOW },
    inventory: "observed",
    repository: { host: "github.com", id: "R_aster", owner: "northwind-labs", name: "aster" },
    truncated: false,
    pullRequests,
  };
  const rows: FactoryRow[] = pullRequests.map((pr) => ({
    key: `github:R_aster:${pr.number}`, title: pr.title, context: `#${pr.number}`, pr, ...prStatus(pr, undefined),
  }));
  const waiting = factoryRowsWaitingOnHumanPrs(rows);
  const items = rows.map((row) => buildFactoryQueueItem({
    projectKey: PROJECT_KEY,
    projectLabel: "Aster",
    row,
    alwaysHumanPatterns: policy.seats.alwaysHuman,
    riskRouting: policy.riskRouting,
    requireExactHeadReview: policy.review.coverage === "exact_head",
    waitingOnPr: waiting.get(row.pr!.number),
  }));
  const partition = partitionFactoryQueue(items, {});
  const queue = await readFactoryState(projection, policy);
  const expected = oracle(specs);

  const batchEligible = new Set(partition.batchPlan.eligible.map((entry) => entry.prNumber));
  const mainReady = new Set(queue.readyToLand.map((entry) => entry.number));
  const mainNeeds = new Map(queue.needsYou.map((entry) => [entry.number, entry]));

  items.forEach((item, index) => {
    const spec = specs[index]!;
    const number = 100 + index;
    const board = projectQueueItemToBoardRow(item);
    const rollback = expected.rollback(spec);
    const protectedPath = expected.protectedPath(spec);
    const label = { number, spec, section: item.section, reasonKind: item.reasonKind, reason: item.decision.reasonLabel };

    // Promise 1: both readers answer the same queue question the same way.
    expect({ ...label, reader: mainReady.has(number) ? "ready" : mainNeeds.has(number) ? "needs_you" : "background" })
      .toEqual({ ...label, reader: item.section === "ready" ? "ready" : item.section === "needs_you" ? "needs_you" : "background" });
    if (item.section === "needs_you") {
      expect({ ...label, reason: mainNeeds.get(number)?.reason }).toEqual(label);
    }

    // Promise 2: an unowned bot dependency update overlapping an open first-party human PR waits for it.
    expect({ ...label, waitingOn: waiting.get(number) }).toEqual({ ...label, waitingOn: expected.waitingOn[index] });
    if (waiting.has(number)) expect(label.section).toBe("background");

    // Promise 3: "Can't undo" names only what a Git revert cannot repair, or a diff nobody inspected.
    if (item.reasonKind === "cant_undo") {
      expect({ ...label, rollback, truncated: spec.truncated }).toSatisfy(() =>
        rollback === "migration" || rollback === "irreversible" || spec.truncated);
    }
    const actionable = spec.lifecycle === "open" && !spec.draft && spec.firstParty && !spec.running && !spec.mergeQueued && waiting.get(number) === undefined;
    if (actionable && (rollback === "migration" || rollback === "irreversible")) {
      expect(label.reasonKind).toBe("cant_undo");
    }
    // A reviewed, green, mergeable diff whose file list was cut off is held as a large diff.
    if (actionable && spec.truncated && spec.reviewed && spec.checks === "passed" && !spec.conflicting) {
      expect({ ...label, rollback }).toMatchObject({ reasonKind: "cant_undo" });
    }

    // Promise 4: merging needs sign-off for every protected, non-clean, or truncated PR.
    expect({ ...label, requiresAck: item.requiresAck })
      .toEqual({ ...label, requiresAck: spec.lifecycle === "open" && !spec.draft && (protectedPath || rollback !== "clean" || spec.truncated) });

    // Promise 5: nothing that needs sign-off, or waits on a human PR, is offered as ready anywhere.
    const readyAnywhere = {
      queue: item.section === "ready",
      batch: batchEligible.has(number),
      main: mainReady.has(number),
      kanban: factoryKanbanColumn(board) === "Ready to land",
      timeline: classifyTimelineGroup(board) === "ready",
    };
    // A PR already in GitHub's merge queue was signed off when it was queued; the Board shows it
    // in Ready to land because it is landing, so it is outside this promise.
    if ((item.requiresAck || waiting.has(number)) && !spec.mergeQueued) {
      expect({ ...label, readyAnywhere }).toEqual({
        ...label, readyAnywhere: { queue: false, batch: false, main: false, kanban: false, timeline: false },
      });
    }
    expect({ ...label, batch: readyAnywhere.batch, main: readyAnywhere.main })
      .toEqual({ ...label, batch: readyAnywhere.queue, main: readyAnywhere.queue });
  });
}

const pr = (overrides: Partial<PrSpec>): PrSpec => ({
  bot: false, lifecycle: "open", firstParty: true, draft: false, checks: "passed", reviewed: false, approved: false, conflicting: false,
  owned: false, running: false, mergeQueued: false, truncated: false, files: ["src/app.ts"], ...overrides,
});

// Shrunk counterexamples from removing each fix in turn; each names the promise it broke.
it.each<[string, Scenario]>([
  // Board hold removed: Kanban and Timeline offered a reviewed protected-path PR as Ready to land.
  ["a reviewed protected-path PR stays off every Ready list", [false, [pr({ reviewed: true, files: ["AGENTS.md"] })]]],
  // Large-diff guard removed: a reviewed, truncated manifest diff ranked as a plain review.
  ["a reviewed truncated manifest diff is held as a large diff", [false, [pr({ reviewed: true, truncated: true, files: ["package.json"] })]]],
  // First-party filter removed: a fork PR on the lockfile parked a bot update.
  ["a fork PR on the lockfile never parks a bot update", [false, [
    pr({ bot: true, files: ["pnpm-lock.yaml"] }), pr({ firstParty: false, files: ["pnpm-lock.yaml"] }),
  ]]],
  // Deps ranked as Can't undo, or sign-off tied to the tier: a green bump lost its review rank or its sign-off.
  // Manifest-first or migration guard removed: a manifest under schema/ or migrations/ ranked as a migration.
  ["a green dependency bump is a review that still needs sign-off", [false, [
    pr({ files: ["packages/schema/package.json"] }), pr({ files: ["db/migrations/package.json"] }),
  ]]],
  // The original queue: bot bumps that share files with the operator's own modernization PR wait for it.
  ["bot bumps wait on the human PR that rewrites their manifests", [false, [
    pr({ files: [".github/workflows/ci.yml", "package.json", "pnpm-lock.yaml", "src/app.ts"] }),
    pr({ bot: true, files: ["package.json", "pnpm-lock.yaml"] }),
    pr({ bot: true, checks: "failed", files: ["db/migrations/package.json", "pnpm-lock.yaml"] }),
    pr({ bot: true, files: [".github/workflows/ci.yml", ".github/workflows/publish.yml"] }),
  ]]],
])("%s", (_name, scenario) => replay(scenario));

it("keeps the decision queue's promises across Queue, Batch Merge, Board, Timeline and read_factory_state", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
