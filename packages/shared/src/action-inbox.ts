import type { OperatorWaitKind } from "./operator-waits";

/**
 * The action inbox lists what waits on the operator, across every computer:
 * approvals, MCP requests, questions and to-dos. Each owner keeps its own
 * items and decides what an answer does. A viewer only merges, sorts and
 * filters what the owners sent it.
 */
export type InboxItemKind = OperatorWaitKind | "todo";

export type InboxOrder = "newest" | "oldest";

/** What places an item in the list. */
export type InboxPosition = {
  /** The computer that owns the item. */
  owner: string;
  /** The item's key on that computer. */
  key: string;
  /**
   * When the item opened, epoch ms on its owner's clock. An edit, a reopened
   * to-do and activity in the thread leave it alone, so an item that comes
   * back returns to the place it had.
   */
  openedAt: number;
};

function byText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Open time first. Equal times fall back to the owner and key, in either order. */
export function compareInboxItems(order: InboxOrder) {
  const direction = order === "oldest" ? 1 : -1;
  return (left: InboxPosition, right: InboxPosition): number =>
    direction * (left.openedAt - right.openedAt)
    || byText(left.owner, right.owner)
    || byText(left.key, right.key);
}

export type InboxSource<T extends InboxPosition> = {
  /** The pages read so far, in the owner's order. */
  items: readonly T[];
  /** The owner has pages this viewer has not read. */
  more: boolean;
};

/**
 * Merge the pages read so far into one list. An owner with unread pages can
 * still hold items right after its last one, so nothing past that point shows
 * until its next page arrives. `more` says that something is held back.
 */
export function mergeInboxSources<T extends InboxPosition>(
  sources: readonly InboxSource<T>[],
  order: InboxOrder,
): { items: T[]; more: boolean } {
  const compare = compareInboxItems(order);
  const seen = new Set<string>();
  const items: T[] = [];
  let edge: T | undefined;
  let blocked = false;
  for (const source of sources) {
    for (const item of source.items) {
      const id = JSON.stringify([item.owner, item.key]);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(item);
    }
    if (!source.more) continue;
    const last = source.items.at(-1);
    if (!last) blocked = true;
    else if (!edge || compare(last, edge) < 0) edge = last;
  }
  items.sort(compare);
  return {
    items: blocked ? [] : edge ? items.filter((item) => compare(item, edge) <= 0) : items,
    more: sources.some((source) => source.more),
  };
}

/** One project as its owner names it, with the items it has there. */
export type InboxProject = {
  /** The owner's own key. It means nothing on another computer. */
  key: string;
  label: string;
  /** `host/owner/repo` of the origin and other fetch remotes. */
  repositoryKeys: readonly string[];
  count: number;
};

/** The key of items that belong to no project, on every computer. */
export const INBOX_NO_PROJECT = "none";

export type InboxProjectGroup = {
  id: string;
  label: string;
  /** Tells two groups with one label apart. */
  detail?: string;
  count: number;
  repositoryKeys: readonly string[];
  members: readonly { owner: string; key: string }[];
};

/**
 * Join the same project on several computers. A shared repository decides, so
 * a fork joins its upstream and a differently named clone joins the original.
 * A folder name never does: two checkouts called `app` stay two projects.
 */
export function groupInboxProjects(
  owners: readonly { owner: string; label?: string; projects: readonly InboxProject[] }[],
): InboxProjectGroup[] {
  type Entry = { owner: string; machine: string; project: InboxProject; repositories: string[] };
  const entries: Entry[] = owners.flatMap(({ owner, label, projects }) => projects.map((project) => ({
    owner, machine: label ?? owner, project,
    repositories: [...new Set(project.repositoryKeys.map((key) => key.trim().toLowerCase()).filter(Boolean))],
  })));
  const parent = entries.map((_, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index) index = parent[index] = parent[parent[index]!]!;
    return index;
  };
  const byRepository = new Map<string, number>();
  const byKey = new Map<string, number>();
  const join = (map: Map<string, number>, name: string, index: number) => {
    const prior = map.get(name);
    if (prior === undefined) map.set(name, index);
    else parent[root(index)] = root(prior);
  };
  for (const [index, entry] of entries.entries()) {
    const { key } = entry.project;
    join(byKey, key === INBOX_NO_PROJECT ? key : JSON.stringify([entry.owner, key]), index);
    for (const repository of entry.repositories) join(byRepository, repository, index);
  }
  const grouped = new Map<number, Entry[]>();
  for (const [index, entry] of entries.entries()) {
    const key = root(index);
    const members = grouped.get(key);
    if (members) members.push(entry);
    else grouped.set(key, [entry]);
  }
  const groups = [...grouped.values()].map((members) => {
    const sorted = members.sort((a, b) => b.project.count - a.project.count
      || byText(a.owner, b.owner) || byText(a.project.key, b.project.key));
    const repositoryKeys = [...new Set(sorted.flatMap((entry) => entry.repositories))].sort(byText);
    return {
      id: repositoryKeys[0] ?? JSON.stringify([sorted[0]!.owner, sorted[0]!.project.key]),
      label: sorted[0]!.project.label,
      hint: repositoryKeys.length ? repositoryKeys[0]!.replace(/^[^/]+\//, "") : sorted[0]!.machine,
      count: sorted.reduce((sum, entry) => sum + entry.project.count, 0),
      repositoryKeys,
      members: sorted.map(({ owner, project }) => ({ owner, key: project.key })),
    };
  });
  const labels = new Map<string, number>();
  for (const { label } of groups) labels.set(label.toLowerCase(), (labels.get(label.toLowerCase()) ?? 0) + 1);
  return groups
    .sort((a, b) => byText(a.label.toLowerCase(), b.label.toLowerCase()) || byText(a.id, b.id))
    .map(({ hint, ...group }) => labels.get(group.label.toLowerCase())! > 1 ? { ...group, detail: hint } : group);
}

/**
 * The group a filter still means after the list changed. Groups join and
 * split as computers come and go, so match what the selection named.
 */
export function findInboxProjectGroup(
  groups: readonly InboxProjectGroup[],
  selected: Pick<InboxProjectGroup, "repositoryKeys" | "members">,
): InboxProjectGroup | undefined {
  return groups.find((group) => group.repositoryKeys.some((key) => selected.repositoryKeys.includes(key)))
    ?? groups.find((group) => group.members.some((member) =>
      selected.members.some((prior) => prior.owner === member.owner && prior.key === member.key)));
}

/** How long an item has been open. A clock behind its owner's reads as just now. */
export function inboxOpenDuration(openedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - openedAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Part of what the operator reads before deciding, in reading order. */
export type InboxSection = {
  kind: "text" | "code" | "diff" | "fact" | "warning";
  /** A fact's name, a code block's title or a diff's file. */
  label?: string;
  text: string;
};

export type InboxChoice = {
  id: string;
  label: string;
  /** Whether it lets the work go ahead, refuses it, or ends the turn. */
  effect: "allow" | "decline" | "cancel";
  /** The plain yes and no. Every other answer sits behind More options. */
  role: "primary" | "decline" | "other";
};

export type InboxFieldKind = "text" | "number" | "boolean" | "single" | "multi";

export type InboxField = {
  id: string;
  label: string;
  description?: string;
  kind: InboxFieldKind;
  required: boolean;
  options?: { value: string; label: string; description?: string; preview?: string }[];
  /** The operator may type an answer of their own beside the options. */
  other?: boolean;
  /** Draw the input as a password and never keep it. */
  secret?: boolean;
  value?: string[];
};

/**
 * The operator's answer to one field. `values` holds what was chosen, or what
 * was typed into a field without options. `text` is an answer of the
 * operator's own beside the options. No value means the field was left empty.
 */
export type InboxFieldAnswer = { values: string[]; text?: string };
export type InboxAnswers = ReadonlyMap<string, InboxFieldAnswer>;

/** Everything needed to decide one request. An owner builds it on demand. */
export type InboxRequestDetail = {
  label: string;
  title: string;
  sections: InboxSection[];
  fields: InboxField[];
  choices: InboxChoice[];
  /** Why the request cannot be allowed here, when it cannot. */
  note?: string;
};
