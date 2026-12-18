import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { ClockIcon } from "../../icons/ClockIcon";
import { CloseIcon } from "../../icons/CloseIcon";
import { SearchIcon } from "../../icons/SearchIcon";
import { SmileyIcon } from "../../icons/SmileyIcon";
import { UserIcon } from "../../icons/UserIcon";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useHoverTransitionGrace } from "../../lib/useHoverTransitionGrace";
import {
  getCachedEmojiCatalog,
  loadEmojiCatalog,
} from "../../lib/emoji-shortcodes";
import type { ReactionEmojiCatalog } from "./reaction-emoji-catalog";
import {
  BASE_REACTION_ENTRIES,
  INITIAL_REACTION_PICKER_LEAVE_STATE,
  LABEL_LETTER_REACTIONS,
  LABEL_NUMBER_REACTIONS,
  QUICK_REACTIONS,
  REACTION_CATEGORIES,
  REACTION_PICKER_COLUMNS,
  isSyntheticStationaryPointerLeave,
  moveReactionGridIndex,
  normalizeEmojiKey,
  placeReactionPicker,
  readRecentReactions,
  recordRecentReactionList,
  searchReactionEmojis,
  transitionReactionPickerLeaveState,
  writeRecentReactions,
  type ReactionCategoryId,
  type ReactionEmojiEntry,
  type ReactionPickerLeaveEvent,
  type ReactionPickerLeaveState,
  type ReactionPickerPlacement,
  type ReactionPickerPlacementState,
  type ReactionPickerPlacementTrigger,
  type ReactionPickerPointerPoint,
} from "./reaction-picker-model";

const DEFAULT_PICKER_WIDTH = 316;
const DEFAULT_PICKER_HEIGHT = 264;

const BASE_BY_KEY = new Map<string, ReactionEmojiEntry>(
  BASE_REACTION_ENTRIES.map((entry) => [normalizeEmojiKey(entry.emoji), entry]),
);

function resolveEntryForEmoji(
  emoji: string,
  catalog: ReactionEmojiCatalog | undefined,
): ReactionEmojiEntry {
  const key = normalizeEmojiKey(emoji);
  return (
    catalog?.byKey.get(key)
    ?? BASE_BY_KEY.get(key)
    ?? {
      emoji,
      name: emoji,
      shortcode: "reaction",
      category: "quick",
      keywords: [emoji],
    }
  );
}

type ReactionSection = {
  id: string;
  label: string;
  entries: readonly ReactionEmojiEntry[];
};

function CategoryIcon(props: { category: ReactionCategoryId }) {
  const svgProps = {
    width: 14,
    height: 14,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };

  switch (props.category) {
    case "quick":
      return <ClockIcon size={14} aria-hidden="true" />;
    case "smileys_emotion":
      return <SmileyIcon size={14} aria-hidden="true" />;
    case "people_body":
      return <UserIcon size={14} aria-hidden="true" />;
    case "animals_nature":
      return (
        <svg {...svgProps}>
          <path d="M5 19c8 0 14-5 14-14-9 0-14 6-14 14Z" />
          <path d="M5 19c2.5-2.5 5.5-5.5 9-9" />
        </svg>
      );
    case "food_drink":
      return (
        <svg {...svgProps}>
          <path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9Z" />
          <path d="M16 10h2a2.5 2.5 0 0 1 0 5h-2" />
          <path d="M7 5v1.5M11 4.5v2" />
        </svg>
      );
    case "travel_activities":
      return (
        <svg {...svgProps}>
          <circle cx="12" cy="12" r="9" />
          <polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5" />
        </svg>
      );
    case "objects":
      return (
        <svg {...svgProps}>
          <path d="M9 18h6" />
          <path d="M10 21h4" />
          <path d="M12 3a6 6 0 0 0-3.5 10.9c.7.5 1.1 1.3 1.2 2.1h4.6c.1-.8.5-1.6 1.2-2.1A6 6 0 0 0 12 3Z" />
        </svg>
      );
    case "symbols":
      return (
        <svg {...svgProps}>
          <path d="M12 4.5 14.3 9l5 .7-3.6 3.5.9 5L12 15.8 7.4 18.2l.9-5L4.7 9.7l5-.7L12 4.5Z" />
        </svg>
      );
    case "labels":
      return (
        <svg {...svgProps}>
          <path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16" />
        </svg>
      );
    case "flags":
      return (
        <svg {...svgProps}>
          <path d="M6 20V5" />
          <path d="M6 5h11l-2.2 4 2.2 4H6" />
        </svg>
      );
  }
}

type ReactionPickerProps = {
  open: boolean;
  /** Emoji currently present on the thread; shown as toggled-on. */
  current: string[];
  /** Element the picker anchors to (the add-reaction button). */
  anchorRef: React.RefObject<HTMLElement | null>;
  onSelect: (emoji: string) => void;
  onDismiss: () => void;
};

type OpenReactionPickerProps = Omit<ReactionPickerProps, "open">;

export function ReactionPicker(props: ReactionPickerProps) {
  if (!props.open) {
    return null;
  }
  return (
    <OpenReactionPicker
      current={props.current}
      anchorRef={props.anchorRef}
      onSelect={props.onSelect}
      onDismiss={props.onDismiss}
    />
  );
}

function OpenReactionPicker(props: OpenReactionPickerProps) {
  const { current, anchorRef, onSelect, onDismiss } = props;
  const surfaceRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const gridBodyRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [placement, setPlacement] = useState<ReactionPickerPlacement>();
  const placementStateRef = useRef<ReactionPickerPlacementState | undefined>(
    undefined,
  );
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<ReactionCategoryId>("quick");
  const [catalog, setCatalog] = useState<ReactionEmojiCatalog | undefined>(() =>
    getCachedEmojiCatalog(),
  );
  // Snapshot recents and thread-only active rows on open so toggling multiple
  // emojis in one session never shifts the Quick grid under the cursor.
  const [initialRecents] = useState<string[]>(() => readRecentReactions());
  const [initialCurrent] = useState<string[]>(() => current);
  const latestRecentsRef = useRef<string[]>(initialRecents);
  const [previewEntry, setPreviewEntry] = useState<ReactionEmojiEntry | undefined>();

  const {
    cancelHoverDismiss,
    dismissAfterGrace,
    dismissImmediately,
  } = useHoverTransitionGrace(onDismiss);

  const leaveStateRef = useRef<ReactionPickerLeaveState>(
    INITIAL_REACTION_PICKER_LEAVE_STATE,
  );
  const lastInsidePointerRef = useRef<ReactionPickerPointerPoint | undefined>(
    undefined,
  );

  const recordInsidePointer = useCallback(
    (event: { clientX: number; clientY: number }): void => {
      // The picker always stays >= 8px inside viewport margins, so real
      // in-picker pointer events have non-zero coordinates; ignore unpositioned
      // synthetic events (0, 0) such as keyboard-activated clicks or bare DOM dispatches.
      if (event.clientX === 0 && event.clientY === 0) {
        return;
      }
      lastInsidePointerRef.current = {
        x: event.clientX,
        y: event.clientY,
      };
    },
    [],
  );

  const dispatchLeaveEvent = useCallback(
    (event: ReactionPickerLeaveEvent): void => {
      const transition = transitionReactionPickerLeaveState(
        leaveStateRef.current,
        event,
      );
      leaveStateRef.current = transition.state;
      switch (transition.effect) {
        case "arm_timer":
          dismissAfterGrace();
          break;
        case "cancel_timer":
          cancelHoverDismiss();
          break;
        case "dismiss_now":
          dismissImmediately();
          break;
        case "none":
          break;
      }
    },
    [cancelHoverDismiss, dismissAfterGrace, dismissImmediately],
  );

  const handleImmediateDismiss = useCallback((): void => {
    dispatchLeaveEvent("dismiss_immediate");
  }, [dispatchLeaveEvent]);

  // Warm the full emoji catalog chunk lazily on first open so startup stays lean.
  // A transient import failure clears the cached promise so the next open retries.
  useEffect(() => {
    const cached = getCachedEmojiCatalog();
    if (cached) {
      setCatalog(cached);
      return;
    }
    let cancelled = false;
    void loadEmojiCatalog()
      .then((loaded) => {
        if (!cancelled) {
          setCatalog(loaded);
        }
      })
      .catch(() => {
        // Keep Quick + Labels usable; next open retries the chunk load.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Register Escape handling with the shared dismissable layer stack so
  // Escape closes only this popover and returns focus to the trigger.
  useDismissableLayer({
    open: true,
    onDismiss: handleImmediateDismiss,
    surfaceRef,
    triggerRef: anchorRef,
  });

  const isPlaced = placement !== undefined;

  // The picker is portaled to <body> with position:fixed because the sidebar
  // scroll container clips overflow on both axes. It pins the anchor rect when
  // it opens and holds that position: the row under the button can move while
  // the pointer rests on the picker (a chip line appears on a row above,
  // Attention re-ranks), and following it would move the picker out from
  // under the pointer. Re-measure only the picker's own size once the portal
  // mounts and whenever its content changes (category switch, search, async
  // catalog load); only a window resize re-pins to the button.
  useLayoutEffect(() => {
    const update = (trigger: ReactionPickerPlacementTrigger): void => {
      const pinned = placementStateRef.current;
      // A content pass keeps the pinned anchor, so only the first pass and a
      // window resize read the button's rect.
      const anchorRect = pinned && trigger === "content"
        ? pinned.pinnedAnchor
        : anchorRef.current?.getBoundingClientRect();
      if (!anchorRect) {
        return;
      }
      const measured = surfaceRef.current?.getBoundingClientRect();
      const width =
        measured && measured.width > 0 ? measured.width : DEFAULT_PICKER_WIDTH;
      const height =
        measured && measured.height > 0 ? measured.height : DEFAULT_PICKER_HEIGHT;
      const next = placeReactionPicker(pinned, {
        trigger,
        anchor: anchorRect,
        picker: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      });
      placementStateRef.current = next;
      setPlacement(next.placement);
    };
    const handleContentResize = (): void => update("content");
    const handleViewportResize = (): void => update("viewport");

    handleContentResize();

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function" && surfaceRef.current) {
      resizeObserver = new ResizeObserver(handleContentResize);
      resizeObserver.observe(surfaceRef.current);
    }

    window.addEventListener("resize", handleViewportResize);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", handleViewportResize);
    };
  }, [anchorRef, isPlaced, activeCategory, query, catalog, initialRecents.length, initialCurrent.length]);

  // Focus the search field immediately once the picker is mounted and placed.
  useEffect(() => {
    if (!isPlaced) {
      return;
    }
    searchInputRef.current?.focus();
  }, [isPlaced]);

  // Dismiss on pointer-down outside both the popover and its trigger button
  // (ignoring the trigger avoids a dismiss-then-reopen flicker on click).
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (
        surfaceRef.current?.contains(target)
        || anchorRef.current?.contains(target)
      ) {
        return;
      }
      handleImmediateDismiss();
    };
    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, {
        capture: true,
      });
    };
  }, [handleImmediateDismiss, anchorRef]);

  // Map normalized key -> exact stored reaction string on the thread so
  // toggling off a stored VS16 variant (e.g. "❤" vs "❤️") removes the exact
  // stored entry instead of appending a duplicate.
  const currentByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const emoji of current) {
      const key = normalizeEmojiKey(emoji);
      if (!map.has(key)) {
        map.set(key, emoji);
      }
    }
    return map;
  }, [current]);

  const isSearching = query.trim().length > 0;

  const searchResults = useMemo(() => {
    if (!isSearching) {
      return [];
    }
    const source = catalog?.all ?? BASE_REACTION_ENTRIES;
    return searchReactionEmojis(source, query);
  }, [catalog, isSearching, query]);

  const sections = useMemo<ReactionSection[]>(() => {
    if (isSearching) {
      if (searchResults.length === 0) {
        return [];
      }
      return [{ id: "search", label: "Matches", entries: searchResults }];
    }

    if (activeCategory === "quick") {
      const result: ReactionSection[] = [];
      const shownKeys = new Set<string>();

      const recentEntries = initialRecents.map((emoji) =>
        resolveEntryForEmoji(emoji, catalog),
      );
      if (recentEntries.length > 0) {
        for (const entry of recentEntries) {
          shownKeys.add(normalizeEmojiKey(entry.emoji));
        }
        result.push({
          id: "recent",
          label: "Recent",
          entries: recentEntries,
        });
      }

      for (const entry of QUICK_REACTIONS) {
        shownKeys.add(normalizeEmojiKey(entry.emoji));
      }

      const extraActive: ReactionEmojiEntry[] = [];
      for (const emoji of initialCurrent) {
        const key = normalizeEmojiKey(emoji);
        if (shownKeys.has(key)) {
          continue;
        }
        shownKeys.add(key);
        const resolved = resolveEntryForEmoji(emoji, catalog);
        extraActive.push(
          resolved.emoji === emoji ? resolved : { ...resolved, emoji },
        );
      }

      result.push({
        id: "quick",
        label: "Quick",
        entries: QUICK_REACTIONS,
      });

      // Below Quick: the box is sized for Recent + Quick, so a row here would
      // push the fixed Quick palette out of view on open.
      if (extraActive.length > 0) {
        result.push({
          id: "active",
          label: "On this thread",
          entries: extraActive,
        });
      }
      return result;
    }

    if (activeCategory === "labels") {
      return [
        { id: "numbers", label: "Numbers", entries: LABEL_NUMBER_REACTIONS },
        { id: "letters", label: "Letters", entries: LABEL_LETTER_REACTIONS },
      ];
    }

    const entries = catalog?.byCategory[activeCategory] ?? [];
    const meta = REACTION_CATEGORIES.find((item) => item.id === activeCategory);
    return [
      {
        id: activeCategory,
        label: meta?.label ?? "Emoji",
        entries,
      },
    ];
  }, [activeCategory, catalog, initialCurrent, initialRecents, isSearching, searchResults]);

  const sectionLengths = useMemo(
    () => sections.map((section) => section.entries.length),
    [sections],
  );

  const flatEntries = useMemo(
    () => sections.flatMap((section) => section.entries),
    [sections],
  );

  const handleSelectEntry = useCallback(
    (entry: ReactionEmojiEntry, fromSearchEnter: boolean) => {
      const key = normalizeEmojiKey(entry.emoji);
      const storedActive = currentByKey.get(key);
      if (storedActive === undefined) {
        const nextRecents = recordRecentReactionList(
          latestRecentsRef.current,
          entry.emoji,
        );
        latestRecentsRef.current = nextRecents;
        writeRecentReactions(nextRecents);
      }
      dispatchLeaveEvent("pick");
      if (fromSearchEnter) {
        searchInputRef.current?.select();
      }
      onSelect(storedActive ?? entry.emoji);
    },
    [currentByKey, dispatchLeaveEvent, onSelect],
  );

  const focusGridButton = useCallback((index: number): void => {
    const button = gridBodyRef.current?.querySelector<HTMLButtonElement>(
      `[data-reaction-index="${index}"]`,
    );
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const handleSearchKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter" && flatEntries.length > 0) {
      event.preventDefault();
      handleSelectEntry(flatEntries[0]!, true);
      return;
    }
    if (event.key === "ArrowDown" && flatEntries.length > 0) {
      event.preventDefault();
      dispatchLeaveEvent("interact_inside");
      focusGridButton(0);
    }
  };

  const handleGridKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    entry: ReactionEmojiEntry,
    flatIndex: number,
  ): void => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleSelectEntry(entry, false);
      return;
    }
    if (
      event.key === "ArrowRight"
      || event.key === "ArrowLeft"
      || event.key === "ArrowDown"
      || event.key === "ArrowUp"
      || event.key === "Home"
      || event.key === "End"
    ) {
      event.preventDefault();
      dispatchLeaveEvent("interact_inside");
      const next = moveReactionGridIndex(
        flatIndex,
        event.key,
        sectionLengths,
        REACTION_PICKER_COLUMNS,
      );
      if (next === undefined) {
        searchInputRef.current?.focus();
      } else {
        focusGridButton(next);
      }
      return;
    }
    // Typing a printable character while focused in the grid jumps straight to
    // search so operators never need to click back into the search box.
    if (
      event.key.length === 1
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
    ) {
      event.preventDefault();
      dispatchLeaveEvent("interact_inside");
      setQuery((prev) => prev + event.key);
      setPreviewEntry(undefined);
      if (gridBodyRef.current) {
        gridBodyRef.current.scrollTop = 0;
      }
      searchInputRef.current?.focus();
    }
  };

  const handleCategoryChange = (category: ReactionCategoryId): void => {
    dispatchLeaveEvent("interact_inside");
    setActiveCategory(category);
    setPreviewEntry(undefined);
    if (gridBodyRef.current) {
      gridBodyRef.current.scrollTop = 0;
    }
  };

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % REACTION_CATEGORIES.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + REACTION_CATEGORIES.length) % REACTION_CATEGORIES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = REACTION_CATEGORIES.length - 1;
    } else if (event.key === "ArrowDown" && flatEntries.length > 0) {
      event.preventDefault();
      dispatchLeaveEvent("interact_inside");
      focusGridButton(0);
      return;
    }
    if (nextIndex !== undefined) {
      event.preventDefault();
      const nextCategory = REACTION_CATEGORIES[nextIndex]!;
      handleCategoryChange(nextCategory.id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  if (!placement) {
    return null;
  }

  const activePreview =
    previewEntry ?? (isSearching ? searchResults[0] : undefined);
  const activePreviewIsOn = activePreview
    ? currentByKey.has(normalizeEmojiKey(activePreview.emoji))
    : false;

  let runningIndex = 0;

  return createPortal(
    <div
      ref={surfaceRef}
      className="reaction-picker"
      role="dialog"
      aria-label="Add reaction"
      data-placement={placement.side}
      style={{ top: placement.top, left: placement.left }}
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={(event) => {
        recordInsidePointer(event);
        dispatchLeaveEvent("pointer_enter");
      }}
      onMouseMove={recordInsidePointer}
      onMouseDown={recordInsidePointer}
      onMouseLeave={(event) => {
        if (
          isSyntheticStationaryPointerLeave(lastInsidePointerRef.current, {
            x: event.clientX,
            y: event.clientY,
          })
        ) {
          return;
        }
        lastInsidePointerRef.current = undefined;
        dispatchLeaveEvent("pointer_leave");
      }}
    >
      <div className="reaction-picker__search">
        <SearchIcon
          size={13}
          className="reaction-picker__search-icon"
          aria-hidden="true"
        />
        <input
          ref={searchInputRef}
          type="search"
          aria-label="Search emoji"
          className="reaction-picker__search-input"
          placeholder="Search emoji…"
          value={query}
          onChange={(event) => {
            dispatchLeaveEvent("interact_inside");
            setQuery(event.currentTarget.value);
            setPreviewEntry(undefined);
            if (gridBodyRef.current) {
              gridBodyRef.current.scrollTop = 0;
            }
          }}
          onKeyDown={handleSearchKeyDown}
        />
        {query.length > 0 ? (
          <button
            type="button"
            className="reaction-picker__search-clear"
            aria-label="Clear search"
            onClick={() => {
              dispatchLeaveEvent("interact_inside");
              setQuery("");
              setPreviewEntry(undefined);
              searchInputRef.current?.focus();
            }}
          >
            <CloseIcon size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {!isSearching ? (
        <div
          className="reaction-picker__tabs"
          role="tablist"
          aria-label="Emoji categories"
        >
          {REACTION_CATEGORIES.map((category, index) => {
            const selected = activeCategory === category.id;
            return (
              <button
                key={category.id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-label={category.label}
                tabIndex={selected ? 0 : -1}
                className={`reaction-picker__tab tooltip-target${
                  selected ? " is-active" : ""
                }`}
                data-tooltip={category.label}
                onClick={() => handleCategoryChange(category.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                <CategoryIcon category={category.id} />
              </button>
            );
          })}
        </div>
      ) : null}

      <div
        ref={gridBodyRef}
        className="reaction-picker__body"
        onMouseLeave={() => setPreviewEntry(undefined)}
      >
        {sections.length === 0 ? (
          <div className="reaction-picker__empty" role="status">
            No matching emoji
          </div>
        ) : (
          sections.map((section) => {
            if (section.entries.length === 0) {
              return (
                <div
                  key={section.id}
                  className="reaction-picker__empty"
                  role="status"
                >
                  Loading emoji…
                </div>
              );
            }
            return (
              <div
                key={section.id}
                className="reaction-picker__section"
                role="group"
                aria-label={section.label}
              >
                <div className="reaction-picker__section-label">
                  {section.label}
                </div>
                <div className="reaction-picker__grid">
                  {section.entries.map((entry) => {
                    const flatIndex = runningIndex++;
                    const isOn = currentByKey.has(normalizeEmojiKey(entry.emoji));
                    const isSearchTopMatch =
                      isSearching && flatIndex === 0 && !previewEntry;
                    return (
                      <button
                        key={`${section.id}:${normalizeEmojiKey(entry.emoji)}`}
                        type="button"
                        data-reaction-index={flatIndex}
                        aria-label={entry.name}
                        aria-pressed={isOn}
                        className={`reaction-picker__option${
                          isOn ? " is-active" : ""
                        }${isSearchTopMatch ? " is-match" : ""}`}
                        onMouseEnter={() => setPreviewEntry(entry)}
                        onFocus={() => setPreviewEntry(entry)}
                        onClick={() => handleSelectEntry(entry, false)}
                        onKeyDown={(event) =>
                          handleGridKeyDown(event, entry, flatIndex)
                        }
                      >
                        <span aria-hidden="true">{entry.emoji}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="reaction-picker__footer">
        {activePreview ? (
          <>
            <span className="reaction-picker__preview-emoji" aria-hidden="true">
              {activePreview.emoji}
            </span>
            <span className="reaction-picker__preview-name">
              {activePreview.name}
            </span>
            <span className="reaction-picker__preview-meta">
              {activePreviewIsOn ? "Active" : `:${activePreview.shortcode}:`}
            </span>
          </>
        ) : (
          <span className="reaction-picker__footer-hint">
            Pick a reaction
          </span>
        )}
      </div>
    </div>,
    document.body,
  );
}
