import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";

/** A project as its own computer names it, with the repositories that join it to others. */
export type InboxThreadProject = { key: string; label: string; repositoryKeys?: readonly string[] };

const repositories = (values: readonly (string | undefined)[]): string[] =>
  [...new Set(values.flatMap((value) => normalizeCanonicalRepositoryKey(value) ?? []))];

/** The project a thread files under, by its primary workspace, as the sidebar groups it. */
export function threadInboxProject(
  thread: Pick<NavigationThreadSummary, "checkoutProject" | "linkedDirectories" | "gitOriginUrl">,
): InboxThreadProject | undefined {
  const linked = thread.linkedDirectories[0];
  const home = thread.checkoutProject ?? (linked && classifyDirectory(linked));
  if (!home) return undefined;
  return {
    key: home.key,
    label: home.label,
    repositoryKeys: repositories([
      thread.checkoutProject?.repositoryKey, linked?.repositoryKey, ...linked?.repositoryKeys ?? [], thread.gitOriginUrl,
    ]),
  };
}

/** The project a card's work is for: the one it names, or its thread's. */
export function todoInboxProject(todo: ThreadTodo): InboxThreadProject | undefined {
  const project = todo.targetProject ?? todo.sourceProject;
  return project && {
    key: project.key, label: project.label,
    repositoryKeys: repositories([project.repositoryKey, ...project.repositoryKeys ?? []]),
  };
}
