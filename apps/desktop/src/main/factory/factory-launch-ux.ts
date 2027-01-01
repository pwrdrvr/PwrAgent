import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import { FACTORY_UX_PLANNING, FACTORY_UX_TITLE, type FactoryLaunchUxEvidence, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { launchState } from "./factory-launch-activity";
import { equivalentLaunchChange, launchDelta, launchFork, uxPath } from "./factory-launch-change";
import type { LaunchTerminal } from "./factory-launch-review-ports";
import { localDeliveryGit } from "./factory-local-delivery";

type Child = {
  threadId: string;
  turnId: string;
  origin: ThreadHandoffOrigin;
  model?: string;
  reasoningEffort?: string;
};

type Workspace = Pick<FactoryLocalItem, "backend" | "threadId" | "branch" | "worktreePath">;
type Design = Pick<FactoryLaunchUxEvidence, "childThreadId" | "designTurnId" | "designHeadOid">;
type Record = {
  design?: Design;
  priorTips?: string[];
  review?: FactoryLaunchUxEvidence;
  pending?: Child;
  completed?: { head: string; clean: boolean; tips: string };
  refusal?: string;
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
export function factoryLaunchUx(directory: string, readCompleted: (child: Child) => Promise<string | undefined>) {
  const state = ({ backend, threadId, branch, worktreePath }: Workspace) =>
    launchState<Record>(directory, ["ux", backend, threadId, branch, worktreePath]);
  const receipt = (threadId: string) => launchState<Child>(directory, ["ux-child", threadId]);
  const early = new Map<string, LaunchTerminal>();
  const checking = new Map<string, Promise<void>>();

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
    if (clean && designReply && tips && tips.split("\n").every(isGitObjectId)) {
      file.write({
        design: { childThreadId: threadId, designTurnId: turnId, designHeadOid: head },
        priorTips: [...new Set(tips.split("\n").filter(oid => oid !== head))],
      });
    } else if (clean && design && line === "FACTORY_UX_CLEAR " + head && design.childThreadId === threadId
      && design.designTurnId !== turnId && design.designHeadOid !== head) {
      file.write({ ...current, pending: undefined, completed: undefined, refusal: undefined,
        review: { ...design, reviewTurnId: turnId, reviewHeadOid: head } });
    } else {
      file.write({ ...current, pending: undefined, completed: undefined, review: undefined,
        refusal: "Confirm the clean planning branch, full HEAD, same child and final FACTORY_UX_DESIGN or FACTORY_UX_CLEAR line." });
    }
  }

  function check(child: Child, terminal = false) {
    const key = JSON.stringify([child.threadId, child.turnId]);
    const previous = checking.get(key);
    if (previous) return previous;
    const work = reconcile(child, terminal).finally(() => checking.delete(key));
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
    if (child.model !== "opus[1m]" || child.reasoningEffort !== "high") {
      file.write({ ...current, refusal: "Use the Claude provider with opus[1m] and high reasoning." });
      return;
    }
    file.write({ ...current, pending: child, completed: undefined, review: undefined });
    receipt(threadId).write(child);
    const event = early.get(threadId);
    if (event?.turnId === turnId) {
      early.delete(threadId);
      return ended(event);
    }
  }

  async function ended(event: LaunchTerminal) {
    if (event.backend !== "claude") return;
    const child = receipt(event.threadId).read();
    if (!child || !matches(child, event)) {
      if (early.size >= 128) early.clear();
      early.set(event.threadId, event);
      return;
    }
    if (event.status === "completed") await check(child, true);
    else {
      const file = state(workspace(child));
      const current = file.read();
      if (matches(current?.pending, child)) file.write({ ...current, pending: undefined, completed: undefined, refusal: "Retry the interrupted UX turn." });
    }
  }

  function childRef(item: Workspace) {
    const current = state(item).read();
    const threadId = current?.design?.childThreadId ?? current?.pending?.threadId;
    return threadId ? buildThreadUrl({ backend: "claude", threadId }) : undefined;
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
    const { design, review, priorTips, refusal } = file.read() ?? {};
    if (policy === "auto" && !design && !Array.from(changes.keys()).some(uxPath)) return;
    if (!design || !priorTips) throw new Error((refusal ?? "Missing upfront UX design.") + " " + FACTORY_UX_PLANNING
      + " For an explicit operator exemption, set uxReview to off on the project Investigate step.");
    const restart = "Design followed implementation. Restart Factory UX design on a clean planning baseline before new work.";
    const designFork = await localDeliveryGit(cwd, ["merge-base", design.designHeadOid, fork]);
    const before = await launchDelta(cwd, designFork, design.designHeadOid);
    if (Array.from(before.keys()).some(uxPath) || (policy === "required" && before.size)) throw new Error(restart);
    const resume = "Resume Claude child " + design.childThreadId + " with opus[1m] high to check the implementation and fixes. End with FACTORY_UX_CLEAR " + input.headOid + ".";
    if (!review || refusal) throw new Error([refusal, resume].filter(Boolean).join(" "));
    const reviewedFork = await localDeliveryGit(cwd, ["merge-base", review.reviewHeadOid, input.baseOid]);
    if (priorTips.length) {
      // Earlier backend work on the planning baseline is not restored implementation.
      const work = await localDeliveryGit(cwd, ["rev-list", reviewedFork + ".." + review.reviewHeadOid, "^" + design.designHeadOid]);
      const commits = new Set(work.split("\n"));
      if (priorTips.some(tip => commits.has(tip))) throw new Error(restart);
    }
    if (review.reviewHeadOid === input.headOid) return review;
    const reviewed = await launchDelta(cwd, reviewedFork, review.reviewHeadOid);
    for (const path of new Set([...changes.keys(), ...reviewed.keys()])) {
      if ((policy === "required" || uxPath(path)) && changes.get(path) !== reviewed.get(path)) {
        if (await equivalentLaunchChange(input, { headOid: review.reviewHeadOid, baseOid: input.baseOid })) return review;
        throw new Error(resume);
      }
    }
    return review;
  }
  return { accepted, ended, childRef, ux };
}
