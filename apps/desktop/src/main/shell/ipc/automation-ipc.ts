import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import type {
  AutomationIdRequest,
  DraftAutomationPromptRequest,
  DraftAutomationPromptResponse,
  GetAutomationRunArtifactRequest,
  GetAutomationRunArtifactResponse,
  ListAutomationLoadIssuesResponse,
  AutomationSchedulingStatus,
  AutomationMutationResponse,
  CreateAutomationRequest,
  ListAutomationRunsRequest,
  ListAutomationRunsResponse,
  ListAutomationsRequest,
  ListAutomationsResponse,
  ListAutomationReplayCandidatesRequest,
  ListAutomationReplayCandidatesResponse,
  OpenAutomationRunWindowRequest,
  ReplayAutomationInboundRequest,
  RunAutomationNowResponse,
  UpdateAutomationRequest,
} from "@pwragent/shared/contracts/automations";
import type {
  SearchMessagingSendersRequest,
  SearchMessagingSendersResponse,
} from "@pwragent/shared/contracts/messaging";
import {
  AUTOMATIONS_OPEN_CHANNEL,
  AUTOMATIONS_READY_CHANNEL,
  AUTOMATIONS_LINK_CHANNEL,
  AUTOMATIONS_CREATE_CHANNEL,
  AUTOMATIONS_DELETE_CHANNEL,
  AUTOMATIONS_DRAFT_PROMPT_CHANNEL,
  AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL,
  AUTOMATIONS_LIST_CHANNEL,
  AUTOMATIONS_LIST_RUNS_CHANNEL,
  AUTOMATIONS_LOAD_ISSUES_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL,
  AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL,
  AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL,
  AUTOMATIONS_REPLAY_INBOUND_CHANNEL,
  AUTOMATION_RUN_WINDOW_OPEN_CHANNEL,
  AUTOMATIONS_SEARCH_SENDERS_CHANNEL,
  AUTOMATIONS_PAUSE_CHANNEL,
  AUTOMATIONS_RESUME_CHANNEL,
  AUTOMATIONS_RUN_NOW_CHANNEL,
  AUTOMATIONS_UPDATE_CHANNEL,
} from "../../../shared/ipc";
import {
  getDesktopAutomationService,
} from "../../automations/desktop-automation-service";
import { generateAutomationPromptDraft } from "../../app-server/automation-prompt-draft-service";
import { getDesktopMessagingRuntime } from "../../messaging/messaging-runtime";
import { createScratchProjectDirectory } from "../../app-server/scratch-projects";
import { showAutomationRunWindow } from "../automation-run-window";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { automationsWindowReady, showAutomationsWindow } from "../automations-window";
import { isLocalAutomationsWindowWebContents, isFactoryWindowWebContents, isLocalMainWindowWebContents } from "../window-channels";
import { requestOpenSettings } from "../window-open-settings";
import { sendFactoryUiCommand } from "../factory-command-bus";
import { factoryWindowWebContents, showFactoryWindow } from "../factory-window";
import type { AutomationsLink, AutomationsDestination } from "../../../shared/automations-window";

function handleLocalAutomation<T extends unknown[], R>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: T) => R,
) {
  ipcMain.handle(channel, (event, ...args: T) => {
    if (isFederationWindowWebContents(event.sender)) throw new Error("Open Automations on the owning instance.");
    return handler(event, ...args);
  });
}

function removeWindowHandlers() {
  ipcMain.removeHandler(AUTOMATIONS_OPEN_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_READY_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_LINK_CHANNEL);
}

export function registerAutomationIpcHandlers(): void {
  removeWindowHandlers();
  ipcMain.handle(AUTOMATIONS_OPEN_CHANNEL, (event, destination?: AutomationsDestination) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || !(isLocalMainWindowWebContents(event.sender) || isFactoryWindowWebContents(event.sender))) {
      throw new Error("Open Automations on the owning instance.");
    }
    showAutomationsWindow({ sourceWindow: BrowserWindow.fromWebContents(event.sender) }, destination);
  });
  ipcMain.handle(AUTOMATIONS_READY_CHANNEL, event => {
    if (event.senderFrame && event.senderFrame === event.sender.mainFrame && isLocalAutomationsWindowWebContents(event.sender)) {
      automationsWindowReady(event.sender);
    }
  });
  ipcMain.handle(AUTOMATIONS_LINK_CHANNEL, async (event, link: AutomationsLink) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || !isLocalAutomationsWindowWebContents(event.sender)) throw new Error("Open this link from Automations.");
    if (link === "messaging") return requestOpenSettings("messaging");
    if (link === "saved-prompts-stock" || link === "model-selectors") return requestOpenSettings("saved-prompts", link);
    const match = /^github\.com\/([^/#]+\/[^/#]+)#([1-9]\d*)$/i.exec(link.prKey);
    if (!match) throw new Error("This pull request cannot be opened in Factory.");
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    const openWindow = () => showFactoryWindow({ sourceWindow });
    if (factoryWindowWebContents()) openWindow();
    const result = await sendFactoryUiCommand({
      kind: "focus_item", args: { repository: match[1], prNumber: Number(match[2]) },
    }, { openWindow });
    if (!result?.ok) throw new Error(result?.error.message ?? "Factory did not open.");
  });
  ipcMain.removeHandler(AUTOMATIONS_LIST_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_LIST_CHANNEL,
    (_event, request?: ListAutomationsRequest): ListAutomationsResponse =>
      getDesktopAutomationService().list(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_LOAD_ISSUES_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_LOAD_ISSUES_CHANNEL,
    (): ListAutomationLoadIssuesResponse => ({
      issues: getDesktopAutomationService().getLoadIssues(),
    }),
  );

  ipcMain.removeHandler(AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL,
    (): AutomationSchedulingStatus => getDesktopAutomationService().getSchedulingStatus(),
  );

  ipcMain.removeHandler(AUTOMATIONS_CREATE_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_CREATE_CHANNEL,
    async (
      _event,
      request: CreateAutomationRequest,
    ): Promise<AutomationMutationResponse> =>
      await getDesktopAutomationService().create(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_UPDATE_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_UPDATE_CHANNEL,
    async (
      _event,
      request: UpdateAutomationRequest,
    ): Promise<AutomationMutationResponse> =>
      await getDesktopAutomationService().update(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_DELETE_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_DELETE_CHANNEL,
    async (
      _event,
      request: AutomationIdRequest,
    ): Promise<AutomationMutationResponse> =>
      await getDesktopAutomationService().delete(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_PAUSE_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_PAUSE_CHANNEL,
    async (
      _event,
      request: AutomationIdRequest,
    ): Promise<AutomationMutationResponse> =>
      await getDesktopAutomationService().pause(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_RESUME_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_RESUME_CHANNEL,
    async (
      _event,
      request: AutomationIdRequest,
    ): Promise<AutomationMutationResponse> =>
      await getDesktopAutomationService().resume(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_RUN_NOW_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_RUN_NOW_CHANNEL,
    async (
      _event,
      request: AutomationIdRequest,
    ): Promise<RunAutomationNowResponse> =>
      await getDesktopAutomationService().runNow(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL,
    // Allocates a fresh sandbox under the profile's Workspaces root
    // (~/.pwragent/profiles/<name>/projects) — the same allocator directory-less
    // threads use — so an automation gets a real cwd without touching a repo.
    async (): Promise<{ path: string }> => ({
      path: await createScratchProjectDirectory(),
    }),
  );

  ipcMain.removeHandler(AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL,
    async (
      _event,
      request: ListAutomationReplayCandidatesRequest,
    ): Promise<ListAutomationReplayCandidatesResponse> =>
      getDesktopAutomationService().listReplayCandidates(request, {
        fetchRecent: (params) =>
          getDesktopMessagingRuntime().fetchRecentPreviewMessages(params),
        supportsHistory: (provider) =>
          getDesktopMessagingRuntime().supportsPreviewHistory(provider),
      }),
  );

  ipcMain.removeHandler(AUTOMATION_RUN_WINDOW_OPEN_CHANNEL);
  handleLocalAutomation(
    AUTOMATION_RUN_WINDOW_OPEN_CHANNEL,
    async (
      event,
      request: OpenAutomationRunWindowRequest,
    ): Promise<{ opened: true }> => {
      showAutomationRunWindow(request, {
        sourceWindow: BrowserWindow.fromWebContents(event.sender) ?? undefined,
      });
      return { opened: true };
    },
  );

  ipcMain.removeHandler(AUTOMATIONS_REPLAY_INBOUND_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_REPLAY_INBOUND_CHANNEL,
    async (
      _event,
      request: ReplayAutomationInboundRequest,
    ): Promise<RunAutomationNowResponse> =>
      getDesktopAutomationService().replayInbound(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_SEARCH_SENDERS_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_SEARCH_SENDERS_CHANNEL,
    async (
      _event,
      request: SearchMessagingSendersRequest,
    ): Promise<SearchMessagingSendersResponse> =>
      getDesktopAutomationService().searchSenders(request, {
        searchDirectory: (params) =>
          getDesktopMessagingRuntime().searchDirectoryActors(params),
      }),
  );

  ipcMain.removeHandler(AUTOMATIONS_LIST_RUNS_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_LIST_RUNS_CHANNEL,
    (_event, request: ListAutomationRunsRequest): ListAutomationRunsResponse =>
      getDesktopAutomationService().listRuns(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL,
    async (
      _event,
      request: GetAutomationRunArtifactRequest,
    ): Promise<GetAutomationRunArtifactResponse> =>
      await getDesktopAutomationService().getRunArtifact(request),
  );

  ipcMain.removeHandler(AUTOMATIONS_DRAFT_PROMPT_CHANNEL);
  handleLocalAutomation(
    AUTOMATIONS_DRAFT_PROMPT_CHANNEL,
    async (
      _event,
      request: DraftAutomationPromptRequest,
    ): Promise<DraftAutomationPromptResponse> => {
      const registry = getDesktopBackendRegistry();
      return await generateAutomationPromptDraft({
        description: request.description,
        generate: (req) => registry.generateStructuredObject({
          ...req,
          helper: "automation_prompts",
        }),
      });
    },
  );
}

export function disposeAutomationIpcHandlers(): void {
  removeWindowHandlers();
  ipcMain.removeHandler(AUTOMATIONS_LIST_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_LOAD_ISSUES_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_CREATE_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_UPDATE_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_DELETE_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_PAUSE_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_RESUME_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_RUN_NOW_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_LIST_RUNS_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL);
  ipcMain.removeHandler(AUTOMATIONS_DRAFT_PROMPT_CHANNEL);
}
