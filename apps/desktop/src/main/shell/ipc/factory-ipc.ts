import type {
  FactoryMergeRequest, FactoryPullRequestAction, FactoryProjectsBatchRequest,
  FactoryMergeResult, FactoryReadyResult, FactoryProjectsBatchResult,
  FactoryQueueSnoozeRecord, FactoryQueueSnoozeRequest, FactoryQueueUnsnoozeRequest,
} from "@pwragent/shared/factory-proof";
import type { FactoryAdmission } from "@pwragent/owner-core/factory-admission";
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { isFactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type {
  FactoryControlThreadContinuationRequest,
  FactoryControlThreadContinuationResult,
} from "@pwragent/shared/factory-continuation";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryRemotePrSearchResult,
} from "@pwragent/shared/factory-projection";
import type {
  FactoryReadFederationPoliciesRequest,
  FactoryReadFederationPoliciesResponse,
  FactorySetPeerAutopilotModeResponse,
  FactoryViewerSetPeerAutopilotModeRequest,
  FactoryViewerSetRefineryHostRequest,
  FactoryViewerSetRefineryHostResponse,
} from "@pwragent/shared/factory-refinery";
import type {
  FactoryAdvanceLocalStepRequestPayload,
  FactoryAdvanceLocalStepResultPayload,
  FactoryLaunchUxActionRequestPayload,
  FactoryLaunchUxActionResultPayload,
  FactoryProjectSetupRequest,
  FactoryProjectSetupSnapshot,
  FactoryListProjectSkillsRequestPayload,
  FactoryLocalItem,
  FactoryWorkflowRun,
  FactoryOpenLocalPrRequestPayload,
  FactoryOpenLocalPrResultPayload,
  FactoryPublicationHandbackRequest,
  FactoryPublicationHandbackResponse,
  FactoryProjectSkillsResponse,
  FactoryReadLocalItemsRequest,
  FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_MERGE_PR_CHANNEL,
  FACTORY_LIST_SNOOZES_CHANNEL,
  FACTORY_SNOOZE_PR_CHANNEL,
  FACTORY_UNSNOOZE_PR_CHANNEL,
  FACTORY_READY_PR_CHANNEL,
  FACTORY_PROJECTS_BATCH_CHANNEL,
  FACTORY_REMOTE_PR_SEARCH_CHANNEL,
  FACTORY_OPEN_WINDOW_CHANNEL,
  FACTORY_OPEN_SETTINGS_CHANNEL,
  FACTORY_READ_SETTINGS_RETURN_CHANNEL,
  FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL,
  FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL,
  FACTORY_SELECT_DREAMING_CHANNEL,
  FACTORY_SETTINGS_RESTORE_READY_CHANNEL,
  FACTORY_ADMISSION_CHANNEL,
  FACTORY_AUTOPILOT_CHANNEL,
  FACTORY_DELIVERY_LOOP_CHANNEL,
  FACTORY_FLEET_CHANNEL,
  FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL,
  FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL,
  FACTORY_LANDING_CHANNEL,
  FACTORY_READ_STAGE_HISTORY_CHANNEL,
  FACTORY_OPEN_THREAD_CHANNEL,
  FACTORY_PROJECT_READ_CHANNEL,
  FACTORY_PROJECTS_CHANNEL,
  FACTORY_UI_COMMAND_RESULT_CHANNEL,
  FACTORY_READ_LOCAL_ITEMS_CHANNEL,
  FACTORY_ADVANCE_LOCAL_STEP_CHANNEL,
  FACTORY_LAUNCH_UX_ACTION_CHANNEL,
  FACTORY_OPEN_LOCAL_PR_CHANNEL,
  FACTORY_PUBLICATION_HANDBACK_CHANNEL,
  FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL,
  FACTORY_LIST_PROJECT_SKILLS_CHANNEL,
  FACTORY_PROJECT_SETUP_CHANNEL,
  FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_PORTFOLIOS_CHANNEL,
  FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_FEDERATION_POLICIES_CHANNEL,
  FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL,
  FACTORY_SET_REFINERY_HOST_CHANNEL,
} from "../../../shared/ipc";
import { getFactoryOwner } from "../../federation/owner-access";
import { resolveFactoryUiCommand } from "../factory-command-bus";
import {
  factoryDestinationSettingsRoute,
  factoryTrackerSettingsRoute,
  parseFactoryConnectTracker,
  parseFactoryReturnState,
  parseFactorySettingsDestination,
} from "@pwragent/shared/factory-settings-return";
import { createFactorySettingsReturnStore } from "../factory-settings-return";
import { factoryWindowWebContents, showFactoryWindow } from "../factory-window";
import { requestOpenSettings } from "../window-open-settings";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { primaryMainWindowWebContents } from "../primary-main-window";
import { federationTargetForChannelSubscriber, isFactoryWindowWebContents, isLocalMainWindowWebContents, isLocalUsageWindowWebContents } from "../window-channels";
import { requestShowThread } from "../window-show-thread";

const channels = [
  FACTORY_MERGE_PR_CHANNEL,
  FACTORY_LIST_SNOOZES_CHANNEL,
  FACTORY_SNOOZE_PR_CHANNEL,
  FACTORY_UNSNOOZE_PR_CHANNEL,
  FACTORY_READY_PR_CHANNEL,
  FACTORY_PROJECTS_BATCH_CHANNEL,
  FACTORY_REMOTE_PR_SEARCH_CHANNEL,
  FACTORY_OPEN_WINDOW_CHANNEL,
  FACTORY_OPEN_SETTINGS_CHANNEL,
  FACTORY_READ_SETTINGS_RETURN_CHANNEL,
  FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL,
  FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL,
  FACTORY_ADMISSION_CHANNEL,
  FACTORY_AUTOPILOT_CHANNEL,
  FACTORY_DELIVERY_LOOP_CHANNEL,
  FACTORY_FLEET_CHANNEL,
  FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL,
  FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL,
  FACTORY_LANDING_CHANNEL,
  FACTORY_PROJECT_READ_CHANNEL,
  FACTORY_PROJECTS_CHANNEL,
  FACTORY_READ_STAGE_HISTORY_CHANNEL,
  FACTORY_OPEN_THREAD_CHANNEL,
  FACTORY_UI_COMMAND_RESULT_CHANNEL,
  FACTORY_READ_LOCAL_ITEMS_CHANNEL,
  FACTORY_ADVANCE_LOCAL_STEP_CHANNEL,
  FACTORY_LAUNCH_UX_ACTION_CHANNEL,
  FACTORY_OPEN_LOCAL_PR_CHANNEL,
  FACTORY_PUBLICATION_HANDBACK_CHANNEL,
  FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL,
  FACTORY_LIST_PROJECT_SKILLS_CHANNEL,
  FACTORY_PROJECT_SETUP_CHANNEL,
  FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_PORTFOLIOS_CHANNEL,
  FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_FEDERATION_POLICIES_CHANNEL,
  FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL,
  FACTORY_SET_REFINERY_HOST_CHANNEL,
];

function isTopFrame(event: IpcMainInvokeEvent): boolean {
  return !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
}

function isLocalMainWindow(event: IpcMainInvokeEvent): boolean {
  return isTopFrame(event)
    && !federationTargetForChannelSubscriber(event.sender)
    && !isFederationWindowWebContents(event.sender)
    && isLocalMainWindowWebContents(event.sender);
}

function isLocalFactoryWindow(event: IpcMainInvokeEvent): boolean {
  return isTopFrame(event)
    && !federationTargetForChannelSubscriber(event.sender)
    && !isFederationWindowWebContents(event.sender)
    && isFactoryWindowWebContents(event.sender);
}

export function isLocalFactoryOperator(event: IpcMainInvokeEvent): boolean {
  return isTopFrame(event)
    && !federationTargetForChannelSubscriber(event.sender)
    && !isFederationWindowWebContents(event.sender)
    && (isLocalMainWindowWebContents(event.sender) || isFactoryWindowWebContents(event.sender));
}

// One profile, one Factory window: the Settings detour's way back is global.
const settingsReturn = createFactorySettingsReturnStore();

function requireFactoryWindow(event: IpcMainInvokeEvent): void {
  if (!isLocalFactoryWindow(event)) {
    throw new Error("Open the Factory window in this profile.");
  }
}

export function registerFactoryIpcHandlers(
  owner: {
    readFactoryProject(request: unknown): Promise<FactoryProjectProjection>;
    mergeFactoryPullRequest?(request: FactoryMergeRequest): Promise<FactoryMergeResult>;
    markFactoryPullRequestReady?(request: FactoryPullRequestAction): Promise<FactoryReadyResult>;
    readFactoryProjectsBatch?(request: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult>;
    searchFactoryRemotePullRequests?(request: unknown): Promise<FactoryRemotePrSearchResult>;
    listFactoryQueueSnoozes?(): Promise<FactoryQueueSnoozeRecord[]>;
    snoozeFactoryPullRequest?(request: FactoryQueueSnoozeRequest): Promise<FactoryQueueSnoozeRecord>;
    unsnoozeFactoryPullRequest?(request: FactoryQueueUnsnoozeRequest): Promise<{ removed: boolean }>;
    readFactoryStageHistory?(backend: FactoryWorkflowRun["backend"], threadId: string): Promise<FactoryWorkflowRun | undefined>;
    listFactoryProjects(includePinned?: boolean): Promise<FactoryProjectOption[]>;
    readFactoryLocalItems?(request: FactoryReadLocalItemsRequest): Promise<FactoryLocalItem[]>;
    advanceFactoryLocalStep?(request: FactoryAdvanceLocalStepRequestPayload): Promise<FactoryAdvanceLocalStepResultPayload>;
    approveFactoryLaunch?(request: FactoryAdvanceLocalStepRequestPayload): Promise<FactoryAdvanceLocalStepResultPayload>;
    runFactoryLaunchUxAction?(request: FactoryLaunchUxActionRequestPayload): Promise<FactoryLaunchUxActionResultPayload>;
    openFactoryLocalPullRequest?(request: FactoryOpenLocalPrRequestPayload): Promise<FactoryOpenLocalPrResultPayload>;
    factoryPublicationHandback?(request: FactoryPublicationHandbackRequest): Promise<FactoryPublicationHandbackResponse>;
    controlFactoryThreadContinuation?(request: FactoryControlThreadContinuationRequest): Promise<FactoryControlThreadContinuationResult>;
    listFactoryProjectSkills?(request: FactoryListProjectSkillsRequestPayload): Promise<FactoryProjectSkillsResponse>;
    factoryProjectSetup?(request: FactoryProjectSetupRequest): Promise<FactoryProjectSetupSnapshot>;
    readFactoryWorkflowLibrary?(): Promise<FactoryWorkflowLibrarySnapshot>;
    readFactoryPortfolios?(): Promise<import("@pwragent/shared/factory-portfolio").DreamingPortfolios>;
    saveFactoryWorkflowLibrary?(library: FactoryWorkflowLibrarySnapshot): Promise<FactoryWorkflowLibrarySnapshot>;
    readFactoryFederationPolicies?(
      request: FactoryReadFederationPoliciesRequest,
    ): Promise<FactoryReadFederationPoliciesResponse>;
    setFactoryPeerAutopilotMode?(
      request: FactoryViewerSetPeerAutopilotModeRequest,
    ): Promise<FactorySetPeerAutopilotModeResponse>;
    setFactoryRefineryHost?(
      request: FactoryViewerSetRefineryHostRequest,
    ): Promise<FactoryViewerSetRefineryHostResponse>;
  },
  admission?: Pick<FactoryAdmission, "command">,
  landing?: false | ((request: unknown) => Promise<unknown>),
  autopilot?: false | ((request: unknown) => Promise<unknown>),
  deliveryLoop?: false | ((request: unknown) => Promise<unknown>),
  readLinearScopeOptions?: false | ((teamKey?: unknown) => Promise<unknown>),
  readAtlassianScopeOptions?: false | ((site?: unknown) => Promise<unknown>),
  fleet?: false | ((request: unknown) => Promise<unknown>),
): void {
  disposeFactoryIpcHandlers();
  ipcMain.handle(FACTORY_OPEN_WINDOW_CHANNEL, (event, destination: unknown) => {
    const savingsLink = destination === "dreaming" && isTopFrame(event) && isLocalUsageWindowWebContents(event.sender);
    if (!savingsLink && !isLocalMainWindow(event)) {
      throw new Error("Open Factory from the local sidebar.");
    }
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    showFactoryWindow({ sourceWindow });
    if (destination !== "dreaming") return;
    const contents = factoryWindowWebContents();
    if (!contents) return;
    const select = () => {
      if (factoryWindowWebContents() === contents) contents.send(FACTORY_SELECT_DREAMING_CHANNEL);
    };
    if (contents.isLoadingMainFrame()) contents.once("did-finish-load", select);
    else select();
  });
  ipcMain.handle(FACTORY_OPEN_SETTINGS_CHANNEL, (event, request: unknown) => {
    requireFactoryWindow(event);
    const record = request && typeof request === "object" ? request as Record<string, unknown> : {};
    const destination = parseFactorySettingsDestination(record.destination);
    if (destination) {
      // No way back to hold: drop any older Connect detour so Settings does not
      // show a "Connecting …" bar for a page that is not about that tracker.
      settingsReturn.dismiss();
      const route = factoryDestinationSettingsRoute(destination);
      requestOpenSettings(route.section, route.subsection);
      return;
    }
    const tracker = parseFactoryConnectTracker(record.tracker);
    const returnState = parseFactoryReturnState(record.returnState);
    if (!tracker || !returnState) throw new Error("Choose a tracker to connect.");
    settingsReturn.begin({ ...returnState, tracker });
    const route = factoryTrackerSettingsRoute(tracker);
    requestOpenSettings(route.section, route.subsection);
  });
  ipcMain.handle(FACTORY_READ_SETTINGS_RETURN_CHANNEL, (event) => {
    if (!isLocalMainWindow(event)) {
      throw new Error("Factory's way back is shown in the local main window.");
    }
    return settingsReturn.pending() ?? null;
  });
  ipcMain.handle(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, (event, returnToFactory: unknown) => {
    if (!isLocalMainWindow(event)) {
      throw new Error("Return to Factory from the local main window.");
    }
    if (returnToFactory !== true) {
      settingsReturn.dismiss();
      return;
    }
    if (!settingsReturn.complete()) return;
    // Raises the open Factory window, or reopens it. A reopened window takes
    // the place on mount. Raising an open window fires no renderer focus event
    // when Chromium already thinks it is focused, so tell that window directly.
    const openFactory = factoryWindowWebContents();
    showFactoryWindow({ sourceWindow: BrowserWindow.fromWebContents(event.sender) });
    openFactory?.send(FACTORY_SETTINGS_RESTORE_READY_CHANNEL);
  });
  ipcMain.handle(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, (event) => {
    requireFactoryWindow(event);
    return settingsReturn.takeRestore() ?? null;
  });
  ipcMain.handle(FACTORY_ADMISSION_CHANNEL, (event, request: unknown) => {
    if (!isLocalMainWindow(event)) {
      throw new Error("Factory admission is available to this profile's local operator.");
    }
    if (!admission) throw new Error("Factory requires an active owner profile.");
    return admission.command(request);
  });
  ipcMain.handle(FACTORY_AUTOPILOT_CHANNEL, (event, request: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory Autopilot is available to this profile's local operator.");
    }
    if (!autopilot) throw new Error("Factory Autopilot requires an active owner profile.");
    return autopilot(request);
  });
  ipcMain.handle(FACTORY_DELIVERY_LOOP_CHANNEL, (event, request: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory delivery loop is available to this profile's local operator.");
    }
    if (!deliveryLoop) throw new Error("Factory delivery loop requires an active owner profile.");
    return deliveryLoop(request);
  });
  ipcMain.handle(FACTORY_FLEET_CHANNEL, (event, request: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory machines are available to this profile's local operator.");
    }
    if (!fleet) throw new Error("Factory machines require an active owner profile.");
    return fleet(request);
  });
  ipcMain.handle(FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL, (event, teamKey?: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Linear scope options are available to this profile's local operator.");
    }
    return readLinearScopeOptions ? readLinearScopeOptions(teamKey) : {};
  });
  ipcMain.handle(FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL, (event, site?: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Atlassian scope options are available to this profile's local operator.");
    }
    return readAtlassianScopeOptions ? readAtlassianScopeOptions(site) : {};
  });
  ipcMain.handle(FACTORY_LANDING_CHANNEL, (event, request: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory landing is available to this profile's local operator.");
    }
    if (!landing) throw new Error("Factory landing requires an active owner profile.");
    return landing(request);
  });
  for (const [channel, method] of [
    [FACTORY_MERGE_PR_CHANNEL, "mergeFactoryPullRequest"],
    [FACTORY_READY_PR_CHANNEL, "markFactoryPullRequestReady"],
    [FACTORY_PROJECTS_BATCH_CHANNEL, "readFactoryProjectsBatch"],
    [FACTORY_REMOTE_PR_SEARCH_CHANNEL, "searchFactoryRemotePullRequests"],
    [FACTORY_SNOOZE_PR_CHANNEL, "snoozeFactoryPullRequest"],
    [FACTORY_UNSNOOZE_PR_CHANNEL, "unsnoozeFactoryPullRequest"],
    [FACTORY_READ_LOCAL_ITEMS_CHANNEL, "readFactoryLocalItems"],
    [FACTORY_ADVANCE_LOCAL_STEP_CHANNEL, "advanceFactoryLocalStep"],
    [FACTORY_OPEN_LOCAL_PR_CHANNEL, "openFactoryLocalPullRequest"],
    [FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL, "controlFactoryThreadContinuation"],
    [FACTORY_LIST_PROJECT_SKILLS_CHANNEL, "listFactoryProjectSkills"],
    [FACTORY_PROJECT_SETUP_CHANNEL, "factoryProjectSetup"],
    [FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL, "saveFactoryWorkflowLibrary"],
    [FACTORY_READ_FEDERATION_POLICIES_CHANNEL, "readFactoryFederationPolicies"],
    [FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, "setFactoryPeerAutopilotMode"],
    [FACTORY_SET_REFINERY_HOST_CHANNEL, "setFactoryRefineryHost"],
  ] as const) {
    ipcMain.handle(channel, (event, request) => {
      if (!isLocalFactoryOperator(event)) {
        throw new Error("Factory actions require the local operator window.");
      }
      if (method === "advanceFactoryLocalStep" && request?.approval !== undefined) {
        if (request.instanceId || !owner.approveFactoryLaunch) throw new Error("Approve on the owning machine.");
        return owner.approveFactoryLaunch(request);
      }
      if (!owner[method]) throw new Error("Factory requires an active owner profile.");
      return owner[method](request);
    });
  }
  ipcMain.handle(FACTORY_LAUNCH_UX_ACTION_CHANNEL, (event, request: FactoryLaunchUxActionRequestPayload) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory UX actions require the local operator window.");
    }
    if (request?.instanceId || !owner.runFactoryLaunchUxAction) {
      throw new Error("Approve Factory UX actions on the owning machine.");
    }
    return owner.runFactoryLaunchUxAction(request);
  });
  ipcMain.handle(FACTORY_PUBLICATION_HANDBACK_CHANNEL, (event, request: unknown) => {
    requireFactoryWindow(event);
    if (!request || typeof request !== "object") {
      throw new Error("Invalid publication handback request.");
    }
    if ("instanceId" in request && (request as { instanceId?: unknown }).instanceId) {
      throw new Error("Hand back publication on the owning machine.");
    }
    if (!owner.factoryPublicationHandback) throw new Error("Factory requires an active owner profile.");
    return owner.factoryPublicationHandback(request as FactoryPublicationHandbackRequest);
  });
  ipcMain.handle(FACTORY_READ_PORTFOLIOS_CHANNEL, (event) => {
    if (!isLocalFactoryOperator(event)) throw new Error("Factory actions require the local operator window.");
    if (!owner.readFactoryPortfolios) throw new Error("Factory requires an active owner profile.");
    return owner.readFactoryPortfolios();
  });
  ipcMain.handle(FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL, (event) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory actions require the local operator window.");
    }
    if (!owner.readFactoryWorkflowLibrary) return { workflows: [], snippets: [], assignments: {} };
    return owner.readFactoryWorkflowLibrary();
  });
  ipcMain.handle(FACTORY_LIST_SNOOZES_CHANNEL, (event) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory actions require the local operator window.");
    }
    if (!owner.listFactoryQueueSnoozes) return [];
    return owner.listFactoryQueueSnoozes();
  });
  ipcMain.handle(FACTORY_PROJECT_READ_CHANNEL, (event, request: unknown) => {
    if (!isLocalFactoryOperator(event)) {
      throw new Error("Factory evidence is available to this profile's local operator.");
    }
    return owner.readFactoryProject(request);
  });
  ipcMain.handle(FACTORY_PROJECTS_CHANNEL, (event) => {
    requireFactoryWindow(event);
    return owner.listFactoryProjects(true);
  });
  ipcMain.handle(FACTORY_READ_STAGE_HISTORY_CHANNEL, (event, reference: unknown) => {
    requireFactoryWindow(event);
    const ref = typeof reference === "string" && reference.length <= 1024 ? parseThreadUrl(reference) : undefined;
    if (!ref?.backend || ref.profile || (ref.instanceId && ref.instanceId !== getFactoryOwner().localFederationInstanceId())) {
      throw new Error("Open stage history on the machine that owns this local thread.");
    }
    if (!owner.readFactoryStageHistory) throw new Error("Stage history requires an active owner profile.");
    return owner.readFactoryStageHistory(ref.backend, ref.threadId);
  });
  ipcMain.handle(FACTORY_OPEN_THREAD_CHANNEL, (event, reference: unknown) => {
    requireFactoryWindow(event);
    const ref = typeof reference === "string" && reference.length <= 1024 ? parseThreadUrl(reference) : undefined;
    if (!ref?.backend || ref.profile) throw new Error("This evidence has no valid PwrAgent thread link.");
    let localInstanceId: string | undefined;
    if (ref.instanceId) {
      try {
        localInstanceId = getFactoryOwner().localFederationInstanceId();
      } catch {
        localInstanceId = undefined;
      }
    }
    const remoteInstanceId = ref.instanceId && ref.instanceId !== localInstanceId ? ref.instanceId : undefined;
    const target = primaryMainWindowWebContents();
    const routed = target && requestShowThread({
      backend: ref.backend,
      threadId: ref.threadId,
      ...(ref.messageId ? { messageId: ref.messageId } : {}),
      ...(remoteInstanceId ? { federationTarget: { scope: "remote", instanceId: remoteInstanceId } } : {}),
    }, { preferWebContents: target, requirePreferred: true });
    if (!routed) throw new Error("Open the main PwrAgent window to view this thread.");
  });
  ipcMain.handle(FACTORY_UI_COMMAND_RESULT_CHANNEL, (event, result: unknown) => {
    if (!isLocalFactoryWindow(event)) return;
    if (!isFactoryUiCommandResult(result)) return;
    resolveFactoryUiCommand({ senderId: event.sender.id, result });
  });
}

export function disposeFactoryIpcHandlers(): void {
  for (const channel of channels) ipcMain.removeHandler(channel);
}
