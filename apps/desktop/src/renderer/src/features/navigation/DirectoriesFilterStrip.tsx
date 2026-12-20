import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type {
  NavigationGitFilterKind,
  NavigationGitStateCounts,
  NavigationMachineFilter,
  NavigationReactionFacet,
  NavigationThreadFilter,
} from "@pwragent/shared/contracts/navigation";
import {
  cycleNavigationReactionFilter,
  navigationReactionFilterEmoji,
  navigationReactionFilterState,
  navigationReactionKey,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  clearNavigationThreadFilterFacet,
  cycleNavigationThreadFilterGit,
  cycleNavigationThreadFilterState,
  normalizeNavigationThreadFilter,
  removeNavigationThreadFilterGit,
  removeNavigationThreadFilterState,
  type NavigationDirectoryStateKind,
} from "@pwragent/shared/navigation-thread-filter";
import { PlusIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useEventCallback } from "../../lib/useEventCallback";
import {
  ATTENTION_SCOPE_LABELS,
  AttentionIndicator,
  attentionScopeIndicator,
  DirectoriesTriStateCard,
  GIT_FILTER_SHORT_LABELS,
  GitFilterIndicator,
  type AttentionCardCounts,
} from "./AttentionSignals";
import type { LensCardReactions } from "./LensCard";

export type StripMachineOption = {
  instanceId: string;
  label: string;
  shortLabel?: string;
};

/**
 * Build the Directories tab's accessible name when a filter is active:
 * e.g. `Directories, showing in progress or to review, unpushed only, hiding 👀`.
 */
export function describeDirectoriesFilterLabel(
  title: string,
  filter: NavigationThreadFilter | undefined,
): string {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized) return title;
  const parts: string[] = [title];
  if (normalized.states?.include?.length) {
    const names = normalized.states.include.map((k) => ATTENTION_SCOPE_LABELS[k].toLowerCase());
    parts.push(`showing ${names.join(" or ")}`);
  }
  if (normalized.states?.exclude?.length) {
    const names = normalized.states.exclude.map((k) => ATTENTION_SCOPE_LABELS[k].toLowerCase());
    parts.push(`hiding ${names.join(" and ")}`);
  }
  if (normalized.git?.include?.length) {
    const names = normalized.git.include.map((k) => GIT_FILTER_SHORT_LABELS[k].toLowerCase());
    parts.push(`${names.join(" or ")} only`);
  }
  if (normalized.git?.exclude?.length) {
    const names = normalized.git.exclude.map((k) => GIT_FILTER_SHORT_LABELS[k].toLowerCase());
    parts.push(`hiding ${names.join(" and ")}`);
  }
  if (normalized.reactions?.include?.length) {
    parts.push(`emoji ${normalized.reactions.include.join(" ")}`);
  }
  if (normalized.reactions?.exclude?.length) {
    parts.push(`hiding ${normalized.reactions.exclude.join(" ")}`);
  }
  return parts.join(", ");
}

/**
 * Unified Active Filter Strip over the Directories list.
 *
 * Replaces the old single-state scope bar + separate emoji strip with one
 * compact, keyboard-accessible surface:
 * - Summary row: `N threads · M projects` + `Show All`
 * - Facet clusters joined by `AND` (State, Working tree, Emoji, Machines)
 * - Every chip is >= 24px tall, cycles on click/Enter/Space, and removes on
 *   Delete/Backspace with focus handed cleanly to the next chip or Directories tab.
 * - Trailing `+` button (`⌥⌘F`) opens the keyboard filter dialog.
 */
export function DirectoriesFilterStrip(props: {
  filter?: NavigationThreadFilter;
  machineFilter?: NavigationMachineFilter;
  machines?: readonly StripMachineOption[];
  matches?: { keys: ReadonlySet<string>; total: number };
  stateCounts?: Partial<Record<NavigationDirectoryStateKind, number>>;
  gitCounts?: NavigationGitStateCounts;
  facets: readonly NavigationReactionFacet[];
  onChange: (filter: NavigationThreadFilter | undefined) => void;
  onMachineFilterChange?: (filter: NavigationMachineFilter | undefined) => void;
  onOpenFilterDialog?: (trigger: HTMLButtonElement) => void;
  /** Focus fallback when the last chip is removed via Delete/Backspace. */
  onFocusDirectoriesTab?: () => void;
}) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const normalized = normalizeNavigationThreadFilter(props.filter);
  const includedMachines = props.machineFilter?.include ?? [];
  const hasThreadFilter = Boolean(normalized);
  const hasMachineFilter = includedMachines.length > 0;
  if (!hasThreadFilter && !hasMachineFilter) return null;

  const stateChips: Array<{ kind: NavigationDirectoryStateKind; mode: "include" | "exclude" }> = [
    ...(normalized?.states?.include ?? []).map((kind) => ({
      kind: kind as NavigationDirectoryStateKind,
      mode: "include" as const,
    })),
    ...(normalized?.states?.exclude ?? []).map((kind) => ({
      kind: kind as NavigationDirectoryStateKind,
      mode: "exclude" as const,
    })),
  ];

  const gitChips: Array<{ kind: NavigationGitFilterKind; mode: "include" | "exclude" }> = [
    ...(normalized?.git?.include ?? []).map((kind) => ({ kind, mode: "include" as const })),
    ...(normalized?.git?.exclude ?? []).map((kind) => ({ kind, mode: "exclude" as const })),
  ];

  const emojiKeys = navigationReactionFilterEmoji(normalized?.reactions);
  const emojiChips = emojiKeys.map((emoji) => ({
    emoji,
    mode: navigationReactionFilterState(normalized?.reactions, emoji) as "include" | "exclude",
  }));

  const clusters: Array<{ id: string; label: string; node: React.ReactNode }> = [];

  const moveFocusAfterRemoval = (currentButton: HTMLButtonElement) => {
    const chips = Array.from(
      stripRef.current?.querySelectorAll<HTMLButtonElement>("button.dir-strip__chip") ?? [],
    );
    const index = chips.indexOf(currentButton);
    const nextTarget = chips[index + 1] ?? chips[index - 1];
    queueMicrotask(() => {
      if (nextTarget && nextTarget.isConnected) {
        nextTarget.focus();
      } else {
        props.onFocusDirectoriesTab?.();
      }
    });
  };

  const handleChipDeleteKey = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    remove: () => void,
  ) => {
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    event.preventDefault();
    moveFocusAfterRemoval(event.currentTarget);
    remove();
  };

  if (stateChips.length > 0) {
    clusters.push({
      id: "states",
      label: "State: any of",
      node: (
        <div className="dir-strip__cluster" role="group" aria-label="State: any of">
          {stateChips.map(({ kind, mode }) => {
            const label = ATTENTION_SCOPE_LABELS[kind];
            const stateDesc = mode === "include" ? "showing only these" : "hidden";
            const nextDesc = mode === "include" ? "hide these instead" : "stop filtering on this";
            return (
              <button
                key={`state:${kind}`}
                type="button"
                className={`dir-strip__chip dir-strip__chip--${mode}`}
                data-directory-filter-state={kind}
                data-tri-state={mode}
                aria-label={`State ${label}: ${stateDesc}. Click to ${nextDesc}. Delete removes it.`}
                onClick={() => props.onChange(cycleNavigationThreadFilterState(normalized, kind))}
                onKeyDown={(event) =>
                  handleChipDeleteKey(event, () =>
                    props.onChange(removeNavigationThreadFilterState(normalized, kind)),
                  )
                }
              >
                {mode === "exclude" ? <span className="dir-strip__minus" aria-hidden="true">−</span> : null}
                <span className="dir-strip__icon" aria-hidden="true">
                  <AttentionIndicator kind={attentionScopeIndicator(kind)} count={1} />
                </span>
                <span className="dir-strip__text">{label}</span>
              </button>
            );
          })}
        </div>
      ),
    });
  }

  if (gitChips.length > 0) {
    clusters.push({
      id: "git",
      label: "Working tree: any of",
      node: (
        <div className="dir-strip__cluster" role="group" aria-label="Working tree: any of">
          {gitChips.map(({ kind, mode }) => {
            const label = GIT_FILTER_SHORT_LABELS[kind];
            const stateDesc = mode === "include" ? "showing only these" : "hidden";
            const nextDesc = mode === "include" ? "hide these instead" : "stop filtering on this";
            return (
              <button
                key={`git:${kind}`}
                type="button"
                className={`dir-strip__chip dir-strip__chip--${mode}`}
                data-directory-filter-git={kind}
                data-tri-state={mode}
                aria-label={`Working tree ${label}: ${stateDesc}. Click to ${nextDesc}. Delete removes it.`}
                onClick={() => props.onChange(cycleNavigationThreadFilterGit(normalized, kind))}
                onKeyDown={(event) =>
                  handleChipDeleteKey(event, () =>
                    props.onChange(removeNavigationThreadFilterGit(normalized, kind)),
                  )
                }
              >
                {mode === "exclude" ? <span className="dir-strip__minus" aria-hidden="true">−</span> : null}
                <span className="dir-strip__icon" aria-hidden="true">
                  <GitFilterIndicator kind={kind} count={1} />
                </span>
                <span className="dir-strip__text">{label}</span>
              </button>
            );
          })}
        </div>
      ),
    });
  }

  if (emojiChips.length > 0) {
    clusters.push({
      id: "reactions",
      label: "Emoji: any of",
      node: (
        <div className="dir-strip__cluster" role="group" aria-label="Emoji: any of" data-testid="emoji-filter">
          {emojiChips.map(({ emoji, mode }) => {
            const key = navigationReactionKey(emoji);
            const stateDesc = mode === "include" ? "showing only these" : "hidden";
            const nextDesc = mode === "include" ? "hide these instead" : "stop filtering on this";
            return (
              <button
                key={`emoji:${key}`}
                type="button"
                className={`dir-strip__chip dir-strip__chip--${mode}`}
                data-emoji-filter-state={mode}
                data-tri-state={mode}
                aria-label={`Emoji ${emoji}: ${stateDesc}. Click to ${nextDesc}. Delete removes it.`}
                onClick={() => {
                  const nextReactions = cycleNavigationReactionFilter(normalized?.reactions, emoji);
                  props.onChange(normalizeNavigationThreadFilter({ ...normalized, reactions: nextReactions }));
                }}
                onKeyDown={(event) =>
                  handleChipDeleteKey(event, () => {
                    const nextInclude = (normalized?.reactions?.include ?? []).filter(
                      (c) => navigationReactionKey(c) !== key,
                    );
                    const nextExclude = (normalized?.reactions?.exclude ?? []).filter(
                      (c) => navigationReactionKey(c) !== key,
                    );
                    props.onChange(
                      normalizeNavigationThreadFilter({
                        ...normalized,
                        reactions: nextInclude.length || nextExclude.length
                          ? { include: nextInclude, exclude: nextExclude }
                          : undefined,
                      }),
                    );
                  })
                }
              >
                {mode === "exclude" ? <span className="dir-strip__minus" aria-hidden="true">−</span> : null}
                <span className="dir-strip__emoji" aria-hidden="true">{emoji}</span>
              </button>
            );
          })}
        </div>
      ),
    });
  }

  if (hasMachineFilter && props.onMachineFilterChange) {
    const machineNames = new Map(
      (props.machines ?? []).map((m) => [m.instanceId, m.shortLabel ?? m.label]),
    );
    clusters.push({
      id: "machines",
      label: "Machines: any of",
      node: (
        <div className="dir-strip__cluster" role="group" aria-label="Machines: any of">
          {includedMachines.map((instanceId) => {
            const name = machineNames.get(instanceId) ?? instanceId;
            const removeMachine = () => {
              const remaining = includedMachines.filter((id) => id !== instanceId);
              props.onMachineFilterChange?.(remaining.length ? { include: remaining } : undefined);
            };
            return (
              <button
                key={`machine:${instanceId}`}
                type="button"
                className="dir-strip__chip dir-strip__chip--include"
                data-tri-state="include"
                aria-label={`Machine ${name}: included. Click or Delete to remove.`}
                onClick={removeMachine}
                onKeyDown={(event) => handleChipDeleteKey(event, removeMachine)}
              >
                <span className="dir-strip__text">{name}</span>
              </button>
            );
          })}
        </div>
      ),
    });
  }

  const threadTotal = props.matches?.total;
  const projectTotal = props.matches?.keys.size;

  return (
    <div
      ref={stripRef}
      className="dir-strip"
      role="region"
      aria-label="Active Directories filter"
      data-testid="directory-filter-strip"
    >
      <div className="dir-strip__head">
        <span className="dir-strip__summary">
          {threadTotal !== undefined ? (
            <>
              <strong className="dir-strip__num">{threadTotal}</strong>{" "}
              {threadTotal === 1 ? "thread" : "threads"}
              {projectTotal !== undefined ? (
                <>
                  {" · "}
                  <strong className="dir-strip__num">{projectTotal}</strong>{" "}
                  {projectTotal === 1 ? "project" : "projects"}
                </>
              ) : null}
            </>
          ) : (
            "Filtered"
          )}
        </span>
        {hasThreadFilter ? (
          <button
            type="button"
            className="attention-scope__show-all dir-strip__show-all"
            onClick={() => props.onChange(undefined)}
          >
            Show All
          </button>
        ) : (
          <button
            type="button"
            className="attention-scope__show-all dir-strip__show-all"
            onClick={() => props.onMachineFilterChange?.(undefined)}
          >
            All Machines
          </button>
        )}
      </div>
      <div className="dir-strip__facets">
        {clusters.map((cluster, index) => (
          <span key={cluster.id} className="dir-strip__facet-wrap">
            {index > 0 ? <span className="dir-strip__and" aria-hidden="true">AND</span> : null}
            {cluster.node}
          </span>
        ))}
        {props.onOpenFilterDialog ? (
          <button
            type="button"
            className="dir-strip__add"
            aria-label="Filter Directories…"
            aria-keyshortcuts="Alt+Meta+F"
            title="Filter Directories (⌥⌘F)"
            onClick={(event) => props.onOpenFilterDialog?.(event.currentTarget)}
          >
            <PlusIcon size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Keyboard-accessible non-modal dialog rendering the Directories tri-state
 * filter card. Opened from the strip's `+` button, `⌥⌘F`, or `↓` on the
 * focused Directories tab. Arrow Up/Down walks focusable controls; Escape
 * (through the dismissable-layer stack) closes and returns focus to the
 * trigger.
 */
export function DirectoriesFilterDialog(props: {
  open: boolean;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
  counts: AttentionCardCounts;
  gitCounts?: NavigationGitStateCounts;
  partialCounts?: boolean;
  note?: string;
  title: string;
  caption: string;
  footer?: string;
  filter?: NavigationThreadFilter;
  reactions?: LensCardReactions;
  onChange: (filter: NavigationThreadFilter | undefined) => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    returnFocusRef.current = props.returnFocusTo ?? null;
  });
  // Stable, so a parent re-render (every live navigation event) never re-runs
  // the open effect and pulls focus back to the first row mid-walk.
  const close = useEventCallback(props.onClose);
  useDismissableLayer({
    open: props.open,
    onDismiss: close,
    surfaceRef: dialogRef,
    triggerRef: returnFocusRef,
  });

  useEffect(() => {
    if (!props.open) return;
    const container = dialogRef.current;
    if (!container) return;
    const first = container.querySelector<HTMLElement>("button:not([disabled])");
    first?.focus();
    const onPointerDown = (event: MouseEvent) => {
      if (!container.contains(event.target as Node)) {
        close();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [props.open, close]);

  if (!props.open) return null;

  const closeAndReturnFocus = () => {
    props.onClose();
    queueMicrotask(() => {
      if (props.returnFocusTo && props.returnFocusTo.isConnected) {
        props.returnFocusTo.focus();
      }
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = dialogRef.current;
    if (!container) return;
    const controls = Array.from(container.querySelectorAll<HTMLElement>("button:not([disabled])"));
    if (!controls.length) return;
    event.preventDefault();
    const currentIndex = controls.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex === -1
      ? (delta > 0 ? 0 : controls.length - 1)
      : (currentIndex + delta + controls.length) % controls.length;
    controls[nextIndex]?.focus();
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label="Directories filter"
      className="attention-card lens-card dir-filter-dialog"
      data-testid="directories-filter-dialog"
      onKeyDown={handleKeyDown}
    >
      <DirectoriesTriStateCard
        counts={props.counts}
        gitCounts={props.gitCounts}
        partialCounts={props.partialCounts}
        note={props.note}
        title={props.title}
        caption={props.caption}
        footer={props.footer}
        filter={props.filter}
        interactive
        onCycleState={(kind) => props.onChange(cycleNavigationThreadFilterState(props.filter, kind))}
        onCycleGit={(kind) => props.onChange(cycleNavigationThreadFilterGit(props.filter, kind))}
        onClearStates={() => props.onChange(clearNavigationThreadFilterFacet(props.filter, "states"))}
        onClearGit={() => props.onChange(clearNavigationThreadFilterFacet(props.filter, "git"))}
        onClearAll={() => {
          props.onChange(undefined);
          closeAndReturnFocus();
        }}
        reactions={props.reactions}
      />
    </div>
  );
}
