/**
 * The `/` picker's tabs: Commands (PwrAgent and provider commands, skills),
 * Prompts (saved prompts) and Recent (messages sent in this project). Tab
 * still accepts the highlighted row, as in
 * every completion menu; ←/→ switch tabs while nothing is typed after `/`,
 * where the caret has nowhere useful to go. Typing searches both tabs.
 */
export type SlashPickerTab = "commands" | "prompts" | "recent";

export const SLASH_PICKER_TABS: readonly SlashPickerTab[] = ["commands", "prompts", "recent"];

export const SLASH_PICKER_TAB_LABELS: Record<SlashPickerTab, string> = {
  commands: "Commands",
  prompts: "Prompts",
  recent: "Recent",
};

/** The open tab's list, as a screen reader announces it. */
export const SLASH_PICKER_LISTBOX_LABELS: Record<SlashPickerTab, string> = {
  commands: "Commands",
  prompts: "Saved prompts",
  recent: "Recent messages",
};

/**
 * The tab the picker shows. A tab the operator chose stays while nothing is
 * typed, even when it is empty, so its empty state can teach. Otherwise an
 * empty tab gives way to the first tab with a match, so a query never looks
 * like it found nothing because the wrong tab was open.
 */
export function resolveSlashPickerTab(
  chosen: SlashPickerTab | undefined,
  query: string,
  counts: Readonly<Record<SlashPickerTab, number>>,
): SlashPickerTab {
  if (chosen && (counts[chosen] > 0 || query === "")) return chosen;
  return SLASH_PICKER_TABS.find((tab) => counts[tab] > 0) ?? chosen ?? "commands";
}

export type SlashPickerKey = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
};

export type SlashPickerKeyAction =
  | { type: "switch"; tab: SlashPickerTab }
  /** Claim the key so it neither moves the caret nor sends the draft. */
  | { type: "consume" }
  | undefined;

/**
 * What a key does to the open picker before the list sees it. ←/→ move
 * between tabs (without wrapping) only while the query is empty and nothing
 * follows the caret; at either end the key is still claimed, so the caret
 * never jumps in front of `/` and closes the picker. With text after the
 * caret (`/|review foo`) the arrows stay the caret's. On an empty tab,
 * Enter would otherwise send the bare `/` and ↑/↓ would recall an old
 * draft, so they do nothing. Tab and Shift+Enter keep their usual meaning,
 * so focus can always leave.
 */
export function slashPickerKeyAction(params: {
  event: SlashPickerKey;
  query: string;
  /** Nothing follows the caret in the draft. */
  atEnd: boolean;
  tab: SlashPickerTab;
  tabHasOptions: boolean;
}): SlashPickerKeyAction {
  const { event } = params;
  const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (
    plain
    && params.query === ""
    && params.atEnd
    && (event.key === "ArrowLeft" || event.key === "ArrowRight")
  ) {
    const index = SLASH_PICKER_TABS.indexOf(params.tab);
    const next = SLASH_PICKER_TABS[event.key === "ArrowRight"
      ? Math.min(index + 1, SLASH_PICKER_TABS.length - 1)
      : Math.max(index - 1, 0)]!;
    return next === params.tab ? { type: "consume" } : { type: "switch", tab: next };
  }
  if (
    !params.tabHasOptions
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
    && ((event.key === "Enter" && !event.shiftKey) || event.key === "ArrowUp" || event.key === "ArrowDown")
  ) {
    return { type: "consume" };
  }
  return undefined;
}
