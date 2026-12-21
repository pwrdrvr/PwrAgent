import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AssignedAgent, TaskThread } from "@pwragent/shared/assigned-agents";
import type {
  PersonaDirectory,
  PersonaDispatchRequest,
  PersonaDispatchResult,
  PersonaTaskSummary,
} from "@pwragent/shared/persona-directory";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { Select } from "../Select";
import { PersonaWarning, ProjectLabel, type ProjectIndex } from "./PersonaLabels";

export type OpenPersonaThread = (
  backend: TaskThread["backend"],
  threadId: string,
  turnId?: string,
  focusDelegations?: boolean,
) => void;

const ACTIVE_STATUSES = new Set(["submitting", "queued", "running"]);
const RECENT_PAGE_LIMIT = 5;

export function taskStatusLabel(status: string): "Queued" | "Running" | "Done" | "Failed" | "Stopped" {
  switch (status) {
    case "queued":
      return "Queued";
    case "submitting":
    case "running":
      return "Running";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    default:
      return "Stopped";
  }
}

export function isTaskActive(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function formatTaskTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line || text.trim();
}

export function formatDeliveryFailureReason(error?: string): string | undefined {
  const trimmed = error?.trim();
  if (!trimmed) return undefined;
  if (/discards wake-ups while paused/i.test(trimmed)) {
    return "The project was paused, so the result wasn’t posted.";
  }
  if (/no matching pending delivery/i.test(trimmed)) {
    return "The pending delivery was already closed or cancelled.";
  }
  return trimmed;
}

export function createDispatchRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Announces status transitions for operator-sent tasks in a polite live region,
 * without speaking on initial mount.
 */
export function useTaskStatusAnnouncement(tasks: readonly PersonaTaskSummary[]): string {
  const seenRef = useRef<Map<string, { status: string; delivery?: string }>>(new Map());
  const initializedRef = useRef(false);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const previous = seenRef.current;
    const next = new Map<string, { status: string; delivery?: string }>();
    const changes: string[] = [];

    for (const task of tasks) {
      const label = taskStatusLabel(task.status);
      const delivery = task.deliveryState;
      next.set(task.id, { status: label, delivery });
      if (initializedRef.current) {
        const prior = previous.get(task.id);
        if (prior && prior.status !== label) {
          changes.push(`${task.roleName ?? "Role"} task ${label}`);
        } else if (prior && prior.delivery !== delivery) {
          if (delivery === "failed") {
            changes.push(`${task.roleName ?? "Role"} result couldn’t be posted`);
          } else if (delivery === "uncertain") {
            changes.push(`${task.roleName ?? "Role"} result delivery couldn’t be confirmed`);
          }
        }
      }
    }

    seenRef.current = next;
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    if (changes.length > 0) {
      setAnnouncement(changes[changes.length - 1] ?? "");
    }
  }, [tasks]);

  return announcement;
}

export function SendTaskForm({
  role,
  directory,
  projects,
  queueDepth,
  hasActiveTask,
  dispatch,
  onAccepted,
  onCancel,
}: {
  role: AssignedAgent;
  directory: PersonaDirectory;
  projects: ProjectIndex;
  queueDepth?: number;
  hasActiveTask?: boolean;
  dispatch: (request: PersonaDispatchRequest) => Promise<PersonaDispatchResult>;
  onAccepted: (result: PersonaDispatchResult) => void;
  onCancel: () => void;
}) {
  const taskId = useId();
  const [taskText, setTaskText] = useState("");
  const [selectedProject, setSelectedProject] = useState(
    role.scope === "project" ? (role.projectKey ?? "") : "",
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [discardOpen, setDiscardOpen] = useState(false);
  const requestIdRef = useRef(createDispatchRequestId());
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const dirty = taskText.trim().length > 0
    || (role.scope === "profile" && selectedProject.length > 0);

  const requestClose = () => {
    if (sending) return;
    if (dirty) setDiscardOpen(true);
    else onCancel();
  };

  useDismissableLayer({
    open: true,
    surfaceRef: formRef,
    onDismiss: requestClose,
  });

  const projectOptions = useMemo(
    () => [
      { value: "", label: "Choose project…" },
      ...directory.projects.map((key) => ({
        value: key,
        label: projects.get(key)?.name ?? key,
      })),
    ],
    [directory.projects, projects],
  );

  const effectiveProject = role.scope === "project" ? role.projectKey : selectedProject;
  const canSubmit = !sending
    && taskText.trim().length > 0
    && Boolean(effectiveProject);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || discardOpen) return;
    setSending(true);
    setError(undefined);
    try {
      const result = await dispatch({
        requestId: requestIdRef.current,
        roleId: role.id,
        updatedAt: role.updatedAt,
        task: taskText.trim(),
        title: firstLine(taskText).slice(0, 120),
        projectKey: effectiveProject,
      });
      requestIdRef.current = createDispatchRequestId();
      if (result.status === "failed") {
        setError(result.error || "Task dispatch failed.");
        return;
      }
      onAccepted(result);
    } catch (failure) {
      requestIdRef.current = createDispatchRequestId();
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  }

  return <form ref={formRef} className="persona-subcard persona-form" onSubmit={(event) => void handleSubmit(event)}>
    <div className="persona-row">
      <strong>Send task to {role.name}</strong>
    </div>
    <label htmlFor={taskId}>
      Task
      <textarea
        ref={textareaRef}
        id={taskId}
        rows={3}
        value={taskText}
        disabled={sending}
        placeholder="Describe what this role should do…"
        onChange={(event) => {
          requestIdRef.current = createDispatchRequestId();
          setTaskText(event.target.value);
        }}
      />
    </label>
    {role.scope === "project" ? (
      <div className="persona-row">
        <span className="persona-muted">Project:</span>
        <ProjectLabel projects={projects} projectKey={role.projectKey} detail />
      </div>
    ) : (
      <label>
        Project
        <Select
          aria-label="Project"
          value={selectedProject}
          disabled={sending}
          options={projectOptions}
          onChange={(value) => {
            requestIdRef.current = createDispatchRequestId();
            setSelectedProject(value);
          }}
        />
      </label>
    )}
    {role.mode === "singleton" && ((queueDepth ?? 0) > 0
      ? <div className="persona-muted">Runs after {queueDepth} queued</div>
      : hasActiveTask
        ? <div className="persona-muted">Runs after the current task</div>
        : null)}
    {error && <div role="alert" className="persona-warning-row">{error}</div>}
    {discardOpen && <div className="persona-subcard" role="alertdialog" aria-label="Discard task draft">
      <strong>Discard changes?</strong>
      <div className="persona-row">
        <button type="button" className="button button--secondary" onClick={() => setDiscardOpen(false)}>Keep editing</button>
        <button type="button" className="button button--secondary" onClick={onCancel}>Discard</button>
      </div>
    </div>}
    <div className="persona-row">
      <button type="submit" className="button button--primary" disabled={!canSubmit}>
        {sending ? "Sending…" : "Send"}
      </button>
      <button type="button" className="button button--secondary" disabled={sending} onClick={requestClose}>
        Cancel
      </button>
    </div>
  </form>;
}

function SubtaskList({ childrenTasks, onOpenThread }: {
  childrenTasks: readonly PersonaTaskSummary[];
  onOpenThread: OpenPersonaThread;
}) {
  if (!childrenTasks.length) return null;
  return <div className="persona-subtasks">
    <strong className="settings-nav__group-label">Delegated work</strong>
    {childrenTasks.map((sub) => {
      const modeLabel = sub.agentMode === "singleton" ? "Standing" : "Per task";
      const status = taskStatusLabel(sub.status);
      return <div key={sub.id} className="persona-subtask-row">
        <div className="persona-row">
          <span>{sub.roleName ?? sub.title} · {modeLabel} · {status}</span>
          {sub.child && <button
            type="button"
            className="button button--secondary"
            aria-label={`Open ${sub.roleName ?? sub.title} thread`}
            onClick={() => onOpenThread(sub.child!.backend, sub.child!.threadId, sub.child!.turnId)}
          >Open thread</button>}
        </div>
        {sub.resultExcerpt && <div className="persona-muted">{sub.resultExcerpt}</div>}
        {sub.error && <PersonaWarning>{sub.error}</PersonaWarning>}
      </div>;
    })}
  </div>;
}

export function RoleTasksList({
  tasks,
  projects,
  focusRequestId,
  onFocusedRequest,
  onOpenThread,
}: {
  tasks: readonly PersonaTaskSummary[];
  projects: ProjectIndex;
  focusRequestId?: string;
  onFocusedRequest?: () => void;
  onOpenThread: OpenPersonaThread;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showOlder, setShowOlder] = useState(false);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const announcement = useTaskStatusAnnouncement(tasks);

  const sorted = useMemo(() => {
    const active: PersonaTaskSummary[] = [];
    const recent: PersonaTaskSummary[] = [];
    for (const task of tasks) {
      if (isTaskActive(task.status)) active.push(task);
      else recent.push(task);
    }
    active.sort((a, b) => b.startedAt - a.startedAt);
    recent.sort((a, b) => b.startedAt - a.startedAt);
    return { active, recent };
  }, [tasks]);

  const visibleRecent = showOlder ? sorted.recent : sorted.recent.slice(0, RECENT_PAGE_LIMIT);
  const olderCount = sorted.recent.length - visibleRecent.length;
  const visible = [...sorted.active, ...visibleRecent];

  useEffect(() => {
    if (!focusRequestId) return;
    const match = tasks.find((task) => task.requestId === focusRequestId || task.id === focusRequestId);
    if (!match) return;
    const button = rowRefs.current.get(match.id);
    if (button) {
      button.focus();
      onFocusedRequest?.();
    }
  }, [focusRequestId, tasks, onFocusedRequest]);

  return <section className="persona-section" aria-label="Tasks">
    <strong className="settings-nav__group-label">Tasks</strong>
    <div className="persona-sr-only" role="status" aria-live="polite">{announcement}</div>
    {visible.length === 0 ? (
      <div className="persona-muted">No tasks yet.</div>
    ) : (
      <div className="persona-task-list">
        {visible.map((task) => {
          const isOpen = Boolean(expanded[task.id]);
          const status = taskStatusLabel(task.status);
          const originLabel = task.parent
            ? `From ${task.startedByLabel?.trim() || "conversation"}`
            : "From Agents";
          const timeLabel = formatTaskTime(task.finishedAt ?? task.startedAt);
          const subtasks = task.children ?? [];
          const isTerminalOrigin = Boolean(task.parent && (task.status === "completed" || task.status === "failed"));
          const failedReason = formatDeliveryFailureReason(task.deliveryError);
          return <div key={task.id} className="persona-task-row" data-status={task.status}>
            <div className="persona-task-row__head">
              <button
                ref={(node) => {
                  if (node) rowRefs.current.set(task.id, node);
                  else rowRefs.current.delete(task.id);
                }}
                type="button"
                className="persona-task-toggle"
                aria-expanded={isOpen}
                onClick={() => setExpanded((prev) => ({ ...prev, [task.id]: !prev[task.id] }))}
              >
                <span className="persona-task-title">{firstLine(task.title)}</span>
                <span className="chip">{status}</span>
              </button>
            </div>
            <div className="persona-task-meta">
              {task.projectKey && <ProjectLabel projects={projects} projectKey={task.projectKey} />}
              <span>{originLabel}</span>
              {subtasks.length > 0 && <span>{subtasks.length} {subtasks.length === 1 ? "sub-task" : "sub-tasks"}</span>}
              {isTerminalOrigin && (task.deliveryState === "pending" || task.deliveryState === "submitting") && (
                <span>Posting…</span>
              )}
              {isTerminalOrigin && task.deliveryState === "uncertain" && (
                <span className="persona-meta-warning">Unconfirmed</span>
              )}
              {isTerminalOrigin && task.deliveryState === "failed" && (
                <span className="persona-meta-warning">Not posted</span>
              )}
              {timeLabel && <span>{timeLabel}</span>}
            </div>
            {isOpen && <div className="persona-task-details">
              {task.resultExcerpt && <div className="persona-task-excerpt">{task.resultExcerpt}</div>}
              {task.error && <PersonaWarning>{task.error}</PersonaWarning>}
              {isTerminalOrigin && <>
                {(task.deliveryState === "pending" || task.deliveryState === "submitting") && (
                  <div className="persona-muted">
                    Waiting to post the result to {task.startedByLabel?.trim() || "the conversation"}.
                  </div>
                )}
                {task.deliveryState === "failed" && <PersonaWarning>
                  <div>Couldn’t post the result to {task.startedByLabel?.trim() || "the conversation"}.</div>
                  {failedReason && <div className="persona-muted">{failedReason}</div>}
                </PersonaWarning>}
                {task.deliveryState === "uncertain" && <PersonaWarning>
                  Couldn’t confirm the result reached {task.startedByLabel?.trim() || "the conversation"}. Check that conversation or the worker thread.
                </PersonaWarning>}
              </>}
              <SubtaskList childrenTasks={subtasks} onOpenThread={onOpenThread} />
              <div className="persona-row">
                {task.child && <button
                  type="button"
                  className="button button--secondary"
                  aria-label={`Open ${task.roleName ?? "worker"} thread`}
                  onClick={() => onOpenThread(task.child!.backend, task.child!.threadId, task.child!.turnId)}
                >Open thread</button>}
                {task.parent && <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => onOpenThread(task.parent!.backend, task.parent!.threadId, undefined, true)}
                >Return to conversation</button>}
              </div>
            </div>}
          </div>;
        })}
      </div>
    )}
    {olderCount > 0 && <button
      type="button"
      className="button button--secondary"
      onClick={() => setShowOlder(true)}
    >Show older tasks ({olderCount})</button>}
  </section>;
}
