import type { FactoryDispatchOwnerPorts, FactoryDispatchReceiptStore } from "@pwragent/owner-core/factory-dispatch-owner";
import { createFactoryDispatchOwner, type FactoryDispatchOwner } from "@pwragent/owner-core/factory-dispatch-owner";
import type { PrAutoDispatchStorage } from "@pwragent/owner-core/pr-status-storage";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createFactoryDispatchAuthority, type FactoryDispatchAuthorityDeps } from "./factory-peer-dispatch";

type Registry = Pick<
  DesktopBackendRegistry,
  "getCachedThreadSummary" | "getThreadInfo" | "readThread" | "startThread" | "submitTurnIfIdle"
>;

export interface FactoryDispatchHostDeps extends FactoryDispatchAuthorityDeps {
  store: FactoryDispatchReceiptStore;
  registry: Registry;
  overlay: Pick<PrAutoDispatchStorage, "getThreadOverlayState">;
  directoryFromKey(projectKey: string): string | undefined;
  assertAutomationAllowed(provider: AppServerBackendKind): void;
  /** The thread this machine's own Factory started for the item. */
  ownThread: NonNullable<FactoryDispatchOwnerPorts["ownThread"]>;
}

/** Runs work another instance dispatched, in this machine's own checkout and under its own rules. */
export function createFactoryDispatchHost(deps: FactoryDispatchHostDeps): FactoryDispatchOwner {
  const { registry } = deps;

  const createThread: FactoryDispatchOwnerPorts["createThread"] = async (request) => {
    const projectKey = await deps.resolveCheckout(request.repositoryKey);
    const cwd = projectKey ? deps.directoryFromKey(projectKey) : undefined;
    if (!projectKey || !cwd) throw new Error(`This machine has no checkout for ${request.repositoryKey}.`);
    deps.assertAutomationAllowed(request.backend);
    const started = await registry.startThread({
      backend: request.backend,
      cwd,
      directoryKey: projectKey,
      workMode: request.workMode,
      ...(request.workMode === "worktree"
        ? {
          requiredWorkMode: "worktree" as const,
          ...(request.branchName ? { branchName: request.branchName } : {}),
        }
        : {}),
    });
    const worktreePath = request.workMode === "worktree"
      ? registry.getCachedThreadSummary({ backend: request.backend, threadId: started.threadId })
        ?.linkedDirectories
        .find((dir) => dir.kind === "worktree" && dir.worktreePath)
        ?.worktreePath
      : undefined;
    return {
      backend: request.backend,
      threadId: started.threadId,
      ...(worktreePath ? { worktreePath } : {}),
    };
  };

  const startTurn: FactoryDispatchOwnerPorts["startTurn"] = async (request, thread) => {
    deps.assertAutomationAllowed(thread.backend);
    const projectKey = await deps.resolveCheckout(request.repositoryKey);
    const submitted = await registry.submitTurnIfIdle({
      routing: {
        callerKind: "factory",
        stepKind: "factory_dispatch",
        role: "builder",
        ...(projectKey ? { projectKey } : {}),
      },
      backend: thread.backend,
      threadId: thread.threadId,
      input: [{ type: "text", text: request.prompt }],
      origin: "automation",
      messageOrigin: { kind: "automation" },
    });
    if (submitted.status === "busy") throw new Error("The thread that owns this item is busy.");
  };

  const threadIsLive: FactoryDispatchOwnerPorts["threadIsLive"] = async (thread) => {
    if (registry.getThreadInfo(thread)?.archived) return false;
    const overlay = await deps.overlay.getThreadOverlayState(thread);
    if (overlay?.archiveRetentionStartedAt !== undefined || overlay?.archiveTombstonedAt !== undefined) return false;
    try {
      await registry.readThread({
        ...thread,
        includeTurns: false,
        limit: 0,
        countsAsActivity: false,
        allowProviderWake: false,
        preserveAutomaticArchive: true,
      });
      return true;
    } catch {
      return false;
    }
  };

  return createFactoryDispatchOwner({
    store: deps.store,
    authorize: createFactoryDispatchAuthority(deps),
    createThread,
    startTurn,
    threadIsLive,
    ownThread: async (repositoryKey, workItemKey) => await deps.ownThread(repositoryKey, workItemKey),
    now: () => deps.now(),
  });
}
