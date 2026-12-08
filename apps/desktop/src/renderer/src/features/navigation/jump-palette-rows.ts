import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import type { SettingsSearchItem } from "../settings/settings-search";

/** One row of the jump palette's (⌘K) grid. */
export type JumpResult = { kind: "project"; directory: NavigationDirectoryView }
  | { kind: "thread"; thread: NavigationThreadSummary }
  | { kind: "setting"; item: SettingsSearchItem }
  /** Every Settings match, in Settings search: the row after the first few. */
  | { kind: "settings-all"; total: number };

export function jumpResultKey(row: JumpResult): string {
  switch (row.kind) {
    case "project": return `project:${row.directory.key}`;
    case "thread": return threadSummaryIdentityKey(row.thread);
    case "setting": return `setting:${row.item.id}`;
    case "settings-all": return "settings-all";
  }
}

/**
 * The palette's rows in order. The first row is the one Enter opens, so the
 * order is a promise about what Enter does:
 *
 * - A project the whole query names leads, then the threads.
 * - Projects matched by part of the query follow them, then other
 *   instances' threads.
 * - Settings come last, after every thread, so a setting never takes Enter
 *   from a thread the query also finds. A peer's threads arrive after the
 *   Settings rows can, and go above them, as the owner's threads do.
 * - Partial projects and Settings wait while the owner's thread search may
 *   still add a thread and none has arrived: until it answers they would be
 *   the first rows. Settings also wait for the peers' search while nothing
 *   else is listed, so ↵ cannot open a setting a moment before a peer's
 *   thread arrives. Once any row leads, a slow peer delays nothing.
 * - Settings show the first few matches, then one row that opens Settings
 *   search with every match.
 */
export function assembleJumpPaletteRows(input: {
  leadProjects: readonly NavigationDirectoryView[];
  threads: readonly NavigationThreadSummary[];
  trailingProjects: readonly NavigationDirectoryView[];
  settings: { results: readonly SettingsSearchItem[]; total: number };
  remoteThreads: readonly NavigationThreadSummary[];
  /** The owner's thread search may still add a thread. */
  threadSearchPending: boolean;
  /** Other instances may still answer with threads. */
  peerSearchPending?: boolean;
}): {
  rows: JumpResult[];
  /** The trailing projects shown, after the hold. */
  trailingProjects: readonly NavigationDirectoryView[];
  /** The Settings rows shown, after the hold, "every match" row included. */
  settingRows: JumpResult[];
} {
  const hold = input.threads.length === 0 && input.threadSearchPending;
  const trailingProjects = hold ? [] : input.trailingProjects;
  const nothingElseListed = input.leadProjects.length + input.threads.length
    + trailingProjects.length + input.remoteThreads.length === 0;
  const holdSettings = hold || (Boolean(input.peerSearchPending) && nothingElseListed);
  const settingRows: JumpResult[] = holdSettings || input.settings.results.length === 0 ? [] : [
    ...input.settings.results.map((item): JumpResult => ({ kind: "setting", item })),
    ...(input.settings.total > input.settings.results.length
      ? [{ kind: "settings-all", total: input.settings.total } as const]
      : []),
  ];
  return {
    rows: [
      ...input.leadProjects.map((directory): JumpResult => ({ kind: "project", directory })),
      ...input.threads.map((thread): JumpResult => ({ kind: "thread", thread })),
      ...trailingProjects.map((directory): JumpResult => ({ kind: "project", directory })),
      ...input.remoteThreads.map((thread): JumpResult => ({ kind: "thread", thread })),
      ...settingRows,
    ],
    trailingProjects,
    settingRows,
  };
}
