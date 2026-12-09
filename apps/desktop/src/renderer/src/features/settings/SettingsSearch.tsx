import {
  Fragment,
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { CloseIcon, SearchIcon } from "../../icons";
import {
  ariaKeyShortcutsFor,
  chordLabelFor,
  useKeybindings,
} from "../../lib/keybindings-store";
import {
  settingsSearchLabelParts,
  type SettingsSearchItem,
} from "./settings-search";

/**
 * The Settings search field, pinned under Exit Settings. Typing replaces
 * the section list with results (see `SettingsSearchResults`); clearing the
 * field brings it back.
 *
 * The field is an ARIA combobox: focus stays in it, the arrows move the
 * active result through `aria-activedescendant`, Enter opens it, and Escape
 * clears the query. The results are plain options with no controls in them,
 * so they are a `listbox`, not a grid.
 */
export const SettingsSearchField = forwardRef<HTMLInputElement, {
  query: string;
  listboxId: string;
  activeOptionId: string | undefined;
  expanded: boolean;
  onQueryChange: (query: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}>(function SettingsSearchField(props, ref) {
  const keybindings = useKeybindings();
  const chord = chordLabelFor(keybindings, "navigation.find");
  return (
    <div className="settings-search" role="search">
      <span aria-hidden="true" className="settings-search__icon">
        <SearchIcon size={13} />
      </span>
      <input
        ref={ref}
        aria-activedescendant={props.activeOptionId}
        aria-autocomplete="list"
        aria-controls={props.expanded ? props.listboxId : undefined}
        aria-expanded={props.expanded}
        aria-keyshortcuts={[ariaKeyShortcutsFor(keybindings, "navigation.find"), "/"]
          .filter(Boolean)
          .join(" ")}
        aria-label="Search settings"
        autoComplete="off"
        className="settings-search__input"
        placeholder="Search settings"
        role="combobox"
        spellCheck={false}
        type="text"
        value={props.query}
        onChange={(event) => props.onQueryChange(event.target.value)}
        onKeyDown={props.onKeyDown}
      />
      {props.query ? (
        <button
          aria-label="Clear search"
          className="settings-search__clear"
          type="button"
          onClick={() => {
            props.onQueryChange("");
            if (typeof ref === "object") ref?.current?.focus();
          }}
        >
          <CloseIcon aria-hidden="true" size={12} />
        </button>
      ) : chord ? (
        <kbd aria-hidden="true" className="settings-search__chord">{chord}</kbd>
      ) : null}
    </div>
  );
});

export function settingsSearchOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

/**
 * The results, in the nav's own lane: the lane is the fixed box, so the
 * field above never moves as the list grows or shrinks.
 */
export function SettingsSearchResults(props: {
  listboxId: string;
  query: string;
  results: readonly SettingsSearchItem[];
  total: number;
  activeIndex: number;
  openedId: string | undefined;
  onActiveIndexChange: (index: number) => void;
  onOpen: (item: SettingsSearchItem) => void;
}) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const activeIndex = props.activeIndex;
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`#${CSS.escape(settingsSearchOptionId(props.listboxId, activeIndex))}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, props.listboxId]);
  const query = props.query.trim();
  const more = props.total - props.results.length;
  return (
    // Never a Tab stop, as `Select`'s list is not: Chromium makes an
    // overflowing scroller with nothing focusable in it one, and focus
    // belongs in the field, whose arrows reach and scroll to every option.
    <div className="settings-search-results" tabIndex={-1}>
      {/* Announced as the query changes, so a screen reader hears how the
          list changed without leaving the field. */}
      <p className="settings-search-results__status" role="status">
        {props.total === 0
          ? `No settings match ${query}`
          : `${props.total} ${props.total === 1 ? "result" : "results"}`}
      </p>
      {props.results.length === 0 ? (
        <p className="settings-search-results__empty">
          No settings match “{query}”.
        </p>
      ) : (
        <ul
          ref={listRef}
          aria-label="Settings search results"
          className="settings-search-results__list"
          id={props.listboxId}
          role="listbox"
        >
          {props.results.map((item, index) => (
            // The field's arrow keys reach every option; a pointer clicks one.
            <li
              key={item.id}
              aria-selected={index === activeIndex}
              className={`settings-search-results__option${
                index === activeIndex ? " is-active" : ""
              }${item.id === props.openedId ? " is-opened" : ""}`}
              id={settingsSearchOptionId(props.listboxId, index)}
              role="option"
              // Focusable by script only, as options are; the field keeps
              // focus (see onMouseDown), so this is never a Tab stop.
              tabIndex={-1}
              onClick={() => props.onOpen(item)}
              // Keep focus in the field, which owns the keyboard.
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => {
                if (index !== activeIndex) props.onActiveIndexChange(index);
              }}
            >
              <span className="settings-search-results__label">
                {settingsSearchLabelParts(item.label, props.query).map((part, partIndex) =>
                  part.match ? (
                    <mark key={partIndex} className="settings-search-results__match">
                      {part.text}
                    </mark>
                  ) : (
                    <Fragment key={partIndex}>{part.text}</Fragment>
                  ))}
              </span>{" "}
              <span className="settings-search-results__path">
                {item.path.map((segment, segmentIndex) => (
                  <Fragment key={segmentIndex}>
                    {segmentIndex > 0 ? (
                      <>
                        {" "}
                        <span aria-hidden="true" className="settings-search-results__separator">›</span>
                        {" "}
                      </>
                    ) : null}
                    {segment}
                  </Fragment>
                ))}
              </span>
              {item.unavailableReason ? (
                <>
                  {" "}
                  <span className="settings-search-results__reason">
                    {item.unavailableReason}
                  </span>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {more > 0 ? (
        <p className="settings-search-results__more">
          {more} more. Keep typing to narrow the list.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The search's keyboard and selection state, kept beside the field so the
 * screen only decides what a result opens.
 */
export function useSettingsSearchListState(results: readonly SettingsSearchItem[]) {
  const listboxId = useId().replace(/:/g, "");
  const [activeIndex, setActiveIndex] = useState(0);
  const count = results.length;
  const clamped = count === 0 ? -1 : Math.min(activeIndex, count - 1);
  return {
    listboxId,
    activeIndex: clamped,
    activeOptionId: clamped >= 0 ? settingsSearchOptionId(listboxId, clamped) : undefined,
    setActiveIndex,
    /** Arrow keys move the active result and wrap at either end; Home and
     *  End stay in the text. */
    move: (delta: number) => {
      if (count === 0) return;
      setActiveIndex((((clamped + delta) % count) + count) % count);
    },
    reset: () => setActiveIndex(0),
  };
}
