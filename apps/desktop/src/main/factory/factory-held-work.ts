import type { FactoryHeldThread } from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryPlacedWork } from "@pwragent/owner-core/factory-work-holders";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import { factoryDispatchItemKey } from "@pwragent/shared/factory-dispatch";
import { factoryThreadHost } from "@pwragent/shared/factory-placement";

export interface FactoryProjectKeyHere {
  repositoryKey: string;
  projectKey: string;
}

export interface FactoryHeldWorkDeps {
  localInstanceId(): string | undefined;
  /** Every project key this instance uses for the repositories. */
  projectKeys(repositoryKeys: readonly string[]): Promise<FactoryProjectKeyHere[]>;
  listIssues(projectKey: string): FactoryDeliveryLoopIssueInput[];
  readIssue(projectKey: string, issueId: string): FactoryDeliveryLoopIssueInput | undefined;
}

/** The project keys this machine can have saved items under. Other machines need not be asked for them. */
export async function factoryProjectKeysHere(
  service: { listLocalFactoryProjects(includePinned: boolean): Promise<{ key: string; repositoryKey?: string }[]> },
  repositoryKeys: readonly string[],
): Promise<FactoryProjectKeyHere[]> {
  const wanted = new Set(repositoryKeys);
  const checkouts = (await service.listLocalFactoryProjects(true)).flatMap(({ key, repositoryKey }) =>
    repositoryKey && wanted.has(repositoryKey) ? [{ repositoryKey, projectKey: key }] : []);
  // A repository without a checkout here is known by its own key.
  return [...checkouts, ...[...wanted].map((repositoryKey) => ({ repositoryKey, projectKey: `repo:${repositoryKey}` }))];
}

/** What this instance's own Factory has placed, by the item key that every coordinator shares. */
export function createFactoryHeldWork(deps: FactoryHeldWorkDeps) {
  function placed(issue: FactoryDeliveryLoopIssueInput, local: string) {
    if (!issue.owningThreadId || issue.adoptedThread) return undefined;
    const ref = parseThreadUrl(issue.owningThreadId);
    return {
      issue,
      holderInstanceId: factoryThreadHost(issue.owningThreadId, issue.executionLease) ?? local,
      thread: { backend: ref?.backend ?? "codex" as const, threadId: ref?.threadId ?? issue.owningThreadId },
    };
  }

  return {
    async placedWork(repositoryKeys: readonly string[]): Promise<FactoryPlacedWork[]> {
      const local = deps.localInstanceId();
      if (!local) return [];
      return (await deps.projectKeys(repositoryKeys))
        .flatMap(({ repositoryKey, projectKey }) => deps.listIssues(projectKey)
          .flatMap((issue) => placed(issue, local) ?? [])
          .map((work) => ({ ...work, repositoryKey })))
        .map(({ issue, holderInstanceId, repositoryKey }) => ({
          repositoryKey,
          workItemKey: factoryDispatchItemKey(issue),
          holderInstanceId,
          ...(issue.executionLease ? { refineryEpoch: issue.executionLease.refineryEpoch } : {}),
        }));
    },

    /** The thread on this machine that has the item's checkout. */
    async ownThread(repositoryKey: string, workItemKey: string): Promise<FactoryHeldThread | undefined> {
      const local = deps.localInstanceId();
      if (!local) return undefined;
      const issueId = workItemKey.slice(workItemKey.indexOf(":") + 1);
      for (const { projectKey } of await deps.projectKeys([repositoryKey])) {
        const issue = deps.readIssue(projectKey, issueId);
        const own: ReturnType<typeof placed> = issue && factoryDispatchItemKey(issue) === workItemKey ? placed(issue, local) : undefined;
        if (own?.holderInstanceId !== local) continue;
        const task = own.issue.liveTask ?? own.issue.lastCompletedTask;
        return {
          ...own.thread,
          ...(own.issue.owningWorktreePath ? { worktreePath: own.issue.owningWorktreePath } : {}),
          ...(task ? { action: `dispatch_${task.category}` } : {}),
        };
      }
      return undefined;
    },
  };
}
