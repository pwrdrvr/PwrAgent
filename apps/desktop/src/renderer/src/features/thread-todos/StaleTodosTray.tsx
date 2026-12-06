import { useId, useState } from "react";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { StaleThreadTodoEntry } from "@pwragent/shared/thread-todo-staleness";

export interface StaleTodosTrayProps {
  entries: readonly StaleThreadTodoEntry[];
  /** Collapsed by default so stale noise never crowds active items. */
  defaultExpanded?: boolean;
  busy?: boolean;
  error?: string;
  testId?: string;
  getThreadTitle?: (todo: ThreadTodo) => string | undefined;
  onTidyAll: () => void;
  onMarkDone: (todo: ThreadTodo) => void;
  onDismiss: (todo: ThreadTodo) => void;
  onKeepActive: (todo: ThreadTodo) => void;
  onOpenThread?: (todo: ThreadTodo) => void;
}

/**
 * Collapsed-by-default tray showing likely-stale open to-do & plan checklist
 * cards with their concrete deterministic reason, 1-click batch tidy, and
 * per-card Done / Dismiss / Keep active controls.
 */
export function StaleTodosTray(props: StaleTodosTrayProps) {
  const {
    entries,
    defaultExpanded = false,
    busy = false,
    error,
    testId = "stale-todos-tray",
    getThreadTitle,
    onTidyAll,
    onMarkDone,
    onDismiss,
    onKeepActive,
    onOpenThread,
  } = props;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();

  if (entries.length === 0) return null;

  return (
    <section
      className="stale-todos-tray"
      aria-label={`Likely stale to-dos (${entries.length})`}
      data-testid={testId}
      data-expanded={expanded}
    >
      <div className="stale-todos-tray__header">
        <button
          type="button"
          className="stale-todos-tray__toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          data-testid={`${testId}-toggle`}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="live-work-rail__chevron" aria-hidden="true" />
          <span className="stale-todos-tray__title">Likely stale</span>
          <span className="stale-todos-tray__count">{entries.length}</span>
        </button>
        <button
          type="button"
          className="button button--ghost stale-todos-tray__tidy"
          disabled={busy}
          data-testid={`${testId}-tidy-all`}
          onClick={onTidyAll}
        >
          {busy ? "Tidying…" : `Tidy all stale (${entries.length})`}
        </button>
      </div>

      {error ? (
        <p className="stale-todos-tray__error" role="alert">
          {error}
        </p>
      ) : null}

      {expanded ? (
        <ul className="stale-todos-tray__list" id={listId}>
          {entries.map(({ todo, assessment }) => {
            const threadTitle = getThreadTitle?.(todo);
            return (
              <li key={todo.id} className="stale-todos-tray__item" data-testid="stale-todo-row">
                <div className="stale-todos-tray__main">
                  <div className="stale-todos-tray__row-top">
                    <span className="stale-todos-tray__item-title">{todo.title}</span>
                    {threadTitle ? (
                      onOpenThread && todo.ownerKind !== "project" ? (
                        <button
                          type="button"
                          className="stale-todos-tray__thread-link"
                          onClick={() => onOpenThread(todo)}
                        >
                          {threadTitle}
                        </button>
                      ) : (
                        <span className="stale-todos-tray__thread-name">{threadTitle}</span>
                      )
                    ) : null}
                  </div>
                  <p className="stale-todos-tray__reason" data-testid="stale-todo-reason">
                    {assessment.reason}
                  </p>
                </div>
                <div className="stale-todos-tray__actions">
                  <button
                    type="button"
                    className="button button--ghost stale-todos-tray__btn"
                    disabled={busy}
                    onClick={() => onMarkDone(todo)}
                  >
                    Done
                  </button>
                  <button
                    type="button"
                    className="button button--ghost stale-todos-tray__btn"
                    disabled={busy}
                    onClick={() => onDismiss(todo)}
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    className="button button--ghost stale-todos-tray__btn"
                    disabled={busy}
                    onClick={() => onKeepActive(todo)}
                  >
                    Keep active
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
