import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import type { ConditionalMergeObservation } from "@pwragent/owner-core/factory-conditional-merge";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import type { FactoryLaunchPublication } from "../../factory-launch-publish";
import type { GithubPrLiveSnapshot } from "../../factory/factory-autopilot-live-pr";
import { createFactoryConditionalMergeCoordinator } from "../../factory/factory-conditional-merge-coordinator";
import { factoryDecisionAuthority } from "../../factory/factory-decision-authority";
import { factoryLaunchAuthority } from "../../factory/factory-launch-authority";
import { createFactoryRiskAssessor } from "../../factory/factory-risk-assessment";
import type { StateDb } from "../../state/state-db";
import type { journeySetup } from "./factory-journey-project";
import { mergeEvidence } from "./factory-merge-evidence";

type Patch = NonNullable<GithubPrLiveSnapshot["patchFiles"]>;

const model = "jev-1.14";
export const documentPatch: Patch = [
  { path: "docs/example.md", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Count a partial box." },
];

/** One Jev account with a stored key. The synthetic provider below never reads it. */
const decisionSettings: Parameters<typeof factoryDecisionAuthority>[0] = {
  resolveDecisionModelSettings: () => ({ jev: { enabled: true, model, apiKeyId: "fixture" } }),
  resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
  resolveOpenAIDecisionsApiKey: async () => undefined,
  resolveDecisionApiKey: async () => undefined,
  hasOpenAIDecisionsApiKey: async () => false,
  hasDecisionApiKey: async provider => provider === "jev",
};

/** GitHub and the decision provider are synthetic and outlive an owner restart.
 * Authority, spending, assessment and the merge gate run in production code. */
export function journeyLanding(
  readSetup: ReturnType<typeof journeySetup>["read"],
  publication: Omit<FactoryLaunchPublication, "reviewedHeadOid"> & { reviewedHeadOid: string },
  patchFiles = documentPatch,
) {
  const { repository, headOid, baseOid, threadId } = publication;
  const total = (field: "additions" | "deletions") => patchFiles.reduce((sum, file) => sum + file[field], 0);
  const live: GithubPrLiveSnapshot = {
    lifecycle: "open", draft: false, headOid, baseOid, checksPassedAtHead: true, mergeableState: "clean",
    title: "Document box counts", additions: total("additions"), deletions: total("deletions"), fileCount: patchFiles.length,
    patchFiles, changedFiles: patchFiles.map(file => file.path), humanApprovals: [], reviewComments: [],
  };
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: baseOid, found: true });
  policy.autopilot.mode = "semi_auto";
  const forge = {
    live, policy, primary: repository, answered: true,
    overrides: {} as Partial<ConditionalMergeObservation>,
    beforeMerge: async () => {},
    requests: [] as string[], merges: [] as string[],
  };
  function start(db: StateDb) {
    const owner = factoryLaunchAuthority({
      readSetup, primaryRepository: async () => forge.primary, leaseHeld: () => true,
      store: new SqliteFactoryLaunchSpendStore(db),
    });
    const assess = createFactoryRiskAssessor({
      readLivePrSnapshot: async () => ({ ...live }),
      resolveDecisionAuthority: factoryDecisionAuthority(decisionSettings, owner),
      invokeFactoryAssessment: async (_caller, route, packet) => {
        (await route.prepareDispatch())();
        forge.requests.push(String(packet.baseSha));
        return {
          provider: "jev", model, name: "factory_pr_review_v1", version: 1,
          answers: forge.answered ? [
            { type: "choice", name: "impact", choice: "limited", confidence: 1 },
            { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
            { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
          ] : [],
        };
      },
    });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db));
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      readPolicy: async () => policy, readPublicationAuthority: owner.readPublicationAuthority,
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async gate => {
        const covers = gate.reviewedHeadOid === live.headOid && gate.publishedBaseOid === live.baseOid;
        const revision = { headOid: live.headOid!, baseOid: live.baseOid! };
        const requirements = mergeEvidence(revision.headOid, revision.baseOid);
        const evidence = deriveFactoryEvidence({
          repositoryId: repository, pullRequest: {
            number: publication.prNumber, url: publication.prUrl, title: live.title!, firstParty: true, lifecycle: "open", draft: false,
          },
          revision, requiredChecks: requirements.requiredChecks,
          checks: requirements.successfulChecks.map(name => ({
            kind: "test", name, ...revision, status: "current", source: "github",
          })),
          checkContextsComplete: true, checksTruncated: false, checkRollup: "SUCCESS", reviews: [], reviewCoverage: "complete",
        });
        const risk = await assess({
          ...publication, caller: { backend: "codex", threadId }, policy, live: { ...live }, ready: true,
          reviewedHeadOid: covers ? live.headOid : undefined, settledReviews: [], evidence,
        });
        return {
          ...requirements, lifecycle: "open", draft: false, headOid: live.headOid, checksHeadOid: live.headOid,
          checksState: "passed", mergeableState: "clean", independentReviewCoversHead: covers, openReviewBlockers: 0,
          changedFiles: risk.changedFiles, assessment: risk.assessment,
          riskBand: risk.assessment.band, assessmentImpact: risk.decision?.answers.impact,
          ...forge.overrides,
        };
      },
      raiseDecisionTodo: async () => ({}),
      mergePullRequest: async params => {
        await forge.beforeMerge();
        await params.revalidate();
        params.assertCurrent();
        forge.merges.push(params.headOid + "/" + params.baseOid);
        return { merged: true, summary: "Synthetic merge" };
      },
    });
    return () => coordinator.observePublication(publication);
  }
  return { forge, start };
}
