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

const MENU_ITEM_SELECTOR = '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]';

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
  projects: readonly FactoryProjectOption[];
  projectItemCounts: ReadonlyMap<string, number>;
  projectReviewCounts?: ReadonlyMap<string, number>;
  projectLastActivityAt?: ReadonlyMap<string, number>;
  recentProjectKeys?: readonly string[];
  totalItemCount: number;
  scopeOpen: boolean;
  onToggleScopeMenu: (open: boolean) => void;
  onSelectScope: (next: "all" | string) => void;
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
    projects,
    projectItemCounts,
    projectReviewCounts,
    projectLastActivityAt,
    recentProjectKeys,
    totalItemCount,
    scopeOpen,
    onToggleScopeMenu,
    onSelectScope,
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
  const menuRef = useRef<HTMLDivElement>(null);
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

  const sortedFilteredProjects = useMemo(
    () => sortAndFilterFactoryScopeProjects({
      projects,
      query: filterQuery,
      projectReviewCounts,
      projectItemCounts,
      projectLastActivityAt,
      recentProjectKeys,
    }),
    [filterQuery, projectItemCounts, projectLastActivityAt, projectReviewCounts, projects, recentProjectKeys],
  );
  const trimmedQuery = filterQuery.trim().toLowerCase();
  const showAllProjects = trimmedQuery.length === 0 || "all projects".includes(trimmedQuery);

  const queryMenuItems = (): HTMLElement[] => {
    const menu = menuRef.current;
    if (!menu) return [];
    return [...menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)].filter(
      (item) => !item.hasAttribute("disabled"),
    );
  };

  const handleFilterKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      const items = queryMenuItems();
      if (items.length > 0) {
        event.preventDefault();
        items[0]?.focus();
      }
      return;
    }
    if (event.key === "ArrowUp") {
      const items = queryMenuItems();
      if (items.length > 0) {
        event.preventDefault();
        items[items.length - 1]?.focus();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (trimmedQuery.length > 0 && sortedFilteredProjects.length > 0) {
        onSelectScope(sortedFilteredProjects[0]!.key);
        onToggleScopeMenu(false);
      } else if (showAllProjects) {
        onSelectScope("all");
        onToggleScopeMenu(false);
      } else if (sortedFilteredProjects.length > 0) {
        onSelectScope(sortedFilteredProjects[0]!.key);
        onToggleScopeMenu(false);
      }
      return;
    }
    if (event.key === "Tab") {
      triggerRef.current?.focus();
      onToggleScopeMenu(false);
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      triggerRef.current?.focus();
      onToggleScopeMenu(false);
      return;
    }
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const items = queryMenuItems();
    const active = document.activeElement as HTMLElement | null;
    const at = active ? items.indexOf(active) : -1;

    if (event.key === "ArrowDown") {
      if (items.length === 0) return;
      event.preventDefault();
      items[(at + 1) % items.length]?.focus();
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (at <= 0) {
        filterInputRef.current?.focus();
      } else {
        items[at - 1]?.focus();
      }
      return;
    }
    if (event.key === "Home") {
      if (items.length === 0) return;
      event.preventDefault();
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      if (items.length === 0) return;
      event.preventDefault();
      items[items.length - 1]?.focus();
      return;
    }
    if (event.key === "Backspace") {
      event.preventDefault();
      setFilterQuery((prev) => prev.slice(0, -1));
      filterInputRef.current?.focus();
      return;
    }
    if (event.key.length === 1 && event.key !== " ") {
      event.preventDefault();
      setFilterQuery((prev) => prev + event.key);
      filterInputRef.current?.focus();
    }
  };

  const activeProject = scope === "all"
    ? undefined
    : projects.find((project) => project.key === scope);
  const scopeLabel = activeProject ? activeProject.label : "All projects";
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
          aria-haspopup="menu"
          aria-expanded={scopeOpen}
          data-testid="factory-scope"
          onClick={() => onToggleScopeMenu(!scopeOpen)}
        >
          <PackageIcon size={14} />
          <span className="factory-scope-trigger__label">{scopeLabel}</span>
          <ChevronDownIcon size={12} />
        </button>

        {scopeOpen ? (
          <div ref={popoverRef} className="factory-scope-menu">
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
              ref={menuRef}
              className="factory-scope-menu__menu"
              role="menu"
              aria-label="Project scope"
              tabIndex={-1}
              onKeyDown={handleMenuKeyDown}
            >
              {showAllProjects ? (
                <>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={scope === "all"}
                    onClick={() => {
                      onSelectScope("all");
                      onToggleScopeMenu(false);
                    }}
                  >
                    <PackageIcon size={14} />
                    <span className="factory-scope-menu__label">All projects</span>
                    <span
                      className="factory-scope-menu__count"
                      data-nonzero={totalItemCount > 0 ? "true" : "false"}
                    >
                      {totalItemCount}
                    </span>
                  </button>
                  <hr />
                </>
              ) : null}

              <div className="factory-scope-menu__eyebrow" role="presentation">
                {trimmedQuery
                  ? `Projects (${sortedFilteredProjects.length} of ${projects.length})`
                  : "Projects"}
              </div>

              <div
                className="factory-scope-menu__list"
                role="group"
                aria-label="Projects"
                data-testid="factory-scope-list"
              >
                {sortedFilteredProjects.length > 0 ? (
                  sortedFilteredProjects.map((project) => {
                    const count = projectItemCounts.get(project.key) ?? 0;
                    return (
                      <button
                        key={project.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={scope === project.key}
                        onClick={() => {
                          onSelectScope(project.key);
                          onToggleScopeMenu(false);
                        }}
                      >
                        <span aria-hidden="true" />
                        <span className="factory-scope-menu__label">{project.label}</span>{" "}
                        <span
                          className="factory-scope-menu__count"
                          data-nonzero={count > 0 ? "true" : "false"}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <div className="factory-scope-menu__empty" role="presentation">
                    No projects match “{filterQuery.trim()}”
                  </div>
                )}
              </div>

              {onAddProject ? (
                <>
                  <hr />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={addingProject}
                    onClick={() => {
                      onToggleScopeMenu(false);
                      onAddProject();
                    }}
                  >
                    <PlusIcon size={14} />
                    <span className="factory-scope-menu__label">
                      {addingProject ? "Adding project…" : "Add project…"}
                    </span>
                    <span aria-hidden="true" />
                  </button>
                </>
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
