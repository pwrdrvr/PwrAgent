import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  compareFactoryProjectPriority,
  type FactoryProjectOption,
} from "@pwragent/shared/factory-projection";
import type {
  FactoryFleetHealth,
  FactoryReadHealth,
  FactoryReadSourceId,
} from "@pwragent/shared/factory-guided-setup";
import {
  CheckIcon,
  CloseIcon,
  ChevronDownIcon,
  HelpCircleIcon,
  PackageIcon,
  PlusIcon,
  SearchIcon,
} from "../../icons";
import { nextRovingIndex } from "../../lib/roving-index";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import type { FactoryHomeView } from "./factory-view-preferences";
import { FactoryFleetHealthStrip } from "./FactoryFleetHealthStrip";
import type { FactoryDeliveryLoopExternalThread } from "@pwragent/shared/factory-delivery-loop";
import { FactoryReadHealthStatus } from "./FactoryStallRecovery";
import { useFactoryViewBarLayout } from "./factory-viewbar-layout";
import { factoryCheckoutPathHints, partitionFactoryScopeProjects } from "./factory-scope-projects";
import {
  factoryScopeFilterState,
  type FactoryScopeFilter,
  type FactoryScopeFilterState,
} from "./factory-scope-filter";

export function sortAndFilterFactoryScopeProjects(params: {
  projects: readonly FactoryProjectOption[];
  query: string;
  projectReviewCounts?: ReadonlyMap<string, number>;
  projectItemCounts: ReadonlyMap<string, number>;
  projectLastActivityAt?: ReadonlyMap<string, number>;
  recentProjectKeys?: readonly string[];
}): FactoryProjectOption[] {
  const {
    projects,
    query,
    projectReviewCounts,
    projectItemCounts,
    projectLastActivityAt,
    recentProjectKeys,
  } = params;
  const trimmed = query.trim().toLowerCase();
  const tokens = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];
  const recentRank = new Map<string, number>();
  if (recentProjectKeys) {
    recentProjectKeys.forEach((key, index) => {
      if (!recentRank.has(key)) recentRank.set(key, index);
    });
  }

  const filtered = tokens.length === 0
    ? [...projects]
    : projects.filter((project) => {
      const originSlug = project.origin ? `${project.origin.owner}/${project.origin.repository}` : "";
      const haystack = `${project.label} ${originSlug} ${project.repositoryKey ?? ""} ${project.path}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });

  const now = Date.now();
  filtered.sort((a, b) => {
    if (trimmed) {
      const aPrefix = a.label.toLowerCase().startsWith(trimmed) ? 0 : 1;
      const bPrefix = b.label.toLowerCase().startsWith(trimmed) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }
    const aReview = projectReviewCounts?.get(a.key) ?? 0;
    const bReview = projectReviewCounts?.get(b.key) ?? 0;
    if (aReview !== bReview) return bReview - aReview;

    const aTotal = projectItemCounts.get(a.key) ?? 0;
    const bTotal = projectItemCounts.get(b.key) ?? 0;
    if (aTotal !== bTotal) return bTotal - aTotal;

    const aActivity = projectLastActivityAt?.get(a.key) ?? 0;
    const bActivity = projectLastActivityAt?.get(b.key) ?? 0;
    if (aActivity !== bActivity) return bActivity - aActivity;

    const aRecent = recentRank.get(a.key) ?? Number.POSITIVE_INFINITY;
    const bRecent = recentRank.get(b.key) ?? Number.POSITIVE_INFINITY;
    if (aRecent !== bRecent) return aRecent - bRecent;

    return compareFactoryProjectPriority(a, b, now);
  });

  return filtered;
}

/** The views in tab order. */
const FACTORY_HOME_VIEWS: readonly FactoryHomeView[] = ["queue", "board", "backlog", "dreaming"];

export interface FactoryViewBarProps {
  scope: "all" | string;
  /** The projects in view; absent when every project is. */
  selectedProjectKeys?: ReadonlySet<string>;
  /** Each project's tri-state selection. Without it, a selected project reads as included. */
  scopeFilter?: FactoryScopeFilter;
  projects: readonly FactoryProjectOption[];
  /** Rows per loaded project. A project that has not been read has no entry. */
  projectItemCounts: ReadonlyMap<string, number>;
  /** Read failures for projects that have no rows to show. */
  projectReadErrors?: ReadonlyMap<string, string>;
  projectReviewCounts?: ReadonlyMap<string, number>;
  projectLastActivityAt?: ReadonlyMap<string, number>;
  recentProjectKeys?: readonly string[];
  totalItemCount: number;
  scopeOpen: boolean;
  onToggleScopeMenu: (open: boolean) => void;
  onSelectScope: (next: "all" | string) => void;
  /** One click on a tracked project: neutral → only these → hidden → neutral. */
  onCycleScopeProject?: (projectKey: string) => void;
  onTrackProject?: (project: FactoryProjectOption) => void;
  trackingBlocked?: boolean;
  onUntrackProject?: (project: FactoryProjectOption) => void;
  trackingProjectKey?: string;
  onLaunchSetup?: () => void;
  onAddProject?: () => void;
  addingProject?: boolean;
  homeView: FactoryHomeView;
  onSelectHomeView: (next: FactoryHomeView) => void;
  queueCount: number;
  backlogCount: number;
  dreamingCount?: string;
  onOpenBrief?: () => void;
  observedAt?: number;
  readHealth?: FactoryReadHealth;
  onRetryReadSource?: (sourceId: FactoryReadSourceId) => void;
  fleetHealth?: FactoryFleetHealth;
  outsideThreads?: readonly FactoryDeliveryLoopExternalThread[];
  onOpenOutsideThread?: (threadRef: string) => void;
  onShowInStuck?: () => void;
  /** Issues whose dispatch is held; a secondary Fleet row, never the headline. */
  fleetHeldCount?: number;
  /** Opens the Backlog's External filter; defaults to opening the Backlog. */
  onReviewOutside?: () => void;
  hasRefreshFailure?: boolean;
  refreshFailureText?: string;
  busy: boolean;
  online: boolean;
  onRefresh: () => void;
  onOpenShortcuts: () => void;
}

export function FactoryViewBar(props: FactoryViewBarProps) {
  const {
    scope,
    selectedProjectKeys,
    scopeFilter,
    projects,
    projectItemCounts,
    projectReadErrors,
    projectReviewCounts,
    projectLastActivityAt,
    recentProjectKeys,
    totalItemCount,
    scopeOpen,
    onToggleScopeMenu,
    onSelectScope,
    onCycleScopeProject,
    onTrackProject,
    trackingBlocked,
    onUntrackProject,
    trackingProjectKey,
    onLaunchSetup,
    onAddProject,
    addingProject,
    homeView,
    onSelectHomeView,
    queueCount,
    backlogCount,
    dreamingCount,
    onOpenBrief,
    observedAt,
    readHealth,
    onRetryReadSource,
    fleetHealth,
    outsideThreads,
    onOpenOutsideThread,
    onShowInStuck,
    fleetHeldCount,
    onReviewOutside,
    hasRefreshFailure = false,
    refreshFailureText,
    busy,
    online,
    onRefresh,
    onOpenShortcuts,
  } = props;

  const barRef = useRef<HTMLElement>(null);
  useFactoryViewBarLayout(barRef);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const viewTabRefs = useRef<Partial<Record<FactoryHomeView, HTMLButtonElement | null>>>({});
  const [filterQuery, setFilterQuery] = useState("");

  const closeScopeMenu = useCallback(() => onToggleScopeMenu(false), [onToggleScopeMenu]);
  useDismissableLayer({
    open: scopeOpen,
    surfaceRef: popoverRef,
    triggerRef,
    onDismiss: closeScopeMenu,
  });
  // The layer owns Escape only. A press on the trigger is left to its
  // toggle; one anywhere else closes the popover.
  useDismissOnOutsidePointer(scopeOpen, popoverRef, closeScopeMenu, triggerRef);

  const heldFocusRef = useRef(false);
  const wasOpenRef = useRef(scopeOpen);
  if (wasOpenRef.current && !scopeOpen && typeof document !== "undefined") {
    const surface = popoverRef.current;
    const active = document.activeElement;
    heldFocusRef.current = surface !== null && active !== null && surface.contains(active);
  }
  wasOpenRef.current = scopeOpen;

  useEffect(() => {
    if (!scopeOpen) return;
    setFilterQuery("");
    const trigger = triggerRef.current;
    filterInputRef.current?.focus();
    return () => {
      const heldFocus = heldFocusRef.current;
      heldFocusRef.current = false;
      if (!heldFocus) return;
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      if (trigger?.isConnected === true) trigger.focus();
    };
  }, [scopeOpen]);

  const { trackedProjects, untrackedRepositories, untrackableProjects } = useMemo(() => {
    const partition = partitionFactoryScopeProjects(projects);
    return {
      trackedProjects: partition.tracked,
      untrackedRepositories: partition.untrackedRepositories,
      untrackableProjects: partition.untrackable,
    };
  }, [projects]);

  const untrackedRepositoryByKey = useMemo(
    () => new Map(untrackedRepositories.map((group) => [group.project.key, group])),
    [untrackedRepositories],
  );

  // Tracked projects that share a name show enough of their path to tell apart.
  const trackedPathHints = useMemo(() => {
    const byLabel = new Map<string, FactoryProjectOption[]>();
    for (const project of trackedProjects) {
      if (project.remoteOnly || !project.path) continue;
      const group = byLabel.get(project.label);
      if (group) group.push(project);
      else byLabel.set(project.label, [project]);
    }
    const hints = new Map<string, string>();
    for (const group of byLabel.values()) {
      if (group.length < 2) continue;
      const byPath = factoryCheckoutPathHints(group.map((project) => project.path));
      for (const project of group) hints.set(project.key, byPath.get(project.path)!);
    }
    return hints;
  }, [trackedProjects]);

  // Factory re-renders on every pull request detail it reads, so sort only
  // while the menu shows the lists.
  const sortedFilteredTracked = useMemo(
    () => !scopeOpen ? [] : sortAndFilterFactoryScopeProjects({
      projects: trackedProjects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, recentProjectKeys, scopeOpen, trackedProjects],
  );

  const sortedFilteredUntracked = useMemo(
    () => !scopeOpen ? [] : sortAndFilterFactoryScopeProjects({
      projects: untrackedRepositories.map((group) => group.project),
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }).map((project) => untrackedRepositoryByKey.get(project.key)!),
    [
      filterQuery,
      projectItemCounts,
      projectLastActivityAt,
      projectReviewCounts,
      recentProjectKeys,
      scopeOpen,
      untrackedRepositories,
      untrackedRepositoryByKey,
    ],
  );

  const sortedFilteredUntrackable = useMemo(
    () => !scopeOpen ? [] : sortAndFilterFactoryScopeProjects({
      projects: untrackableProjects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, recentProjectKeys, scopeOpen, untrackableProjects],
  );

  const trimmedQuery = filterQuery.trim().toLowerCase();

  const isProjectSelected = (projectKey: string): boolean => {
    if (selectedProjectKeys) return selectedProjectKeys.has(projectKey);
    return scope === "all" || scope === projectKey;
  };

  const projectFilterState = (projectKey: string): FactoryScopeFilterState => {
    if (scopeFilter) return factoryScopeFilterState(scopeFilter, projectKey);
    return selectedProjectKeys?.has(projectKey) ? "include" : "neutral";
  };

  // Saved keys of projects that are no longer tracked select nothing, so
  // only a tracked row's state makes the filter active.
  const filterActive = trackedProjects.some((project) => projectFilterState(project.key) !== "neutral");

  const anyIncluded = trackedProjects.some((project) => projectFilterState(project.key) === "include");

  const cycleProject = (projectKey: string) => {
    if (onCycleScopeProject) {
      onCycleScopeProject(projectKey);
      return;
    }
    onSelectScope(projectFilterState(projectKey) === "include" ? "all" : projectKey);
  };

  const selectedTrackedProjects = trackedProjects.filter((project) => isProjectSelected(project.key));

  const scopeLabel = selectedTrackedProjects.length === 1 && (scope !== "all" || selectedProjectKeys !== undefined)
    ? selectedTrackedProjects[0]!.label
    : selectedTrackedProjects.length === trackedProjects.length
      ? `All tracked · ${trackedProjects.length}`
      : selectedTrackedProjects.length === 1
        ? selectedTrackedProjects[0]!.label
        : `${selectedTrackedProjects.length} of ${trackedProjects.length} tracked`;

  const handleFilterKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (trimmedQuery.length > 0 && sortedFilteredTracked.length > 0) {
        onSelectScope(sortedFilteredTracked[0]!.key);
        onToggleScopeMenu(false);
      } else if (!trackingBlocked && trimmedQuery.length > 0 && sortedFilteredUntracked.length > 0) {
        const repository = sortedFilteredUntracked[0]!.project;
        if (onTrackProject) onTrackProject(repository);
        else onSelectScope(repository.key);
        onToggleScopeMenu(false);
      } else if (trimmedQuery.length === 0) {
        onSelectScope("all");
        onToggleScopeMenu(false);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onToggleScopeMenu(false);
      triggerRef.current?.focus();
    }
  };

  const effectiveReadHealth = useMemo<FactoryReadHealth>(() => {
    if (readHealth) return readHealth;
    if (hasRefreshFailure) {
      return {
        sources: [{
          id: "local-items",
          label: "Pre-PR work",
          scopeLabel: "This machine",
          ok: false,
          error: refreshFailureText ?? "Partial refresh",
          lastSuccessAt: observedAt,
          lastAttemptAt: observedAt ?? Date.now(),
        }],
      };
    }
    return { sources: [] };
  }, [hasRefreshFailure, observedAt, readHealth, refreshFailureText]);

  return (
    <nav ref={barRef} className="factory-viewbar" aria-label="Factory">
      <div className="factory-viewbar__left">
        <button
          ref={triggerRef}
          type="button"
          className="factory-scope-trigger"
          aria-haspopup="dialog"
          aria-expanded={scopeOpen}
          data-testid="factory-scope"
          onClick={() => onToggleScopeMenu(!scopeOpen)}
        >
          <PackageIcon size={14} />
          <span className="factory-scope-trigger__label">{scopeLabel}</span>
          {untrackedRepositories.length > 0 ? (
            <span className="factory-scope-trigger__hint">
              +{untrackedRepositories.length} untracked
            </span>
          ) : null}
          <ChevronDownIcon size={12} />
        </button>

        {scopeOpen ? (
          <div
            ref={popoverRef}
            className="factory-scope-menu factory-scope-menu--v31"
            role="dialog"
            aria-label="Projects in Factory"
            data-testid="factory-scope-menu"
          >
            <div className="factory-scope-menu__search">
              <SearchIcon size={13} className="factory-scope-menu__search-icon" aria-hidden="true" />
              <input
                ref={filterInputRef}
                type="search"
                className="factory-scope-menu__search-input"
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                onKeyDown={handleFilterKeyDown}
                placeholder="Filter projects…"
                aria-label="Filter projects"
                data-testid="factory-scope-filter"
              />
              {filterQuery ? (
                <button
                  type="button"
                  className="factory-scope-menu__search-clear"
                  aria-label="Clear project filter"
                  onClick={() => {
                    setFilterQuery("");
                    filterInputRef.current?.focus();
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>

            <div
              className="factory-scope-menu__list factory-scope-menu__list--v31"
              data-testid="factory-scope-list"
            >
              <div className="factory-scope-menu__grp">
                <span>Tracked · {trackedProjects.length}</span>
                {filterActive ? (
                  <button
                    type="button"
                    className="factory-scope-menu__clear"
                    aria-label="Clear project selection"
                    data-testid="factory-scope-clear"
                    onClick={() => onSelectScope("all")}
                  >
                    Clear
                  </button>
                ) : (
                  <span className="factory-num">{totalItemCount} {totalItemCount === 1 ? "PR" : "PRs"}</span>
                )}
              </div>

              {sortedFilteredTracked.length > 0 ? (
                sortedFilteredTracked.map((project) => {
                  const count = projectItemCounts.get(project.key);
                  const readError = projectReadErrors?.get(project.key);
                  const visible = isProjectSelected(project.key);
                  const state = projectFilterState(project.key);
                  const peerHostHint = project.remoteOnly
                    ? (project.peers && project.peers.length === 1
                      ? `Remote · ${project.peers[0]!.instanceLabel}`
                      : project.peers && project.peers.length > 1
                        ? `Remote · ${project.peers.length} peers`
                        : "Remote · offline")
                    : "";
                  const pathHint = peerHostHint || trackedPathHints.get(project.key) || "";
                  const tooltipText = project.remoteOnly
                    ? (project.origin
                      ? `${project.origin.owner}/${project.origin.repository} (${peerHostHint})`
                      : peerHostHint)
                    : project.path;
                  const localOnlyLabel = project.isGitRepository && !project.origin ? "Local only" : undefined;
                  const projectStatus = localOnlyLabel && !readError && count === 0
                    ? "No local work yet"
                    : count !== undefined
                    ? `${count} ${count === 1 ? "PR" : "PRs"}`
                    : readError !== undefined
                      ? "Couldn't load"
                      : busy && visible
                        ? "Loading…"
                        : "Not loaded";
                  const metaText = `Tracked · ${projectStatus}`;
                  // Tri-state, so `aria-pressed` cannot describe it: the name
                  // carries the state and what the next click does. It opens
                  // with the row's visible text, word for word, so speech
                  // input can name it (WCAG 2.5.3, axe label-content-name-mismatch).
                  const visibleText = [project.label, pathHint, localOnlyLabel, metaText].filter(Boolean).join(" ");
                  const stateText = state === "include"
                    ? "selected"
                    : state === "exclude"
                      ? "hidden"
                      : visible ? "shown" : "not selected";
                  const nextText = state === "include"
                    ? "hide it instead"
                    : state === "exclude"
                      ? "stop filtering on it"
                      : anyIncluded ? "add it to the selection" : "show only this project";
                  const isUntracking = trackingProjectKey === project.key;
                  const rowButton = (
                    <button
                      key={project.key}
                      type="button"
                      className="factory-scope-row factory-scope-row--filter tooltip-target"
                      data-tooltip={tooltipText}
                      data-scope-filter-state={state}
                      data-visible={visible ? "true" : "false"}
                      aria-label={`${visibleText}, ${stateText}. Click to ${nextText}.`}
                      onClick={() => cycleProject(project.key)}
                    >
                      <span className={`factory-scope-row__box factory-scope-row__box--${state}`} aria-hidden="true">
                        {state === "include" ? <CheckIcon size={11} /> : state === "exclude" ? "−" : null}
                      </span>
                      <span className="factory-scope-row__name">{project.label}</span>{" "}
                      {pathHint ? <><span className="factory-scope-row__slug factory-mono">{pathHint}</span>{" "}</> : null}
                      {localOnlyLabel ? <><span className="factory-scope-row__slug factory-mono">{localOnlyLabel}</span>{" "}</> : null}
                      <span
                        className={count === undefined && readError !== undefined
                          ? "factory-scope-row__meta factory-num tooltip-target"
                          : "factory-scope-row__meta factory-num"}
                        data-nonzero={count !== undefined && count > 0 ? "true" : "false"}
                        data-tooltip={count === undefined ? readError : undefined}
                      >
                        {metaText}
                      </span>
                    </button>
                  );
                  if (!onUntrackProject) return rowButton;
                  return (
                    <div key={project.key} className="factory-scope-row-wrap">
                      {rowButton}
                      <button
                        type="button"
                        className="factory-scope-row__untrack tooltip-target"
                        data-testid="factory-scope-untrack"
                        data-tooltip={`Stop tracking ${project.label} in this profile only. Other machines can still run automation.`}
                        aria-description="Stops tracking in this profile only. Other machines can still run automation."
                        aria-label={`Stop tracking ${project.label}`}
                        aria-disabled={trackingProjectKey !== undefined ? "true" : undefined}
                        data-busy={isUntracking ? "true" : undefined}
                        onClick={() => {
                          if (trackingProjectKey === undefined) onUntrackProject(project);
                        }}
                      >
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  );
                })
              ) : trimmedQuery ? (
                <div className="factory-scope-menu__empty">
                  No tracked projects match “{filterQuery.trim()}”
                </div>
              ) : null}

              {sortedFilteredUntracked.length > 0 ? (
                <>
                  <div className="factory-scope-menu__grp">
                    <span>In sidebar · not tracked · {sortedFilteredUntracked.length}</span>
                    <span>click to track</span>
                  </div>
                  {sortedFilteredUntracked.map(({ project, checkoutCount }) => {
                    const slug = project.origin ? `${project.origin.owner}/${project.origin.repository}` : "Local only";
                    const isTracking = trackingProjectKey === project.key;
                    const peerHint = project.remoteOnly
                      ? (project.peers && project.peers.length === 1
                        ? `On ${project.peers[0]!.instanceLabel}`
                        : project.peers && project.peers.length > 1
                          ? `On ${project.peers.length} peers`
                          : "Remote")
                      : "";
                    const metaText = isTracking
                      ? "Tracking…"
                      : ["Untracked", peerHint || (checkoutCount > 1 ? `${checkoutCount} checkouts` : "")].filter(Boolean).join(" · ");
                    const tooltipText = project.remoteOnly
                      ? (slug ? `${slug} · ${peerHint}` : peerHint)
                      : project.path;
                    // The name opens with the row's visible text, word for word
                    // (WCAG 2.5.3), then says what a click does.
                    const visibleText = [project.label, slug, metaText].filter(Boolean).join(" ");
                    return (
                      // aria-disabled rather than disabled while tracking, so
                      // focus stays on the row that was just clicked.
                      <button
                        key={project.key}
                        type="button"
                        className="factory-scope-row factory-scope-row--filter factory-scope-row--track tooltip-target"
                        data-tooltip={tooltipText}
                        data-busy={isTracking ? "true" : undefined}
                        aria-disabled={isTracking || trackingBlocked ? "true" : undefined}
                        aria-label={isTracking
                          ? `${visibleText}, not tracked yet.`
                          : `${visibleText}, not tracked. Click to track it.`}
                        onClick={() => {
                          if (isTracking || trackingBlocked) return;
                          if (onTrackProject) onTrackProject(project);
                          else onSelectScope(project.key);
                        }}
                      >
                        <span className="factory-scope-row__box factory-scope-row__box--track" aria-hidden="true">
                          <PlusIcon size={10} />
                        </span>
                        <span className="factory-scope-row__name">{project.label}</span>{" "}
                        {slug ? <><span className="factory-scope-row__slug factory-mono">{slug}</span>{" "}</> : null}
                        {metaText ? (
                          <span className={isTracking ? "factory-scope-row__meta" : "factory-scope-row__meta factory-num"}>
                            {metaText}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </>
              ) : null}

              {sortedFilteredUntrackable.length > 0 ? (
                <>
                  <div className="factory-scope-menu__grp">
                    <span>Can&apos;t track · {sortedFilteredUntrackable.length}</span>
                  </div>
                  {sortedFilteredUntrackable.map((project) => (
                    <div key={project.key} className="factory-scope-row" data-disabled="true">
                      <span className="factory-scope-row__box factory-scope-row__box--unavailable" aria-hidden="true" />
                      <span className="factory-scope-row__name">{project.label}</span>
                      <span className="factory-scope-row__meta">Not a Git repository</span>
                    </div>
                  ))}
                </>
              ) : null}

              {sortedFilteredTracked.length === 0 && sortedFilteredUntracked.length === 0 && sortedFilteredUntrackable.length === 0 && trimmedQuery ? (
                <div className="factory-scope-menu__empty">
                  No projects match “{filterQuery.trim()}”
                </div>
              ) : null}
            </div>

            <div className="factory-scope-menu__foot">
              {onLaunchSetup ? (
                <button type="button" className="button button--secondary factory-btn--sm" aria-haspopup="dialog"
                  onClick={() => { onToggleScopeMenu(false); triggerRef.current?.focus(); onLaunchSetup(); }}>
                  PR Late setup
                </button>
              ) : <span>Tracking saves to this profile.</span>}
              {onAddProject ? (
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  disabled={addingProject}
                  onClick={() => {
                    onToggleScopeMenu(false);
                    onAddProject();
                  }}
                >
                  <PlusIcon size={12} />
                  {addingProject ? "Adding…" : "Add project…"}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <div
        className="factory-segmented"
        role="tablist"
        aria-label="View"
        data-testid="factory-views"
        onKeyDown={(event) => {
          // Roving tabs: the arrows, Home and End move to a view and open it.
          const next = nextRovingIndex(FACTORY_HOME_VIEWS.indexOf(homeView), FACTORY_HOME_VIEWS.length, event.key);
          const view = next === undefined ? undefined : FACTORY_HOME_VIEWS[next];
          if (!view) return;
          event.preventDefault();
          onSelectHomeView(view);
          viewTabRefs.current[view]?.focus();
        }}
      >
        <button
          ref={(element) => { viewTabRefs.current.queue = element; }}
          type="button"
          role="tab"
          aria-selected={homeView === "queue"}
          tabIndex={homeView === "queue" ? 0 : -1}
          onClick={() => onSelectHomeView("queue")}
        >
          Queue{" "}
          <span
            className="factory-segmented__count"
            data-hot={queueCount > 0 ? "true" : "false"}
          >
            {queueCount}
          </span>
        </button>
        <button
          ref={(element) => { viewTabRefs.current.board = element; }}
          type="button"
          role="tab"
          aria-selected={homeView === "board"}
          tabIndex={homeView === "board" ? 0 : -1}
          onClick={() => onSelectHomeView("board")}
        >
          Board
        </button>
        <button
          ref={(element) => { viewTabRefs.current.backlog = element; }}
          type="button"
          role="tab"
          aria-selected={homeView === "backlog"}
          tabIndex={homeView === "backlog" ? 0 : -1}
          onClick={() => onSelectHomeView("backlog")}
        >
          Backlog{" "}
          <span className="factory-segmented__count">{backlogCount}</span>
        </button>
        <button
          ref={(element) => { viewTabRefs.current.dreaming = element; }}
          type="button"
          role="tab"
          id="factory-dreaming-tab"
          aria-label={!dreamingCount || dreamingCount === "–" ? "Dreaming, review count unknown"
            : dreamingCount === "Old" ? "Dreaming, scan out of date, no open reviews in that scan"
            : dreamingCount === "Partial" ? "Dreaming, partial scan, no open reviews in that scan"
            : "Dreaming, " + dreamingCount.split(/[+ ]/)[0] + (dreamingCount.includes("+") ? " or more" : "")
              + " to review" + (dreamingCount.endsWith("old") ? ", scan out of date" : "")}
          aria-selected={homeView === "dreaming"}
          tabIndex={homeView === "dreaming" ? 0 : -1}
          onClick={() => onSelectHomeView("dreaming")}
        >
          Dreaming{" "}
          <span className="factory-segmented__count">{dreamingCount ?? "–"}</span>
        </button>
      </div>

      <div className="factory-viewbar__right">
        {fleetHealth ? (
          <FactoryFleetHealthStrip
            fleet={fleetHealth}
            outsideThreads={outsideThreads}
            onOpenThread={onOpenOutsideThread}
            heldCount={fleetHeldCount}
            onReviewOutside={onReviewOutside ?? (() => onSelectHomeView("backlog"))}
            onShowInStuck={onShowInStuck}
          />
        ) : null}

        {onOpenBrief ? (
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            data-testid="factory-new-brief"
            onClick={onOpenBrief}
          >
            <PlusIcon size={13} />
            Brief
          </button>
        ) : null}

        <FactoryReadHealthStatus
          health={effectiveReadHealth}
          observedAt={observedAt}
          busy={busy}
          online={online}
          onRefreshAll={onRefresh}
          onRetrySource={onRetryReadSource}
        />

        <button
          type="button"
          className="button button--ghost factory-icon-btn tooltip-target"
          data-tooltip="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
          onClick={onOpenShortcuts}
        >
          <HelpCircleIcon size={15} />
        </button>
      </div>
    </nav>
  );
}
