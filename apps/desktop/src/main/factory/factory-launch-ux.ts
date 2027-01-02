import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  FACTORY_UX_TITLE,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLaunchUxActionResultPayload,
  type FactoryLaunchUxActionState,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { launchState } from "./factory-launch-activity";
import { equivalentLaunchChange, launchDelta, launchFork, uxPath } from "./factory-launch-change";
import type { LaunchTerminal } from "./factory-launch-review-ports";
import {
  evaluateUxBaseline,
  executeFactoryLaunchUxAction,
  projectUxActionState,
  resolveUxPolicy,
  UX_UNCONFIRMED_REFUSAL,
  type FactoryLaunchUxHandoffPorts,
  type UxBaselineEvaluation,
  type UxChild,
  type UxRecord,
  type UxWorkspace,
} from "./factory-launch-ux-action";
import { localDeliveryGit } from "./factory-local-delivery";

export const FACTORY_UX_MISSING_DESIGN =
  "Missing upfront UX design. This branch changes UI, and a later UX check can't replace a design made before the edits.";
export const FACTORY_UX_LATE_DESIGN =
  "Design followed implementation. UI edits were already on the branch when the design was recorded.";

export function factoryUxCheckNeededMessage(childThreadId: string, headOid: string): string {
  return `UX check needed at ${headOid.slice(0, 10)}. Resume Claude child ${childThreadId} and end with FACTORY_UX_CLEAR ${headOid}.`;
}

/**
 * Identity-based exemption for an idle same-workspace Claude UX handoff child.
 * Grants NO UX clearance or evidence — only prevents an idle UX child from
 * masking the owning thread's blocking reason as a competing publisher.
 */
export function isIdleSameWorkspaceUxChild(params: {
  owner: Pick<FactoryLocalItem, "backend" | "threadId" | "worktreePath" | "branch">;
  candidate: {
    backend?: string;
    threadRef?: string;
    handoffOrigin?: ThreadHandoffOrigin;
    worktreePath?: string;
    branches?: readonly string[];
    branch?: string;
    idle: boolean;
    hasRun?: boolean;
    hasPrs?: boolean;
  };
  knownChildRef?: string;
}): boolean {
  const { owner, candidate, knownChildRef } = params;
  if (!candidate.idle || candidate.hasRun || candidate.hasPrs) return false;
  if (!owner.worktreePath || !owner.branch) return false;
  const sameWorktree = candidate.worktreePath === owner.worktreePath;
  const sameBranch = candidate.branch === owner.branch
    || (candidate.branches?.includes(owner.branch) === true);
  if (!sameWorktree || !sameBranch) return false;
  if (knownChildRef && candidate.threadRef === knownChildRef) return true;
  const origin = candidate.handoffOrigin;
  if (!origin) return false;
  return (candidate.backend === "claude" || candidate.threadRef?.includes("backend=claude") === true)
    && origin.sourceBackend === owner.backend
    && origin.sourceThreadId === owner.threadId
    && origin.taskTitle === FACTORY_UX_TITLE
    && origin.groupingMode === "subthread"
    && origin.workspace.mode === "same_workspace"
    && origin.workspace.cwd === owner.worktreePath
    && origin.workspace.branch === owner.branch;
}

type Child = UxChild;
type Workspace = UxWorkspace;
type Record = UxRecord & {
  /** Recorded child identity even after refusal (never grants UX evidence). */
  lastChildThreadId?: string;
};

function workspace({ origin }: Child): Workspace {
  return {
    backend: origin.sourceBackend, threadId: origin.sourceThreadId,
    worktreePath: origin.workspace.cwd, branch: origin.workspace.branch,
  };
}

function matches(left: Child | undefined, right: Pick<Child, "threadId" | "turnId">) {
  return left?.threadId === right.threadId && left.turnId === right.turnId;
}

// Observe only explicitly requested, normally authorized handoffs. A Factory
// grant does not delegate authority to start (or pay for) a Claude child.
export function factoryLaunchUx(
  directory: string,
  readCompleted: (child: Child) => Promise<string | undefined>,
  handoffPorts?: FactoryLaunchUxHandoffPorts,
) {
  const state = ({ backend, threadId, branch, worktreePath }: Workspace) =>
    launchState<Record>(directory, ["ux", backend, threadId, branch, worktreePath]);
  const receipt = (threadId: string) => launchState<Child>(directory, ["ux-child", threadId]);
  const early = new Map<string, LaunchTerminal>();
  const checking = new Map<string, Promise<void>>();
  const pendingTerminal = new Set<string>();
  const inFlight = new Set<string>();
  const inspectCache = new Map<string, UxBaselineEvaluation>();
  const inspectInFlight = new Map<string, Promise<UxBaselineEvaluation>>();
  const earlyKey = (threadId: string, turnId: string) => JSON.stringify([threadId, turnId]);
  const MAX_EARLY_ENTRIES = 128;
  const MAX_INSPECT_CACHE_ENTRIES = 256;

  async function observe(parent: Workspace) {
    const cwd = parent.worktreePath!;
    const head = await localDeliveryGit(cwd, ["rev-parse", "HEAD"]);
    const clean = isGitObjectId(head) && await localDeliveryGit(cwd, ["symbolic-ref", "HEAD"]) === "refs/heads/" + parent.branch
      && !await localDeliveryGit(cwd, ["status", "--porcelain", "--untracked-files=normal"]);
    const tips = clean ? await localDeliveryGit(cwd, ["reflog", "show", "--format=%H", "HEAD"]) : "";
    return { head, clean, tips };
  }

  async function reconcile(child: Child, terminal: boolean) {
    const parent = workspace(child);
    const file = state(parent);
    const initial = file.read();
    if (!initial || !matches(initial.pending, child)) return;
    // The checkout can move while Claude replay catches up. Pin the clean
    // baseline and pre-existing tips when the owner observes completion.
    if (terminal && !initial.completed) {
      const completed = await observe(parent);
      if (!matches(file.read()?.pending, child)) return;
      file.write({ ...initial, completed });
    }
    const reply = await readCompleted(child);
    if (!reply) return;
    const line = reply.trim().split("\n").at(-1);
    const { head, clean, tips } = file.read()?.completed ?? await observe(parent);
    const designReply = line === "FACTORY_UX_DESIGN " + head;
    const current = file.read();
    if (!current || !matches(current.pending, child)) return;
    const { design } = current;
    const { threadId, turnId } = child;
    const sameChildDifferentHead = Boolean(
      design && design.childThreadId === threadId && design.designHeadOid !== head,
    );
    if (clean && designReply && !sameChildDifferentHead && tips && tips.split("\n").every(isGitObjectId)) {
      file.write({
        design: { childThreadId: threadId, designTurnId: turnId, designHeadOid: head },
        priorTips: [...new Set([...tips.split("\n").filter(oid => oid !== head), ...(current.preservedTips ?? [])])],
        ...(current.preservedTips?.length ? { preservedTips: current.preservedTips } : {}),
        ...(current.preserved ? { preserved: current.preserved } : {}),
        lastChildThreadId: threadId,
      });
      handoffPorts?.onUxUpdated?.();
    } else if (clean && design && line === "FACTORY_UX_CLEAR " + head && design.childThreadId === threadId
      && design.designTurnId !== turnId && design.designHeadOid !== head) {
      file.write({ ...current, pending: undefined, completed: undefined, refusal: undefined,
        lastChildThreadId: threadId,
        review: { ...design, reviewTurnId: turnId, reviewHeadOid: head } });
      handoffPorts?.onUxUpdated?.();
    } else {
      file.write({ ...current, pending: undefined, completed: undefined, review: undefined,
        lastChildThreadId: threadId,
        refusal: UX_UNCONFIRMED_REFUSAL });
      handoffPorts?.onUxUpdated?.();
    }
  }

  function check(child: Child, terminal = false): Promise<void> {
    const key = JSON.stringify([child.threadId, child.turnId]);
    if (terminal) pendingTerminal.add(key);
    const previous = checking.get(key);
    if (previous) return previous;
    const work = (async () => {
      while (true) {
        const isTerminal = pendingTerminal.delete(key);
        await reconcile(child, isTerminal);
        if (!pendingTerminal.has(key)) break;
      }
    })().finally(() => checking.delete(key));
    checking.set(key, work);
    return work;
  }

  function accepted(child: Child) {
    const { origin, threadId, turnId } = child;
    if (origin.taskTitle !== FACTORY_UX_TITLE || origin.groupingMode !== "subthread"
      || origin.workspace.mode !== "same_workspace" || !origin.workspace.cwd || !origin.workspace.branch
      || !threadId || !turnId || isPendingTurnId(threadId, turnId)) return;
    const file = state(workspace(child));
    const current = file.read();
    if (matches(receipt(threadId).read(), child)) return;
    if (child.model !== FACTORY_UX_MODEL || child.reasoningEffort !== FACTORY_UX_REASONING_EFFORT) {
      file.write({ ...current, lastChildThreadId: threadId, refusal: "Use the Claude provider with opus[1m] and high reasoning." });
      return;
    }
    file.write({ ...current, pending: child, completed: undefined, review: undefined, refusal: undefined, lastChildThreadId: threadId });
    receipt(threadId).write(child);
    const key = earlyKey(threadId, turnId);
    const event = early.get(key);
    if (event) {
      early.delete(key);
      return ended(event);
    }
  }

  async function ended(event: LaunchTerminal) {
    if (event.backend !== "claude") return;
    const child = receipt(event.threadId).read();
    if (!child || !matches(child, event)) {
      const key = earlyKey(event.threadId, event.turnId);
      if (early.has(key)) early.delete(key);
      else if (early.size >= MAX_EARLY_ENTRIES) {
        const oldest = early.keys().next().value;
        if (oldest !== undefined) early.delete(oldest);
      }
      early.set(key, event);
      return;
    }
    if (event.status === "completed") await check(child, true);
    else {
      const file = state(workspace(child));
      const current = file.read();
      if (matches(current?.pending, child)) {
        file.write({ ...current, pending: undefined, completed: undefined, refusal: "Retry the interrupted UX turn." });
        handoffPorts?.onUxUpdated?.();
      }
    }
  }

  function childRef(item: Workspace) {
    const current = state(item).read();
    const threadId = current?.design?.childThreadId ?? current?.pending?.threadId ?? current?.lastChildThreadId;
    return threadId ? buildThreadUrl({ backend: "claude", threadId }) : undefined;
  }

  function hasState(item: Workspace): boolean {
    if (!item.branch || !item.worktreePath) return false;
    const current = state(item).read();
    return Boolean(current?.pending || current?.preserved || current?.design || current?.refusal);
  }

  async function inspect(item: FactoryLocalItem): Promise<FactoryLaunchUxActionState | undefined> {
    if (item.peer || item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.prMode !== "late"
      || item.detached || !item.branch || item.branch === item.baseBranch || !item.worktreePath
      || !item.headOid || !item.git.baseTipCommit || !item.policyKey || item.continuation) return undefined;
    const policy = resolveUxPolicy(item);
    // Claude designs its own UI work under "auto". Only an explicit "required" asks it for a design child.
    if (policy === "off" || (policy === "auto" && item.backend === "claude")) return undefined;
    let record = state(item).read();
    if (record?.pending) {
      const active = handoffPorts?.isChildTurnActive?.(record.pending.threadId);
      if (record.completed || active === false) {
        await check(record.pending).catch(() => undefined);
        record = state(item).read();
      }
    }
    const cacheKey = JSON.stringify([item.worktreePath, policy, item.headOid, item.git.baseTipCommit, record ?? null]);
    try {
      let evaluation = inspectCache.get(cacheKey);
      if (!evaluation) {
        let pendingEval = inspectInFlight.get(cacheKey);
        if (!pendingEval) {
          pendingEval = evaluateUxBaseline({
            cwd: item.worktreePath,
            policy,
            headOid: item.headOid,
            baseOid: item.git.baseTipCommit,
            record,
          }).then((result) => {
            if (inspectCache.has(cacheKey)) inspectCache.delete(cacheKey);
            else if (inspectCache.size >= MAX_INSPECT_CACHE_ENTRIES) {
              const oldest = inspectCache.keys().next().value;
              if (oldest !== undefined) inspectCache.delete(oldest);
            }
            inspectCache.set(cacheKey, result);
            return result;
          }).finally(() => {
            inspectInFlight.delete(cacheKey);
          });
          inspectInFlight.set(cacheKey, pendingEval);
        }
        evaluation = await pendingEval;
      }
      return projectUxActionState({
        policy,
        headOid: item.headOid,
        baseOid: item.git.baseTipCommit,
        policyKey: item.policyKey,
        record,
        evaluation,
        childTurnActive: record?.pending ? handoffPorts?.isChildTurnActive?.(record.pending.threadId) : undefined,
      });
    } catch {
      return undefined;
    }
  }

  async function runAction(
    item: FactoryLocalItem,
    request: FactoryLaunchUxActionRequestPayload,
  ): Promise<FactoryLaunchUxActionResultPayload> {
    if (!handoffPorts) {
      throw new Error("Factory UX actions are unavailable until the local owner finishes starting.");
    }
    const workspaceKey = JSON.stringify([item.backend, item.threadId, item.branch, item.worktreePath]);
    if (inFlight.has(workspaceKey)) {
      throw new Error("A Factory UX action is already in progress for this branch.");
    }
    inFlight.add(workspaceKey);
    try {
      const file = state(item);
      const pending = file.read()?.pending;
      if (pending) await check(pending);
      return await executeFactoryLaunchUxAction({
        item,
        request,
        readRecord: () => file.read(),
        writeRecord: (next) => file.write(next),
        recordAccepted: (child) => accepted(child),
        ports: handoffPorts,
      });
    } finally {
      inFlight.delete(workspaceKey);
    }
  }

  async function ux(input: FactoryLaunchInput) {
    const policy = input.item.plan.find(row => row.step.id === "investigate")?.step.uxReview ?? "auto";
    // Claude designs its own UI work. Only an explicit "required" asks it for a separate review.
    if (policy === "off" || (policy === "auto" && input.backend === "claude")) return;
    const cwd = input.worktreePath;
    const fork = await launchFork(cwd, input);
    const changes = await launchDelta(cwd, fork, input.headOid);
    const file = state(input);
    const pending = file.read()?.pending;
    if (pending) await check(pending);
    const { design, review, priorTips, preservedTips, refusal } = file.read() ?? {};
    const hasUxChanges = Array.from(changes.keys()).some(uxPath);
    if (policy === "auto" && !design && !hasUxChanges) return;
    if (!design || !priorTips) {
      throw new Error(refusal && refusal !== UX_UNCONFIRMED_REFUSAL
        ? `${FACTORY_UX_MISSING_DESIGN} ${refusal}`.slice(0, 240)
        : FACTORY_UX_MISSING_DESIGN);
    }
    const restart = FACTORY_UX_LATE_DESIGN;
    const designFork = await localDeliveryGit(cwd, ["merge-base", design.designHeadOid, fork]);
    const before = await launchDelta(cwd, designFork, design.designHeadOid);
    if (Array.from(before.keys()).some(uxPath) || (policy === "required" && before.size)) throw new Error(restart);
    const allPriorTips = [...new Set([...priorTips, ...(preservedTips ?? [])])];
    if (allPriorTips.length) {
      const currentWork = await localDeliveryGit(cwd, ["rev-list", fork + ".." + input.headOid, "^" + design.designHeadOid]);
      const currentCommits = new Set(currentWork.split("\n"));
      if (allPriorTips.some(tip => currentCommits.has(tip))) throw new Error(restart);
    }
    // Under "auto", a recorded design at HEAD with zero UX changes needs no impossible self-HEAD clearance.
    if (policy === "auto" && input.headOid === design.designHeadOid && !hasUxChanges) return;
    const resume = factoryUxCheckNeededMessage(design.childThreadId, input.headOid);
    if (!review || refusal) throw new Error(refusal ? `${resume} ${refusal}`.slice(0, 240) : resume);
    const reviewedFork = await localDeliveryGit(cwd, ["merge-base", review.reviewHeadOid, input.baseOid]).catch(() => "");
    if (isGitObjectId(reviewedFork) && allPriorTips.length) {
      // Earlier backend work on the planning baseline is not restored implementation.
      const work = await localDeliveryGit(cwd, ["rev-list", reviewedFork + ".." + review.reviewHeadOid, "^" + design.designHeadOid]);
      const commits = new Set(work.split("\n"));
      if (allPriorTips.some(tip => commits.has(tip))) throw new Error(restart);
    }
    if (review.reviewHeadOid === input.headOid) return review;
    if (!isGitObjectId(reviewedFork) || reviewedFork === review.reviewHeadOid) throw new Error(resume);
    const reviewed = await launchDelta(cwd, reviewedFork, review.reviewHeadOid);
    for (const path of new Set([...changes.keys(), ...reviewed.keys()])) {
      if ((policy === "required" || uxPath(path)) && changes.get(path) !== reviewed.get(path)) {
        if (await equivalentLaunchChange(input, { headOid: review.reviewHeadOid, baseOid: input.baseOid }).catch(() => false)) {
          return review;
        }
        throw new Error(resume);
      }
    }
    return review;
  }
  return { accepted, ended, childRef, hasState, inspect, runAction, ux };
}
