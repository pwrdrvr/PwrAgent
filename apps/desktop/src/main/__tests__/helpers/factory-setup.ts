import type { FactoryProjectSetupPorts } from "../../factory/factory-agent-tools-service";
import type { FactoryWorkflowLibrarySnapshot } from "@pwragent/shared/factory-workflow";

export function setupOwner(library: () => FactoryWorkflowLibrarySnapshot = () => ({ workflows: [], assignments: {}, snippets: [] })) {
  return {
    authorizedAgent: async () => true,
    environment: async (key: string) => ({
      owner: { instanceId: "fixture", label: "Fixture" }, localOnly: false,
      config: { tracking: { [key]: true }, workflowLibrary: library() },
      ownership: { complete: true, warnings: [] }, localThreadRefs: [],
      modelPlan: () => ({ digest: "a".repeat(64), summaries: [], holds: [] }),
    }),
  } satisfies Pick<FactoryProjectSetupPorts, "environment" | "authorizedAgent">;
}
