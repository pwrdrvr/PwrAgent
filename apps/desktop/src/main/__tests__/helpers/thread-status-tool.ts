import type { ForgeToolBridge } from "../../app-server/forge-tool-bridge";
import { ThreadInspectionTools, type ThreadInspectionToolsHost } from "../../app-server/thread-inspection-tools";
import { createFederatedThreadInspectionHandler } from "../../federation/federated-thread-inspection-service";
import type { ThreadToolsOwner } from "../../federation/owner-access";
import { registryContextStandIn } from "./registry-context-stand-in";

export function toolsFor(runtime: ThreadToolsOwner) {
  const host = {
    ownerRelativeInstanceId: (id: string) => id,
    listThreads: async () => [],
    federatedThreadInspectionHandler: createFederatedThreadInspectionHandler({ runtime: () => runtime }),
  } as unknown as ThreadInspectionToolsHost;
  const tools = new ThreadInspectionTools(registryContextStandIn(), {}, {
    forgeToolBridge: {} as ForgeToolBridge, threadInspectionSearchService: null,
  }, () => host);
  return (instanceId?: string) => tools.handleThreadInspectionRequest({
    operation: "get_thread_status", context: { backend: "codex", threadId: "caller" },
    args: { backend: "codex", threadId: "t", ...(instanceId && { instanceId }) },
  });
}
