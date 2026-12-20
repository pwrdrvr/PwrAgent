import { z } from "zod";
import type { FactoryApprovalRecord } from "@pwragent/shared/factory-autopilot";
import { isFactoryBotAuthor } from "@pwragent/shared/factory-projection";
import { parseGithubRepositorySlug, type GithubRequestFn } from "./factory-autopilot-live-pr";

// The rollup alone cannot reveal a required job that never started. Read classic
// protection and active rulesets as well as the actual contexts at this commit.
const query = `query FactoryMergeRequirements($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequest(number: $number) {
      number state isDraft headRefOid baseRefOid baseRefName mergeable mergeStateStatus
      author { login }
      labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
      reviewDecision
      latestOpinionatedReviews(last: 100, writersOnly: true) {
        pageInfo { hasPreviousPage }
        nodes { state submittedAt author { __typename login } commit { oid } }
      }
      baseRef {
        target { oid }
        branchProtectionRule {
          requiresStatusChecks requiredStatusChecks { context app { databaseId } }
          requiresApprovingReviews requiredApprovingReviewCount
        }
      }
      commits(last: 1) { nodes { commit {
        oid statusCheckRollup {
          state contexts(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              __typename
              ... on CheckRun { name status conclusion checkSuite { app { databaseId } } }
              ... on StatusContext { context state }
            }
          }
        }
      } } }
    }
  }
}`;

const name = z.string().trim().min(1);
const app = z.object({ databaseId: z.int().positive() }).nullable();
const complete = z.object({ hasNextPage: z.literal(false) });
const review = z.object({
  state: name,
  submittedAt: name,
  author: z.object({ __typename: name, login: name }).nullable(),
  commit: z.object({ oid: name }).nullable(),
});
const check = z.discriminatedUnion("__typename", [
  z.object({ __typename: z.literal("CheckRun"), name, status: name, conclusion: name.nullable(), checkSuite: z.object({ app }) }),
  z.object({ __typename: z.literal("StatusContext"), context: name, state: name }),
]);
const response = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    repository: z.object({
      nameWithOwner: name,
      defaultBranchRef: z.object({ name }),
      pullRequest: z.object({
        number: z.int().positive(), state: z.literal("OPEN"), isDraft: z.literal(false),
        headRefOid: name, baseRefOid: name, baseRefName: name, author: z.object({ login: name }),
        mergeable: z.literal("MERGEABLE"), mergeStateStatus: z.literal("CLEAN"),
        labels: z.object({ pageInfo: complete, nodes: z.array(z.object({ name })) }),
        reviewDecision: z.enum(["APPROVED", "REVIEW_REQUIRED", "CHANGES_REQUESTED"]).nullable(),
        latestOpinionatedReviews: z.object({
          pageInfo: z.object({ hasPreviousPage: z.literal(false) }), nodes: z.array(review),
        }),
        baseRef: z.object({
          target: z.object({ oid: name }),
          branchProtectionRule: z.object({
            requiresStatusChecks: z.boolean(),
            requiredStatusChecks: z.array(z.object({ context: name, app })).nullable(),
            requiresApprovingReviews: z.boolean(),
            requiredApprovingReviewCount: z.int().nonnegative().nullable(),
          }).nullable(),
        }),
        commits: z.object({ nodes: z.tuple([z.object({ commit: z.object({
          oid: name, statusCheckRollup: z.object({
            state: z.literal("SUCCESS"), contexts: z.object({ pageInfo: complete, nodes: z.array(check) }),
          }),
        }) })]) }),
      }),
    }),
  }),
});

const rules = z.array(z.object({ type: name, parameters: z.unknown().optional() })).max(99);
const checksRule = z.object({
  required_status_checks: z.array(z.object({ context: name, integration_id: z.int().nullish() })).min(1),
});
const reviewRule = z.object({ required_approving_review_count: z.int().nonnegative() });

export async function readFactoryMergeRequirements(input: {
  requestGithub: GithubRequestFn;
  repository: string;
  prNumber: number;
  headOid: string;
  baseOid: string;
}) {
  const repo = parseGithubRepositorySlug(input.repository);
  if (!repo) throw new Error("Invalid GitHub repository.");
  const { owner, repo: repoName } = repo;
  const raw = await input.requestGithub(repo, {
    graphql: true, path: "", body: { query, variables: { owner, name: repoName, number: input.prNumber } },
  });
  const repository = response.parse(raw).data.repository;
  const pr = repository.pullRequest;
  const commit = pr.commits.nodes[0].commit;
  if (repository.nameWithOwner.toLowerCase() !== input.repository.toLowerCase() || pr.number !== input.prNumber
    || pr.headRefOid !== input.headOid || commit.oid !== input.headOid
    || pr.baseRefOid !== input.baseOid || pr.baseRef.target.oid !== input.baseOid) {
    throw new Error("PR identity changed while reading required checks.");
  }

  const required = new Map<string, Set<number>>();
  const requireCheck = (context: string, id?: number | null) => {
    const apps = required.get(context) ?? new Set<number>();
    if (id != null && id !== -1) apps.add(id);
    required.set(context, apps);
  };
  const classic = pr.baseRef.branchProtectionRule;
  if (classic?.requiresStatusChecks && !classic.requiredStatusChecks?.length) throw new Error("Missing required checks.");
  for (const entry of classic?.requiredStatusChecks ?? []) requireCheck(entry.context, entry.app?.databaseId);
  let requiredApprovals = classic?.requiresApprovingReviews ? classic.requiredApprovingReviewCount ?? 1 : 0;
  const active = rules.parse(await input.requestGithub(repo, {
    path: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/rules/branches/${encodeURIComponent(pr.baseRefName)}?per_page=100`,
  }));
  for (const rule of active) {
    if (rule.type === "required_status_checks") {
      for (const entry of checksRule.parse(rule.parameters).required_status_checks) requireCheck(entry.context, entry.integration_id);
    } else if (rule.type === "pull_request") {
      requiredApprovals = Math.max(requiredApprovals, reviewRule.parse(rule.parameters).required_approving_review_count);
    } else if (rule.type === "workflows") {
      throw new Error("Required workflow evidence needs operator verification.");
    }
  }

  const seen = new Set<string>();
  const passed = new Set<string>();
  for (const context of commit.statusCheckRollup.contexts.nodes) {
    const run = context.__typename === "CheckRun";
    const key = run ? context.name : context.context;
    const apps = required.get(key);
    if (!apps) continue;
    const appId = run ? context.checkSuite.app?.databaseId : undefined;
    const matches = !apps.size || (apps.size === 1 && appId !== undefined && apps.has(appId));
    const green = run ? context.status === "COMPLETED" && context.conclusion === "SUCCESS" : context.state === "SUCCESS";
    if (!seen.has(key) && matches && green) passed.add(key);
    else passed.delete(key);
    seen.add(key);
  }

  const approvals: FactoryApprovalRecord[] = [];
  const actors = new Set<string>();
  for (const entry of pr.latestOpinionatedReviews.nodes) {
    if (entry.state === "CHANGES_REQUESTED") throw new Error("An eligible reviewer requested changes.");
    const actor = entry.author?.login.toLowerCase();
    if (entry.state !== "APPROVED" || entry.author?.__typename !== "User" || !actor || isFactoryBotAuthor(actor)
      || actor === pr.author.login.toLowerCase() || entry.commit?.oid !== input.headOid || actors.has(actor)) continue;
    const approvedAt = Date.parse(entry.submittedAt);
    if (!Number.isFinite(approvedAt)) continue;
    actors.add(actor);
    approvals.push({ actor, actorKind: "human", source: "github", commitOid: input.headOid, approvedAt });
  }
  return {
    baseBranch: pr.baseRefName,
    labels: pr.labels.nodes.map((label) => label.name),
    stackReady: pr.baseRefName === repository.defaultBranchRef.name,
    requiredChecks: [...required.keys()],
    successfulChecks: [...passed],
    approvals,
    requirementsError: pr.reviewDecision === "CHANGES_REQUESTED" || pr.reviewDecision === "REVIEW_REQUIRED"
      || (requiredApprovals > 0 && (pr.reviewDecision !== "APPROVED" || actors.size < requiredApprovals))
      ? `GitHub approval requirements are not met on ${input.headOid.slice(0, 7)}.` : undefined,
  };
}
