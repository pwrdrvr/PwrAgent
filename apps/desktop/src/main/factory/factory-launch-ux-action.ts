import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  FACTORY_UX_TITLE,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLaunchUxActionResultPayload,
  type FactoryLaunchUxActionState,
  type FactoryLaunchUxEvidence,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { equivalentLaunchChange, launchDelta, uxPath } from "./factory-launch-change";
import { localDeliveryGit } from "./factory-local-delivery";

export type UxChild = {
  threadId: string;
  turnId: string;
  origin: ThreadHandoffOrigin;
  model?: string;
  reasoningEffort?: string;
};

export type UxWorkspace = Pick<FactoryLocalItem, "backend" | "threadId" | "branch" | "worktreePath">;
export type UxDesign = Pick<FactoryLaunchUxEvidence, "childThreadId" | "designTurnId" | "designHeadOid">;
export type UxPreserved = {
  ref: string;
  headOid: string;
  baselineOid: string;
  at: number;
};

export type UxRecord = {
  design?: UxDesign;
  priorTips?: string[];
  preservedTips?: string[];
  preserved?: UxPreserved;
  review?: FactoryLaunchUxEvidence;
  pending?: UxChild;
  completed?: { head: string; clean: boolean; tips: string };
  refusal?: string;
};

export interface FactoryLaunchUxHandoffPorts {
  confirmParent(parent: {
    backend: AppServerBackendKind;
    threadId: string;
    worktreePath: string;
    branch: string;
  }): Promise<void>;
  isChildTurnActive?(threadId: string): boolean;
  confirmChild(params: {
    parentBackend: AppServerBackendKind;
    parentThreadId: string;
    childThreadId: string;
    worktreePath: string;
    branch: string;
  }): Promise<ThreadHandoffOrigin>;
  startDesignChild(params: {
    parentBackend: AppServerBackendKind;
    parentThreadId: string;
    parentTitle: string;
    worktreePath: string;
    branch: string;
    headOid: string;
    baseBranch: string;
    baseOid: string;
    title: typeof FACTORY_UX_TITLE;
    model: typeof FACTORY_UX_MODEL;
    reasoningEffort: typeof FACTORY_UX_REASONING_EFFORT;
    prompt: string;
    origin: ThreadHandoffOrigin;
  }): Promise<{ threadId: string; turnId: string; model?: string; reasoningEffort?: string }>;
  startReviewTurn(params: {
    childThreadId: string;
    worktreePath: string;
    branch: string;
    headOid: string;
    designHeadOid: string;
    baseBranch: string;
    baseOid: string;
    model: typeof FACTORY_UX_MODEL;
    reasoningEffort: typeof FACTORY_UX_REASONING_EFFORT;
    prompt: string;
  }): Promise<{ turnId: string; model?: string; reasoningEffort?: string }>;
  clearUxHoldOnRestart?(params: {
    backend: AppServerBackendKind;
    threadId: string;
    oldHeadOid: string;
    baselineOid: string;
    preservedRef: string;
  }): void;
  onUxUpdated?(): void;
}

export type UxBaselineEvaluation =
  | { status: "not_needed"; fork: string }
  | { status: "pending"; fork: string; pending: UxChild }
  | { status: "clear"; fork: string; review: FactoryLaunchUxEvidence }
  | { status: "design_ready"; fork: string; design: UxDesign }
  | { status: "start_design"; fork: string; hasUxChanges: boolean; ahead: boolean }
  | {
    status: "restart_design";
    fork: string;
    preservedCommitCount: number;
    lateDesign: boolean;
    lateByRollback: boolean;
  }
  | { status: "review_implementation"; fork: string; design: UxDesign };

export function resolveUxPolicy(item: Pick<FactoryLocalItem, "plan">): "auto" | "required" | "off" {
  return item.plan.find((row) => row.step.id === "investigate")?.step.uxReview ?? "auto";
}

async function safeMergeBase(cwd: string, left: string, right: string, git: ThreadGitRunner): Promise<string> {
  if (!isGitObjectId(left) || !isGitObjectId(right)) return "";
  try {
    return (await git(cwd, ["merge-base", left, right])).trim();
  } catch {
    return "";
  }
}

export async function evaluateUxBaseline(params: {
  cwd: string;
  policy: "auto" | "required";
  headOid: string;
  baseOid: string;
  record: UxRecord | undefined;
  git?: ThreadGitRunner;
}): Promise<UxBaselineEvaluation> {
  const { cwd, policy, headOid, baseOid, record, git = localDeliveryGit } = params;
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid)) {
    throw new Error("Invalid Factory commit range.");
  }
  const fork = (await git(cwd, ["merge-base", "--all", baseOid, headOid])).trim();
  if (!isGitObjectId(fork)) {
    throw new Error("Confirm a unique merge base with work ahead.");
  }
  if (record?.pending) {
    return { status: "pending", fork, pending: record.pending };
  }
  const ahead = fork !== headOid;
  const changes = ahead ? await launchDelta(cwd, fork, headOid, git) : new Map<string, string>();
  const hasUxChanges = Array.from(changes.keys()).some(uxPath);

  if (!ahead) {
    if (record?.design && record.priorTips) {
      const designFork = await safeMergeBase(cwd, record.design.designHeadOid, fork, git);
      const before = isGitObjectId(designFork)
        ? await launchDelta(cwd, designFork, record.design.designHeadOid, git)
        : undefined;
      const lateByBefore = !before
        || Array.from(before.keys()).some(uxPath)
        || (policy === "required" && before.size > 0);
      // A later turn in the child can be refused. It does not undo the recorded design or justify a second paid one.
      if (!lateByBefore) {
        return { status: "design_ready", fork, design: record.design };
      }
      return { status: "start_design", fork, hasUxChanges: false, ahead: false };
    }
    if (record?.preserved || record?.refusal || policy === "required") {
      return { status: "start_design", fork, hasUxChanges: false, ahead: false };
    }
    return { status: "not_needed", fork };
  }

  if (policy === "auto" && !record?.design && !hasUxChanges) {
    return { status: "not_needed", fork };
  }

  const countAhead = async () => {
    const raw = (await git(cwd, ["rev-list", "--count", `${fork}..${headOid}`])).trim();
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
  };

  if (!record?.design || !record.priorTips) {
    const violatesUpfront = hasUxChanges || (policy === "required" && changes.size > 0);
    if (violatesUpfront) {
      return {
        status: "restart_design",
        fork,
        preservedCommitCount: await countAhead(),
        lateDesign: false,
        lateByRollback: false,
      };
    }
    return { status: "start_design", fork, hasUxChanges, ahead: true };
  }

  const { design, review, refusal } = record;
  const designFork = await safeMergeBase(cwd, design.designHeadOid, fork, git);
  const before = isGitObjectId(designFork)
    ? await launchDelta(cwd, designFork, design.designHeadOid, git)
    : undefined;
  const lateByBefore = !before
    || Array.from(before.keys()).some(uxPath)
    || (policy === "required" && before.size > 0);
  if (lateByBefore) {
    return {
      status: "restart_design",
      fork,
      preservedCommitCount: await countAhead(),
      lateDesign: true,
      lateByRollback: false,
    };
  }

  const priorTips = [...new Set([...(record.priorTips ?? []), ...(record.preservedTips ?? [])])];
  if (priorTips.length > 0) {
    const work = (await git(cwd, ["rev-list", `${fork}..${headOid}`, `^${design.designHeadOid}`]))
      .split("\n")
      .filter(Boolean);
    const workSet = new Set(work);
    let lateByRollback = priorTips.some((tip) => workSet.has(tip));
    if (!lateByRollback && review) {
      const reviewedFork = await safeMergeBase(cwd, review.reviewHeadOid, baseOid, git);
      if (isGitObjectId(reviewedFork)) {
        const reviewedWork = (
          await git(cwd, ["rev-list", `${reviewedFork}..${review.reviewHeadOid}`, `^${design.designHeadOid}`])
        )
          .split("\n")
          .filter(Boolean);
        const reviewedSet = new Set(reviewedWork);
        lateByRollback = priorTips.some((tip) => reviewedSet.has(tip));
      }
    }
    if (lateByRollback) {
      return {
        status: "restart_design",
        fork,
        preservedCommitCount: await countAhead(),
        lateDesign: true,
        lateByRollback: true,
      };
    }
  }

  if (review && !refusal) {
    if (review.reviewHeadOid === headOid) {
      return { status: "clear", fork, review };
    }
    const reviewedFork = await safeMergeBase(cwd, review.reviewHeadOid, baseOid, git);
    if (isGitObjectId(reviewedFork) && reviewedFork !== review.reviewHeadOid) {
      const reviewed = await launchDelta(cwd, reviewedFork, review.reviewHeadOid, git);
      let requiresNewReview = false;
      for (const filePath of new Set([...changes.keys(), ...reviewed.keys()])) {
        if ((policy === "required" || uxPath(filePath)) && changes.get(filePath) !== reviewed.get(filePath)) {
          requiresNewReview = true;
          break;
        }
      }
      if (
        !requiresNewReview
        || (git === localDeliveryGit
          && await equivalentLaunchChange(
            { worktreePath: cwd, headOid, baseOid },
            { headOid: review.reviewHeadOid, baseOid },
          ).catch(() => false))
      ) {
        return { status: "clear", fork, review };
      }
    }
  }

  if (headOid === design.designHeadOid) {
    return { status: "design_ready", fork, design };
  }
  return { status: "review_implementation", fork, design };
}

function shortOid(oid: string): string {
  return oid.slice(0, 10);
}

/** Recorded when a UX turn ends without a marker that matches the clean branch. The stage gate also reports it. */
export const UX_UNCONFIRMED_REFUSAL = "Confirm the clean planning branch, full HEAD, same child and final FACTORY_UX_DESIGN or FACTORY_UX_CLEAR line.";

function operatorRefusal(refusal: string, reviewing: boolean): string {
  if (refusal !== UX_UNCONFIRMED_REFUSAL) return refusal;
  return reviewing
    ? "The last UX turn did not clear this branch. Read its findings in the UX thread and commit any fixes before you approve another review."
    : "The last UX turn did not record a design for this commit.";
}

export function projectUxActionState(params: {
  policy: "auto" | "required";
  headOid: string;
  baseOid: string;
  policyKey: string;
  record: UxRecord | undefined;
  evaluation: UxBaselineEvaluation;
  /** False when the recorded UX turn is no longer running, for example after the app quit. */
  childTurnActive?: boolean;
}): FactoryLaunchUxActionState | undefined {
  const { policy, headOid, baseOid, policyKey, record, evaluation, childTurnActive } = params;
  const binding = { policy, headOid, baseOid, policyKey };
  const preserved = record?.preserved
    ? { preservedRef: record.preserved.ref, preservedHeadOid: record.preserved.headOid }
    : {};
  const refusal = record?.refusal
    ? { refusal: operatorRefusal(record.refusal, evaluation.status === "review_implementation") }
    : {};
  const child = (threadId: string) => ({
    childThreadId: threadId,
    childThreadRef: buildThreadUrl({ backend: "claude", threadId }),
  });

  // The queue row shows the first sentence of each explanation, so it names the situation.
  switch (evaluation.status) {
    case "not_needed":
    case "clear":
    case "design_ready":
      return undefined;
    case "pending": {
      const { pending } = evaluation;
      const design = record?.design;
      const reviewing = Boolean(design && design.childThreadId === pending.threadId && design.designHeadOid !== headOid);
      const stalled = childTurnActive === false;
      return {
        kind: "pending",
        ...binding,
        ...child(pending.threadId),
        ...(design && reviewing ? { designHeadOid: design.designHeadOid, designTurnId: design.designTurnId } : {}),
        ...(stalled ? { stalled } : {}),
        ...preserved,
        explanation: stalled
          ? `The UX ${reviewing ? "review" : "design"} turn stopped without a result. Open the UX thread and send a message to finish it.`
          : reviewing
            ? `Claude is reviewing ${shortOid(headOid)} against the UX design.`
            : `Claude is working on the UX design at ${shortOid(headOid)}.`,
      };
    }
    case "start_design":
      return {
        kind: "start_design",
        ...binding,
        ...preserved,
        ...refusal,
        explanation: record?.preserved
          ? "This branch is back at its clean baseline. Approve a UX design before implementation starts again."
          : "This branch needs a UX design before UI or workflow work starts.",
      };
    case "restart_design": {
      const count = evaluation.preservedCommitCount;
      const commits = count === 1 ? "1 commit" : `${count} commits`;
      const cause = evaluation.lateByRollback
        ? "Commits from before the UX design are back on this branch."
        : evaluation.lateDesign
          ? "The UX design was written after implementation had started."
          : policy === "required"
            ? `This project requires a UX design first, and this branch already has ${commits}.`
            : `This branch changed UI or workflow files before it had a UX design (${commits}).`;
      return {
        kind: "restart_design",
        ...binding,
        restartBaselineOid: evaluation.fork,
        preservedCommitCount: count,
        lateDesign: evaluation.lateDesign,
        ...(record?.design
          ? {
              ...child(record.design.childThreadId),
              designHeadOid: record.design.designHeadOid,
              designTurnId: record.design.designTurnId,
            }
          : {}),
        ...preserved,
        ...refusal,
        explanation: `${cause} A clean restart is necessary because the design must come first, and Factory never backdates one.`,
      };
    }
    case "review_implementation": {
      const { design } = evaluation;
      return {
        kind: "review_implementation",
        ...binding,
        ...child(design.childThreadId),
        designHeadOid: design.designHeadOid,
        designTurnId: design.designTurnId,
        ...preserved,
        ...refusal,
        explanation: `${shortOid(headOid)} needs a UX review. The Claude thread that wrote the design checks the implementation against it.`,
      };
    }
  }
}

export function buildFactoryUxDesignPrompt(params: {
  title: string;
  branch: string;
  headOid: string;
  baseBranch: string;
  baseOid: string;
  preserved?: UxPreserved;
}): string {
  const preservedNote = params.preserved
    ? `\nNote: Earlier pre-design commits were preserved for reference at ${params.preserved.ref} (${params.preserved.headOid}). Do not restore or cherry-pick those commits; design cleanly from ${params.headOid}.`
    : "";
  return [
    `Produce the upfront Factory UX design for "${params.title}" on branch ${params.branch} at clean planning baseline ${params.headOid} (base ${params.baseBranch} at ${params.baseOid}).`,
    "Do not edit files or create commits during this upfront design turn; leave the worktree clean.",
    "Cover the workflow, layout, states, edge cases, copy/tokens, and accessibility details needed before implementation.",
    preservedNote.trim(),
    `End your final reply with the exact last line:\nFACTORY_UX_DESIGN ${params.headOid}`,
  ].filter(Boolean).join("\n\n");
}

export function buildFactoryUxReviewPrompt(params: {
  title: string;
  branch: string;
  headOid: string;
  designHeadOid: string;
  baseBranch: string;
  baseOid: string;
}): string {
  return [
    `Review the implementation for "${params.title}" on branch ${params.branch} at commit ${params.headOid} against your upfront Factory UX design from ${params.designHeadOid} (base ${params.baseBranch} at ${params.baseOid}).`,
    `Inspect the committed diff (${params.designHeadOid}..${params.headOid} and ${params.baseOid}..${params.headOid}) in this worktree without leaving uncommitted edits.`,
    "If any UX, workflow, layout, copy, or accessibility issues remain, report concrete findings and do not emit FACTORY_UX_CLEAR.",
    `Only when the implementation and fixes at ${params.headOid} are clear, end your final reply with the exact last line:\nFACTORY_UX_CLEAR ${params.headOid}`,
  ].join("\n\n");
}

async function assertCleanWorktree(cwd: string, branch: string, expectedHeadOid: string, git: ThreadGitRunner) {
  const [symref, head, status, rebasePaths] = await Promise.all([
    git(cwd, ["symbolic-ref", "--quiet", "HEAD"]),
    git(cwd, ["rev-parse", "--verify", "HEAD"]),
    git(cwd, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge", "--git-path", "rebase-apply"]).catch(() => ""),
  ]);
  if (symref !== "refs/heads/" + branch) {
    throw new Error("The worktree branch changed since this approval was prepared. Refresh Factory.");
  }
  if (head !== expectedHeadOid) {
    throw new Error("The branch HEAD changed since this approval was prepared. Refresh Factory and review the latest commit.");
  }
  if (status) {
    throw new Error("The worktree has uncommitted or untracked files. Commit or clean them before running a Factory UX action.");
  }
  const rebaseInProgress = (
    await Promise.all(
      rebasePaths
        .split(/\r?\n/)
        .filter(Boolean)
        .map((entry) => stat(entry).then((info) => info.isDirectory(), () => false)),
    )
  ).some(Boolean);
  if (rebaseInProgress) {
    throw new Error("Finish or abort the active rebase before running a Factory UX action.");
  }
}

export async function preserveCommitsAndResetBaseline(params: {
  cwd: string;
  branch: string;
  headOid: string;
  baseOid: string;
  baselineOid: string;
  git?: ThreadGitRunner;
}): Promise<{ preservedRef: string; preservedTips: string[] }> {
  const { cwd, branch, headOid, baseOid, baselineOid, git = localDeliveryGit } = params;
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid) || !isGitObjectId(baselineOid) || headOid === baselineOid) {
    throw new Error("Invalid clean restart commit range.");
  }
  await assertCleanWorktree(cwd, branch, headOid, git);
  const liveFork = (await git(cwd, ["merge-base", "--all", baseOid, headOid])).trim();
  if (liveFork !== baselineOid) {
    throw new Error("The branch baseline changed since restart consent was prepared. Refresh Factory.");
  }
  const commitsRaw = await git(cwd, ["rev-list", "--max-count=512", `${baselineOid}..${headOid}`]);
  const commits = commitsRaw.split("\n").filter(isGitObjectId);
  if (commits.length === 0) {
    throw new Error("No commits exist ahead of the planning baseline to preserve.");
  }
  const safeBranch = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "branch";
  const preservedRef = `refs/pwragent/ux-preserved/${safeBranch}-${headOid.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
  const zeroOid = "0".repeat(headOid.length);
  await git(cwd, [
    "update-ref",
    "--create-reflog",
    "-m",
    `PwrAgent Factory UX clean restart: preserve ${branch} at ${headOid}`,
    preservedRef,
    headOid,
    zeroOid,
  ]);
  const verifiedPreserved = (await git(cwd, ["rev-parse", "--verify", preservedRef])).trim();
  if (verifiedPreserved !== headOid) {
    throw new Error("Could not verify preserved commits ref before clean restart.");
  }
  await assertCleanWorktree(cwd, branch, headOid, git);
  // Unlike --hard, --keep refuses if a file changed after the clean check.
  await git(cwd, ["reset", "--keep", baselineOid]);
  const afterHead = (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
  const afterPreserved = (await git(cwd, ["rev-parse", "--verify", preservedRef])).trim();
  if (afterHead !== baselineOid || afterPreserved !== headOid) {
    throw new Error("Clean restart did not reach the expected planning baseline with preserved commits intact.");
  }
  return {
    preservedRef,
    preservedTips: [...new Set([headOid, ...commits])],
  };
}

export async function executeFactoryLaunchUxAction(params: {
  item: FactoryLocalItem;
  request: FactoryLaunchUxActionRequestPayload;
  readRecord: () => UxRecord | undefined;
  writeRecord: (record: UxRecord) => void;
  recordAccepted: (child: UxChild) => Promise<void> | void;
  ports: FactoryLaunchUxHandoffPorts;
  git?: ThreadGitRunner;
}): Promise<FactoryLaunchUxActionResultPayload> {
  const { item, request, readRecord, writeRecord, recordAccepted, ports, git = localDeliveryGit } = params;
  if (request.instanceId || item.peer || (item.ownerProjectKey && item.ownerProjectKey !== item.projectKey)) {
    throw new Error("Approve Factory UX actions on the owning machine.");
  }
  if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.prMode !== "late") {
    throw new Error("Factory UX actions apply only to local PR Late workflows.");
  }
  if (item.projectKey !== request.projectKey || item.backend !== request.backend || item.threadId !== request.threadId) {
    throw new Error("Factory UX action target does not match the selected local thread.");
  }
  if (item.detached || !item.branch || item.branch === item.baseBranch || !item.worktreePath || !item.headOid
    || !item.git.baseTipCommit || !item.policyKey || item.continuation) {
    throw new Error("Factory UX actions require an active local work branch with a known base and policy.");
  }
  if (item.agentRunning) {
    throw new Error("Wait for the implementing thread to finish before running a Factory UX action.");
  }
  if (item.review.status === "running") {
    throw new Error("Wait for the current review to finish before running a Factory UX action.");
  }
  if (item.run?.running && !item.run.running.uxHold) {
    throw new Error("Wait for the active Factory step to finish before running a Factory UX action.");
  }
  const policy = resolveUxPolicy(item);
  if (policy === "off") {
    throw new Error("UX review is set to off on the project Investigate step. Factory will not change project policy.");
  }
  if (policy === "auto" && item.backend === "claude") {
    throw new Error("Claude threads design their own UI work under uxReview: auto. Only uxReview: required asks for a separate Factory UX child.");
  }

  const cwd = item.worktreePath;
  const branch = item.branch;
  const currentHeadOid = item.headOid;
  const currentBaseOid = item.git.baseTipCommit;
  const currentPolicyKey = item.policyKey;

  await ports.confirmParent({
    backend: item.backend,
    threadId: item.threadId,
    worktreePath: cwd,
    branch,
  });

  const record = readRecord();
  if (record?.pending) {
    throw new Error("A UX turn is already in progress for this branch. Open the UX thread to follow or finish it.");
  }

  if (request.action === "restart_baseline") {
    const consent = request.restartConsent;
    if (!consent || !isGitObjectId(consent.headOid) || !isGitObjectId(consent.baseOid)
      || !isGitObjectId(consent.baselineOid) || !consent.policyKey) {
      throw new Error("Separate explicit operator consent is required before restarting this branch.");
    }
    if (consent.headOid !== currentHeadOid) {
      throw new Error("The branch HEAD changed since restart consent was prepared. Refresh Factory and review the latest commit.");
    }
    if (consent.baseOid !== currentBaseOid) {
      throw new Error("The base branch changed since restart consent was prepared. Refresh Factory.");
    }
    if (consent.policyKey !== currentPolicyKey) {
      throw new Error("The project workflow or UX policy changed since restart consent was prepared. Refresh Factory.");
    }
    const evaluation = await evaluateUxBaseline({
      cwd, policy, headOid: currentHeadOid, baseOid: currentBaseOid, record, git,
    });
    if (evaluation.status !== "restart_design") {
      throw new Error("A clean restart is not needed for this branch right now. Refresh Factory.");
    }
    if (evaluation.fork !== consent.baselineOid) {
      throw new Error("The clean planning baseline changed since restart consent was prepared. Refresh Factory.");
    }
    const { preservedRef, preservedTips } = await preserveCommitsAndResetBaseline({
      cwd,
      branch,
      headOid: currentHeadOid,
      baseOid: currentBaseOid,
      baselineOid: consent.baselineOid,
      git,
    });
    writeRecord({
      preserved: {
        ref: preservedRef,
        headOid: currentHeadOid,
        baselineOid: consent.baselineOid,
        at: Date.now(),
      },
      preservedTips: [
        ...new Set([
          ...(record?.preservedTips ?? []),
          ...(record?.priorTips ?? []),
          ...preservedTips,
        ]),
      ],
    });
    if (item.run?.running?.uxHold) {
      ports.clearUxHoldOnRestart?.({
        backend: item.backend,
        threadId: item.threadId,
        oldHeadOid: currentHeadOid,
        baselineOid: consent.baselineOid,
        preservedRef,
      });
    }
    ports.onUxUpdated?.();
    return {
      ok: true,
      action: "restarted_baseline",
      headOid: consent.baselineOid,
      baselineOid: consent.baselineOid,
      preservedRef,
      preservedHeadOid: currentHeadOid,
    };
  }

  const approval = request.approval;
  if (!approval || !isGitObjectId(approval.headOid) || !isGitObjectId(approval.baseOid) || !approval.policyKey) {
    throw new Error("Explicit operator approval is required before starting a paid Claude UX turn.");
  }
  if (approval.headOid !== currentHeadOid) {
    throw new Error("The branch HEAD changed since this approval was prepared. Refresh Factory and review the latest commit.");
  }
  if (approval.baseOid !== currentBaseOid) {
    throw new Error("The base branch changed since this approval was prepared. Refresh Factory.");
  }
  if (approval.policyKey !== currentPolicyKey) {
    throw new Error("The project workflow or UX policy changed since this approval was prepared. Refresh Factory.");
  }
  await assertCleanWorktree(cwd, branch, currentHeadOid, git);

  const evaluation = await evaluateUxBaseline({
    cwd, policy, headOid: currentHeadOid, baseOid: currentBaseOid, record, git,
  });

  if (request.action === "start_design") {
    if (evaluation.status === "restart_design") {
      throw new Error(
        "This branch already has implementation commits. Give separate consent for a clean restart, which keeps those commits, before you approve a UX design.",
      );
    }
    if (evaluation.status === "clear" || evaluation.status === "design_ready" || evaluation.status === "review_implementation") {
      throw new Error("A UX design is already recorded for this branch. Continue in the existing UX thread.");
    }
    if (evaluation.status !== "start_design") {
      throw new Error("Upfront UX design is not currently required for this branch.");
    }
    const origin: ThreadHandoffOrigin = {
      sourceBackend: item.backend,
      sourceThreadId: item.threadId,
      sourceTitle: item.title,
      taskTitle: FACTORY_UX_TITLE,
      groupingMode: "subthread",
      seedMode: "clean",
      createdAt: Date.now(),
      workspace: {
        mode: "same_workspace",
        cwd,
        branch,
        git: { kind: "git_worktree", worktreeCreationAvailable: true },
      },
    };
    const prompt = buildFactoryUxDesignPrompt({
      title: item.title,
      branch,
      headOid: currentHeadOid,
      baseBranch: item.baseBranch,
      baseOid: currentBaseOid,
      preserved: record?.preserved,
    });
    await assertCleanWorktree(cwd, branch, currentHeadOid, git);
    const started = await ports.startDesignChild({
      parentBackend: item.backend,
      parentThreadId: item.threadId,
      parentTitle: item.title,
      worktreePath: cwd,
      branch,
      headOid: currentHeadOid,
      baseBranch: item.baseBranch,
      baseOid: currentBaseOid,
      title: FACTORY_UX_TITLE,
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
      prompt,
      origin,
    });
    const actualModel = "model" in started ? started.model : FACTORY_UX_MODEL;
    const actualEffort = "reasoningEffort" in started ? started.reasoningEffort : FACTORY_UX_REASONING_EFFORT;
    await recordAccepted({
      threadId: started.threadId,
      turnId: started.turnId,
      origin,
      model: actualModel,
      reasoningEffort: actualEffort,
    });
    ports.onUxUpdated?.();
    if (actualModel !== FACTORY_UX_MODEL || actualEffort !== FACTORY_UX_REASONING_EFFORT) {
      throw new Error(
        `Factory UX requires Claude ${FACTORY_UX_MODEL} (${FACTORY_UX_REASONING_EFFORT}), but this turn ran with ${actualModel ?? "an unknown model"} (${actualEffort ?? "unknown effort"}).`,
      );
    }
    return {
      ok: true,
      action: "ux_design_started",
      headOid: currentHeadOid,
      childThreadId: started.threadId,
      childThreadRef: buildThreadUrl({ backend: "claude", threadId: started.threadId }),
      turnId: started.turnId,
    };
  }

  if (request.action === "review_implementation") {
    if (evaluation.status === "restart_design") {
      throw new Error(
        "The recorded UX design came after implementation commits. Give separate consent for a clean restart before continuing.",
      );
    }
    if (evaluation.status === "clear") {
      throw new Error("This commit already has a valid UX clearance.");
    }
    if (evaluation.status !== "review_implementation") {
      throw new Error("A UX review needs a recorded UX design and implementation commits after it.");
    }
    const { design } = evaluation;
    if (
      approval.childThreadId !== design.childThreadId
      || approval.designTurnId !== design.designTurnId
      || approval.designHeadOid !== design.designHeadOid
    ) {
      throw new Error("The approved UX thread or design no longer matches this branch. Refresh Factory.");
    }
    if (ports.isChildTurnActive?.(design.childThreadId)) {
      throw new Error("The UX thread already has an active turn. Wait for it to finish.");
    }
    const origin = await ports.confirmChild({
      parentBackend: item.backend,
      parentThreadId: item.threadId,
      childThreadId: design.childThreadId,
      worktreePath: cwd,
      branch,
    });
    const prompt = buildFactoryUxReviewPrompt({
      title: item.title,
      branch,
      headOid: currentHeadOid,
      designHeadOid: design.designHeadOid,
      baseBranch: item.baseBranch,
      baseOid: currentBaseOid,
    });
    await assertCleanWorktree(cwd, branch, currentHeadOid, git);
    const started = await ports.startReviewTurn({
      childThreadId: design.childThreadId,
      worktreePath: cwd,
      branch,
      headOid: currentHeadOid,
      designHeadOid: design.designHeadOid,
      baseBranch: item.baseBranch,
      baseOid: currentBaseOid,
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
      prompt,
    });
    const actualModel = "model" in started ? started.model : FACTORY_UX_MODEL;
    const actualEffort = "reasoningEffort" in started ? started.reasoningEffort : FACTORY_UX_REASONING_EFFORT;
    await recordAccepted({
      threadId: design.childThreadId,
      turnId: started.turnId,
      origin,
      model: actualModel,
      reasoningEffort: actualEffort,
    });
    ports.onUxUpdated?.();
    if (actualModel !== FACTORY_UX_MODEL || actualEffort !== FACTORY_UX_REASONING_EFFORT) {
      throw new Error(
        `Factory UX requires Claude ${FACTORY_UX_MODEL} (${FACTORY_UX_REASONING_EFFORT}), but this turn ran with ${actualModel ?? "an unknown model"} (${actualEffort ?? "unknown effort"}).`,
      );
    }
    return {
      ok: true,
      action: "ux_review_started",
      headOid: currentHeadOid,
      childThreadId: design.childThreadId,
      childThreadRef: buildThreadUrl({ backend: "claude", threadId: design.childThreadId }),
      turnId: started.turnId,
    };
  }

  throw new Error("Unsupported Factory UX action.");
}
