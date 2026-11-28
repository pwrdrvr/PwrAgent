import { z } from "zod";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import { factoryWorkItemKey } from "@pwragent/shared/factory-work-item";
import { FACTORY_PR_PRESET, type FactoryDecisionAuthority } from "../openai-decisions/factory-pr-assessment";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import {
  createFactoryAdmissionStorage, createFactoryPublicationStorage, createFactoryStandingStorage, type FactoryStandingGrant, type FactoryStandingJob,
} from "../storage/factory-admission-storage";
import { isFactoryBranchName, isFactoryStandingDocument, readFactoryIntegrationTarget, readFactoryStandingDocuments } from "./factory-branch-evidence";
import { assertFactoryProjectAllowsQueue, factoryRequiredChecks, type createOwnerFactoryLanding } from "./factory-landing";
import { localFactoryOwner, registeredFactoryProject, sameFactoryOwner } from "./factory-local-authority";
import { factoryGithubRepository, verifyFactoryGithubStandingScope } from "./factory-publication-github";
import {
  createFactoryPublicationEvidence, factoryPlanDigest, factoryPublicationSubject, normalizeFactoryPublication, readFactoryPublicationPlan,
  type createOwnerFactoryPublication, type FactoryPublicationPlan, type FactoryVerifiedEvidence,
} from "./factory-publication";
import { factoryScalingReceiptId } from "./factory-scaling-receipt";

const DAY = 86_400_000;
const projectKey = factoryPublicationSubject.shape.projectKey;
const text = factoryPublicationSubject.shape.policy.shape.risk.shape.reference.max(160);
const scope = z.strictObject({
  projectKey, repository: factoryPublicationSubject.shape.repository,
  repositoryId: z.string().max(256).regex(/^[A-Za-z0-9_+/=-]+$/),
  target: z.string().max(255).refine(isFactoryBranchName),
  changeClass: z.literal("documentation"),
  paths: z.array(z.string().max(200).refine(isFactoryStandingDocument)).min(1).max(4)
    .refine((paths) => new Set(paths).size === paths.length).transform((paths) => paths.sort()),
  effects: z.strictObject({ publication: z.enum(["reuse", "open_or_reuse"]), enqueueProtected: z.literal(true), trackPullRequest: z.literal(true) }),
  evidencePolicy: z.literal("independent_review_and_operator_attested_scaling_v2"),
  assessment: z.strictObject({ provider: z.enum(["jev", "openai"]), model: text, preset: z.literal(FACTORY_PR_PRESET) }),
  requiredChecks: factoryRequiredChecks, notReadyLabel: text.max(100).optional(),
  jobCap: z.int().min(1).max(3), expiresAt: z.int().positive(),
});
const candidate = factoryPublicationSubject.pick({
  approvalId: true, projectKey: true, repository: true, branch: true, baseRef: true, headOid: true, baseOid: true,
}).extend({
  branch: factoryPublicationSubject.shape.branch.refine((branch) => branch.startsWith("factory/")),
});
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), scope }),
  z.strictObject({ action: z.literal("arm"), scope, confirm: factoryScalingReceiptId }),
  z.strictObject({ action: z.enum(["pause", "revoke", "status"]), projectKey }),
  z.strictObject({ action: z.enum(["shadow", "advance"]), candidate }),
  z.strictObject({ action: z.enum(["resume", "job"]), approvalId: z.uuid() }),
]);

type Scope = z.infer<typeof scope>;
type Candidate = z.infer<typeof candidate>;
type BoundScope = Scope & { owner: NonNullable<ReturnType<typeof localFactoryOwner>> };
type PolicyCheck = NonNullable<Parameters<ReturnType<typeof createOwnerFactoryLanding>>[1]>["checkForgePolicy"];
type Assessment = { passed: boolean; reason: string };
type Decision = { status: string; reason: string };
type TrackingFence = { prepareDispatch: () => Promise<void>; assertCurrent: () => void };
type Options = Parameters<typeof createFactoryPublicationEvidence>[0] & {
  publication: ReturnType<typeof createOwnerFactoryPublication>;
  landing: ReturnType<typeof createOwnerFactoryLanding>;
  github: Parameters<typeof verifyFactoryGithubStandingScope>[0];
  prepareCreatePolicy: Parameters<typeof createOwnerFactoryPublication>[0]["prepareCreatePolicy"];
  prepareQueuePolicy(threadId: string, repository: ReturnType<typeof factoryGithubRepository>): Promise<PolicyCheck>;
  assess(threadId: string, authority: FactoryDecisionAuthority, input: unknown): Promise<unknown>;
  track(threadId: string, url: string, fence: TrackingFence): Promise<boolean>;
  headPassing(job: FactoryStandingJob): Promise<boolean>;
  now?: () => number;
};

const policy = {
  risk: { level: "routine" as const, reference: "factory-standing: owner assessment required before dispatch" },
  visual: { decision: "not_required" as const, reference: "factory-standing: approved documentation paths only" },
  acceptOperatorAttestedScaling: true,
};

function needsYou(reason: string) {
  return { status: "needs_you", reason } as const;
}

const digest = (value: unknown) => factoryPlanDigest(JSON.stringify(value));

function evidenceId(local: FactoryVerifiedEvidence) {
  return digest([local.base, local.approvalRevision, local.implementationTurnId, local.reviewId, local.reviewerThreadId,
    local.reviewTurnId, local.reviewMergeBaseOid, local.scalingReceiptId]);
}

const assessmentResult = z.object({
  name: z.literal(FACTORY_PR_PRESET), version: z.literal(1), provider: scope.shape.assessment.shape.provider, model: text,
  answers: z.array(z.object({
    name: z.string(), type: z.enum(["choice", "score"]), choice: z.string().optional(),
    score: z.number().min(0).max(3).optional(), confidence: z.number().min(0.8).max(1),
  })).length(3),
});
const assessmentReceipt = z.object({
  passed: z.boolean(), reason: z.string(), provider: scope.shape.assessment.shape.provider,
  model: text, inputDigest: factoryScalingReceiptId, wireAuthority: z.literal(1).optional(),
});

export function evaluateFactoryStandingAssessment(value: unknown, expected: Scope["assessment"]): Assessment {
  const result = assessmentResult.safeParse(value);
  if (!result.success || result.data.provider !== expected.provider || result.data.model !== expected.model) {
    return { passed: false, reason: "The configured decision model did not return a complete, confident assessment." };
  }
  const answers = new Map(result.data.answers.map((answer) => [answer.name, answer]));
  const impact = answers.get("impact");
  const risk = answers.get("regression_risk");
  const coverage = answers.get("evidence_coverage");
  const passed = impact?.type === "choice" && impact.choice === "limited" && risk?.type === "choice" && risk.choice === "low"
    && coverage?.type === "score" && (coverage.score ?? 0) >= 2.5;
  return { passed, reason: passed ? "The accepted model reported limited impact, low regression risk and sufficient evidence."
    : "The decision model could not establish limited impact, low regression risk and sufficient evidence." };
}

export function createOwnerFactoryStanding(options: Options) {
  const store = createFactoryStandingStorage();
  const admission = createFactoryAdmissionStorage();
  const publications = createFactoryPublicationStorage();
  const evidence = createFactoryPublicationEvidence(options);
  const owner = () => localFactoryOwner(options.federation, () => options.leaseHeld());
  const now = options.now ?? Date.now;
  const running = new Set<string>();
  const waking = new Set<string>();

  function active(config: BoundScope, grant: FactoryStandingGrant) {
    if (!sameFactoryOwner(owner(), config.owner)) throw new Error("The active Factory owner changed.");
    const current = store.grant(config.projectKey);
    if (current?.id !== grant.id || current.state !== "active" || current.expiresAt <= now()) {
      throw new Error("The standing authority is paused, revoked, expired or unavailable.");
    }
  }

  function assertAssessed(config: BoundScope, grant: FactoryStandingGrant, job: FactoryStandingJob, local?: FactoryVerifiedEvidence) {
    active(config, grant);
    if (local && local.base !== config.target) throw new Error("The verified target branch is outside the standing scope.");
    if (job.grantId !== grant.id || (local && evidenceId(local) !== job.evidenceId)) {
      throw new Error("The grant, independent review, scaling or approval evidence changed.");
    }
    if (!job.assessmentJson) throw new Error("A model request was reserved without a complete receipt. Use manual review.");
    const receipt = assessmentReceipt.parse(JSON.parse(job.assessmentJson));
    if (receipt.wireAuthority !== 1) throw new Error("The assessment predates wire model verification. Use manual review.");
    if (receipt.inputDigest !== job.inputDigest || receipt.provider !== config.assessment.provider || receipt.model !== config.assessment.model) {
      throw new Error("The model receipt does not bind this input and policy.");
    }
    if (!receipt.passed) throw new Error(receipt.reason);
  }

  async function configuration(request: Extract<z.infer<typeof command>, { scope: Scope }>) {
    const local = owner();
    const project = local && await registeredFactoryProject(request.scope.projectKey);
    if (!local || !project || !sameFactoryOwner(owner(), local)) {
      return needsYou("Register the project on its active local owner.");
    }
    const config: BoundScope = { ...request.scope, owner: local };
    const { projectKey, expiresAt, jobCap } = config;
    const target = await readFactoryIntegrationTarget(project, `refs/remotes/origin/${config.target}`, `github.com/${config.repository}`);
    if (target?.branch !== config.target) return needsYou("The origin ref does not identify the selected target branch.");
    if (!sameFactoryOwner(owner(), local)) return needsYou("The active Factory owner changed.");
    const existing = store.grant(projectKey);
    if (existing) {
      return { status: existing.state, grantId: existing.id, expiresAt: existing.expiresAt, used: store.used(existing.id),
        jobCap: existing.jobCap, reason: "This project already has a nonrenewing pilot grant." };
    }
    if (expiresAt <= now() || expiresAt > now() + DAY) return needsYou("Select an expiry within the next 24 hours.");
    const id = digest(config);
    if (request.action === "arm" && request.confirm !== id) return needsYou("Preview and confirm the exact scope and owner before arming.");
    if (!await verifyFactoryGithubStandingScope(options.github, config, target.oid)) {
      return needsYou("GitHub did not confirm the first-party repository, target tip, write permission and protected queue.");
    }
    if (!sameFactoryOwner(owner(), local) || expiresAt <= now()) return needsYou("The Factory owner or grant expiry changed during preflight.");
    if (request.action === "preview") return {
      status: "preview", confirm: id, scope: config,
      reason: "One model assessment and at most one publication and protected queue admission per charged job.",
      implications: [
        "The selected model provider receives the before and after text of the approved documents and revision evidence.",
        "The approved PR is attached to its implementation thread for existing owner polling.",
        "Opening a ready PR can start workflows. GitHub checks branch names at creation, so head or base can move between preflight and creation.",
        "GitHub can start separate merge-group workflows after admission. GitHub protections govern landing.",
      ],
      acceptance: { impact: "limited", regressionRisk: "low", coverage: 2.5, confidence: 0.8 },
    };
    return store.arm({ id, projectKey, expiresAt, jobCap, state: "active", scopeJson: JSON.stringify(config) })
      ? { status: "armed", grantId: id, reason: "Standing effects are available only within this scope and budget." }
      : needsYou("The project already has a pilot grant.");
  }

  async function advance(input: Candidate, shadow: boolean) {
    const grant = store.grant(input.projectKey);
    if (!grant) return shadow
      ? { status: "shadow", decision: "needs_you", reason: "The project has no armed standing authority." }
      : needsYou("The project has no armed standing authority.");
    const config = JSON.parse(grant.scopeJson) as BoundScope;
    active(config, grant);
    if (input.repository !== config.repository || input.baseRef !== `refs/remotes/origin/${config.target}`) {
      return needsYou("Repository or origin target is outside the standing scope.");
    }
    const approval = admission.readByApprovalId(input.approvalId);
    const item = approval?.workItem;
    if (!item || item.provider !== "github" || item.repositoryId !== config.repositoryId) {
      return needsYou("Standing authority requires a current first-party GitHub work item from this repository.");
    }
    const creation = config.effects.publication === "open_or_reuse"
      ? { title: "Update project documentation", draft: false } : undefined;
    const fields = { ...input, workItem: item, notReadyLabel: config.notReadyLabel, policy, creation };
    const selection = normalizeFactoryPublication({ ...fields, action: "prepare" });
    const approved = evidence.resolveApproval(selection);
    let job = store.job(input.approvalId);
    if (job && !shadow) assertAssessed(config, grant, job);
    if (job?.grantId === grant.id && job.headOid === input.headOid && job.prKey && !shadow) {
      const saved = publications.read(job.approvalId);
      const recorded = saved?.planId === job.planId ? readFactoryPublicationPlan(saved).selection : undefined;
      if (!recorded || recorded.branch !== input.branch || recorded.base !== config.target || recorded.baseOid !== input.baseOid) {
        return needsYou("The saved publication or target revision changed.");
      }
      await evidence.assertTarget(selection, config.target);
      if (job.attachmentConfirmed || job.wakeUsed) return jobDecision(job);
    }
    if (!job && store.used(grant.id) >= config.jobCap) return needsYou("The nonrenewing job budget is spent.");
    const local = await evidence.verify(selection);
    if (local.status !== "current") return needsYou(local.reason);
    if (local.base !== config.target) return needsYou("The resolved target branch is outside the standing scope.");
    if (local.reviewMergeBaseOid !== input.baseOid) return needsYou("The review does not cover the exact target base.");
    if (local.scaling.content.version !== 2) return needsYou("Legacy scaling evidence requires manual review.");
    const change = await readFactoryStandingDocuments(local.worktree, input.headOid, input.baseOid, config.paths);
    if (!change) return needsYou("Owner Git did not verify a small modification of only the approved text documents.");
    const repository = factoryGithubRepository(input.repository);
    const checkQueuePolicy = await options.prepareQueuePolicy(approved.target.threadId, repository);
    checkQueuePolicy();

    const standing = {
      repositoryId: config.repositoryId, target: config.target, allowOpen: config.effects.publication === "open_or_reuse",
      assertPolicy: (labels: string[], url?: string) => {
        checkQueuePolicy();
        assertFactoryProjectAllowsQueue(input.projectKey, approved.target.threadId, { repository: selection.repository, base: local.base }, labels, url);
      },
      assertAuthority: (plan: FactoryPublicationPlan, verified: FactoryVerifiedEvidence) => {
        if (!job || job.planId !== digest(plan)) throw new Error("Publication changed after the model assessment.");
        assertAssessed(config, grant, job, verified);
      },
    };
    const existing = publications.read(input.approvalId);
    const finishPublication = async (claimed: FactoryStandingJob, result: Awaited<ReturnType<Options["publication"]>>) => {
      const pr = result.status === "published" ? result.pullRequest : undefined;
      return trackPublished(claimed, approved.target.threadId, {
        prepareDispatch: () => local.assertTargetCurrent(),
        assertCurrent: () => {
          local.assertCurrent();
          assertAssessed(config, grant, claimed, local);
          standing.assertPolicy(pr?.standingLabels ?? [], pr?.url);
        },
      }, result);
    };
    if (existing && existing.planId !== job?.planId) return needsYou("This item already has a manual publication plan.");
    if (existing && job && !shadow) {
      assertAssessed(config, grant, job, local);
      return finishPublication(job, await options.publication({ action: "reconcile", approvalId: input.approvalId }, standing));
    }

    const prepared = await options.publication({ action: "prepare", ...fields }, standing);
    if (prepared.status !== "prepared" || !prepared.planId) {
      return needsYou(("reason" in prepared && prepared.reason) || "Publication requires operator review.");
    }
    if (prepared.mode === "manual_open") return needsYou("This scope can only reuse an existing PR. Open the reviewed branch through the manual publication flow.");
    const revision = { headSha: input.headOid, baseSha: input.baseOid };
    const packet = {
      candidate: { issue: factoryWorkItemKey(item), repository: input.repository, branch: input.branch }, ...revision,
      outcome: "A small first-party Markdown-only improvement. Route sensitive operational, UX, security, payment, migration, or irreversible changes to a human.",
      change,
      evidence: [
        { kind: "review", ...revision, reference: local.reviewId, observation: "The owner verified a clear completed independent managed review of these exact commits." },
        { kind: "scaling", ...revision, reference: local.scalingReceiptId,
          observation: "The owner verified current operator-attested work counters, passing bounds and no unresolved counterexamples." },
      ],
    };
    const observedEvidenceId = evidenceId(local);
    const inputDigest = digest([grant.id, prepared.planId, observedEvidenceId, config.assessment, packet]);
    if (shadow) {
      return { status: "shadow", decision: "assessment_required", inputDigest,
        reason: "The owner, revision, documentation, forge and evidence gates passed. An armed advance may obtain a model decision." };
    }
    if (job && (job.planId !== prepared.planId || job.inputDigest !== inputDigest)) {
      return needsYou("This job was charged for different evidence or a different publication plan.");
    }
    if (!job) {
      const checkCreatePolicy = prepared.mode === "open_pr"
        ? await options.prepareCreatePolicy(approved.target.threadId, repository, true) : undefined;
      let reserved = false;
      const { planId } = prepared;
      let raw: unknown;
      try {
        raw = await options.assess(approved.target.threadId, {
          provider: config.assessment.provider, model: config.assessment.model,
          prepareDispatch: async () => {
            await local.assertTargetCurrent();
            return () => {
              checkCreatePolicy?.();
              standing.assertPolicy(prepared.pullRequest?.standingLabels ?? [], prepared.pullRequest?.url);
              if (reserved || !store.reserve(grant, { approvalId: input.approvalId, planId, evidenceId: observedEvidenceId,
                inputDigest, headOid: input.headOid }, now, local.assertCurrent)) {
                active(config, grant);
                throw new Error("The job is already reserved or the standing budget changed.");
              }
              reserved = true;
            };
          },
        }, packet);
      } catch (error) {
        if (!reserved) return needsYou(error instanceof Error ? error.message : "The owner could not verify model dispatch.");
      }
      if (!reserved) return needsYou("The owner did not admit this model request.");
      const assessed = evaluateFactoryStandingAssessment(raw, config.assessment);
      store.assess(input.approvalId, inputDigest, JSON.stringify({ ...config.assessment, ...assessed, inputDigest, wireAuthority: 1 }));
      job = store.job(input.approvalId);
    }
    if (!job) return needsYou("The assessment receipt is unavailable.");
    assertAssessed(config, grant, job, local);
    return finishPublication(job, await options.publication({ action: "arm", ...fields, confirm: prepared.planId }, standing));
  }

  async function trackPublished(job: FactoryStandingJob, threadId: string, fence: TrackingFence,
    result: Awaited<ReturnType<Options["publication"]>>) {
    if (result.status !== "published" || !result.pullRequest || result.planId !== job.planId) {
      return needsYou("reason" in result ? result.reason : "The approved publication is not visible.");
    }
    const saved = publications.read(job.approvalId);
    if (saved?.planId !== job.planId || saved.prNumber !== result.pullRequest.number) return needsYou("The publication identity changed.");
    const { selection: { repository } } = readFactoryPublicationPlan(saved);
    const [org, repo] = repository.split("/");
    const prKey = buildPullRequestStatusKey({ provider: "github.com", org: org!, repo: repo!, number: saved.prNumber });
    await fence.prepareDispatch();
    if (!store.track(job, prKey, fence.assertCurrent) && store.job(job.approvalId)?.prKey !== prKey) {
      return needsYou("Another job owns this PR's event delivery.");
    }
    // If the process stopped after the overlay write, use the existing durable
    // attachment as evidence and avoid replaying its side effects.
    const [attachments] = getDesktopOverlayStore().readNavigationPullRequests([{ backend: "codex", threadId }]);
    const alreadyAttached = attachments?.some((pr) => pr.explicitlyAttached && buildPullRequestStatusKey(pr) === prKey);
    if (!alreadyAttached && !await options.track(threadId, result.pullRequest.url, fence).catch(() => false)) {
      return needsYou("The PR was published. Owner polling could not attach it. Advance the exact candidate again.");
    }
    if (!store.confirmAttachment(job, prKey) && !store.job(job.approvalId)?.attachmentConfirmed) {
      return needsYou("The PR attachment could not be confirmed.");
    }
    return { status: "waiting_for_integration", reason: "The verified PR is published. A fresh exact integration success may admit it to the protected queue.",
      pullRequest: result.pullRequest, inputDigest: job.inputDigest };
  }

  function jobDecision(job: FactoryStandingJob) {
    if (job.wakeResult) return JSON.parse(job.wakeResult) as Decision;
    if (job.wakeUsed) return needsYou("A wake was claimed. Inspect the existing landing receipt before manual action.");
    if (job.prKey) return job.attachmentConfirmed
      ? { status: "waiting_for_integration", reason: "Waiting for an exact integration success wake.", prKey: job.prKey }
      : needsYou("Advance the exact candidate again to confirm the PR attachment.");
    const assessment = job.assessmentJson ? assessmentReceipt.parse(JSON.parse(job.assessmentJson)) : undefined;
    if (!assessment?.passed) return needsYou(assessment?.reason ?? "The model request has no complete receipt. Use manual review.");
    return needsYou("There is no tracked publication. Advance the exact candidate or inspect its publication receipt.");
  }

  async function resume(job: FactoryStandingJob) {
    if (waking.has(job.approvalId)) return jobDecision(store.job(job.approvalId) ?? job);
    waking.add(job.approvalId);
    try { return await resumeOnce(job); }
    finally { waking.delete(job.approvalId); }
  }

  async function resumeOnce(job: FactoryStandingJob) {
    const afterPending = job.wakeUsed === 1 && jobDecision(job).status === "waiting_for_integration";
    if (!job.prKey || (!job.attachmentConfirmed && !job.wakeUsed) || (job.wakeUsed && !afterPending)) return jobDecision(job);
    const attempt = afterPending ? 2 : 1;
    const saved = publications.read(job.approvalId);
    if (saved?.planId !== job.planId) return needsYou("The recorded publication changed.");
    const { selection } = readFactoryPublicationPlan(saved);
    const grant = store.grant(selection.projectKey);
    if (!grant || grant.id !== job.grantId) return needsYou("The publication no longer has standing authority.");
    const config = JSON.parse(grant.scopeJson) as BoundScope;
    assertAssessed(config, grant, job);
    if (selection.repository !== config.repository || selection.base !== config.target
      || selection.baseRef !== `refs/remotes/origin/${config.target}`) {
      return needsYou("The recorded publication target is outside the standing scope.");
    }
    await evidence.assertTarget(selection, config.target);
    if (!store.claimWake(job, attempt, () => active(config, grant))) return jobDecision(store.job(job.approvalId) ?? job);
    const assertAuthority = (local: FactoryVerifiedEvidence) => assertAssessed(config, grant, job, local);
    let decision: Decision;
    try {
      const row = evidence.resolveApproval(selection);
      const checkForgePolicy = await options.prepareQueuePolicy(row.target.threadId, factoryGithubRepository(selection.repository));
      checkForgePolicy();
      const result = await options.landing({ action: "prepare", approvalId: job.approvalId, requiredChecks: config.requiredChecks },
        { planId: job.planId, checkForgePolicy, assertAuthority });
      decision = result.status === "queued"
        ? { status: "queued", reason: "GitHub reports admission to the protected queue. Merge-group checks still govern landing." }
        : result.status === "waiting_for_integration" && attempt === 1
          ? { status: result.status, reason: "Exact integration has not succeeded yet. Resume once more after CI completes." }
          : needsYou("reason" in result && result.reason ? result.reason : `Protected queue action requires review (${result.status}).`);
    } catch (error) {
      decision = needsYou(error instanceof Error ? error.message : "Protected queue action could not be verified.");
    }
    store.finishWake(job.approvalId, attempt, JSON.stringify(decision));
    return decision;
  }

  async function safely<T>(run: () => Promise<T>) {
    try { return await run(); }
    catch (error) { return needsYou(error instanceof Error ? error.message : "The owner could not verify this action."); }
  }

  return {
    async command(params: unknown) {
      const request = command.parse(params);
      switch (request.action) {
        case "preview":
        case "arm": return safely(() => configuration(request));
        case "pause":
        case "revoke":
        case "status": {
          const grant = store.grant(request.projectKey);
          if (!grant) return { status: "shadow", reason: "No standing authority is armed." };
          if (request.action !== "status") store.stop(grant.id, request.action === "pause" ? "paused" : "revoked");
          const current = store.grant(request.projectKey)!;
          return { status: current.state === "active" && current.expiresAt <= now() ? "expired" : current.state,
            grantId: current.id, used: store.used(current.id), jobCap: current.jobCap, expiresAt: current.expiresAt,
            scope: JSON.parse(current.scopeJson) as BoundScope };
        }
        case "shadow": {
          const decision = await safely(() => advance(request.candidate, true));
          return decision.status === "shadow" ? decision : { ...decision, status: "shadow", decision: decision.status };
        }
        case "advance": {
          const { approvalId } = request.candidate;
          if (running.has(approvalId)) return needsYou("An advance for this approval is in progress.");
          running.add(approvalId);
          try { return await safely(() => advance(request.candidate, false)); }
          finally { running.delete(approvalId); }
        }
        case "resume":
        case "job": {
          const job = store.job(request.approvalId);
          if (!job) return needsYou("There is no standing decision for this approval.");
          if (request.action === "resume") return safely(() => resume(job));
          const saved = publications.read(job.approvalId);
          const recorded = jobDecision(job);
          const decision = await safely(async () => {
            if (recorded.status === "waiting_for_integration") {
              if (!saved || saved.planId !== job.planId) return needsYou("The recorded publication changed.");
              const { selection } = readFactoryPublicationPlan(saved);
              const grant = store.grant(selection.projectKey);
              if (!grant || grant.id !== job.grantId) return needsYou("The standing authority is unavailable.");
              assertAssessed(JSON.parse(grant.scopeJson) as BoundScope, grant, job);
              evidence.resolveApproval(selection);
            }
            return recorded;
          });
          const headPassing = decision.status === "waiting_for_integration" && await options.headPassing(job);
          return { ...decision, job, ...(headPassing ? { wake: "head_passing" } : {}) };
        }
      }
    },
  };
}
