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
import type { SetupProposalDecision, SetupProposalOperator } from "@pwragent/shared/setup-proposal";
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
import { factoryWorkerGrants } from "../../factory/factory-worker-grants";
import { defaultInstanceLabel } from "../../federation/federation-instance-label";
import { getExistingDesktopFederationRuntime } from "../../federation/federation-runtime";
import { resolvePwragentRoot } from "../../profile";
import { PromptTemplateService } from "../../saved-prompts/prompt-template-service";
import { getDesktopConfigStore } from "../../settings/desktop-settings-singleton";
import { manageDesktopAgentPresets } from "../../storage/desktop-agent-presets";
import { isLocalAutomationsWindowWebContents, isLocalMainWindowWebContents } from "../window-channels";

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

function invalidate(channel: "personas:changed" | "setup-proposals:changed") {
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
    instanceId: getExistingDesktopFederationRuntime()?.factoryLocalIdentity()?.instanceId ?? "",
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

function subscribeAssignedAgents(service: { subscribe: (listener: () => void) => () => void }) {
  if (service !== subscribedAssignedAgents) {
    unsubscribeAssignedAgents?.();
    subscribedAssignedAgents = service;
    unsubscribeAssignedAgents = service.subscribe(() => invalidate("personas:changed"));
  }
}

function proposals(event: IpcMainInvokeEvent) {
  const service = operator(event).setupProposalOperator;
  if (!service) throw new Error("Setup is unavailable on this owner.");
  if (service !== subscribed) {
    unsubscribe?.();
    subscribed = service;
    unsubscribe = service.subscribe(() => invalidate("setup-proposals:changed"));
  }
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
  ipcMain.handle("personas:grants", (event, ref: TaskThread) => {
    if (!isAppServerBackendKind(ref?.backend) || typeof ref.threadId !== "string") return [];
    return factoryWorkerGrants(operator(event), { backend: ref.backend, threadId: ref.threadId });
  });
  ipcMain.handle("personas:read", event => directory(event));
  ipcMain.handle("personas:change", (event, input: PersonaMutation) => directory(event, input));
  ipcMain.handle("personas:dispatch", (event, input: PersonaDispatchRequest) => dispatch(event, input));
  ipcMain.handle("setup-proposals:list", event => proposals(event).list());
  ipcMain.handle("setup-proposals:decide", (event, input: SetupProposalDecision) => proposals(event).decide(input));
}
