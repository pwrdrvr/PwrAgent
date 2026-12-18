import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualPrRun, isPrunableOverbroadFactoryRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryRun, FactoryRunStatus } from "@pwragent/shared/factory-autopilot";
import type { FactoryPrImportPolicy } from "@pwragent/shared/factory-autopilot";
import {
  classifyFactoryPrScope,
  factoryPrImportDecision,
  isFactoryBotAuthor,
  normalizeFactoryPrImportPolicy,
  type FactoryPrScopeCategory,
} from "@pwragent/shared/factory-projection";
import {
  explicitlyTrackedFactoryPath,
  hasFactoryAutomaticWorkflowGrant,
  isFactoryProjectTracked,
  type FactoryTrackingConfigSlice,
} from "../factory/factory-local-authority";

const BOT_LOGINS = [
  "dependabot[bot]",
  "renovate[bot]",
  "github-actions[bot]",
  "app/dependabot",
  "codecov-bot",
  "release-please[bot]",
];

const HUMAN_LOGINS = ["huntharo", "alice", "bob", "teammate-dev", "octocat"];

function defaultPolicy() {
  return defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "b".repeat(40), found: false });
}

function makeRun(overrides: Partial<FactoryRun> = {}): FactoryRun {
  const prNumber = overrides.prNumber ?? 102;
  const base = createManualPrRun({
    id: overrides.id ?? "run-1",
    projectKey: overrides.projectKey ?? "directory:/repo/pwragnt",
    repository: overrides.repository ?? "pwrdrvr/PwrAgnt",
    repositoryId: "R_repo",
    prNumber,
    url: overrides.prUrl ?? `https://github.com/pwrdrvr/PwrAgnt/pull/${prNumber}`,
    title: overrides.title ?? "chore(deps): bump foo",
    headOid: "a".repeat(40),
    policy: overrides.policy ?? defaultPolicy(),
    now: overrides.createdAt ?? 1_000,
  });
  return { ...base, ...overrides };
}

describe("Factory PR scope classification & opt-in policy properties", () => {
  it("requires explicit Semi-auto and honors untracking even when the mode remains saved", () => {
    const projectKey = "directory:/repo";
    for (const tracked of [true, false, undefined]) {
      for (const autopilotMode of ["off", "observe", "semi_auto", undefined] as const) {
        expect(hasFactoryAutomaticWorkflowGrant(projectKey, {
          tracking: tracked === undefined ? {} : { [projectKey]: tracked },
          projectPolicies: { [projectKey]: { autopilotMode } },
        })).toBe(tracked !== false && autopilotMode === "semi_auto");
      }
    }
  });
  it("imports a PR exactly when the import rule says so (oracle over author × policy × link × explicit import)", () => {
    fc.assert(
      fc.property(
        fc.record({
          authorKind: fc.constantFrom("viewer", "viewer_case", "other", "bot_name", "bot_flag", "missing"),
          viewerLogin: fc.constantFrom<string | undefined>("huntharo", "AliceDev", undefined),
          otherLogin: fc.constantFrom(...HUMAN_LOGINS.filter((h) => h !== "huntharo")),
          botLogin: fc.constantFrom(...BOT_LOGINS),
          hasLinkedThread: fc.boolean(),
          explicitlyImported: fc.boolean(),
          policy: fc.constantFrom<FactoryPrImportPolicy | undefined>(undefined, "linked", "mine", "all"),
        }),
        ({ authorKind, viewerLogin, otherLogin, botLogin, hasLinkedThread, explicitlyImported, policy }) => {
          const effectiveViewer = viewerLogin ?? "huntharo";
          const author = authorKind === "viewer"
            ? effectiveViewer
            : authorKind === "viewer_case"
              ? effectiveViewer.toUpperCase()
              : authorKind === "other"
                ? (otherLogin.toLowerCase() === effectiveViewer.toLowerCase() ? "external-dev" : otherLogin)
                : authorKind === "bot_name"
                  ? botLogin
                  : authorKind === "bot_flag"
                    ? "custom-ci-app"
                    : undefined;
          const isBot = authorKind === "bot_flag" ? true : undefined;
          const category = classifyFactoryPrScope({ author, isBot, viewerLogin, hasLinkedThread });
          const decision = factoryPrImportDecision({ category, policy, explicitlyImported });

          // Oracle, written from the product rule rather than the implementation:
          const isBotAuthor = authorKind === "bot_name" || authorKind === "bot_flag";
          const isViewer = viewerLogin !== undefined && (authorKind === "viewer" || authorKind === "viewer_case");
          const expectedCategory = hasLinkedThread ? "linked_thread"
            : isBotAuthor ? "bot"
              : viewerLogin === undefined ? "unattributed"
                : isViewer ? "viewer_authored" : "other_author";
          expect(category).toBe(expectedCategory);
          if (isBotAuthor) expect(isFactoryBotAuthor(author, isBot)).toBe(true);

          const effectivePolicy = policy ?? "linked";
          const expectedImported = hasLinkedThread
            || explicitlyImported
            || effectivePolicy === "all"
            || (effectivePolicy === "mine" && !hasLinkedThread && isViewer && !isBotAuthor);
          expect(decision.imported).toBe(expectedImported);
          if (decision.imported) {
            expect(decision.reason).toBe(
              hasLinkedThread ? "linked_thread"
                : explicitlyImported ? "imported"
                  : effectivePolicy === "all" ? "policy_all" : "policy_mine",
            );
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("is monotone in policy: linked ⊆ mine ⊆ all for every PR", () => {
    const order: FactoryPrImportPolicy[] = ["linked", "mine", "all"];
    const categories: FactoryPrScopeCategory[] = ["linked_thread", "viewer_authored", "bot", "other_author", "unattributed"];
    for (const category of categories) {
      for (const explicitlyImported of [false, true]) {
        const imported = order.map((policy) => factoryPrImportDecision({ category, policy, explicitlyImported }).imported);
        expect(imported).toEqual([...imported].sort((a, b) => Number(a) - Number(b)));
      }
    }
  });

  it("never auto-imports a bot or a teammate under the default policy (busy public repo)", () => {
    for (const category of ["bot", "other_author", "unattributed"] as const) {
      expect(factoryPrImportDecision({ category }).imported).toBe(false);
      expect(factoryPrImportDecision({ category, policy: "mine" }).imported).toBe(false);
    }
    expect(factoryPrImportDecision({ category: "viewer_authored" }).imported).toBe(false);
    expect(factoryPrImportDecision({ category: "viewer_authored", policy: "mine" })).toEqual({ imported: true, reason: "policy_mine" });
    expect(normalizeFactoryPrImportPolicy("everything")).toBe("linked");
  });

  it("enforces explicit project tracking opt-in regardless of sidebar registration", () => {
    const projectKey = "directory:/Users/dev/repos/other-project";
    fc.assert(
      fc.property(
        fc.record({
          trackingValue: fc.constantFrom<boolean | undefined>(undefined, true, false),
          autopilotMode: fc.constantFrom<"off" | "observe" | "semi_auto" | undefined>(
            undefined,
            "off",
            "observe",
            "semi_auto",
          ),
          linearTeam: fc.constantFrom<string | undefined>(undefined, "PWR"),
          standingMergeAuthority: fc.boolean(),
          prImport: fc.constantFrom<FactoryPrImportPolicy | undefined>(undefined, "linked", "mine", "all"),
        }),
        ({ trackingValue, autopilotMode, linearTeam, standingMergeAuthority, prImport }) => {
          const config: FactoryTrackingConfigSlice = {
            ...(trackingValue !== undefined ? { tracking: { [projectKey]: trackingValue } } : {}),
            ...(autopilotMode !== undefined || linearTeam !== undefined || standingMergeAuthority || prImport !== undefined
              ? {
                projectPolicies: {
                  [projectKey]: {
                    ...(prImport !== undefined ? { prImport } : {}),
                    ...(autopilotMode !== undefined ? { autopilotMode } : {}),
                    ...(linearTeam !== undefined ? { linearTeam } : {}),
                    ...(standingMergeAuthority ? { standingMergeAuthority: true } : {}),
                  },
                },
              }
              : {}),
          };

          const tracked = isFactoryProjectTracked(projectKey, config);
          const resolvedPath = explicitlyTrackedFactoryPath(projectKey, config);

          if (trackingValue === false) {
            expect(tracked).toBe(false);
            expect(resolvedPath).toBeUndefined();
          } else if (trackingValue === true) {
            expect(tracked).toBe(true);
            expect(resolvedPath).toBe("/Users/dev/repos/other-project");
          } else {
            const hasExplicitPolicy = (autopilotMode !== undefined && autopilotMode !== "off")
              || linearTeam !== undefined
              || standingMergeAuthority
              || (prImport !== undefined && prImport !== "linked");
            expect(tracked).toBe(hasExplicitPolicy);
            expect(resolvedPath).toBe(hasExplicitPolicy ? "/Users/dev/repos/other-project" : undefined);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("prunes only unowned zero-spend passive manual_pr runs without operator intent", () => {
    fc.assert(
      fc.property(
        fc.record({
          sourceKind: fc.constantFrom<"manual_pr" | "issue" | "red_main">("manual_pr", "issue", "red_main"),
          hasRoleThread: fc.boolean(),
          hasLinkedThread: fc.boolean(),
          spendUsd: fc.constantFrom(0, 0.05, 1.2),
          status: fc.constantFrom<FactoryRunStatus>(
            "active",
            "needs_you",
            "waiting",
            "paused",
            "taken_over",
            "completed",
            "cancelled",
          ),
          hasMergeQueue: fc.boolean(),
          hasConditionalGate: fc.boolean(),
          explicitlyImported: fc.boolean(),
        }),
        ({ sourceKind, hasRoleThread, hasLinkedThread, spendUsd, status, hasMergeQueue, hasConditionalGate, explicitlyImported }) => {
          const source: FactoryRun["source"] = sourceKind === "manual_pr"
            ? {
              kind: "manual_pr",
              repository: "pwrdrvr/PwrAgnt",
              repositoryId: "R_repo",
              prNumber: 42,
              url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
              ...(explicitlyImported ? { importedAt: 900 } : {}),
            }
            : sourceKind === "issue"
              ? { kind: "issue", workItem: { provider: "linear", id: "ISS-1" }, referenceLabel: "ENG-1" }
              : { kind: "red_main", repository: "pwrdrvr/PwrAgnt", workflowName: "CI" };

          const run = makeRun({
            source,
            threads: hasRoleThread ? { builder: "thread-builder-1" } : {},
            linkedThread: hasLinkedThread
              ? {
                threadId: "linked-1",
                backend: "codex",
                threadRef: "pwragent://thread/linked-1?backend=codex",
                running: false,
                openPrCount: 1,
                canCloseAndSettle: true,
              }
              : undefined,
            spendUsd,
            status,
            clientMergeQueue: hasMergeQueue
              ? {
                prNumber: 42,
                prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
                headOid: "a".repeat(40),
                method: "squash",
                armedAt: 1_000,
                armedBy: "operator",
                status: "waiting",
                updatedAt: 1_000,
              }
              : undefined,
            conditionalMergeGate: hasConditionalGate
              ? {
                id: "gate-1",
                projectKey: "directory:/repo/pwragnt",
                repository: "pwrdrvr/PwrAgnt",
                prNumber: 42,
                prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
                method: "squash",
                requestedSkills: [],
                instructions: "Wait for review",
                threadRef: "pwragent://thread/t1?backend=codex",
                threadBackend: "codex",
                threadId: "t1",
                status: "waiting_review_and_ci",
                armedAt: 1_000,
                updatedAt: 1_000,
              }
              : undefined,
          });

          const expectedPrunable = sourceKind === "manual_pr"
            && !explicitlyImported
            && !hasRoleThread
            && !hasLinkedThread
            && spendUsd === 0
            && status !== "paused"
            && status !== "taken_over"
            && !hasMergeQueue
            && !hasConditionalGate;

          expect(isPrunableOverbroadFactoryRun(run)).toBe(expectedPrunable);
        },
      ),
      { numRuns: 80 },
    );
  });
});
