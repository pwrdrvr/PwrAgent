import { realpath } from "node:fs/promises";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { isAbsolute, relative, sep } from "node:path";
import { resolveStepPromptText } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { selectFactoryCoding } from "../factory-selection";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { FactoryDispatchRefused } from "../app-server/factory-turn-pin";
import type { FactoryLaunchInput, FactoryLaunchReservation } from "../factory-automatic-scheduler";
import { getExistingDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { getThreadReviewService } from "../thread-reviews/thread-review-runtime";
import { createFactoryLaunchReview } from "./factory-launch-review";
import type { FactoryLaunchSpend, LaunchReviewPorts } from "./factory-launch-review-ports";
import { equivalentLaunchChange, launchFork } from "./factory-launch-change";
import { localDeliveryGit } from "./factory-local-delivery";

function identity({ backend, threadId }: FactoryLaunchInput) {
  return { backend, threadId };
}

export const inspectLaunchReview: LaunchReviewPorts["inspect"] = async (input) => {
  const { worktreePath, branch, headOid, baseOid } = input;
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid)) throw new Error("The branch or base commit is unavailable.");
  const [ref, head, changes, mergeBase] = await Promise.all([
    localDeliveryGit(worktreePath, ["symbolic-ref", "HEAD"]),
    localDeliveryGit(worktreePath, ["rev-parse", "--verify", "HEAD"]),
    localDeliveryGit(worktreePath, ["status", "--porcelain", "--untracked-files=normal"]),
    localDeliveryGit(worktreePath, ["merge-base", baseOid, headOid]),
  ]);
  if (ref !== "refs/heads/" + branch || head !== headOid || changes || !isGitObjectId(mergeBase)) {
    throw new Error("Factory needs a clean, unchanged work branch in the implementation worktree.");
  }
  return mergeBase;
};

export const verifyLaunchSignatures: LaunchReviewPorts["verifySignedRange"] = async (input, from, to, commits) => {
  const cwd = input.worktreePath;
  if (!isGitObjectId(from) || !isGitObjectId(to) || !commits.length || commits.at(-1) !== to) {
    throw new Error("Missing signed commit evidence.");
  }
  await localDeliveryGit(cwd, ["merge-base", "--is-ancestor", from, to]);
  const signers = await localDeliveryGit(cwd, ["config", "--path", "--get", "gpg.ssh.allowedSignersFile"]).catch(() => "");
  if (signers) {
    const path = relative(await realpath(cwd), await realpath(signers));
    if (!isAbsolute(signers) || (!path.startsWith(".." + sep) && !isAbsolute(path))) {
      throw new Error("Use a trusted SSH allowed signers file outside the implementation worktree.");
    }
  }
  const history = await localDeliveryGit(cwd, ["log", "--reverse", "--format=%H %G?", from + ".." + to]);
  const rows = history.split("\n");
  if (rows.length !== commits.length || rows.some((row, index) => row !== commits[index] + " G")) {
    throw new Error("Every new commit must match the turn evidence and have a trusted Git signature.");
  }
};

export function createOwnerFactoryLaunchReview(
  registry: DesktopBackendRegistry, evidenceDir: string, spend: FactoryLaunchSpend,
  activity?: Pick<LaunchReviewPorts, "mark" | "clear" | "ux">,
) {
  async function guard(input: FactoryLaunchInput, reservation?: FactoryLaunchReservation) {
    if (await registry.resolveThreadWorkspaceCwd(input.backend, input.threadId) !== input.worktreePath) {
      throw new Error("The implementing thread no longer owns this worktree.");
    }
    if (reservation && input.authorizeReserved) await input.authorizeReserved(reservation);
    else await input.authorize();
  }
  return createFactoryLaunchReview({
    evidenceDir, ...spend, ...activity, inspect: inspectLaunchReview, verifySignedRange: verifyLaunchSignatures,
    mergeBase: input => launchFork(input.worktreePath, input),
    async equivalent(input, source) {
      if (!await equivalentLaunchChange(input, source)) return false;
      if (input.headOid !== source.headOid) {
        const fork = await launchFork(input.worktreePath, input);
        const commits = await localDeliveryGit(input.worktreePath, ["rev-list", "--reverse", fork + ".." + input.headOid]);
        await verifyLaunchSignatures(input, fork, input.headOid, commits.split("\n"));
      }
      return true;
    },
    select(input, role, authorize) {
      return selectFactoryCoding({
        ...input, projectKey: input.ownerProjectKey, role, threadRef: input.item.threadRef,
        stepKind: input.step.kind === "review" ? "review" : "prompt",
        unlimitedCoding: input.codingBudget?.effectiveUnlimited === true,
      }, registry, () => registry.turnRouting?.storage?.list() ?? [], Date.now, authorize);
    },
    async listSkills(input) {
      const cwd = input.worktreePath;
      const { data } = await registry.listSkills({ ...identity(input), cwd, cwds: [cwd], catalog: "skills", refresh: true });
      const selected = data.filter((row) => !row.cwd || row.cwd === cwd);
      if (selected.some((row) => row.errors?.length)) {
        throw new Error(`Refresh the ${input.backend} skill catalog on the machine running ${cwd} before investigation.`);
      }
      return selected.flatMap((row) => row.skills);
    },
    savedPrompt(input) {
      const snippets = getExistingDesktopConfigStore()?.read("factory").workflowLibrary?.snippets ?? [];
      const resolved = resolveStepPromptText(input.step, input.ownerProjectKey, snippets);
      return resolved.text;
    },
    async startTurn(input, { id, prompt, model, reasoningEffort, repair, factoryAccountId }) {
      const started = await registry.submitFactoryLaunchTurn({
        ...identity(input), queueEntryId: id, input: [{ type: "text", text: prompt }], model,
        reviewFix: Boolean(repair),
        messageOrigin: {
          kind: "automation",
          ...(repair ? { reviewAutoFix: {
            reviewId: repair.id, title: repair.title,
            findingCount: repair.items.filter((item) => item.status === "open").length,
          } } : {}),
        },
      }, {
        model, reasoningEffort, factoryAccountId, worktreePath: input.worktreePath,
        authorize: (reservation) => guard(input, reservation),
      });
      if (started.status !== "started") throw new Error("Factory turn was not admitted at the checkpoint.");
      return { turnId: started.turnId };
    },
    async startReview(input, request) {
      const investigation = input.item.run?.done.find((row) => row.stepId === "investigate");
      if (!investigation?.turnId || investigation.policyKey !== input.policyKey || investigation.headOid !== input.headOid
        || investigation.baseOid !== input.baseOid || !request.model) {
        throw new FactoryDispatchRefused(new Error("Complete the saved investigation at the current branch and base before review."));
      }
      return registry.startFactoryLaunchReview(request, {
        claimId: input.claimId, headOid: input.headOid, baseOid: input.baseOid, investigationTurnId: investigation.turnId,
        authorize: (reservation) => guard(input, reservation),
      });
    },
    active(input, attempt) {
      if (attempt.role !== "review") return registry.getActiveTurnForThread(identity(input))?.turnId === attempt.turnId;
      for (const record of registry.reviewsInProgress()) {
        if (record.mode === "managed" && record.factoryLaunchId === attempt.claimId && record.backend === attempt.reviewBackend
          && record.parentBackend === input.backend && record.parentThreadId === input.threadId
          && record.reviewThreadId === attempt.reviewThreadId && record.turnId === attempt.turnId) return true;
      }
      return false;
    },
    recordFixedThrough(review, headOid) {
      if (!review.resolution) return undefined;
      const service = getThreadReviewService();
      service.recordFixedThrough(review.id, headOid, review.resolution.at, review.updatedAt);
      return service.get(review.id);
    },
    async reviewEnded(input, { turnId, claimId }) {
      const overlay = await getDesktopOverlayStore().getThreadOverlayState(identity(input));
      return overlay?.managedReviewEntries?.some((entry) => entry.id === `managed-review:${turnId}:result`
        && entry.pinnedBranchReview?.attemptId === claimId && entry.turn?.id === turnId
        && entry.turn.status === "completed") === true;
    },
    async readReview(input, { turnId, claimId }) {
      const thread = identity(input);
      const overlay = await getDesktopOverlayStore().getThreadOverlayState(thread);
      const entry = overlay?.managedReviewEntries?.find((item) => item.id === `managed-review:${turnId}:result`);
      if (!entry) return undefined;
      const pin = entry.pinnedBranchReview;
      if (!pin || pin.attemptId !== claimId || pin.verdict !== (entry.output?.findings.length ? "findings" : "clear")) {
        throw new Error(`Review ${turnId} needs an explicit verdict and resolved review candidates.`);
      }
      return { entry, review: getThreadReviewService().importEntry(thread, entry, "replay") };
    },
    async readTurn(input, { turnId }) {
      const seen = new Set<string>();
      let before: string | undefined;
      do {
        const { replay } = await withAcpReplayReadScope(
          { caller: "internal-factory", resource: "data" },
          () => registry.readThread({
            ...identity(input), includeTurns: true, limit: 20, before, viewOnly: true,
            preserveAutomaticArchive: true, countsAsActivity: false, includeAccounting: false,
          }),
          { overrideCaller: true },
        );
        const entries = replay.entries.filter((entry) => entry.turn?.id === turnId);
        const status = entries.findLast((entry) => entry.turn?.status)?.turn?.status;
        const message = entries.findLast((entry) => entry.type === "message" && entry.role === "assistant");
        if (message?.type === "message" || status) return { status, text: message?.type === "message" ? message.text : undefined };
        before = replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined;
        if (!before || seen.has(before)) return undefined;
        seen.add(before);
      } while (seen.size < 10);
      throw new Error(`Could not locate Factory turn ${turnId}. Restore its evidence before continuing.`);
    },
  });
}
