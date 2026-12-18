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
} from "@pwragent/shared/contracts/thread-git-actions";
import {
  THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
  THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL,
  THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL,
  THREAD_GIT_SWITCH_BRANCH_CHANNEL,
} from "../../../shared/ipc";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import {
  remoteThreadGitActionRefusal,
  routeThreadGitAction,
  type ThreadGitActionsOwner,
  type ThreadGitActionThread,
} from "../../app-server/thread-git-actions-federation";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { isFederationWindowWebContents } from "../window";

/**
 * Runs a window's Git action where the thread's checkout is: here for this
 * instance's threads, on the owner for a peer's. The owner resolves the
 * checkout itself; nothing the renderer sends becomes a path.
 */
async function runThreadGitAction<T>(
  sender: Electron.WebContents | undefined,
  request: unknown,
  run: (owner: ThreadGitActionsOwner, thread: ThreadGitActionThread) => Promise<T>,
): Promise<T | ThreadGitActionRefusal> {
  const route = routeThreadGitAction(request, { fromFederationWindow: isFederationWindowWebContents(sender) });
  if (route.kind === "refused") return route.refusal;
  if (route.kind === "local") return await run(getDesktopBackendRegistry(), route.thread);
  const runtime = getDesktopFederationRuntime();
  const refused = remoteThreadGitActionRefusal(route.target, runtime);
  if (refused) return refused;
  return await run(runtime.remoteBackend(route.target), route.thread);
}

export function registerThreadGitActionsIpc(): void {
  unregisterThreadGitActionsIpc();
  ipcMain.handle(
    THREAD_GIT_SWITCH_BRANCH_CHANNEL,
    async (event, request: SwitchThreadBranchRequest): Promise<SwitchThreadBranchResponse> =>
      await runThreadGitAction(event?.sender, request, async (owner, thread): Promise<SwitchThreadBranchResponse> =>
        typeof request.branch === "string"
          ? await owner.switchThreadBranch({ ...thread, branch: request.branch })
          : { ok: false, reason: "invalid", message: "No branch was named." }),
  );
  ipcMain.handle(
    THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL,
    async (event, request: ReadThreadCommitPushPlanRequest): Promise<ReadThreadCommitPushPlanResponse> =>
      await runThreadGitAction(event?.sender, request, async (owner, thread) =>
        await owner.readThreadCommitPushPlan(thread)),
  );
  ipcMain.handle(
    THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL,
    async (event, request: DraftThreadCommitMessageRequest): Promise<DraftThreadCommitMessageResponse> =>
      await runThreadGitAction(event?.sender, request, async (owner, thread) =>
        await owner.draftThreadCommitMessage(thread)),
  );
  ipcMain.handle(
    THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
    async (event, request: CommitAndPushThreadRequest): Promise<CommitAndPushThreadResponse> => {
      const message = typeof request?.message === "string" ? request.message : "";
      const remote = typeof request?.remote === "string" ? request.remote : "";
      return await runThreadGitAction(event?.sender, request, async (owner, thread) =>
        await owner.commitAndPushThread({ ...thread, message, remote }));
    },
  );
}

export function unregisterThreadGitActionsIpc(): void {
  ipcMain.removeHandler(THREAD_GIT_SWITCH_BRANCH_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL);
  ipcMain.removeHandler(THREAD_GIT_COMMIT_AND_PUSH_CHANNEL);
}
