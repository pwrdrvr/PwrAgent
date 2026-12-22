import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { FolderIcon, SearchIcon } from "../../icons";
import {
  formatDirectoryDisplayLabel,
  SCRATCH_THREAD_PICKER_LABEL,
  SCRATCH_WORKSPACE_LABEL,
} from "../../lib/scratch-workspace-labels";
import { tildifyPath } from "../../lib/tildify-path";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useTodoFactMenuPlacement } from "../thread-todos/TodoFactMenu";
import { REMOTE_NATIVE_PICKER_TOOLTIP } from "./native-picker-boundary";

/**
 * Project-directory picker for the new-thread composer (issue #223).
 *
 * Behavior:
 *   - The button reads "No selected project" (dashed border) when no
 *     directory is selected, or shows the current directory's label
 *     otherwise.
 *   - Opening the popover lists tracked directories (workspace + plain
 *     directory entries) sorted by `latestUpdatedAt` desc, capped at 10.
 *     A search input filters by label or path.
 *   - The "+ Add directory…" action at the bottom triggers the system
 *     "Choose folder" dialog via the desktop bridge. Validation lives in
 *     the main process — the picker just surfaces the inline error
 *     string when registration fails (e.g. "not a git repo").
 *
 * The picker is presentation-only; the parent is responsible for
 * wiring `onSelect` (existing directory) and `onPickFromDisk`
 * (system dialog → register flow). Errors come back through the
 * `pickError` prop so we don't keep transient async state inside this
 * component — that lives in the parent's hook.
 */
export type ProjectPickerProps = {
  /** Currently-selected directory, if any. */
  value?: NavigationDirectorySummary;
  /** All tracked directories from the navigation snapshot. */
  directories: NavigationDirectorySummary[];
  /** Optional owner-side search for a bounded directory page. */
  onQueryChange?: (query: string) => void;
  /** The owner filters before paging. Keep the last page visible during a search. */
  ownerPage?: {
    pending: boolean;
    /**
     * Whether the rows answer a typed search. While a search is pending they
     * can be the last query's, so the typed text alone can't say.
     */
    matching?: boolean;
    loadMore?: () => void;
    /**
     * A read that failed is not an empty answer. Its message takes the list's
     * place, or follows the loaded rows when a later page failed.
     */
    failure?: { message: string; laterPage: boolean; retry?: () => void };
  };
  /** Disabled while a thread is being materialized, etc. */
  disabled?: boolean;
  /** Inline error string from the most-recent register attempt. */
  pickError?: string;
  /** Whether the system dialog is currently open / register in flight. */
  picking?: boolean;
  onSelect: (directory: NavigationDirectorySummary) => void;
  onPickFromDisk?: () => void;
  nativePickingDisabled?: boolean;
  /**
   * Switch the launchpad to a directory-less ("workspace") thread. When
   * omitted, the "Chat without a directory" row is not rendered.
   */
  onSelectNoDirectory?: () => void;
  /**
   * Replaces the composer's project pill with the caller's own control, such
   * as the context rail's "Attach folder" row. The popover is unchanged.
   */
  trigger?: { className: string; ariaLabel: string; content: ReactNode };
  /**
   * Draws the popover on `document.body`, placed against the trigger, for a
   * host that clips or is narrower than the 440px panel (the context rail).
   */
  portal?: boolean;
  /** The trigger's text with no project selected. */
  emptyLabel?: string;
  /** Opens on mount, for a surface whose first step is choosing a project. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

const RECENTS_LIMIT = 10;
const POPOVER_WIDTH = 440;

function formatLabel(directory: NavigationDirectorySummary): string {
  return formatDirectoryDisplayLabel(directory) || (directory.path ? tildifyPath(directory.path) : directory.key);
}

function formatPath(directory: NavigationDirectorySummary): string {
  return directory.path ? tildifyPath(directory.path) : "—";
}

function isPickable(directory: NavigationDirectorySummary): boolean {
  // The "unlinked" pseudo-directory and our internal scratch
  // workspace-collector entry are not pickable from the project picker
  // — they don't correspond to a folder the user picked.
  return directory.kind !== "unlinked";
}

/**
 * The rows the picker lists: the ten most recent pickable directories, or,
 * with a query, the ten most recent of every pickable directory that matches
 * it by label or path. A search reaches past the recent ten: finding an
 * older project is what the search field is for.
 */
export function projectPickerRows(
  directories: readonly NavigationDirectorySummary[],
  query: string,
): NavigationDirectorySummary[] {
  const ordered = directories.filter(isPickable).sort(
    (left, right) => (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0),
  );
  const trimmed = query.trim().toLowerCase();
  const matches = trimmed
    ? ordered.filter((directory) => formatLabel(directory).toLowerCase().includes(trimmed)
      || (directory.path ?? "").toLowerCase().includes(trimmed))
    : ordered;
  return matches.slice(0, RECENTS_LIMIT);
}

export function ProjectPicker(props: ProjectPickerProps): ReactElement {
  const [open, setOpen] = useState(props.defaultOpen === true);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const errorId = useId();
  const portal = props.portal === true;
  const getPortaledSurface = useCallback(() => popRef.current, []);
  // A layer, not a document listener: inside a dialog, the dialog would
  // otherwise take the Escape meant for this popover and close with it.
  useDismissableLayer({
    open,
    onDismiss: () => setOpen(false),
    surfaceRef: containerRef,
    triggerRef,
    ...(portal ? { getPortaledSurface } : {}),
  });
  const placement = useTodoFactMenuPlacement({
    open: open && portal,
    triggerRef,
    menuRef: popRef,
    width: POPOVER_WIDTH,
  });
  const onOpenChange = props.onOpenChange;
  // Balanced, like the rail's other portaled menus: true while open, false
  // on close or unmount, and nothing for a picker that never opened.
  useEffect(() => {
    if (!open) return undefined;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [onOpenChange, open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!containerRef.current?.contains(target) && !popRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const paged = !!props.ownerPage;
  const sorted = useMemo(() => paged
    ? props.directories.filter(isPickable)
    : projectPickerRows(props.directories, query), [paged, props.directories, query]);

  const failure = props.ownerPage?.failure;
  const listFailed = failure !== undefined && !failure.laterPage;
  // An owner-paged list names what it shows and has no heading without rows.
  const sectionLabel = !paged ? "Recent directories"
    : sorted.length === 0 ? undefined
      : (props.ownerPage?.matching ?? query.trim()) ? "Matching directories" : "Recent directories";
  const failureBlock = failure ? (
    <div className={`project-picker__read-failure${listFailed ? " project-picker__read-failure--list" : ""}`}>
      <p role="alert" className="project-picker__empty">{failure.message}</p>
      {failure.retry ? (
        <button type="button" className="project-picker__retry" onClick={() => {
          // The button leaves with the failure; keep focus in the picker.
          searchRef.current?.focus();
          failure.retry?.();
        }}>
          Try again
        </button>
      ) : null}
    </div>
  ) : null;

  const buttonLabel = props.value ? formatLabel(props.value) : props.emptyLabel ?? SCRATCH_WORKSPACE_LABEL;
  const isEmpty = !props.value;

  return (
    <span
      ref={containerRef}
      className="project-picker"
      data-state={open ? "open" : "closed"}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        // When the most-recent register attempt failed, point screen
        // readers at the inline error so it's announced when focus
        // returns to the trigger. `aria-describedby` is wider-supported
        // than `aria-errormessage`, and the message is short enough to
        // read fluently as a description.
        aria-describedby={props.pickError ? errorId : undefined}
        aria-label={
          props.trigger?.ariaLabel
            ?? (props.value ? `Project: ${buttonLabel}` : "Choose a project")
        }
        className={props.trigger?.className ?? `project-picker__trigger${
          isEmpty ? " is-empty" : " is-active"
        }`}
        disabled={props.disabled}
        onClick={() => setOpen((current) => !current)}
      >
        {props.trigger ? props.trigger.content : (
          <>
            <FolderIcon size={13} />
            <span className="project-picker__label">{buttonLabel}</span>
          </>
        )}
      </button>

      {open ? renderPopover(
        <div
          ref={popRef}
          className={`project-picker__pop${portal ? " project-picker__pop--portal" : ""}`}
          role="dialog"
          aria-label="Project picker"
          style={portal ? { left: placement.left, top: placement.top, maxHeight: placement.maxHeight } : undefined}
        >
          <div className="project-picker__search">
            <span aria-hidden="true" className="project-picker__search-icon">
              <SearchIcon size={13} />
            </span>
            <input
              ref={searchRef}
              type="text"
              autoFocus
              placeholder="Find a directory"
              className="project-picker__search-input"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                props.onQueryChange?.(event.target.value);
              }}
            />
          </div>

          {props.onSelectNoDirectory ? (
            <button
              type="button"
              aria-pressed={isEmpty}
              className={`project-picker__row project-picker__row--no-directory${
                isEmpty ? " is-active" : ""
              }`}
              onClick={() => {
                setOpen(false);
                props.onSelectNoDirectory?.();
              }}
            >
              <span aria-hidden="true" className="project-picker__row-check">
                {isEmpty ? "✓" : ""}
              </span>
              <span className="project-picker__no-directory-icon" aria-hidden="true">
                <FolderIcon size={13} />
                <span className="project-picker__no-directory-slash" />
              </span>
              <span className="project-picker__no-directory-text">
                {SCRATCH_THREAD_PICKER_LABEL}
              </span>
            </button>
          ) : null}

          {sectionLabel ? <div className="project-picker__section">{sectionLabel}</div> : null}
          {listFailed ? failureBlock : null}
          <ul
            className="project-picker__list"
            id={listboxId}
            role="listbox"
            aria-label="Tracked directories"
            aria-busy={props.ownerPage?.pending}
            hidden={listFailed}
            onScroll={props.ownerPage?.loadMore ? event => {
              const list = event.currentTarget;
              if (list.scrollTop + list.clientHeight >= list.scrollHeight - 1) props.ownerPage?.loadMore?.();
            } : undefined}
          >
            {sorted.length === 0 && !props.ownerPage?.pending && !failure ? (
              <li className="project-picker__empty" role="presentation">
                {query ? "No matches." : "No tracked directories yet."}
              </li>
            ) : (
              sorted.map((directory) => {
                const active =
                  props.value && props.value.key === directory.key;
                return (
                  <li key={directory.key} role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={Boolean(active)}
                      className={`project-picker__row${
                        active ? " is-active" : ""
                      }`}
                      onClick={() => {
                        setOpen(false);
                        props.onSelect(directory);
                      }}
                    >
                      <span aria-hidden="true" className="project-picker__row-check">
                        {active ? "✓" : ""}
                      </span>
                      <span aria-hidden="true" className="project-picker__row-icon">
                        <FolderIcon size={13} />
                      </span>
                      <span className="project-picker__row-name">
                        {formatLabel(directory)}
                      </span>
                      <span className="project-picker__row-path">
                        {formatPath(directory)}
                      </span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
          {failure && !listFailed ? failureBlock : null}

          {props.onPickFromDisk ? (
            <>
              <div className="project-picker__separator" />

              <button
                type="button"
                className="project-picker__row project-picker__row--action"
                data-tooltip={
                  props.nativePickingDisabled
                    ? REMOTE_NATIVE_PICKER_TOOLTIP
                    : undefined
                }
                disabled={props.picking || props.nativePickingDisabled}
                title={
                  props.nativePickingDisabled
                    ? REMOTE_NATIVE_PICKER_TOOLTIP
                    : undefined
                }
                onClick={() => {
                  setOpen(false);
                  props.onPickFromDisk?.();
                }}
              >
                <span aria-hidden="true" className="project-picker__row-check" />
                <span aria-hidden="true" className="project-picker__plus">
                  +
                </span>
                <span className="project-picker__row-name">
                  {props.picking ? "Picking…" : "Add directory…"}
                </span>
              </button>
            </>
          ) : null}

          {props.pickError ? (
            <p
              id={errorId}
              role="alert"
              className="project-picker__error"
            >
              {props.pickError}
            </p>
          ) : null}
        </div>,
      ) : null}
    </span>
  );

  function renderPopover(popover: ReactElement): ReactNode {
    return portal ? createPortal(popover, document.body) : popover;
  }
}
