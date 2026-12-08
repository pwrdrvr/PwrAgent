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
 * - Projects matched by part of the query, then Settings, follow them. Both
 *   wait while the thread search may still add a thread and none has
 *   arrived: until it answers they would be the first rows.
 * - Settings show the first few matches, then one row that opens Settings
 *   search with every match.
 * - Other instances' threads arrive last and append below everything, so
 *   they never move a row under the pointer.
 */
export function assembleJumpPaletteRows(input: {
  leadProjects: readonly NavigationDirectoryView[];
  threads: readonly NavigationThreadSummary[];
  trailingProjects: readonly NavigationDirectoryView[];
  settings: { results: readonly SettingsSearchItem[]; total: number };
  remoteThreads: readonly NavigationThreadSummary[];
  /** The thread search may still add a thread. */
  threadSearchPending: boolean;
}): {
  rows: JumpResult[];
  /** The trailing projects shown, after the hold. */
  trailingProjects: readonly NavigationDirectoryView[];
  /** The Settings rows shown, after the hold, "every match" row included. */
  settingRows: JumpResult[];
} {
  const hold = input.threads.length === 0 && input.threadSearchPending;
  const trailingProjects = hold ? [] : input.trailingProjects;
  const settingRows: JumpResult[] = hold || input.settings.results.length === 0 ? [] : [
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
      ...settingRows,
      ...input.remoteThreads.map((thread): JumpResult => ({ kind: "thread", thread })),
    ],
    trailingProjects,
    settingRows,
  };
}
