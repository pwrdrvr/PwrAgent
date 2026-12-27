import { createHash } from "node:crypto";
import { decisionResponseModelMatchesAuthority } from "@pwragent/shared/decision-models";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import { landingRisk, type FactoryRiskAssessment, type LandingRisk } from "@pwragent/shared/factory-landing-risk";
import { isProtectedFactoryPath, isSmallFactoryChange } from "@pwragent/shared/factory-proof";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import { OPENAI_DECISION_BOUNDS } from "@pwragent/shared/openai-decisions";
import { matchAlwaysHumanPaths } from "@pwragent/owner-core/factory-policy";
import { FACTORY_PR_PRESET, factoryEvidenceProblem, type FactoryDecisionAuthority } from "../openai-decisions/factory-pr-assessment";
import { hasVisualProof } from "./factory-evidence-collector";
import { factoryChangePaths, mapFactoryPrAssessmentToJevOverrides, readFactoryDecisionAnswers, type GithubPrLiveSnapshot } from "./factory-autopilot-live-pr";

type Caller = { backend: string; threadId: string };
type Answers = NonNullable<ReturnType<typeof readFactoryDecisionAnswers>>;
type Authority = FactoryDecisionAuthority & {
  planDigest?: string;
  maxUsd?: number;
  remainingUsd?: number;
  reason?: string;
  reserved?: () => boolean;
  previouslyClaimed?: () => boolean;
  settle?: (actualUsd: number) => Promise<void>;
};

export interface FactoryRiskPorts {
  resolveDecisionAuthority: (projectKey: string, threadRef: string, claimId: string) => Promise<Authority | { hold: string } | undefined>;
  invokeFactoryAssessment: (caller: Caller, authority: FactoryDecisionAuthority, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readLivePrSnapshot?: (params: { repository: string; prNumber: number; includePatch?: boolean }) => Promise<GithubPrLiveSnapshot | undefined>;
}

export interface FactoryRiskInput {
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  threadRef: string;
  caller: Caller;
  live?: GithubPrLiveSnapshot;
  evidence?: FactoryEvidenceSnapshot;
  policy: FactoryPolicy;
  run?: FactoryRun;
  reviewedHeadOid?: string;
  reviewCoverage?: FactoryReviewCoverageSummary;
  coverageAnchorReviewId?: string;
  settledReviews: { id: string; status: string; headCommit?: string; fixedThroughCommit?: string; openFindings: number }[];
  ready: boolean;
  outcome?: string;
}

export interface FactoryRiskResult {
  assessment: FactoryRiskAssessment;
  changedFiles: string[];
  decision?: { answers: Answers; risk: LandingRisk; change: FactoryChangeSummary };
}

type Verdict = { reservedUsd?: number; answers?: Answers; spendUsd?: number; model?: string; reason?: string };

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function reviewEvidence(input: FactoryRiskInput, head: string) {
  const reviews = new Map<string, string>();
  for (const review of input.settledReviews) {
    if (review.status !== "handled" || review.openFindings !== 0) continue;
    const exact = (review.fixedThroughCommit ?? review.headCommit) === head;
    const coverage = input.reviewCoverage;
    if (exact) reviews.set(review.id, "Independent review settled without open findings.");
    else if (coverage?.verdict === "covered" && coverage.currentHead === head && input.coverageAnchorReviewId === review.id) {
      reviews.set(review.id, `Independent review covers this head. ${coverage.reasonCode} — ${coverage.reason}`);
    }
  }
  const run = input.run;
  if (run?.review.settled && run.review.lastReviewedHeadOid === head && run.review.openBlockers === 0) {
    reviews.set(run.review.lastReviewId ?? run.id, "Independent Factory review settled without open findings.");
  }
  if (head && input.reviewedHeadOid === head) {
    reviews.set(`pre-publication:${head}`, "Independent managed review verified before publication.");
  }
  return [...reviews].map(([id, observation]) => ({ kind: "review", reference: `review:${id}`, observation }));
}

async function ask(
  ports: FactoryRiskPorts, caller: Caller, authority: Authority, packet: Record<string, unknown>,
): Promise<Verdict> {
  let raw;
  try {
    raw = await ports.invokeFactoryAssessment(caller, authority, packet);
  } catch {
    if (authority.previouslyClaimed?.()) {
      return { reason: "This assessment was already claimed. Inspect the prior decision and use human review." };
    }
    return { reason: "The decision provider or spend reservation failed. Check the provider and spending authority." };
  }
  if (!raw || typeof raw !== "object") return { reason: "The decision provider returned no result." };
  const usage = raw.usage as { priceStatus?: unknown; estimatedCostUsd?: unknown } | undefined;
  const cost = usage?.estimatedCostUsd;
  const spendUsd = usage?.priceStatus === "estimated" && typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost : undefined;
  const confirmed = raw.name === FACTORY_PR_PRESET
    && raw.version === 1
    && raw.provider === authority.provider
    && decisionResponseModelMatchesAuthority(authority.provider, authority.model, raw.model);
  const confirmedModel = confirmed && typeof raw.model === "string" ? raw.model : undefined;
  const overrun = spendUsd !== undefined && authority.maxUsd !== undefined && spendUsd > authority.maxUsd;
  // Settle an eligible receipt once. Persist an overrun even when the response
  // fails confirmation, so later admissions see the broken guarantee; never
  // release a reservation downward for an unconfirmed provider or model.
  if (spendUsd !== undefined && authority.settle && (confirmed || overrun)) {
    try {
      await authority.settle(spendUsd);
    } catch (error) {
      if (error instanceof Error && error.message === "Factory charge exceeded its guaranteed maximum") {
        return {
          spendUsd,
          ...(confirmedModel ? { model: confirmedModel } : {}),
          reason: "Reported spend exceeded the authorized maximum. Check the decision plan.",
        };
      }
      return {
        spendUsd,
        ...(confirmedModel ? { model: confirmedModel } : {}),
        reason: "Could not settle decision spend. Check the reservation.",
      };
    }
  }
  if (overrun) {
    return {
      spendUsd,
      ...(confirmedModel ? { model: confirmedModel } : {}),
      reason: "Reported spend exceeded the authorized maximum. Check the decision plan.",
    };
  }
  if (!confirmed) {
    return { spendUsd, reason: "The decision did not confirm the configured provider, model and preset." };
  }
  const answers = readFactoryDecisionAnswers(raw);
  return answers && answers.evidence_coverage !== "absent"
    ? { answers, spendUsd, ...(confirmedModel ? { model: confirmedModel } : {}) }
    : {
        spendUsd,
        ...(confirmedModel ? { model: confirmedModel } : {}),
        reason: "The decision is missing, unknown, or insufficiently confident. Review the evidence.",
      };
}

/** Shared by Agent assessments and both reads of the conditional merge gate. Cache only
 * normalized answers, never a policy decision or the contents of a patch. */
export function createFactoryRiskAssessor(ports: FactoryRiskPorts) {
  const decisions = new Map<string, Promise<Verdict>>();
  return async function assess(input: FactoryRiskInput): Promise<FactoryRiskResult> {
    const { live, evidence, run, policy, repository, prNumber, prUrl, projectKey, threadRef } = input;
    const headSha = live?.headOid?.toLowerCase() ?? "";
    const baseSha = live?.baseOid?.toLowerCase() ?? "";
    const intent = [live?.title, live?.body, input.outcome].filter((item) => item?.trim()).join("\n\n");
    const files = live?.patchFiles?.map(({ path, previousPath, additions, deletions }) => ({
      path, ...(previousPath ? { previousPath } : {}), additions, deletions,
    })) ?? [];
    const changedFiles = live ? factoryChangePaths(live) : [];
    const protectedPaths = [...new Set([...changedFiles.filter(isProtectedFactoryPath), ...matchAlwaysHumanPaths(changedFiles, policy)])];
    const tests: { kind: string; reference: string; observation: string; baseSha?: string }[] = [];
    if (live?.checksPassedAtHead) tests.push({
      kind: "test", reference: `${prUrl}/checks`, observation: "GitHub checks passed on this head.",
    });
    for (const receipt of evidence?.receipts ?? []) {
      if (receipt.kind !== "test" && receipt.kind !== "integration") continue;
      if (receipt.headOid?.toLowerCase() !== headSha || (receipt.baseOid && receipt.baseOid.toLowerCase() !== baseSha)
        || (receipt.kind === "integration" && !receipt.baseOid)) continue;
      tests.push({
        kind: receipt.kind, reference: receipt.reference ?? receipt.name, observation: `${receipt.name} — ${receipt.status}`,
        ...(receipt.baseOid ? { baseSha: receipt.baseOid } : {}),
      });
    }
    const verification = run?.verification?.headOid === headSha ? run.verification : undefined;
    if (verification?.verifierPassed && verification.checksState === "passed" && run?.baseOid === baseSha) {
      for (const item of verification.artifacts) {
        tests.push({ kind: item.kind === "screenshot" || item.kind === "video" ? "ux" : "test",
          reference: item.reference ?? item.label, observation: `${item.kind} — ${item.label}` });
      }
    }
    const reviews = reviewEvidence(input, headSha);
    const snapshot: FactoryRiskAssessment = {
      status: "hold", headOid: headSha, baseOid: baseSha, reason: "", files, protectedPaths, intent,
      additions: live?.additions, deletions: live?.deletions,
      tests: tests.map((item) => item.observation),
      reviews: reviews.map((item) => `${item.reference} — ${item.observation}`),
    };
    const hold = (reason: string): FactoryRiskResult => ({ assessment: { ...snapshot, reason }, changedFiles });
    if (!headSha || !baseSha || headSha === baseSha || !ports.readLivePrSnapshot) return hold("Confirm the live head and base commits.");
    if (!live?.patchFiles || !files.length || live.changedFilesTruncated || files.length !== live.fileCount
      || live.additions === undefined || live.deletions === undefined) return hold("Fetch the complete change, including rename origins, counts and diff.");
    const destinations = new Set(live.changedFiles);
    if (destinations.size !== files.length || live.changedFiles.length !== files.length
      || live.patchFiles.some((file) => !destinations.delete(file.path) || !file.path.trim()
        || ((file.status === "renamed" || file.status === "copied") && !file.previousPath?.trim())
        || ![file.additions, file.deletions].every((count) => Number.isSafeInteger(count) && count >= 0))
      || files.reduce((sum, file) => sum + file.additions, 0) !== live.additions
      || files.reduce((sum, file) => sum + file.deletions, 0) !== live.deletions) {
      return hold("The file list, rename origins or line counts disagree with the live pull request.");
    }
    if (!live.title?.trim()) return hold("Provide the intended outcome on the pull request.");
    if (verification?.verifierPassed === false) return hold("Factory verification failed for the current head.");
    if (!evidence || evidence.pullRequest.number !== prNumber || evidence.revisionState !== "current"
      || evidence.revision?.headOid.toLowerCase() !== headSha || evidence.revision?.baseOid.toLowerCase() !== baseSha
      || (evidence.ci !== "passed" && !(evidence.ci === "inconclusive" && evidence.completeHeadRollup))) {
      return hold("Refresh stale or incomplete check evidence.");
    }
    if (evidence.receipts.some((item) => (item.kind === "test" || item.kind === "integration") && item.required
      && (item.status !== "current" || item.headOid?.toLowerCase() !== headSha
        || (item.kind === "integration" && !item.baseOid)
        || (item.baseOid !== undefined && item.baseOid.toLowerCase() !== baseSha)))) {
      return hold("Refresh required test and integration evidence.");
    }
    if (!live.checksPassedAtHead || !reviews.length || !input.ready) return hold("Wait for current green checks and settled independent review.");
    const changeText = JSON.stringify({ additions: live.additions, deletions: live.deletions, files: live.patchFiles });
    snapshot.diffSha256 = digest(changeText);
    const packet = {
      pullRequest: prUrl, headSha, baseSha, outcome: intent, change: changeText,
      evidence: [...tests, ...reviews].map((item) => ({ ...item, headSha })),
    };
    const serialized = JSON.stringify(packet);
    if (Buffer.byteLength(serialized) > OPENAI_DECISION_BOUNDS.inputJsonMaxBytes || packet.evidence.length > 64
      || packet.evidence.some((item) => item.reference.length > 1024 || item.observation.length > 4096)) {
      return hold("The full evidence exceeds the decision input limit. Split the change or review manually.");
    }
    const problem = factoryEvidenceProblem(packet);
    if (problem) return hold(problem);
    const current = async () => {
      const latest = await ports.readLivePrSnapshot!({ repository, prNumber }).catch(() => undefined);
      return latest?.headOid === live.headOid && latest?.baseOid === live.baseOid && latest?.checksPassedAtHead
        && latest.lifecycle === "open" && !latest.draft && latest.title === live.title && latest.body === live.body
        && latest.fileCount === live.fileCount && latest.additions === live.additions && latest.deletions === live.deletions;
    };
    const claimId = `factory-risk:${digest(serialized)}`;
    const authority = await ports.resolveDecisionAuthority(projectKey, threadRef, claimId).catch(() => undefined);
    if (!authority) return hold("Verify the project, selected decision model and spending authority.");
    if ("hold" in authority) return hold(authority.hold);
    snapshot.provider = authority.provider;
    snapshot.model = authority.model;
    snapshot.routeReason = authority.reason;
    const key = JSON.stringify([projectKey, claimId, authority.provider, authority.model, authority.planDigest,
      authority.expectedApiKeyId, authority.maxUsd]);
    let pending = decisions.get(key);
    if (!pending) {
      if (!await current()) return hold("The head, base, checks or intent changed before assessment. Refresh the pull request.");
      pending = decisions.get(key);
      if (!pending) {
        if (authority.remainingUsd !== undefined && (!Number.isFinite(authority.remainingUsd)
          || authority.remainingUsd <= 0 || authority.remainingUsd < (authority.maxUsd ?? 0))) {
          return hold("Insufficient decision budget.");
        }
        if (decisions.size >= 200) decisions.delete(decisions.keys().next().value!);
        pending = ask(ports, input.caller, authority, packet).then((verdict) => ({
          ...verdict, reservedUsd: authority.reserved?.() ? authority.maxUsd : undefined,
        }));
        decisions.set(key, pending);
      }
    }
    const verdict = await pending;
    if (verdict.model) snapshot.model = verdict.model;
    snapshot.reservedUsd = verdict.reservedUsd;
    snapshot.spendUsd = verdict.spendUsd;
    snapshot.spendStatus = verdict.spendUsd === undefined ? "unavailable" : "estimated";
    const answers = verdict.answers;
    if (!answers) return hold(verdict.reason ?? "The decision model did not return a verdict.");
    const verified = await ports.resolveDecisionAuthority(projectKey, threadRef, claimId).catch(() => undefined);
    if (!verified || "hold" in verified || verified.planDigest !== authority.planDigest || verified.model !== authority.model
      || verified.provider !== authority.provider || verified.expectedApiKeyId !== authority.expectedApiKeyId
      || verified.maxUsd !== authority.maxUsd) {
      return hold("Decision authority changed during assessment. Verify the current plan.");
    }
    // Authority resolution can itself stall. Validate the live pair last, including on cache hits.
    if (!await current()) return hold("The head, base, checks or intent changed during assessment. Refresh the pull request.");
    const change = {
      files, additions: live.additions, deletions: live.deletions, changedFiles: files.length, truncated: false,
      visualProof: hasVisualProof(live.body) || tests.some((item) => item.kind === "ux"),
    };
    const overrides = mapFactoryPrAssessmentToJevOverrides({ answers });
    const risk = landingRisk(change, { revisionState: "current", ci: "passed" }, true, overrides);
    const small = isSmallFactoryChange(files, change.additions + change.deletions, policy.riskRouting);
    const band = protectedPaths.length || answers.impact === "severe" || answers.regression_risk === "high" || risk.range.bands[1] === "high"
      ? "high" : small && risk.range.bands[1] === "low" && answers.impact === "limited"
        && answers.regression_risk === "low" && answers.score >= 2.5 ? "low" : "medium";
    const reason = [
      `${answers.impact} impact, ${answers.regression_risk} regression risk, ${answers.evidence_coverage} coverage.`,
      protectedPaths.length ? "Protected paths require human review."
        : small ? "Within the small documentation or test change limits." : "Outside the automatic documentation or test change limits.",
    ].join(" ");
    return { assessment: { ...snapshot, status: "assessed", band, reason }, changedFiles, decision: { answers, risk, change } };
  };
}
