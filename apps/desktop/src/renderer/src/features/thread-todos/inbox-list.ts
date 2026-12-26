import {
  compareInboxItems,
  findInboxProjectGroup,
  groupInboxProjects,
  INBOX_NO_PROJECT,
  type InboxPosition,
  type InboxProject,
  type InboxProjectGroup,
} from "@pwragent/shared/action-inbox";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { OperatorWait } from "@pwragent/shared/operator-waits";
import type { InboxFleetSnapshot } from "./inbox-fleet";
import { todoInboxProject, type InboxThreadProject } from "./inbox-project";

/** A row in the panel: something a thread waits on, or a to-do card. */
export type PanelItem =
  | { type: "wait"; key: string; wait: OperatorWait }
  | { type: "todo"; key: string; todo: ThreadTodo };

/** How All lays its open items out. */
export type InboxArrangement = "newest" | "oldest" | "project";

export type InboxProjectSelection = Pick<InboxProjectGroup, "label" | "repositoryKeys" | "members">;

const ownerOf = (item: PanelItem): string =>
  (item.type === "wait" ? item.wait : item.todo).federationTarget?.instanceId ?? "";

export const panelItemThreadKey = (item: PanelItem): string =>
  item.type === "wait" ? item.wait.threadKey : threadTodoThreadKey(item.todo);

/**
 * The window's own items with those of every other computer that answered.
 *
 * The window follows this machine, its pinned threads and the thread on
 * screen. A queue that a computer answered replaces what the window has of that
 * queue, so an item that closed there cannot stay in the list through an older
 * copy. A queue that could not be read leaves the window's copy. Two exceptions stay the window's: requests that Continue After waits
 * derive, which no queue holds, and the cards of the thread on screen.
 */
export function mergeInboxFleet(
  own: { waits: readonly OperatorWait[]; todos: readonly ThreadTodo[] },
  fleet: InboxFleetSnapshot,
  options: { threadKey: string; staleIds: ReadonlySet<string> },
): { waits: readonly OperatorWait[]; todos: readonly ThreadTodo[] } {
  if (fleet.owners.size === 0) return own;
  const answered = (queue: "waits" | "todos", { federationTarget }: { federationTarget?: { instanceId: string } }) =>
    federationTarget !== undefined && fleet.owners.get(federationTarget.instanceId)?.[queue] !== undefined;
  const here = (todo: ThreadTodo) => threadTodoThreadKey(todo) === options.threadKey;
  const shownHere = own.todos.some(here);
  const owners = [...fleet.owners.values()];
  return {
    waits: [...own.waits.filter((wait) => wait.kind === "dependency" || !answered("waits", wait)), ...owners.flatMap(({ waits = [] }) => waits)],
    todos: [
      ...own.todos.filter((todo) => !answered("todos", todo) || here(todo)),
      ...owners.flatMap(({ todos = [] }) => todos).filter((todo) =>
        !options.staleIds.has(todo.id) && !(shownHere && here(todo))),
    ],
  };
}

export type InboxEntry = InboxPosition & { item: PanelItem; project?: InboxThreadProject };

export function inboxEntries(
  items: readonly PanelItem[],
  threadProject: (threadKey: string) => InboxThreadProject | undefined,
): InboxEntry[] {
  return items.map((item) => {
    const project = item.type === "todo" ? todoInboxProject(item.todo) ?? threadProject(panelItemThreadKey(item))
      : threadProject(panelItemThreadKey(item));
    return {
      owner: ownerOf(item), key: item.key, openedAt: item.type === "wait" ? item.wait.createdAt : item.todo.createdAt,
      item, ...(project ? { project } : {}),
    };
  });
}

/** One choice per repository, whatever its clones are called and wherever they are. */
export function inboxProjectGroups(
  entries: readonly InboxEntry[],
  ownerLabel: (owner: string) => string | undefined,
): InboxProjectGroup[] {
  const owners = new Map<string, Map<string, InboxProject>>();
  for (const { owner, project } of entries) {
    const projects = owners.get(owner) ?? new Map<string, InboxProject>();
    owners.set(owner, projects);
    const { key, label, repositoryKeys = [] } = project ?? { key: INBOX_NO_PROJECT, label: "No project" };
    const known = projects.get(key);
    // A card can name fewer of its project's repositories than a thread does.
    projects.set(key, {
      key, label, count: (known?.count ?? 0) + 1,
      repositoryKeys: [...new Set([...known?.repositoryKeys ?? [], ...repositoryKeys])],
    });
  }
  return groupInboxProjects([...owners].map(([owner, projects]) =>
    ({ owner, label: ownerLabel(owner), projects: [...projects.values()] })));
}

/** The items of one project, or all of them, in the order asked for. */
export function arrangeInboxEntries(
  entries: readonly InboxEntry[],
  options: { arrangement: InboxArrangement; groups: readonly InboxProjectGroup[]; project?: InboxProjectSelection },
): InboxEntry[] {
  const { project } = options;
  const group = project && findInboxProjectGroup(options.groups, project);
  const members = new Set(group?.members.map(({ owner, key }) => JSON.stringify([owner, key])));
  const shown = project ? entries.filter((entry) =>
    members.has(JSON.stringify([entry.owner, entry.project?.key ?? INBOX_NO_PROJECT]))) : [...entries];
  return options.arrangement === "project" ? shown
    : shown.sort(compareInboxItems(options.arrangement === "oldest" ? "oldest" : "newest"));
}
