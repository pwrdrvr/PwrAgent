import { ipcMain } from "electron";
import type {
  CommitAndPushThreadRequest,
  CommitAndPushThreadResponse,
  DraftThreadCommitMessageRequest,
  DraftThreadCommitMessageResponse,
  ReadThreadCommitPushPlanRequest,
  ReadThreadCommitPushPlanResponse,
  SwitchThreadBranchRequest,
  SwitchThreadBranchResponse,
  ThreadGitActionRefusal,
  ThreadGitActionTarget,
} from "@pwragent/shared/contracts/thread-git-actions";
import {
  THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
  THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL,
  THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL,
  THREAD_GIT_SWITCH_BRANCH_CHANNEL,
} from "../../../shared/ipc";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { isFederationWindowWebContents } from "../window";

/**
 * Refuses what this instance cannot answer: a federation window shows another
 * machine's threads, whose checkouts are not here, and a request without a
 * thread names no checkout. The owner resolves the checkout itself; nothing
 * the renderer sends becomes a path.
 */
function refusal(
  sender: Electron.WebContents | undefined,
  request: Partial<ThreadGitActionTarget> | undefined,
): ThreadGitActionRefusal | undefined {
  if (isFederationWindowWebContents(sender)) {
    return { ok: false, reason: "no_checkout", message: "Git actions run on the machine that owns the thread." };
  }
  if (typeof request?.backend !== "string" || typeof request.threadId !== "string" || !request.threadId) {
    return { ok: false, reason: "invalid", message: "No thread was named." };
  }
  return undefined;
}

export function registerThreadGitActionsIpc(): void {
  unregisterThreadGitActionsIpc();
  ipcMain.handle(
    THREAD_GIT_SWITCH_BRANCH_CHANNEL,
    async (event, request: SwitchThreadBranchRequest): Promise<SwitchThreadBranchResponse> => {
      const refused = refusal(event?.sender, request);
      if (refused) return refused;
      if (typeof request.branch !== "string") return { ok: false, reason: "invalid", message: "No branch was named." };
      return await getDesktopBackendRegistry().switchThreadBranch({
        backend: request.backend,
        threadId: request.threadId,
        branch: request.branch,
      });
    },
  );
  ipcMain.handle(
    THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL,
    async (event, request: ReadThreadCommitPushPlanRequest): Promise<ReadThreadCommitPushPlanResponse> => {
      const refused = refusal(event?.sender, request);
      if (refused) return refused;
      return await getDesktopBackendRegistry().readThreadCommitPushPlan({
        backend: request.backend,
        threadId: request.threadId,
      });
    },
  );
  ipcMain.handle(
    THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL,
    async (event, request: DraftThreadCommitMessageRequest): Promise<DraftThreadCommitMessageResponse> => {
      const refused = refusal(event?.sender, request);
      if (refused) return refused;
      return await getDesktopBackendRegistry().draftThreadCommitMessage({
        backend: request.backend,
        threadId: request.threadId,
      });
    },
  );
  ipcMain.handle(
    THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
    async (event, request: CommitAndPushThreadRequest): Promise<CommitAndPushThreadResponse> => {
      const refused = refusal(event?.sender, request);
      if (refused) return refused;
      return await getDesktopBackendRegistry().commitAndPushThread({
        backend: request.backend,
        threadId: request.threadId,
        message: typeof request.message === "string" ? request.message : "",
        remote: typeof request.remote === "string" ? request.remote : "",
      });
    },
  );
}

export function unregisterThreadGitActionsIpc(): void {
  ipcMain.removeHandler(THREAD_GIT_SWITCH_BRANCH_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_COMMIT_AND_PUSH_CHANNEL);
}
