import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { NAVIGATION_QUERY_PROTOCOL_VERSION } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";

/** Create a thread with its first turn on the owner. A distinct creation key preserves the open composer draft. */
export async function factoryTaskStarter(api: DesktopApi, project: FactoryProjectOption) {
  const materialize = api.materializeDirectoryLaunchpad;
  if (!api.getNavigationLaunchpadConfig || !materialize) throw new Error("Thread creation is unavailable.");
  const config = await api.getNavigationLaunchpadConfig({ protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, directoryKey: project.key });
  const settings = config.launchpad ?? config.defaults;
  if (!settings) throw new Error("Could not read this project's thread defaults.");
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
    ...(config.launchpad?.codexEnvironmentId !== undefined ? { codexEnvironmentId: config.launchpad.codexEnvironmentId } : {}),
    ...(config.launchpad?.codexEnvironmentExecutionTarget !== undefined
      ? { codexEnvironmentExecutionTarget: config.launchpad.codexEnvironmentExecutionTarget }
      : {}),
    ...(config.launchpad?.tokenMiserEnabled !== undefined ? { tokenMiserEnabled: config.launchpad.tokenMiserEnabled } : {}),
    ...(config.launchpad?.prAutoDispatchEnabled !== undefined
      ? { prAutoDispatchEnabled: config.launchpad.prAutoDispatchEnabled }
      : {}),
  };
  return (text: string, isolated: boolean) => {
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
      input: [{ type: "text", text }],
    });
  };
}
