import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  ChevronDownIcon,
  HelpCircleIcon,
  PackageIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
} from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { formatRelativeTime } from "../navigation/thread-time";
import type { FactoryHomeView, FactoryViewMode } from "./factory-view-preferences";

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

    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });

  return filtered;
}

export interface FactoryViewBarProps {
  scope: "all" | string;
  selectedProjectKeys?: ReadonlySet<string>;
  projects: readonly FactoryProjectOption[];
  projectItemCounts: ReadonlyMap<string, number>;
  projectReviewCounts?: ReadonlyMap<string, number>;
  projectLastActivityAt?: ReadonlyMap<string, number>;
  recentProjectKeys?: readonly string[];
  totalItemCount: number;
  scopeOpen: boolean;
  onToggleScopeMenu: (open: boolean) => void;
  onSelectScope: (next: "all" | string) => void;
  onToggleScopeProject?: (projectKey: string, included: boolean) => void;
  onTrackProject?: (project: FactoryProjectOption) => void;
  trackingProjectKey?: string;
  onAddProject?: () => void;
  addingProject?: boolean;
  homeView: FactoryHomeView;
  onSelectHomeView: (next: FactoryHomeView) => void;
  queueCount: number;
  backlogCount: number;
  boardViewMode: FactoryViewMode;
  onSelectBoardViewMode: (next: FactoryViewMode) => void;
  onOpenBrief?: () => void;
  observedAt?: number;
  busy: boolean;
  online: boolean;
  onRefresh: () => void;
  onOpenShortcuts: () => void;
}

export function FactoryViewBar(props: FactoryViewBarProps) {
  const {
    scope,
    selectedProjectKeys,
    projects,
    projectItemCounts,
    projectReviewCounts,
    projectLastActivityAt,
    recentProjectKeys,
    totalItemCount,
    scopeOpen,
    onToggleScopeMenu,
    onSelectScope,
    onToggleScopeProject,
    onTrackProject,
    trackingProjectKey,
    onAddProject,
    addingProject,
    homeView,
    onSelectHomeView,
    queueCount,
    backlogCount,
    boardViewMode,
    onSelectBoardViewMode,
    onOpenBrief,
    observedAt,
    busy,
    online,
    onRefresh,
    onOpenShortcuts,
  } = props;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const [filterQuery, setFilterQuery] = useState("");

  useDismissableLayer({
    open: scopeOpen,
    surfaceRef: popoverRef,
    triggerRef,
    onDismiss: () => onToggleScopeMenu(false),
  });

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

  const { trackedProjects, untrackedGithubProjects, untrackableProjects } = useMemo(() => {
    const tracked: FactoryProjectOption[] = [];
    const untrackedGh: FactoryProjectOption[] = [];
    const untrackable: FactoryProjectOption[] = [];
    for (const project of projects) {
      const isTracked = project.tracked ?? !project.requiresRegistration;
      if (isTracked) tracked.push(project);
      else if (project.origin || project.tracked === undefined) untrackedGh.push(project);
      else untrackable.push(project);
    }
    return {
      trackedProjects: tracked,
      untrackedGithubProjects: untrackedGh,
      untrackableProjects: untrackable,
    };
  }, [projects]);

  const sortedFilteredTracked = useMemo(
    () => sortAndFilterFactoryScopeProjects({
      projects: trackedProjects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, recentProjectKeys, trackedProjects],
  );

  const sortedFilteredUntracked = useMemo(
    () => sortAndFilterFactoryScopeProjects({
      projects: untrackedGithubProjects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, recentProjectKeys, untrackedGithubProjects],
  );

  const sortedFilteredUntrackable = useMemo(
    () => sortAndFilterFactoryScopeProjects({
      projects: untrackableProjects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, recentProjectKeys, untrackableProjects],
  );

  const trimmedQuery = filterQuery.trim().toLowerCase();

  const isProjectSelected = (projectKey: string): boolean => {
    if (selectedProjectKeys) return selectedProjectKeys.has(projectKey);
    return scope === "all" || scope === projectKey;
  };

  const allTrackedSelected = trackedProjects.length > 0
    && trackedProjects.every((project) => isProjectSelected(project.key));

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
      } else if (trimmedQuery.length > 0 && sortedFilteredUntracked.length > 0) {
        if (onTrackProject) onTrackProject(sortedFilteredUntracked[0]!);
        else onSelectScope(sortedFilteredUntracked[0]!.key);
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

  const freshnessText = busy
    ? "Refreshing…"
    : observedAt !== undefined
      ? `Updated ${formatRelativeTime(observedAt)}`
      : "";

  return (
    <nav className="factory-viewbar" aria-label="Factory">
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
          {untrackedGithubProjects.length > 0 ? (
            <span className="factory-scope-trigger__hint">
              +{untrackedGithubProjects.length} untracked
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

            <div className="factory-scope-menu__modes">
              <label className="factory-scope-row factory-scope-row--all">
                <input
                  type="checkbox"
                  checked={allTrackedSelected}
                  onChange={() => {
                    onSelectScope("all");
                  }}
                />
                <span className="factory-scope-row__name">Show all tracked projects</span>
                <span className="factory-scope-row__meta factory-num">{totalItemCount} PRs</span>
              </label>
            </div>

            <div
              className="factory-scope-menu__list factory-scope-menu__list--v31"
              data-testid="factory-scope-list"
            >
              <div className="factory-scope-menu__grp">
                <span>Tracked · {trackedProjects.length}</span>
                <span>shown in Queue</span>
              </div>

              {sortedFilteredTracked.length > 0 ? (
                sortedFilteredTracked.map((project) => {
                  const count = projectItemCounts.get(project.key) ?? 0;
                  const checked = isProjectSelected(project.key);
                  return (
                    <label key={project.key} className="factory-scope-row">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) => {
                          if (onToggleScopeProject) {
                            onToggleScopeProject(project.key, event.target.checked);
                          } else {
                            onSelectScope(event.target.checked ? project.key : "all");
                          }
                        }}
                      />
                      <span className="factory-scope-row__name">{project.label}</span>{" "}
                      <span
                        className="factory-scope-row__meta factory-num"
                        data-nonzero={count > 0 ? "true" : "false"}
                      >
                        {count} {count === 1 ? "PR" : "PRs"}
                      </span>
                    </label>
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
                    <span>check to track</span>
                  </div>
                  {sortedFilteredUntracked.map((project) => {
                    const slug = project.origin ? `${project.origin.owner}/${project.origin.repository}` : "";
                    const isTracking = trackingProjectKey === project.key;
                    const knownCount = projectItemCounts.get(project.key);
                    return (
                      <label
                        key={project.key}
                        className="factory-scope-row"
                        data-busy={isTracking ? "true" : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={false}
                          disabled={isTracking}
                          onChange={() => {
                            if (onTrackProject) onTrackProject(project);
                            else onSelectScope(project.key);
                          }}
                        />
                        <span className="factory-scope-row__name">{project.label}</span>{" "}
                        {slug ? <><span className="factory-scope-row__slug factory-mono">{slug}</span>{" "}</> : null}
                        <span className="factory-scope-row__meta factory-num">
                          {isTracking ? "Tracking…" : knownCount !== undefined ? `${knownCount} PRs` : "—"}
                        </span>
                      </label>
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
                      <input type="checkbox" disabled />
                      <span className="factory-scope-row__name">{project.label}</span>
                      <span className="factory-scope-row__meta">No GitHub remote</span>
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
              <span>Tracking saves to this profile.</span>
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
      >
        <button
          type="button"
          role="tab"
          aria-selected={homeView === "queue"}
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
          type="button"
          role="tab"
          aria-selected={homeView === "board"}
          onClick={() => onSelectHomeView("board")}
        >
          Board
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={homeView === "backlog"}
          onClick={() => onSelectHomeView("backlog")}
        >
          Backlog{" "}
          <span className="factory-segmented__count">{backlogCount}</span>
        </button>
      </div>

      <div className="factory-viewbar__right">
        {homeView === "board" ? (
          <div className="factory-segmented factory-segmented--sm" role="tablist" aria-label="Board layout" data-testid="factory-board-mode">
            <button
              type="button"
              role="tab"
              aria-selected={boardViewMode === "kanban"}
              onClick={() => onSelectBoardViewMode("kanban")}
            >
              Kanban
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={boardViewMode === "timeline"}
              onClick={() => onSelectBoardViewMode("timeline")}
            >
              Timeline
            </button>
          </div>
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

        <span className="factory-freshness" data-testid="factory-refresh-status">
          <span aria-hidden="true">{freshnessText}</span>
          <span className="factory-sr" aria-live="polite" aria-atomic="true">
            {busy ? "Refreshing…" : ""}
          </span>
        </span>

        <button
          type="button"
          className="button button--ghost factory-icon-btn factory-refresh-btn tooltip-target"
          data-busy={busy ? "true" : "false"}
          data-tooltip="Refresh pull requests"
          aria-label="Refresh pull requests"
          aria-busy={busy || undefined}
          disabled={busy || !online}
          onClick={onRefresh}
        >
          <RefreshIcon size={15} />
        </button>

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
