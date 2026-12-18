import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { BranchIcon, SearchIcon } from "../../icons";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { portalViewportTop } from "../../lib/useViewportTooltip";
import { useCloseOnOutsidePointer, useTodoFactMenuPlacement } from "../thread-todos/TodoFactMenu";
import { useDismissableMenu } from "./ComposerDropdown";
import { useComposerPopoverClamp } from "./useComposerPopoverClamp";

/** Search row, eyebrow and three rows: below this the panel is not usable. */
const BRANCH_PICKER_MIN_HEIGHT = 180;

export type LaunchpadBranchOption = {
  name: string;
  /** Last commit time on the branch tip, in unix seconds. */
  lastCommitAt?: number;
  /** Checked out by another worktree. */
  inUse?: boolean;
  /** The repository's currently checked-out branch. */
  current?: boolean;
  /** The repository's default branch (origin/HEAD, or main/master/...). */
  isDefault?: boolean;
  /**
   * Display text for rows whose `name` is a sentinel rather than a branch
   * (the handoff dialog's `"HEAD"` → "Detached HEAD"). Falls back to `name`.
   */
  label?: string;
  /**
   * Hold the row above the recency-ordered list no matter what is selected.
   * A sentinel row has no commit date, so recency ordering would drop it in
   * an arbitrary spot once the operator picks a real branch.
   */
  pinned?: boolean;
  /** The checkout this picker is for was on this branch before. */
  previous?: boolean;
};

/**
 * Searchable branch picker for the worktree launchpad. Replaces the plain
 * dropdown with a filterable list that shows each branch's recency ("2m ago")
 * and whether it is the current branch or already in use by a worktree.
 *
 * Preserves the dropdown's a11y contract — trigger labelled "Base branch" with
 * `value`/`data-value`, a `composer-dropdown--branch` wrapper, and a
 * `role="listbox"` of `role="option"` rows — so existing tests and e2e specs
 * keep targeting it the same way.
 */
export function BranchPicker(props: {
  ariaLabel: string;
  className?: string;
  disabled?: boolean;
  id?: string;
  onChange: (value: string) => void;
  options: LaunchpadBranchOption[];
  projectLabel?: string;
  /** Text above the list in place of "Branch off from <project>". */
  eyebrow?: ReactNode;
  value: string;
  /**
   * Replaces the composer pill with the caller's own trigger content, such as
   * the Details rail's branch row. The trigger keeps its a11y contract.
   */
  trigger?: { className: string; content: ReactNode };
  /**
   * Draws the menu on `document.body`, placed against the trigger, for a
   * host that clips its children (the context rail).
   */
  portal?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const portal = props.portal === true;
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismissableMenu<HTMLDivElement>(open && !portal, close);
  // A portaled menu is outside `ref`, so it registers itself as part of the
  // layer and a press inside it is not "outside".
  const getPortaledSurface = useCallback(() => menuRef.current, []);
  useDismissableLayer({
    open: open && portal,
    onDismiss: close,
    surfaceRef: ref,
    triggerRef,
    getPortaledSurface,
  });
  useCloseOnOutsidePointer({ open: open && portal, triggerRef, menuRef, onClose: close });
  const placement = useTodoFactMenuPlacement({ open: open && portal, triggerRef, menuRef, width: 320 });
  const onOpenChange = props.onOpenChange;
  // Balanced, like the rail's other portaled menus: true while open, false
  // on close or unmount, and nothing for a picker that never opened.
  useEffect(() => {
    if (!open) return undefined;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [onOpenChange, open]);

  const normalizedQuery = query.trim().toLowerCase();
  // Pin the anchor branches — caller-pinned sentinels, the one you'll branch
  // off (selected), the repo default, and the checked-out branch — to the top,
  // deduped in that priority order. Everything else follows in recency order.
  // When the three anchors are the same branch (the common case) this is a
  // single pinned row.
  const { pinnedOptions, restOptions } = useMemo(() => {
    const byName = new Map(props.options.map((option) => [option.name, option]));
    const pinnedNames = new Set<string>();
    const pinned: LaunchpadBranchOption[] = [];
    const addPin = (option?: LaunchpadBranchOption): void => {
      if (option && !pinnedNames.has(option.name)) {
        pinnedNames.add(option.name);
        pinned.push(option);
      }
    };
    for (const option of props.options) {
      if (option.pinned) {
        addPin(option);
      }
    }
    addPin(byName.get(props.value));
    addPin(props.options.find((option) => option.isDefault));
    addPin(props.options.find((option) => option.current));
    const rest = props.options.filter((option) => !pinnedNames.has(option.name));
    return { pinnedOptions: pinned, restOptions: rest };
  }, [props.options, props.value]);

  const matchesQuery = (option: LaunchpadBranchOption): boolean =>
    !normalizedQuery
    || option.name.toLowerCase().includes(normalizedQuery)
    || Boolean(option.label?.toLowerCase().includes(normalizedQuery));
  const visiblePinned = pinnedOptions.filter(matchesQuery);
  const visibleRest = restOptions.filter(matchesQuery);
  const flatVisible = [...visiblePinned, ...visibleRest];

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  // The popover is anchored to the trigger, which sits near the right edge of
  // the composer toolbar. In the launchpad, keep it inside the settings row so
  // it cannot extend beneath the thread sidebar; dialog uses fall back to the
  // viewport gutters. Runs before paint so there's no visible jump, and
  // re-clamps on resize while open.
  const clampStyle = useComposerPopoverClamp(open && !portal, menuRef);
  // The panel opens upward with a fixed height. The composer chip sits near
  // the window's bottom edge, but the handoff dialog's field sits mid-window,
  // where 420px can run past the top. Cap the box by the room above the
  // trigger, measured on open and on resize, never per keystroke, so the box
  // still holds while the operator filters. A portaled menu is placed, and
  // capped, against its trigger by `placement` instead.
  const [roomAbove, setRoomAbove] = useState<number>();
  useLayoutEffect(() => {
    if (!open || portal) {
      setRoomAbove(undefined);
      return;
    }
    const measure = (): void => {
      const top = ref.current?.getBoundingClientRect().top;
      if (top !== undefined) {
        setRoomAbove(
          Math.max(BRANCH_PICKER_MIN_HEIGHT, Math.floor(top - portalViewportTop() - 20)),
        );
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, portal, ref]);
  const menuStyle = portal
    ? { left: placement.left, top: placement.top, maxHeight: placement.maxHeight }
    : roomAbove === undefined ? clampStyle : { ...clampStyle, maxHeight: roomAbove };

  const nowMs = Date.now();
  const selectedOption =
    props.options.find((option) => option.name === props.value) ??
    props.options[0];

  const commit = (name: string): void => {
    setOpen(false);
    setQuery("");
    if (name !== props.value) {
      props.onChange(name);
    }
  };

  const handleInputKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) =>
        flatVisible.length === 0
          ? 0
          : Math.min(flatVisible.length - 1, current + 1),
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, current - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = flatVisible[activeIndex];
      if (option) {
        commit(option.name);
      }
    }
  };

  const renderOption = (
    option: LaunchpadBranchOption,
    flatIndex: number,
  ): ReactNode => {
    const isSelected = option.name === props.value;
    const relativeTime = formatBranchRelativeTime(option.lastCommitAt, nowMs);
    return (
      <button
        aria-label={option.label ?? option.name}
        aria-selected={isSelected}
        className={[
          "branch-picker__option",
          flatIndex === activeIndex ? "is-active" : "",
          isSelected ? "is-selected" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        key={option.name}
        role="option"
        type="button"
        onClick={() => commit(option.name)}
        onMouseEnter={() => setActiveIndex(flatIndex)}
      >
        <span aria-hidden="true" className="branch-picker__option-check">
          {isSelected ? "✓" : ""}
        </span>
        <span aria-hidden="true" className="branch-picker__option-icon">
          <BranchIcon size={12} />
        </span>
        <span className="branch-picker__option-name">
          {option.label ?? option.name}
        </span>
        {option.current ? (
          <span
            aria-hidden="true"
            className="branch-picker__badge branch-picker__badge--current"
          >
            Current
          </span>
        ) : null}
        {option.isDefault ? (
          <span
            aria-hidden="true"
            className="branch-picker__badge branch-picker__badge--default"
          >
            Default
          </span>
        ) : null}
        {option.inUse ? (
          <span
            aria-hidden="true"
            className="branch-picker__badge branch-picker__badge--in-use"
          >
            In use
          </span>
        ) : null}
        {option.previous ? (
          <span
            aria-hidden="true"
            className="branch-picker__badge branch-picker__badge--default"
          >
            Was here
          </span>
        ) : null}
        {relativeTime ? (
          <span aria-hidden="true" className="branch-picker__option-time">
            {relativeTime}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div
      className={[
        props.trigger
          ? "branch-picker branch-picker--custom-trigger"
          : "composer-dropdown composer-dropdown--compact composer-dropdown--branch branch-picker",
        open ? "composer-dropdown--open" : "",
        props.className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      ref={ref}
    >
      <button
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`${props.ariaLabel}: ${selectedOption?.label ?? selectedOption?.name ?? props.value}`}
        className={props.trigger?.className ?? "composer-dropdown__button"}
        data-value={props.value}
        disabled={props.disabled || props.options.length === 0}
        id={props.id}
        ref={triggerRef}
        type="button"
        value={props.value}
        onClick={() => setOpen((current) => !current)}
      >
        {props.trigger ? props.trigger.content : (
          <>
            <span aria-hidden="true" className="composer-dropdown__icon">
              <BranchIcon size={13} />
            </span>
            <span className="composer-dropdown__label">
              {selectedOption?.label ?? selectedOption?.name ?? props.value}
            </span>
            <span aria-hidden="true" className="composer-dropdown__chevron">
              ⌄
            </span>
          </>
        )}
      </button>
      {open ? renderMenu(
        <div
          className={`branch-picker__menu${portal ? " branch-picker__menu--portal" : ""}`}
          ref={menuRef}
          style={menuStyle}
        >
          <div className="branch-picker__search">
            <span aria-hidden="true" className="branch-picker__search-icon">
              <SearchIcon size={13} />
            </span>
            <input
              aria-label="Find a branch"
              className="branch-picker__search-input"
              placeholder="Find a branch"
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleInputKeyDown}
            />
          </div>
          {props.eyebrow ? (
            <div aria-hidden="true" className="branch-picker__eyebrow">{props.eyebrow}</div>
          ) : props.projectLabel ? (
            <div aria-hidden="true" className="branch-picker__eyebrow">
              Branch off from <span>{props.projectLabel}</span>
            </div>
          ) : null}
          <div
            // Not bare `ariaLabel` — that name belongs to the trigger, and
            // duplicating it makes every by-name query ambiguous while the
            // menu is open. Mirrors ReviewBranchPicker.
            aria-label={`${props.ariaLabel} options`}
            className="branch-picker__list"
            id={listboxId}
            role="listbox"
          >
            {flatVisible.length === 0 ? (
              <p className="branch-picker__empty">No branches match your filter.</p>
            ) : (
              <>
                {visiblePinned.map((option, index) =>
                  renderOption(option, index),
                )}
                {visiblePinned.length > 0 && visibleRest.length > 0 ? (
                  <div
                    aria-hidden="true"
                    className="branch-picker__divider"
                    role="presentation"
                  />
                ) : null}
                {visibleRest.map((option, index) =>
                  renderOption(option, visiblePinned.length + index),
                )}
              </>
            )}
          </div>
        </div>,
      ) : null}
    </div>
  );

  function renderMenu(menu: ReactNode): ReactNode {
    return portal ? createPortal(menu, document.body) : menu;
  }
}

export function normalizeSelectableLaunchpadBranch(branch?: string): string | undefined {
  const value = branch?.trim();
  if (!value || value.toUpperCase() === "HEAD") {
    return undefined;
  }
  return value;
}

/**
 * Builds the recency-ordered, metadata-enriched branch list for the worktree
 * launchpad picker. Git branches (already sorted most-recently-touched first)
 * come first, then the selected/current/default branches as fallbacks so the
 * picker still functions before directory git status has loaded.
 */
export function buildLaunchpadBranchPickerOptions(
  selectedBranch: string | undefined,
  directory?: NavigationDirectorySummary,
): LaunchpadBranchOption[] {
  const details =
    directory?.gitStatus?.baseBranchDetails ??
    directory?.gitStatus?.branchDetails ??
    [];
  const detailByName = new Map(details.map((detail) => [detail.name, detail]));
  const currentBranch = normalizeSelectableLaunchpadBranch(
    directory?.gitStatus?.currentBranch,
  );
  const defaultBranch = normalizeSelectableLaunchpadBranch(
    directory?.gitStatus?.defaultBranch,
  );
  const ordered: LaunchpadBranchOption[] = [];
  const seen = new Set<string>();
  const push = (candidate?: string): void => {
    const name = normalizeSelectableLaunchpadBranch(candidate);
    if (!name || seen.has(name)) {
      return;
    }
    seen.add(name);
    const detail = detailByName.get(name);
    ordered.push({
      name,
      lastCommitAt: detail?.lastCommitAt,
      inUse: detail?.inUse,
      current: currentBranch ? name === currentBranch : false,
      isDefault: defaultBranch ? name === defaultBranch : false,
    });
  };
  // Recency-ordered branches: prefer the enriched details, fall back to the
  // plain name list when details are unavailable (older snapshots, fixtures).
  const orderedNames =
    details.length > 0
      ? details.map((detail) => detail.name)
      : (directory?.gitStatus?.baseBranches ?? directory?.gitStatus?.branches ?? []);
  for (const name of orderedNames) {
    push(name);
  }
  push(selectedBranch);
  push(directory?.gitStatus?.currentBranch);
  push(directory?.gitStatus?.defaultBranch);
  return ordered;
}

/**
 * Formats a branch tip's last-commit time as a compact "touched ago" label
 * ("just now", "2m ago", "yesterday", "3w ago"). Returns undefined when the
 * timestamp is missing so the picker can omit the column.
 */
export function formatBranchRelativeTime(
  lastCommitAt: number | undefined,
  nowMs: number,
): string | undefined {
  if (!lastCommitAt || !Number.isFinite(lastCommitAt)) {
    return undefined;
  }
  const deltaSeconds = Math.round((nowMs - lastCommitAt * 1000) / 1000);
  if (deltaSeconds < 45) {
    return "just now";
  }
  const minutes = Math.round(deltaSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(deltaSeconds / 3600);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.round(deltaSeconds / 86400);
  if (days === 1) {
    return "yesterday";
  }
  if (days < 7) {
    return `${days}d ago`;
  }
  if (days < 30) {
    return `${Math.round(days / 7)}w ago`;
  }
  const months = Math.round(days / 30);
  if (months < 12) {
    return `${months}mo ago`;
  }
  return `${Math.round(days / 365)}y ago`;
}

/**
 * Local branches an existing thread's checkout can switch to, most recently
 * touched first, for the Details rail's branch row. Remote-tracking refs are
 * left out: switching creates no branch. The thread's own branch is the
 * current one, not "in use", even though its worktree holds it. The project
 * checkout's branch is "in use" for a thread in another worktree: Git
 * reports it as `currentBranch`, not `inUse`, and refuses to switch to it.
 * A detached HEAD shows as a pinned "Detached HEAD" row, so the trigger
 * names it instead of the first branch.
 */
export function buildLocalBranchPickerOptions(
  threadBranch: string | undefined,
  directory?: Pick<NavigationDirectorySummary, "gitStatus">,
): LaunchpadBranchOption[] {
  const current = normalizeSelectableLaunchpadBranch(threadBranch);
  const checkedOutInProject = normalizeSelectableLaunchpadBranch(directory?.gitStatus?.currentBranch);
  const defaultBranch = normalizeSelectableLaunchpadBranch(directory?.gitStatus?.defaultBranch);
  const details = directory?.gitStatus?.branchDetails ?? [];
  const names = details.length > 0
    ? details.map((detail) => detail.name)
    : directory?.gitStatus?.branches ?? [];
  const detailByName = new Map(details.map((detail) => [detail.name, detail]));
  const seen = new Set<string>();
  const options: LaunchpadBranchOption[] = threadBranch?.trim().toUpperCase() === "HEAD"
    ? [{ name: "HEAD", label: "Detached HEAD", pinned: true, current: true }]
    : [];
  for (const candidate of [...names, current]) {
    const name = normalizeSelectableLaunchpadBranch(candidate);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const detail = detailByName.get(name);
    options.push({
      name,
      lastCommitAt: detail?.lastCommitAt,
      inUse: name !== current && (detail?.inUse === true || name === checkedOutInProject),
      current: name === current,
      isDefault: name === defaultBranch,
    });
  }
  return options;
}
