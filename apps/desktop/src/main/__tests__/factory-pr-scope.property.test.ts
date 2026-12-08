import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualPrRun, isPrunableOverbroadFactoryRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryRun, FactoryRunStatus } from "@pwragent/shared/factory-autopilot";
import {
  classifyFactoryPrScope,
  isFactoryBotAuthor,
  isFactoryPrInScope,
} from "@pwragent/shared/factory-projection";
import {
  explicitlyTrackedFactoryPath,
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
  it("keeps linked-thread and viewer PRs in default scope while excluding bots and other-developer PRs", () => {
    fc.assert(
      fc.property(
        fc.record({
          authorKind: fc.constantFrom("viewer", "viewer_case", "other", "bot_name", "bot_flag", "missing"),
          viewerLogin: fc.constantFrom<string | undefined>("huntharo", "AliceDev", undefined),
          otherLogin: fc.constantFrom(...HUMAN_LOGINS.filter((h) => h !== "huntharo")),
          botLogin: fc.constantFrom(...BOT_LOGINS),
          hasLinkedThread: fc.boolean(),
          includeBots: fc.boolean(),
          includeOtherAuthors: fc.boolean(),
        }),
        ({ authorKind, viewerLogin, otherLogin, botLogin, hasLinkedThread, includeBots, includeOtherAuthors }) => {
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
          const allowUnattributed = viewerLogin === undefined;

          const category = classifyFactoryPrScope({
            author,
            isBot,
            viewerLogin,
            hasLinkedThread,
          });

          if (hasLinkedThread) {
            expect(category).toBe("linked_thread");
            expect(isFactoryPrInScope(category, undefined, { allowUnattributed })).toBe(true);
            expect(isFactoryPrInScope(category, { includeBots, includeOtherAuthors }, { allowUnattributed })).toBe(true);
            return;
          }

          if (authorKind === "bot_name" || authorKind === "bot_flag") {
            expect(isFactoryBotAuthor(author, isBot)).toBe(true);
            expect(category).toBe("bot");
            expect(isFactoryPrInScope(category, undefined, { allowUnattributed })).toBe(false);
            expect(isFactoryPrInScope(category, { includeBots, includeOtherAuthors }, { allowUnattributed })).toBe(includeBots);
            return;
          }

          if (viewerLogin === undefined) {
            expect(category).toBe("unattributed");
            expect(isFactoryPrInScope(category, undefined, { allowUnattributed: true })).toBe(true);
            expect(isFactoryPrInScope(category, undefined, { allowUnattributed: false })).toBe(false);
            return;
          }

          if (authorKind === "viewer" || authorKind === "viewer_case") {
            expect(category).toBe("viewer_authored");
            expect(isFactoryPrInScope(category)).toBe(true);
            expect(isFactoryPrInScope(category, { includeBots, includeOtherAuthors })).toBe(true);
            return;
          }

          expect(category).toBe("other_author");
          expect(isFactoryPrInScope(category)).toBe(false);
          expect(isFactoryPrInScope(category, { includeBots, includeOtherAuthors })).toBe(includeOtherAuthors);
        },
      ),
      { numRuns: 60 },
    );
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
        }),
        ({ trackingValue, autopilotMode, linearTeam, standingMergeAuthority }) => {
          const config: FactoryTrackingConfigSlice = {
            ...(trackingValue !== undefined ? { tracking: { [projectKey]: trackingValue } } : {}),
            ...(autopilotMode !== undefined || linearTeam !== undefined || standingMergeAuthority
              ? {
                projectPolicies: {
                  [projectKey]: {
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
              || standingMergeAuthority;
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
        }),
        ({ sourceKind, hasRoleThread, hasLinkedThread, spendUsd, status, hasMergeQueue, hasConditionalGate }) => {
          const source: FactoryRun["source"] = sourceKind === "manual_pr"
            ? {
              kind: "manual_pr",
              repository: "pwrdrvr/PwrAgnt",
              repositoryId: "R_repo",
              prNumber: 42,
              url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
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
      { numRuns: 60 },
    );
  });
});
