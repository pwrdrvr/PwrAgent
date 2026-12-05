import { useRef } from "react";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  ChevronDownIcon,
  HelpCircleIcon,
  PackageIcon,
  PlusIcon,
  RefreshIcon,
} from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { formatRelativeTime } from "../navigation/thread-time";
import type { FactoryHomeView, FactoryViewMode } from "./factory-view-preferences";

export interface FactoryViewBarProps {
  scope: "all" | string;
  projects: readonly FactoryProjectOption[];
  projectItemCounts: ReadonlyMap<string, number>;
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
  const menuRef = useRef<HTMLDivElement>(null);

  useMenuNavigation({
    open: scopeOpen,
    menuRef,
    triggerRef,
    onClose: () => onToggleScopeMenu(false),
  });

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
          <div
            ref={menuRef}
            className="factory-scope-menu"
            role="menu"
            aria-label="Project scope"
            tabIndex={-1}
          >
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
              <span>All projects</span>
              <span className="factory-scope-menu__count">{totalItemCount}</span>
            </button>
            <hr />
            <div className="factory-scope-menu__eyebrow">Projects</div>
            {projects.map((project) => (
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
                <span>{project.label}</span>{" "}
                <span className="factory-scope-menu__count">{projectItemCounts.get(project.key) ?? 0}</span>
              </button>
            ))}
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
                  <span>{addingProject ? "Adding project…" : "Add project…"}</span>
                  <span aria-hidden="true" />
                </button>
              </>
            ) : null}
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
