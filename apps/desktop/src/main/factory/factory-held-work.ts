import type { FactoryHeldThread } from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryPlacedWork } from "@pwragent/owner-core/factory-work-holders";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import { factoryDispatchItemKey } from "@pwragent/shared/factory-dispatch";

export interface FactoryHeldWorkDeps {
  localInstanceId(): string | undefined;
  /** Every project key this instance uses for the repository. */
  projectKeys(repositoryKey: string): Promise<string[]>;
  listIssues(projectKey: string): FactoryDeliveryLoopIssueInput[];
}

/** What this instance's own Factory has placed, by the item key that every coordinator shares. */
export function createFactoryHeldWork(deps: FactoryHeldWorkDeps) {
  async function placed(repositoryKey: string) {
    const local = deps.localInstanceId();
    if (!local) return [];
    return (await deps.projectKeys(repositoryKey)).flatMap((projectKey) => deps.listIssues(projectKey))
      .flatMap((issue) => {
        if (!issue.owningThreadId || issue.adoptedThread) return [];
        const ref = parseThreadUrl(issue.owningThreadId);
        return [{
          issue,
          isLocal: (ref?.instanceId ?? issue.executionLease?.hostInstanceId ?? local) === local,
          holderInstanceId: ref?.instanceId ?? issue.executionLease?.hostInstanceId ?? local,
          thread: { backend: ref?.backend ?? "codex" as const, threadId: ref?.threadId ?? issue.owningThreadId },
        }];
      });
  }

  return {
    async placedWork(repositoryKey: string): Promise<FactoryPlacedWork[]> {
      return (await placed(repositoryKey)).map(({ issue, holderInstanceId }) => ({
        workItemKey: factoryDispatchItemKey(issue),
        holderInstanceId,
        ...(issue.executionLease ? { refineryEpoch: issue.executionLease.refineryEpoch } : {}),
      }));
    },

    /** The thread on this machine that has the item's checkout. */
    async ownThread(repositoryKey: string, workItemKey: string): Promise<FactoryHeldThread | undefined> {
      const own = (await placed(repositoryKey))
        .find((entry) => entry.isLocal && factoryDispatchItemKey(entry.issue) === workItemKey);
      if (!own) return undefined;
      const task = own.issue.liveTask ?? own.issue.lastCompletedTask;
      return {
        ...own.thread,
        ...(own.issue.owningWorktreePath ? { worktreePath: own.issue.owningWorktreePath } : {}),
        ...(task ? { action: `dispatch_${task.category}` } : {}),
      };
    },
  };
}
