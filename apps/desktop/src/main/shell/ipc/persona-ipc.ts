import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { backendDefaultModel, backendDefaultReasoningEffort } from "@pwragent/shared/model-defaults";
import type {
  PersonaDirectory,
  PersonaDispatchRequest,
  PersonaDispatchResult,
  PersonaMutation,
  PersonaPromptOption,
} from "@pwragent/shared/persona-directory";
import type {
  SetupProposalDecisionInput,
  SetupProposalOperator,
} from "@pwragent/shared/setup-proposal";
import { SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL } from "../../../shared/ipc";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getDesktopAppServerService } from "../../app-server/desktop-app-server-service";
import {
  describeTasks,
  describeWorkers,
  preparePersonaMutationWithPrompts,
  resolveConfigurableRoleTools,
  resolveRoleInstructions,
} from "../../assigned-agents/persona-directory";
import { getDesktopAutomationService } from "../../automations/desktop-automation-service";
import { FederatedSetupProposals } from "../../factory/federated-setup-proposals";
import { factoryWorkerGrants } from "../../factory/factory-worker-grants";
import { defaultInstanceLabel } from "../../federation/federation-instance-label";
import { existingFactoryOwner, getSetupProposalsOwner } from "../../federation/owner-access";
import { getMainLogger } from "../../log";
import { resolvePwragentRoot } from "../../profile";
import { PromptTemplateService } from "../../saved-prompts/prompt-template-service";
import { getDesktopConfigStore } from "../../settings/desktop-settings-singleton";
import { manageDesktopAgentPresets } from "../../storage/desktop-agent-presets";
import {
  federationTargetForChannelSubscriber,
  isLocalAutomationsWindowWebContents,
  isLocalMainWindowWebContents,
  isMainWindowWebContents,
  subscribersForChannel,
} from "../window-channels";

const SETUP_PROPOSALS_EVENT_CONSUMER_ID = "setup-proposals-watch";
const log = getMainLogger("pwragent:setup-proposals-ipc");

function local(contents: WebContents) {
  return isLocalMainWindowWebContents(contents) || isLocalAutomationsWindowWebContents(contents);
}

function operator(event: IpcMainInvokeEvent) {
  if (!local(event.sender) || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Use the local operator window.");
  }
  const registry = getDesktopBackendRegistry();
  registry.assertOwnerAdmission();
  return registry;
}

/**
 * Operator window guard for Setup Proposals: allows this machine's main /
 * Automations windows and authenticated Federation viewer windows (main frame
 * only). Never exposes Setup Proposal decisions to auxiliary windows,
 * subframes, webviews, or Agents.
 */
function setupOperatorWindow(event: IpcMainInvokeEvent) {
  const allowed = isMainWindowWebContents(event.sender)
    || isLocalAutomationsWindowWebContents(event.sender);
  if (!allowed || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Use an operator window.");
  }
  return federationTargetForChannelSubscriber(event.sender);
}

function windowSeesSetupOwner(contents: WebContents, ownerInstanceId?: string): boolean {
  const windowTarget = federationTargetForChannelSubscriber(contents);
  if (!windowTarget) return true;
  return ownerInstanceId !== undefined && windowTarget.instanceId === ownerInstanceId;
}

function invalidate(
  channel: "personas:changed" | typeof SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL,
  ownerInstanceId?: string,
) {
  if (channel === SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL) {
    const notified = new Set<WebContents>();
    for (const contents of subscribersForChannel(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL)) {
      if (!contents.isDestroyed() && windowSeesSetupOwner(contents, ownerInstanceId)) {
        contents.send(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL);
        notified.add(contents);
      }
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !notified.has(window.webContents)
        && (isMainWindowWebContents(window.webContents) || isLocalAutomationsWindowWebContents(window.webContents))
        && windowSeesSetupOwner(window.webContents, ownerInstanceId)) {
        window.webContents.send(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL);
      }
    }
    return;
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && local(window.webContents)) window.webContents.send(channel);
  }
}

async function directory(event: IpcMainInvokeEvent, input?: PersonaMutation): Promise<PersonaDirectory> {
  const registry = operator(event);
  const [projects, catalog] = await Promise.all([
    getDesktopAppServerService().listLocalFactoryProjects(true),
    registry.listBackends(),
  ]);
  if (operator(event) !== registry) throw new Error("Owner changed");
  const assignedAgents = registry.assignedAgents;
  const store = assignedAgents?.store;
  if (!store || !assignedAgents) throw new Error("Assigned roles unavailable");
  subscribeAssignedAgents(assignedAgents);
  // Run pending delivery recovery in the background so UI reads never stall on queued wakeups.
  void assignedAgents.recoverPendingDeliveries(() => invalidate("personas:changed")).catch(() => undefined);
  const localProjects = projects.filter(project => !project.remoteOnly);
  const keys = localProjects.map(project => project.key);
  const root = resolvePwragentRoot();
  const promptService = new PromptTemplateService(root);
  const availableTools = resolveConfigurableRoleTools();
  const allowedGrantTools = new Set(availableTools.map((tool) => tool.name));

  let snapshot = store.directory();
  if (input) {
    const change = await preparePersonaMutationWithPrompts({
      input,
      roles: snapshot.roles,
      projects: keys,
      allowedGrantTools,
      promptService,
      isRoleWritable: (roleId) => store.isRoleWritable(roleId),
    });
    store.changeRole(change.definition, change.previous, change.remove);
    invalidate("personas:changed");
    if (change.remove && change.previous) await registry.purgeRoleKnowledge(change.previous.id);
    snapshot = store.directory();
  }

  const promptCatalog = await promptService.catalog();
  const prompts: PersonaPromptOption[] = promptCatalog.prompts.map((item) => ({
    name: item.name,
    ...(item.description ? { description: item.description } : {}),
    scope: item.scope,
    version: item.version ?? "",
    body: item.body,
  }));
  const promptMap = new Map(prompts.map((item) => [item.name, item]));
  const roleInstructions = await resolveRoleInstructions(root, snapshot.roles, promptMap);

  const backend = catalog.backends.find(entry => entry.available && backendDefaultModel(entry));
  const model = backendDefaultModel(backend);
  const summaries = getDesktopAutomationService().buildThreadSummaries();
  const automations = Object.values(summaries).flatMap(summary => summary?.automations ?? []);
  const workers = describeWorkers({
    ...snapshot, automations, summary: ref => registry.getCachedNavigationThread(ref),
  });
  for (const worker of workers.workers) {
    if (worker.agentName) worker.grants = await factoryWorkerGrants(registry, worker);
  }
  const tasks = describeTasks({
    roles: snapshot.roles,
    dispatches: snapshot.dispatches,
    recent: snapshot.recent,
    excerptForRequest: (requestId) => assignedAgents.getLiveResultExcerpt(requestId),
    excerptForTurn: (child) => assignedAgents.getLiveResultExcerptForTurn(child),
    originTitleFor: (ref) => registry.getCachedNavigationThread(ref)?.title,
  });
  return {
    instanceId: existingFactoryOwner()?.factoryLocalIdentity()?.instanceId ?? "",
    machine: getDesktopConfigStore().read("federation").instanceLabel?.trim() || defaultInstanceLabel(),
    projectLabels: Object.fromEntries(localProjects.map(project => [project.key, project.label])),
    projects: keys, roles: snapshot.roles, queueDepth: snapshot.queueDepth, backends: catalog.backends,
    presets: manageDesktopAgentPresets({ action: "list" }).map(({ id, name, instructions }) => ({
      id, name, ...(instructions ? { instructions } : {}),
    })),
    prompts,
    roleInstructions,
    availableTools,
    tasks,
    defaults: {
      defaultBackend: backend?.kind ?? "codex", defaultModel: model?.id ?? "",
      defaultReasoningEffort: backendDefaultReasoningEffort(backend, model) ?? "medium",
    },
    ...workers,
  };
}

async function dispatch(event: IpcMainInvokeEvent, request: PersonaDispatchRequest): Promise<PersonaDispatchResult> {
  const registry = operator(event);
  const assignedAgents = registry.assignedAgents;
  if (!assignedAgents) throw new Error("Assigned roles unavailable");
  const projects = await getDesktopAppServerService().listLocalFactoryProjects(true);
  if (operator(event) !== registry) throw new Error("Owner changed");
  const keys = projects.filter(project => !project.remoteOnly).map(project => project.key);
  const result = await assignedAgents.dispatchOperator(request, {
    registeredProjects: keys,
    onChanged: () => invalidate("personas:changed"),
  });
  invalidate("personas:changed");
  return result;
}

let subscribed: SetupProposalOperator | undefined;
let unsubscribe: (() => void) | undefined;
let subscribedAssignedAgents: { subscribe: (listener: () => void) => () => void } | undefined;
let unsubscribeAssignedAgents: (() => void) | undefined;
let unsubscribeFederatedSetup: (() => void) | undefined;

function subscribeAssignedAgents(service: { subscribe: (listener: () => void) => () => void }) {
  if (service !== subscribedAssignedAgents) {
    unsubscribeAssignedAgents?.();
    subscribedAssignedAgents = service;
    unsubscribeAssignedAgents = service.subscribe(() => invalidate("personas:changed"));
  }
}

function subscribeLocalProposals(service: SetupProposalOperator | undefined) {
  if (service !== subscribed) {
    unsubscribe?.();
    subscribed = service;
    unsubscribe = service?.subscribe(() => invalidate(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL));
  }
  return service;
}

function localProposalOperator(): SetupProposalOperator {
  const registry = getDesktopBackendRegistry();
  registry.assertOwnerAdmission();
  const service = subscribeLocalProposals(registry.setupProposalOperator);
  if (!service) throw new Error("Setup is unavailable on this owner.");
  return service;
}

export function registerPersonaIpc() {
  for (const channel of [
    "personas:grants",
    "personas:read",
    "personas:change",
    "personas:dispatch",
    "setup-proposals:list",
    "setup-proposals:decide",
  ]) {
    ipcMain.removeHandler(channel);
  }
  unsubscribeFederatedSetup?.();
  const runtime = getSetupProposalsOwner();
  const federatedSetup = new FederatedSetupProposals({
    localList: async () => {
      const registry = getDesktopBackendRegistry();
      registry.assertOwnerAdmission();
      const service = subscribeLocalProposals(registry.setupProposalOperator);
      if (!service) return undefined;
      return { proposals: await service.list(), ownerNow: Date.now() };
    },
    localDecide: async (decision) => ({
      proposal: await localProposalOperator().decide(decision),
      ownerNow: Date.now(),
    }),
    remoteList: (target) => runtime.requestSetupProposalsList(target),
    remoteDecide: (target, decision) => runtime.requestSetupProposalDecide(target, decision),
    peers: () => {
      try {
        return runtime.connectedPeerTargets()
          .filter((peer) =>
            peer.capabilities.includes("setup_proposals")
            && peer.capabilities.includes("thread_detail")
            && peer.capabilities.includes("pending_request_control"))
          .map((peer) => ({
            target: peer.target,
            label: peer.shortLabel ?? peer.label,
            canDecide: peer.capabilities.includes("turn_control"),
          }));
      } catch {
        return [];
      }
    },
    watch: (instanceIds) => {
      runtime.setEventSubscriptions(
        SETUP_PROPOSALS_EVENT_CONSUMER_ID,
        instanceIds.map((sourceInstanceId) => ({
          sourceInstanceId,
          eventClasses: ["setup_proposals" as const],
          threadSelection: { kind: "threads" as const, threads: [] },
        })),
      );
    },
    changed: (ownerInstanceId) => invalidate(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL, ownerInstanceId),
    warn: (message, fields) => log.warn(message, fields),
  });
  const offEvents = runtime.onRemoteBackendEvent((event) => federatedSetup.onRemoteEvent(event));
  const offPeers = runtime.onPeerStatusChanged(() => federatedSetup.syncPeers());
  const offLabels = runtime.onPeerLabelsChanged(() => federatedSetup.syncPeers());
  unsubscribeFederatedSetup = () => {
    offEvents();
    offPeers();
    offLabels();
    runtime.setEventSubscriptions(SETUP_PROPOSALS_EVENT_CONSUMER_ID, []);
  };
  federatedSetup.syncPeers();

  ipcMain.handle("personas:grants", (event, ref: TaskThread) => {
    if (!isAppServerBackendKind(ref?.backend) || typeof ref.threadId !== "string") return [];
    return factoryWorkerGrants(operator(event), { backend: ref.backend, threadId: ref.threadId });
  });
  ipcMain.handle("personas:read", event => directory(event));
  ipcMain.handle("personas:change", (event, input: PersonaMutation) => directory(event, input));
  ipcMain.handle("personas:dispatch", (event, input: PersonaDispatchRequest) => dispatch(event, input));
  ipcMain.handle("setup-proposals:list", async (event) => {
    const windowTarget = setupOperatorWindow(event);
    return await federatedSetup.list(windowTarget);
  });
  ipcMain.handle("setup-proposals:decide", async (event, input: SetupProposalDecisionInput) => {
    const windowTarget = setupOperatorWindow(event);
    return await federatedSetup.decide(input, windowTarget);
  });
}
