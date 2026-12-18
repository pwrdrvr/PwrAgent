import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { resolveStepPromptText } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { getExistingDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { getThreadReviewService } from "../thread-reviews/thread-review-runtime";
import { createFactoryLaunchReview } from "./factory-launch-review";
import type { FactoryLaunchSpend, LaunchReviewPorts } from "./factory-launch-review-ports";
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
) {
  async function backendForModel(model: string) {
    const matches = (await registry.listBackends()).backends.filter((entry) =>
      entry.available && entry.launchpadOptions?.models?.some((candidate) => candidate.id === model));
    if (matches.length !== 1) throw new Error(`Select one unambiguous provider for ${model} in Factory settings.`);
    return matches[0]!.kind;
  }
  async function guard(input: FactoryLaunchInput, model: string, provider = input.backend) {
    if (await backendForModel(model) !== provider) {
      throw new Error(`The provider for ${model} changed. Confirm the execution plan.`);
    }
    if (await registry.resolveThreadWorkspaceCwd(input.backend, input.threadId) !== input.worktreePath) {
      throw new Error("The implementing thread no longer owns this worktree.");
    }
    await input.authorize();
  }
  return createFactoryLaunchReview({
    evidenceDir, ...spend, backendForModel, inspect: inspectLaunchReview, verifySignedRange: verifyLaunchSignatures,
    async listSkills(input) {
      const cwd = input.worktreePath;
      const { data } = await registry.listSkills({ ...identity(input), cwd, cwds: [cwd], catalog: "skills", refresh: true });
      return data.flatMap((row) => !row.cwd || row.cwd === cwd ? row.skills : []);
    },
    savedPrompt(input) {
      const snippets = getExistingDesktopConfigStore()?.read("factory").workflowLibrary?.snippets ?? [];
      const resolved = resolveStepPromptText(input.step, input.ownerProjectKey, snippets);
      return resolved.text;
    },
    async startTurn(input, { id, prompt, model, repair }) {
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
      }, () => guard(input, model));
      if (started.status !== "started") throw new Error("Factory turn was not admitted at the checkpoint.");
      return { turnId: started.turnId };
    },
    async startReview(input, request) {
      const investigation = input.item.run?.done.find((row) => row.stepId === "investigate");
      if (!investigation?.turnId || investigation.policyKey !== input.policyKey || investigation.headOid !== input.headOid
        || investigation.baseOid !== input.baseOid || !request.model) {
        throw new Error("Complete the saved investigation at the current branch and base before review.");
      }
      return registry.startFactoryLaunchReview(request, {
        headOid: input.headOid, baseOid: input.baseOid, investigationTurnId: investigation.turnId,
        authorize: () => guard(input, request.model!, request.reviewBackend),
      });
    },
    async readReview(input, { turnId }) {
      const thread = identity(input);
      const overlay = await getDesktopOverlayStore().getThreadOverlayState(thread);
      const entry = overlay?.managedReviewEntries?.find((item) => item.id === `managed-review:${turnId}:result`);
      if (!entry) return undefined;
      return { entry, review: getThreadReviewService().importEntry(thread, entry, "replay") };
    },
    async readTurn(input, { turnId }) {
      const { replay } = await registry.readThread({
        ...identity(input), includeTurns: true, limit: 2, viewOnly: true,
        preserveAutomaticArchive: true, countsAsActivity: false, includeAccounting: false,
      });
      const message = replay.entries.findLast((entry) => entry.type === "message" && entry.role === "assistant"
        && entry.turn?.id === turnId);
      return message?.type === "message" ? { status: message.turn?.status, text: message.text } : undefined;
    },
  });
}
