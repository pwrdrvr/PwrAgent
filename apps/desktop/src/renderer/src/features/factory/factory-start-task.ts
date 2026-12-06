import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  NAVIGATION_QUERY_PROTOCOL_VERSION,
  type NavigationLaunchpadConfigResponse,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";

/**
 * A project's new-thread settings: the provider defaults Factory starts a
 * task with, plus the launchpad-only fields (environment, Token Miser, PR
 * dispatch) that are not provider settings.
 */
export type FactoryTaskSettings = {
  settings: NavigationLaunchpadDefaults;
  launchpad?: NavigationLaunchpadConfigResponse["launchpad"];
};

/** Reads the project's sticky new-thread settings from its owner. */
export async function readFactoryTaskSettings(
  api: DesktopApi,
  project: FactoryProjectOption,
): Promise<FactoryTaskSettings> {
  if (!api.getNavigationLaunchpadConfig || !api.materializeDirectoryLaunchpad) {
    throw new Error("Thread creation is unavailable.");
  }
  const config = await api.getNavigationLaunchpadConfig({ protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, directoryKey: project.key });
  const settings = config.launchpad ?? config.defaults;
  if (!settings) throw new Error("Could not read this project's thread defaults.");
  return { settings, ...(config.launchpad ? { launchpad: config.launchpad } : {}) };
}

/**
 * Create a thread with its first turn on the owner from already-read
 * settings. A distinct creation key preserves the open composer draft.
 * `settings` may differ from the project's own when the operator picked a
 * provider, model or effort for this start.
 */
export function createFactoryTaskStart(
  api: DesktopApi,
  project: FactoryProjectOption,
  { settings, launchpad }: FactoryTaskSettings,
) {
  const materialize = api.materializeDirectoryLaunchpad;
  if (!materialize) throw new Error("Thread creation is unavailable.");
  // Copy only sticky provider/project defaults; never leak unsent composer draft fields
  // (such as agent, parentThread*, attachments, editorDocument, or draft MCP selections).
  const sticky = {
    backend: settings.backend,
    executionMode: settings.executionMode,
    ...(settings.codexSkillProfileId !== undefined ? { codexSkillProfileId: settings.codexSkillProfileId } : {}),
    ...(settings.codexModelProviderId !== undefined ? { codexModelProviderId: settings.codexModelProviderId } : {}),
    ...(settings.model !== undefined ? { model: settings.model } : {}),
    ...(settings.reasoningEffort !== undefined ? { reasoningEffort: settings.reasoningEffort } : {}),
    ...(settings.serviceTier !== undefined ? { serviceTier: settings.serviceTier } : {}),
    ...(settings.fastMode !== undefined ? { fastMode: settings.fastMode } : {}),
    ...(settings.acpRuntime !== undefined ? { acpRuntime: settings.acpRuntime } : {}),
    ...(settings.providerSettings !== undefined ? { providerSettings: settings.providerSettings } : {}),
    ...(launchpad?.codexEnvironmentId !== undefined ? { codexEnvironmentId: launchpad.codexEnvironmentId } : {}),
    ...(launchpad?.codexEnvironmentExecutionTarget !== undefined
      ? { codexEnvironmentExecutionTarget: launchpad.codexEnvironmentExecutionTarget }
      : {}),
    ...(launchpad?.tokenMiserEnabled !== undefined ? { tokenMiserEnabled: launchpad.tokenMiserEnabled } : {}),
    ...(launchpad?.prAutoDispatchEnabled !== undefined
      ? { prAutoDispatchEnabled: launchpad.prAutoDispatchEnabled }
      : {}),
  };
  return (text: string, isolated: boolean, attachments: readonly AppServerTurnInputItem[] = []) => {
    const now = Date.now();
    const id = crypto.randomUUID();
    return materialize({
      operationId: id, directoryKey: `factory:${id}`,
      launchpad: {
        ...sticky, directoryKey: project.key, directoryPath: project.path, directoryKind: "directory",
        directoryLabel: project.label, prompt: text, createdAt: now, updatedAt: now,
        workMode: isolated ? "worktree" : settings.workMode ?? "local",
        branchName: undefined,
      },
      ...(isolated ? { requiredWorkMode: "worktree", worktreeBase: "default_branch" } as const : {}),
      input: [{ type: "text", text }, ...attachments],
    });
  };
}

/** Create a thread with its first turn on the owner. A distinct creation key preserves the open composer draft. */
export async function factoryTaskStarter(api: DesktopApi, project: FactoryProjectOption) {
  if (!api.getNavigationLaunchpadConfig || !api.materializeDirectoryLaunchpad) throw new Error("Thread creation is unavailable.");
  return createFactoryTaskStart(api, project, await readFactoryTaskSettings(api, project));
}
