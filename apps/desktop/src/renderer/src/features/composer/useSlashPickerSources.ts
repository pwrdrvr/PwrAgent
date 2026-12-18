import { useEffect, useMemo, useState } from "react";
import { rankSavedPrompts } from "@pwragent/shared/saved-prompts";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  composerProjectPath,
  rankSlashCommandSuggestions,
  recentMessageToSlashSuggestion,
  savedPromptToSlashSuggestion,
  type ComposerProjectSource,
  type SlashCommandSuggestion,
} from "./slash-command-suggestions";
import { resolveSlashPickerTab, type SlashPickerTab } from "./slash-picker-tabs";
import { filterRecentSentMessages } from "./recent-sent-messages";
import { useRecentSentMessages } from "./useRecentSentMessages";
import { usePromptFieldSession } from "./usePromptFieldSession";
import { useSavedPrompts } from "./useSavedPrompts";

/**
 * What the `/` picker lists: the composer's commands and the saved prompts
 * for its project, each ranked for the typed query, the tab showing, and
 * the highlighted row. `query` is undefined while the picker is closed;
 * closing it forgets the tab the operator moved to.
 *
 * Positional arguments keep the call in Composer's controller small; that
 * function sits at the renderer bytecode budget.
 */
export function useSlashPickerSources(
  commands: readonly SlashCommandSuggestion[],
  query: string | undefined,
  selectedId: string | undefined,
  /** The composer's props: the API and where its project comes from. */
  source: ComposerProjectSource & {
    desktopApi?: Pick<DesktopApi, "listSavedPrompts" | "listSentComposerDrafts">;
    thread?: Pick<NavigationThreadSummary, "id" | "source" | "linkedDirectories">;
  },
  /** A remote thread's checkout is on the peer, so its repository prompts are not read here. */
  remote: boolean,
  /** The draft, which ends a picked prompt's `{{field}}` session once no field is left. */
  draft: string,
) {
  const fields = usePromptFieldSession(draft);
  const [chosenTab, setChosenTab] = useState<SlashPickerTab>();
  const open = query !== undefined;
  useEffect(() => {
    if (!open) setChosenTab(undefined);
  }, [open]);
  const rankedCommands = useMemo(
    () => query === undefined ? [] : rankSlashCommandSuggestions(commands, query),
    [commands, query],
  );
  const projectPath = composerProjectPath(source);
  const savedPrompts = useSavedPrompts({
    desktopApi: source.desktopApi,
    enabled: open,
    projectPath,
    includeRepository: !remote,
  });
  const recentMessages = useRecentSentMessages({
    desktopApi: source.desktopApi,
    enabled: open,
    projectPath,
    thread: source.thread,
  });
  const rankedPrompts = useMemo(
    () => query === undefined ? [] : rankSavedPrompts(savedPrompts, query).map(savedPromptToSlashSuggestion),
    [query, savedPrompts],
  );
  const rankedRecent = useMemo(() => {
    if (query === undefined) return [];
    const now = Date.now();
    return filterRecentSentMessages(recentMessages, query)
      .map((message) => recentMessageToSlashSuggestion(message, now));
  }, [query, recentMessages]);
  const counts = {
    commands: rankedCommands.length,
    prompts: rankedPrompts.length,
    recent: rankedRecent.length,
  };
  const tab = resolveSlashPickerTab(chosenTab, query ?? "", counts);
  const options = tab === "prompts" ? rankedPrompts : tab === "recent" ? rankedRecent : rankedCommands;
  const selectedIndex = selectedId === undefined
    ? -1
    : options.findIndex((command) => command.id === selectedId);
  return {
    /** The highlighted row: the selected one, else the first. */
    activeIndex: Math.max(0, selectedIndex),
    counts,
    /** A picked prompt's `{{fields}}`: Tab and Shift+Tab move between them. */
    fields,
    /** Rows on every tab, which keeps the picker open. */
    availableCount: counts.commands + counts.prompts + counts.recent,
    /** Rows on the open tab. */
    options,
    /** -1 until the operator moves the highlight. */
    selectedIndex,
    setChosenTab,
    tab,
  };
}
