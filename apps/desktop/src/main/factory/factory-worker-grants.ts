import type { TaskThread } from "@pwragent/shared/assigned-agents";

type Authority = {
  assignedAgents?: { store: { tools(ref: TaskThread, options: { liveAssignment: boolean; profileOnly?: boolean }): string[] | undefined } };
  getThreadAgentMetadata(ref: TaskThread): Promise<{ name: string } | undefined>;
  resolveAgentCallerExecutionMode(ref: TaskThread & { turnId?: string }): Promise<string>;
};

// Both the operator directory and Factory consult the same owner policy.
// This is the standing tool permission. Invocation still requires a live
// caller and the project's own checks. One-shot receipts never appear here.
export async function factoryWorkerGrants(
  registry: Authority, { backend, threadId }: TaskThread, turnId?: string,
): Promise<string[]> {
  const ref = { backend, threadId };
  if (!registry.assignedAgents || !await registry.getThreadAgentMetadata(ref)) return [];
  if (await registry.resolveAgentCallerExecutionMode({ ...ref, turnId }) !== "full-access") return [];
  const tools = registry.assignedAgents.store.tools(ref, { liveAssignment: true });
  const grant = "configure_factory_project_workflow";
  return !tools || tools.includes(grant) ? [grant] : [];
}
