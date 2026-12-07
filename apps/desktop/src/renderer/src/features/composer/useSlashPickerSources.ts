import { useEffect, useMemo, useState } from "react";
import { rankSavedPrompts } from "@pwragent/shared/saved-prompts";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  composerProjectPath,
  rankSlashCommandSuggestions,
  savedPromptToSlashSuggestion,
  type ComposerProjectSource,
  type SlashCommandSuggestion,
} from "./slash-command-suggestions";
import { resolveSlashPickerTab, type SlashPickerTab } from "./slash-picker-tabs";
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
  source: ComposerProjectSource & { desktopApi?: Pick<DesktopApi, "listSavedPrompts"> },
  /** A remote thread's checkout is on the peer, so its repository prompts are not read here. */
  remote: boolean,
) {
  const [chosenTab, setChosenTab] = useState<SlashPickerTab>();
  const open = query !== undefined;
  useEffect(() => {
    if (!open) setChosenTab(undefined);
  }, [open]);
  const rankedCommands = useMemo(
    () => query === undefined ? [] : rankSlashCommandSuggestions(commands, query),
    [commands, query],
  );
  const savedPrompts = useSavedPrompts({
    desktopApi: source.desktopApi,
    enabled: open,
    projectPath: composerProjectPath(source),
    includeRepository: !remote,
  });
  const rankedPrompts = useMemo(
    () => query === undefined ? [] : rankSavedPrompts(savedPrompts, query).map(savedPromptToSlashSuggestion),
    [query, savedPrompts],
  );
  const counts = { commands: rankedCommands.length, prompts: rankedPrompts.length };
  const tab = resolveSlashPickerTab(chosenTab, query ?? "", counts);
  const options = tab === "prompts" ? rankedPrompts : rankedCommands;
  const selectedIndex = selectedId === undefined
    ? -1
    : options.findIndex((command) => command.id === selectedId);
  return {
    /** The highlighted row: the selected one, else the first. */
    activeIndex: Math.max(0, selectedIndex),
    counts,
    /** Rows on every tab, which keeps the picker open. */
    availableCount: counts.commands + counts.prompts,
    /** Rows on the open tab. */
    options,
    /** -1 until the operator moves the highlight. */
    selectedIndex,
    setChosenTab,
    tab,
  };
}
