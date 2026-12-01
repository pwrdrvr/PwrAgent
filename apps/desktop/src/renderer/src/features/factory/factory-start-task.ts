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
  return (text: string, isolated: boolean) => {
    const now = Date.now();
    const id = crypto.randomUUID();
    return materialize({
      operationId: id, directoryKey: `factory:${id}`,
      launchpad: {
        ...settings, directoryKey: project.key, directoryPath: project.path, directoryKind: "directory",
        directoryLabel: project.label, prompt: text, createdAt: now, updatedAt: now,
        workMode: isolated ? "worktree" : settings.workMode ?? "local",
        branchName: undefined,
      },
      ...(isolated ? { requiredWorkMode: "worktree", worktreeBase: "default_branch" } as const : {}),
      input: [{ type: "text", text }],
    });
  };
}
