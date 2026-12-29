import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import { FACTORY_UX_PLANNING, FACTORY_UX_TITLE, type FactoryLaunchUxEvidence, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { launchState } from "./factory-launch-activity";
import { launchDelta, launchFork, uxPath } from "./factory-launch-change";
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
type Record = { design?: Design; review?: FactoryLaunchUxEvidence; pending?: string };

// Observe only explicitly requested, normally authorized handoffs. A Factory
// grant does not delegate authority to start (or pay for) a Claude child.
export function factoryLaunchUx(directory: string, read: (child: Child) => Promise<string | undefined>) {
  const state = ({ backend, threadId, branch, worktreePath }: Workspace) =>
    launchState<Record>(directory, ["ux", backend, threadId, branch, worktreePath]);
  const pending = new Map<string, { child: Child; parent: Workspace }>();
  function accepted(child: Child) {
    const { origin, threadId, turnId } = child;
    const { workspace, sourceBackend: backend, sourceThreadId } = origin;
    if (origin.taskTitle !== FACTORY_UX_TITLE || origin.groupingMode !== "subthread"
      || workspace.mode !== "same_workspace" || !workspace.cwd || !workspace.branch
      || !threadId || !turnId || isPendingTurnId(threadId, turnId)) return;
    const parent = { backend, threadId: sourceThreadId, branch: workspace.branch, worktreePath: workspace.cwd };
    const file = state(parent);
    const current = file.read();
    if (current?.design && current.design.childThreadId !== threadId) return;
    file.write({ design: current?.design, pending: turnId });
    pending.set(threadId, { child, parent });
  }

  async function ended(event: LaunchTerminal) {
    if (event.backend !== "claude") return;
    const attempt = pending.get(event.threadId);
    if (!attempt || attempt.child.turnId !== event.turnId) return;
    pending.delete(event.threadId);
    const { parent, child } = attempt;
    if (event.status !== "completed" || child.model !== "opus[1m]" || child.reasoningEffort !== "high") return;
    const reply = await read(child);
    const cwd = parent.worktreePath!;
    const head = await localDeliveryGit(cwd, ["rev-parse", "HEAD"]);
    if (!isGitObjectId(head) || await localDeliveryGit(cwd, ["symbolic-ref", "HEAD"]) !== "refs/heads/" + parent.branch
      || await localDeliveryGit(cwd, ["status", "--porcelain", "--untracked-files=normal"])) return;
    const file = state(parent);
    const current = file.read();
    if (current?.pending !== event.turnId || !reply?.trim().includes("\n")) return;
    const line = reply.trim().split("\n").at(-1);
    const { design } = current;
    if (!design && line === "FACTORY_UX_DESIGN " + head) {
      file.write({ design: { childThreadId: child.threadId, designTurnId: event.turnId, designHeadOid: head } });
    } else if (design && line === "FACTORY_UX_CLEAR " + head && design.childThreadId === child.threadId
      && design.designTurnId !== event.turnId && design.designHeadOid !== head) {
      file.write({ design, review: { ...design, reviewTurnId: event.turnId, reviewHeadOid: head } });
    }
  }

  function childRef(item: Workspace) {
    const threadId = state(item).read()?.design?.childThreadId;
    return threadId ? buildThreadUrl({ backend: "claude", threadId }) : undefined;
  }

  async function ux(input: FactoryLaunchInput) {
    const policy = input.item.plan.find(row => row.step.id === "investigate")?.step.uxReview ?? "auto";
    if (policy === "off") return;
    const cwd = input.worktreePath;
    const fork = await launchFork(cwd, input);
    const changes = await launchDelta(cwd, fork, input.headOid);
    const { design, review } = state(input).read() ?? {};
    if (policy === "auto" && !design && !Array.from(changes.keys()).some(uxPath)) return;
    if (!design) throw new Error("Missing upfront UX design. " + FACTORY_UX_PLANNING + " Otherwise explicitly exempt this workflow in Investigate.");
    const resume = "Resume Claude child " + design.childThreadId + " with opus[1m] high to check the implementation and fixes. End with FACTORY_UX_CLEAR " + input.headOid + ".";
    if (!review) throw new Error(resume);
    const designFork = await localDeliveryGit(cwd, ["merge-base", design.designHeadOid, fork]);
    const before = await launchDelta(cwd, designFork, design.designHeadOid);
    if (Array.from(before.keys()).some(uxPath) || (policy === "required" && before.size)) {
      throw new Error("Design followed implementation. Start from a clean planning branch or explicitly exempt this workflow in Investigate.");
    }
    const reviewedFork = await localDeliveryGit(cwd, ["merge-base", review.reviewHeadOid, input.baseOid]);
    const reviewed = await launchDelta(cwd, reviewedFork, review.reviewHeadOid);
    for (const path of new Set([...changes.keys(), ...reviewed.keys()])) {
      if ((policy === "required" || uxPath(path)) && changes.get(path) !== reviewed.get(path)) throw new Error(resume);
    }
    return review;
  }
  return { accepted, ended, childRef, ux };
}
