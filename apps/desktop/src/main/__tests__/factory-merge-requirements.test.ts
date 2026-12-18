import { expect, it } from "vitest";
import { readFactoryMergeRequirements } from "../factory/factory-merge-requirements";

const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const required = ["Lint", "Build", "Test", "Desktop E2E"];
const active = [{ type: "required_status_checks", parameters: {
  required_status_checks: required.slice(1).map((context) => ({ context, integration_id: 11 })),
} }];
const complete = { hasNextPage: false };

function fixture(protectedBranch = true) {
  const nodes = required.map((name) => ({
    __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS",
    checkSuite: { app: { databaseId: 11 } },
  }));
  const reviews = ["Author", "Ada", "ada", "Bea", "Nina", "Renovate", "Ivo"].map((login, index) => ({
    state: "APPROVED", submittedAt: "2026-01-01T10:30:00Z", author: { __typename: index === 3 ? "Bot" : "User", login },
    commit: index === 4 ? null : { oid: index === 6 ? baseOid : headOid },
  }));
  return {
    number: 33, state: "OPEN", isDraft: false, headRefOid: headOid, baseRefOid: baseOid, baseRefName: "main",
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", author: { login: "Author" },
    labels: { pageInfo: complete, nodes: [{ name: "hold" }] },
    reviewDecision: "APPROVED", latestOpinionatedReviews: { pageInfo: { hasPreviousPage: false }, nodes: reviews },
    baseRef: {
      target: { oid: baseOid },
      branchProtectionRule: protectedBranch ? {
        requiresStatusChecks: true, requiredStatusChecks: [{ context: "Lint", app: null }],
        requiresApprovingReviews: true, requiredApprovingReviewCount: 1,
      } : null,
    },
    commits: { nodes: [{ commit: { oid: headOid, statusCheckRollup: {
      state: "SUCCESS", contexts: { pageInfo: { ...complete }, nodes },
    } } }] },
  };
}

async function read(pr: ReturnType<typeof fixture>, rules: unknown = active) {
  return readFactoryMergeRequirements({
    headOid, baseOid, repository: "test/fixture", prNumber: 33,
    requestGithub: async (_repo, request) => {
      if (request.graphql) {
        expect(JSON.stringify(request.body)).toContain("writersOnly: true");
        return { data: { repository: { nameWithOwner: "test/fixture", defaultBranchRef: { name: "main" }, pullRequest: pr } } };
      }
      expect(request.path).toBe(`repos/test/fixture/rules/branches/${pr.baseRefName}?per_page=100`);
      return rules;
    },
  });
}

it("combines active rules and classic protection, excluding stale, missing, duplicate, self and bot approvals", async () => {
  expect(await read(fixture())).toMatchObject({
    labels: ["hold"], requiredChecks: required, successfulChecks: required,
    approvals: [{ actor: "ada", commitOid: headOid }], stackReady: true, requirementsError: undefined,
  });
  const pr = fixture();
  pr.baseRefName = "lower";
  pr.baseRef.branchProtectionRule!.requiredApprovingReviewCount = 2;
  const result = await read(pr);
  expect(result.stackReady).toBe(false);
  expect(result.requirementsError).toContain("approval");
});

it.each(["missing", "wrong producer", "skipped", "duplicate"])("does not credit %s Desktop E2E on a successful rollup", async (failure) => {
  const pr = fixture();
  const nodes = pr.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes;
  const job = nodes.at(-1)!;
  if (failure === "missing") nodes.pop();
  if (failure === "wrong producer") job.checkSuite.app.databaseId++;
  if (failure === "skipped") job.conclusion = "SKIPPED";
  if (failure === "duplicate") nodes.push(job);
  expect((await read(pr)).successfulChecks).not.toContain("Desktop E2E");
});

it("rejects incomplete rules, partial review pages and changing base", async () => {
  const pr = fixture();
  await expect(read(pr, {})).rejects.toThrow();
  pr.latestOpinionatedReviews.pageInfo.hasPreviousPage = true;
  await expect(read(pr)).rejects.toThrow();
  pr.latestOpinionatedReviews.pageInfo.hasPreviousPage = false;
  pr.baseRef.target.oid = headOid;
  await expect(read(pr)).rejects.toThrow("identity");
});

it("allows parameterless rules while requiring parameters for check and review policies", async () => {
  const standard = [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "required_linear_history" }];
  expect((await read(fixture(), [...standard, ...active])).requiredChecks).toEqual(required);
  await expect(read(fixture(), [{ type: "required_status_checks" }])).rejects.toThrow();
  await expect(read(fixture(), [{ type: "pull_request" }])).rejects.toThrow();
});

it("distinguishes an unprotected branch with four green jobs from a failed rules read", async () => {
  const pr = fixture(false);
  expect(pr.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes).toHaveLength(4);
  expect(await read(pr, [])).toMatchObject({ requiredChecks: [], successfulChecks: [], requirementsError: undefined });
  await expect(read(pr, null)).rejects.toThrow();
});
