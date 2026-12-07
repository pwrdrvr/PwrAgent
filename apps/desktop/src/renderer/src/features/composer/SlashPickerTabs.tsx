import {
  SLASH_PICKER_TAB_LABELS,
  SLASH_PICKER_TABS,
  type SlashPickerTab,
} from "./slash-picker-tabs";

/**
 * The `/` picker's tab strip. Focus stays in the composer: the arrow keys
 * there switch tabs, so the tabs take clicks but are not Tab stops.
 */
export function SlashPickerTabs(props: {
  activeTab: SlashPickerTab;
  counts: Readonly<Record<SlashPickerTab, number>>;
  listboxId: string;
  onChoose: (tab: SlashPickerTab) => void;
}) {
  return (
    <div className="composer__slash-tabs">
      <div className="composer__slash-tablist" role="tablist" aria-label="Command picker">
        {SLASH_PICKER_TABS.map((tab) => (
          <button
            key={tab}
            id={`${props.listboxId}-tab-${tab}`}
            aria-controls={props.listboxId}
            aria-label={`${SLASH_PICKER_TAB_LABELS[tab]} (${props.counts[tab]})`}
            aria-selected={tab === props.activeTab}
            className={`composer__slash-tab${tab === props.activeTab ? " is-active" : ""}`}
            role="tab"
            tabIndex={-1}
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => props.onChoose(tab)}
          >
            {SLASH_PICKER_TAB_LABELS[tab]}
            <span className="composer__slash-tab-count">{props.counts[tab]}</span>
          </button>
        ))}
      </div>
      <span className="composer__slash-tabs-hint" aria-hidden="true">← → to switch</span>
    </div>
  );
}

const SLASH_PICKER_EMPTY_TEXT: Record<SlashPickerTab, string> = {
  commands: "No commands are available here.",
  prompts: "No saved prompts yet. Hover a message you sent and choose Save as prompt.",
  recent: "Messages you send in this project's threads show here.",
};

/** What an empty tab says while nothing is typed after `/`. */
export function SlashPickerEmptyTab(props: { tab: SlashPickerTab }) {
  return (
    <p className="composer__skill-picker-empty" role="status">
      {SLASH_PICKER_EMPTY_TEXT[props.tab]}
    </p>
  );
}
