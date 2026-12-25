import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AssignedAgent, TaskThread } from "@pwragent/shared/assigned-agents";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import { ChevronRightIcon, CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useSetupProposals } from "../../lib/useSetupProposals";
import { Select } from "../Select";
import { DISMISS_TOOLTIP } from "./dismissed-receipts";
import {
  delegationDismissed, delegationNeedsLook, delegationReceiptKey, delegationSettled, isSetupAgentRecord, threadDelegations,
  useDismissedDelegations,
} from "./delegation-receipts";
import { PersonaWarning, projectIndex } from "./PersonaLabels";
import {
  createDispatchRequestId,
  firstLine,
  formatDeliveryFailureReason,
  isTaskActive,
  taskStatusLabel,
  useTaskStatusAnnouncement,
} from "./RoleTasks";
import { threadSetupHistory } from "./setup-receipts";
import { useThreadLinks } from "../../lib/thread-links";
import { ThreadReceiptHistory } from "./ThreadReceiptHistory";
import { usePersonaDirectory } from "./usePersonaDirectory";
import "./personas.css";

function normalizeProjectKeyCandidate(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  return trimmed.startsWith("directory:") ? trimmed : `directory:${trimmed}`;
}

/**
 * Matches a thread's project against the owner's registered local project keys.
 * Returns undefined when the thread has no project (all-projects roles only).
 */
export function resolveThreadProjectKey(
  thread: Pick<NavigationThreadSummary, "projectKey" | "checkoutProject" | "linkedDirectories">,
  registeredProjects: readonly string[],
): string | undefined {
  const normalizedRegistered = new Map<string, string>();
  for (const key of registeredProjects) {
    normalizedRegistered.set(normalizeProjectKeyCandidate(key), key);
    normalizedRegistered.set(key, key);
  }
  const candidates: string[] = [];
  if (thread.checkoutProject?.key) candidates.push(thread.checkoutProject.key);
  if (thread.projectKey) candidates.push(thread.projectKey);
  for (const linked of thread.linkedDirectories ?? []) {
    if (linked.path) candidates.push(linked.path);
  }
  for (const candidate of candidates) {
    const exact = normalizedRegistered.get(candidate)
      ?? normalizedRegistered.get(normalizeProjectKeyCandidate(candidate));
    if (exact) return exact;
  }
  return undefined;
}

/**
 * Eligible roles for delegating from an ordinary thread:
 * - Thread with a project: project-scoped roles for THIS project + all-projects roles.
 *   Roles scoped to another project NEVER appear (not even disabled).
 * - Thread with no project: all-projects roles only (plus a project menu).
 */
export function eligibleRolesForThread(
  roles: readonly AssignedAgent[],
  threadProjectKey: string | undefined,
): AssignedAgent[] {
  return roles
    .filter((role) => {
      if (role.scope === "profile") return true;
      return Boolean(threadProjectKey && role.projectKey === threadProjectKey);
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function ThreadDelegateSection({
  thread,
  desktopApi,
}: {
  thread: NavigationThreadSummary;
  desktopApi?: DesktopApi;
}) {
  const { directory, dispatch, dispatchable } = usePersonaDirectory();
  const [open, setOpen] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState("");
  const [selectedProjectKey, setSelectedProjectKey] = useState("");
  const [taskText, setTaskText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [discardOpen, setDiscardOpen] = useState(false);
  const requestIdRef = useRef(createDispatchRequestId());
  const triggerRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const taskFieldId = useId();

  const projects = useMemo(
    () => (directory ? projectIndex(directory) : undefined),
    [directory],
  );
  const threadProjectKey = useMemo(
    () => (directory ? resolveThreadProjectKey(thread, directory.projects) : undefined),
    [directory, thread],
  );
  const eligibleRoles = useMemo(
    () => (directory ? eligibleRolesForThread(directory.roles, threadProjectKey) : []),
    [directory, threadProjectKey],
  );

  // Reset form when switching threads.
  useEffect(() => {
    setOpen(false);
    setSelectedRoleId("");
    setSelectedProjectKey("");
    setTaskText("");
    setError(undefined);
    setDiscardOpen(false);
    requestIdRef.current = createDispatchRequestId();
  }, [thread.id, thread.source]);

  // Clear invalid role selection if roles changed.
  useEffect(() => {
    if (selectedRoleId && !eligibleRoles.some((role) => role.id === selectedRoleId)) {
      setSelectedRoleId("");
    }
  }, [eligibleRoles, selectedRoleId]);

  useEffect(() => {
    if (!open) return;
    if (eligibleRoles.length > 1 && !selectedRoleId) {
      const combobox = formRef.current?.querySelector<HTMLElement>("[role='combobox']");
      if (combobox) {
        combobox.focus();
        return;
      }
    }
    taskInputRef.current?.focus();
  }, [open, eligibleRoles.length, selectedRoleId]);

  const selectedRole = eligibleRoles.find((role) => role.id === selectedRoleId)
    ?? (eligibleRoles.length === 1 ? eligibleRoles[0] : undefined);
  const effectiveProjectKey = selectedRole?.scope === "project"
    ? selectedRole.projectKey
    : (threadProjectKey ?? (selectedProjectKey || undefined));
  const needsProjectChoice = !threadProjectKey && selectedRole?.scope === "profile";
  const dirty = taskText.trim().length > 0 || selectedProjectKey.length > 0;

  const closeForm = () => {
    setOpen(false);
    setDiscardOpen(false);
    setError(undefined);
    setTaskText("");
    setSelectedProjectKey("");
    requestIdRef.current = createDispatchRequestId();
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const requestClose = () => {
    if (sending) return;
    if (dirty) setDiscardOpen(true);
    else closeForm();
  };

  useDismissableLayer({
    open: dispatchable && open,
    surfaceRef: formRef,
    onDismiss: requestClose,
  });

  const threadLinks = useThreadLinks();
  const ownerTarget = thread.federation?.ref.target?.scope === "remote"
    ? thread.federation.ref.target : undefined;
  const history = <ThreadReceiptHistory
    key={`${ownerTarget?.instanceId ?? "local"}:${thread.source}:${thread.id}`}
    origin={{ backend: thread.source, threadId: thread.id }}
    ownerTarget={ownerTarget}
    tasks={ownerTarget ? undefined : directory?.tasks}
    onOpenWorker={ownerTarget
      ? (threadLinks
          ? (worker) => threadLinks.show({
              backend: worker.backend,
              threadId: worker.threadId,
              instanceId: ownerTarget.instanceId,
              title: "",
            })
          : undefined)
      : (desktopApi?.openThreadInMainWindow
          ? (worker) => void desktopApi.openThreadInMainWindow?.(worker)
          : undefined)}
  />;
  if (!dispatchable) return history;

  const roleOptions = [
    ...(eligibleRoles.length !== 1 ? [{ value: "", label: "Choose role…" }] : []),
    ...eligibleRoles.map((role) => ({
      value: role.id,
      label: role.paused ? `${role.name} (Paused)` : role.name,
    })),
  ];

  const projectOptions = [
    { value: "", label: "Choose project…" },
    ...(directory?.projects ?? []).map((key) => ({
      value: key,
      label: projects?.get(key)?.name ?? key,
    })),
  ];

  const threadProjectName = threadProjectKey
    ? (projects?.get(threadProjectKey)?.name ?? threadProjectKey.replace(/^directory:/, ""))
    : undefined;

  const selectedInstruction = selectedRole ? directory?.roleInstructions?.[selectedRole.id] : undefined;
  const instructionBlocked = Boolean(selectedInstruction?.renderError || selectedInstruction?.missing);
  const canSend = !sending
    && Boolean(selectedRole)
    && !selectedRole?.paused
    && !instructionBlocked
    && taskText.trim().length > 0
    && Boolean(effectiveProjectKey);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || !selectedRole || discardOpen) return;
    setSending(true);
    setError(undefined);
    try {
      const result = await dispatch({
        requestId: requestIdRef.current,
        roleId: selectedRole.id,
        updatedAt: selectedRole.updatedAt,
        task: taskText.trim(),
        title: firstLine(taskText).slice(0, 120),
        projectKey: effectiveProjectKey,
        origin: { backend: thread.source, threadId: thread.id },
      });
      if (result.status === "failed") {
        requestIdRef.current = createDispatchRequestId();
        setError(result.error || "Task dispatch failed.");
        return;
      }
      closeForm();
    } catch (failure) {
      requestIdRef.current = createDispatchRequestId();
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  }

  return <>{history}<div className="persona-thread-delegate">
    {!open ? (
      <div className="context-list__item">
        <button
          ref={triggerRef}
          type="button"
          className="context-list__action"
          onClick={() => setOpen(true)}
        >Delegate task…</button>
      </div>
    ) : (
      <form ref={formRef} className="persona-subcard persona-form" onSubmit={(event) => void handleSubmit(event)}>
        <div className="persona-row">
          <strong>Delegate task</strong>
        </div>
        {directory && eligibleRoles.length === 0 ? (
          <div className="persona-field-group">
            <div className="persona-muted">
              {threadProjectName ? `No roles for ${threadProjectName}.` : "No roles available."}
            </div>
            <div className="persona-row">
              {desktopApi?.openAutomationsWindow && <button
                type="button"
                className="button button--secondary"
                onClick={() => void desktopApi.openAutomationsWindow?.({ section: "agents" })}
              >Open Agents</button>}
              <button type="button" className="button button--secondary" onClick={closeForm}>Cancel</button>
            </div>
          </div>
        ) : (
          <>
            <label>
              Role
              <Select
                aria-label="Role"
                value={selectedRole?.id ?? ""}
                disabled={sending}
                options={roleOptions}
                onChange={(value) => {
                  requestIdRef.current = createDispatchRequestId();
                  setSelectedRoleId(value);
                }}
              />
            </label>
            {selectedRole?.paused && <PersonaWarning>
              <div className="persona-row">
                <span>Paused. Resume in Agents to send tasks.</span>
                {desktopApi?.openAutomationsWindow && <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => void desktopApi.openAutomationsWindow?.({ section: "agents" })}
                >Open Agents</button>}
              </div>
            </PersonaWarning>}
            {selectedInstruction?.renderError && <PersonaWarning>
              Couldn’t fill in the instructions: {selectedInstruction.renderError}. Tasks can’t be sent until this is fixed.
            </PersonaWarning>}
            {selectedInstruction?.missing && <PersonaWarning>
              Prompt template “{selectedInstruction.templateId}” is missing. Edit the role in Agents to update its instructions.
            </PersonaWarning>}
            {needsProjectChoice && <label>
              Project
              <Select
                aria-label="Project"
                value={selectedProjectKey}
                disabled={sending}
                options={projectOptions}
                onChange={(value) => {
                  requestIdRef.current = createDispatchRequestId();
                  setSelectedProjectKey(value);
                }}
              />
            </label>}
            <label htmlFor={taskFieldId}>
              Task
              <textarea
                ref={taskInputRef}
                id={taskFieldId}
                rows={3}
                value={taskText}
                disabled={sending}
                placeholder="What should this role handle?"
                onChange={(event) => {
                  requestIdRef.current = createDispatchRequestId();
                  setTaskText(event.target.value);
                }}
              />
            </label>
            {selectedRole?.mode === "singleton" && ((directory?.queueDepth[selectedRole.id] ?? 0) > 0
              ? <div className="persona-muted">
                Runs after {directory?.queueDepth[selectedRole.id]} queued
              </div>
              : (directory?.tasks ?? []).some((task) => task.roleId === selectedRole.id && isTaskActive(task.status))
                ? <div className="persona-muted">Runs after the current task</div>
                : null)}
            {error && <div role="alert" className="persona-warning-row">{error}</div>}
            {discardOpen && <div className="persona-subcard" role="alertdialog" aria-label="Discard delegation draft">
              <strong>Discard changes?</strong>
              <div className="persona-row">
                <button type="button" className="button button--secondary" onClick={() => setDiscardOpen(false)}>Keep editing</button>
                <button type="button" className="button button--secondary" onClick={closeForm}>Discard</button>
              </div>
            </div>}
            <div className="persona-row">
              <button type="submit" className="button button--primary" disabled={!canSend}>
                {sending ? "Sending…" : "Send"}
              </button>
              <button type="button" className="button button--secondary" disabled={sending} onClick={requestClose}>
                Cancel
              </button>
            </div>
          </>
        )}
      </form>
    )}
  </div></>;
}

const DELEGATIONS_FOCUS_EVENT = "pwragent:focus-delegations";
let pendingDelegationsFocusKey: string | undefined;

export function notifyDelegationsFocus(threadKey: string): void {
  pendingDelegationsFocusKey = threadKey;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<string>(DELEGATIONS_FOCUS_EVENT, { detail: threadKey }));
  }
}

export function useDelegationResultJump(
  entries: readonly AppServerThreadEntry[],
  expandLimit: (count: number) => void,
  threadKey: string | undefined,
) {
  const [linked, setLinked] = useState<{ messageId?: string; turnId?: string; key: number }>();
  const counterRef = useRef(0);

  useEffect(() => {
    setLinked(undefined);
  }, [threadKey]);

  const jumpToResult = useCallback((task: PersonaTaskSummary) => {
    const finishedPrefix = task.roleName ? `${task.roleName} finished "${task.title}"` : undefined;
    const failedPrefix = task.roleName ? `${task.roleName} could not finish "${task.title}"` : undefined;
    const workerId = task.child?.threadId;
    let matchIndex = -1;
    // Pass 1: exact role + task title match so standing workers with multiple tasks jump to the clicked task.
    if (finishedPrefix || failedPrefix) {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry?.type !== "message") continue;
        const text = entry.text ?? "";
        if ((finishedPrefix && text.includes(finishedPrefix)) || (failedPrefix && text.includes(failedPrefix))) {
          matchIndex = index;
          break;
        }
      }
    }
    // Pass 2: fallback to workerId only if no exact title match exists.
    if (matchIndex < 0 && workerId) {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry?.type !== "message") continue;
        if ((entry.text ?? "").includes(workerId)) {
          matchIndex = index;
          break;
        }
      }
    }
    if (matchIndex < 0) {
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (entries[index]?.type === "message") {
          matchIndex = index;
          break;
        }
      }
    }
    if (matchIndex >= 0) {
      const matched = entries[matchIndex];
      if (matched?.type === "message") {
        expandLimit(entries.length - matchIndex);
        setLinked({
          messageId: matched.id,
          turnId: matched.turn?.id,
          key: ++counterRef.current,
        });
      }
    }
  }, [entries, expandLimit]);

  const clear = useCallback(() => setLinked(undefined), []);
  return { linked, jumpToResult, clear };
}

export function ThreadDelegations({
  origin,
  focusNonce,
  onFocusHandled,
  onOpenWorker,
  onJumpToResult,
  onFocusComposer,
}: {
  origin: TaskThread;
  focusNonce?: number;
  onFocusHandled?: () => void;
  onOpenWorker?: (worker: TaskThread & { turnId?: string }) => void;
  onJumpToResult?: (task: PersonaTaskSummary) => void;
  onFocusComposer?: () => void;
}) {
  const { directory } = usePersonaDirectory();
  const { state: setup } = useSetupProposals();
  const proposals = setup?.proposals;
  const setupLoading = setup !== undefined && !setup.error;
  const { dismissed, dismiss } = useDismissedDelegations();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [eventFocusNonce, setEventFocusNonce] = useState(() =>
    pendingDelegationsFocusKey === `${origin.backend}:${origin.threadId}` ? 1 : 0,
  );
  const cardRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Where the dismissed row was, until the list without it has rendered.
  const dismissedRow = useRef<number | undefined>(undefined);
  const originKey = `${origin.backend}:${origin.threadId}`;

  useEffect(() => {
    if (pendingDelegationsFocusKey === originKey) {
      setEventFocusNonce((prev) => prev + 1);
    }
    const onFocusEvent = (event: Event) => {
      if ((event as CustomEvent<string>).detail === originKey) {
        setEventFocusNonce((prev) => prev + 1);
      }
    };
    window.addEventListener(DELEGATIONS_FOCUS_EVENT, onFocusEvent);
    return () => window.removeEventListener(DELEGATIONS_FOCUS_EVENT, onFocusEvent);
  }, [originKey]);

  const workerNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const worker of directory?.workers ?? []) {
      // An untitled worker is named by its thread id, which says nothing here.
      if (worker.name !== worker.threadId) map.set(`${worker.backend}:${worker.threadId}`, worker.name);
    }
    return map;
  }, [directory]);

  const all = useMemo(
    () => threadDelegations(directory?.tasks ?? [], { backend: origin.backend, threadId: origin.threadId }),
    [directory, origin.backend, origin.threadId],
  );
  // The thread renders for every streamed update. These change only with their records.
  const { tasks, finished } = useMemo(() => {
    // The setup receipt already covers the Agent it created. Until the requests
    // load, wait rather than show a row that would then disappear.
    const covered = proposals
      ? threadSetupHistory(proposals, { backend: origin.backend, threadId: origin.threadId }).length > 0
      : setupLoading;
    const tasks = all.filter((task) => !(covered && isSetupAgentRecord(task))
      && !(delegationSettled(task) && delegationDismissed(task, dismissed)));
    return { tasks, finished: tasks.filter((task) => delegationSettled(task) && !delegationNeedsLook(task)) };
  }, [all, dismissed, origin.backend, origin.threadId, proposals, setupLoading]);

  const announcement = useTaskStatusAnnouncement(all);
  const effectiveFocusNonce = (focusNonce ?? 0) + eventFocusNonce;

  // One request moves focus once, in the thread it was made for. Later changes
  // to the list must not repeat it, and another thread must not inherit it.
  const focusRequest = useRef({ originKey, nonce: 0, waiting: false });

  useEffect(() => {
    const request = focusRequest.current;
    if (request.originKey !== originKey) {
      if (pendingDelegationsFocusKey === request.originKey) pendingDelegationsFocusKey = undefined;
      Object.assign(request, { originKey, waiting: false });
    }
    if (effectiveFocusNonce > request.nonce) request.waiting = true;
    request.nonce = effectiveFocusNonce;
    if (!request.waiting || !directory) return;
    if (pendingDelegationsFocusKey === originKey) {
      pendingDelegationsFocusKey = undefined;
    }
    if (tasks.length === 0) {
      // Everything was dismissed. The next delegation is not what was asked for.
      if (all.length > 0 && (proposals || !setupLoading)) request.waiting = false;
      return;
    }
    request.waiting = false;
    cardRef.current?.scrollIntoView?.({ block: "nearest" });
    headingRef.current?.focus();
    onFocusHandled?.();
  }, [all.length, effectiveFocusNonce, originKey, directory, proposals, setupLoading, tasks.length, onFocusHandled]);

  useLayoutEffect(() => {
    const index = dismissedRow.current;
    if (index === undefined) return;
    dismissedRow.current = undefined;
    const rows = cardRef.current?.querySelectorAll<HTMLElement>("[data-delegation-row]");
    const row = rows?.[Math.min(index, rows.length - 1)];
    const target = row?.querySelector<HTMLElement>("[data-delegation-dismiss]") ?? row?.querySelector<HTMLElement>("button");
    if (target) target.focus();
    else onFocusComposer?.();
  });

  function hide(index: number, hidden: readonly PersonaTaskSummary[]) {
    dismissedRow.current = index;
    dismiss(...hidden.map(delegationReceiptKey));
  }

  if (tasks.length === 0) return null;

  return <section ref={cardRef} className="persona-delegations" aria-label="Delegations">
    <header className="persona-delegations__head">
      <h3 ref={headingRef} tabIndex={-1} className="settings-nav__group-label">Delegations</h3>
      {finished.length > 1 && <button
        type="button"
        className="button button--ghost"
        onClick={() => hide(0, finished)}
      >Dismiss finished</button>}
    </header>
    <div className="persona-sr-only" role="status" aria-live="polite">{announcement}</div>
    <div className="persona-task-list">
      {tasks.map((task, index) => {
        const isOpen = Boolean(expanded[task.id]);
        const created = isSetupAgentRecord(task);
        const title = firstLine(task.title);
        const workerLabel = task.child
          ? workerNames.get(`${task.child.backend}:${task.child.threadId}`)
            ?? (task.agentMode === "singleton" ? "Standing worker" : undefined)
          : "Starting";
        const subtasks = task.children ?? [];
        const isTerminal = task.status === "completed" || task.status === "failed";
        const isDelivered = task.deliveryState === "delivered"
          || (!task.deliveryState && Boolean(task.resultDelivered));
        const shortExcerpt = task.resultExcerpt ? firstLine(task.resultExcerpt).slice(0, 180) : undefined;
        const openWorker = task.child && onOpenWorker && <button
          type="button"
          className="button button--ghost"
          aria-label={`Open ${task.roleName ?? "role"} worker`}
          onClick={() => onOpenWorker(task.child!)}
        >Open worker</button>;
        return <div key={task.id} className="persona-task-row" data-status={task.status} data-delegation-row>
          <div className="persona-task-row__head">
            {created ? <div className="persona-task-line">
              <span className="persona-task-title">{title}</span>
              <span className="chip">Created</span>
            </div> : <button
              type="button"
              className="persona-task-toggle"
              aria-expanded={isOpen}
              onClick={() => setExpanded((prev) => ({ ...prev, [task.id]: !prev[task.id] }))}
            >
              <ChevronRightIcon className="persona-task-chevron" size={12} />
              <span className="persona-task-title">{title}</span>
              <span className="chip">{taskStatusLabel(task.status)}</span>
              <span className="persona-task-meta">
                <span>{[task.roleName ?? "Role", workerLabel].filter(Boolean).join(" · ")}</span>
                {subtasks.length > 0 && (
                  <span>{subtasks.length} {subtasks.length === 1 ? "sub-task" : "sub-tasks"}</span>
                )}
              </span>
            </button>}
            {created && openWorker}
            {isTerminal && isDelivered && onJumpToResult && <button
              type="button"
              className="button button--ghost"
              onClick={() => onJumpToResult(task)}
            >Result in conversation</button>}
            {delegationSettled(task) && <button
              type="button"
              className="button button--ghost persona-icon-button tooltip-target"
              data-delegation-dismiss
              data-tooltip={DISMISS_TOOLTIP}
              aria-label={`Dismiss ${title}`}
              onClick={() => hide(index, [task])}
            ><CloseIcon size={14} /></button>}
          </div>
          {isTerminal && shortExcerpt && <div className="persona-muted persona-task-summary">{shortExcerpt}</div>}
          {isTerminal && !isDelivered && <>
            {(task.deliveryState === "pending" || task.deliveryState === "submitting") && (
              <div className="persona-muted">Result will post here after the current turn.</div>
            )}
            {task.deliveryState === "failed" && <PersonaWarning>
              <div>Couldn’t post the result here.</div>
              {formatDeliveryFailureReason(task.deliveryError) && (
                <div className="persona-muted">{formatDeliveryFailureReason(task.deliveryError)}</div>
              )}
              {openWorker && <div className="persona-row">{openWorker}</div>}
            </PersonaWarning>}
            {task.deliveryState === "uncertain" && <PersonaWarning>
              <div>Couldn’t confirm the result posted here. Check above, or open the worker.</div>
              {openWorker && <div className="persona-row">{openWorker}</div>}
            </PersonaWarning>}
          </>}
          {isOpen && <div className="persona-task-details">
            {task.error && <PersonaWarning>{task.error}</PersonaWarning>}
            {subtasks.length > 0 && <div className="persona-subtasks">
              {subtasks.map((sub) => {
                const modeLabel = sub.agentMode === "singleton" ? "Standing" : "Per task";
                return <div key={sub.id} className="persona-subtask-row">
                  <div className="persona-row">
                    <span>{sub.roleName ?? sub.title} · {modeLabel} · {taskStatusLabel(sub.status)}</span>
                    {sub.child && onOpenWorker && <button
                      type="button"
                      className="button button--ghost"
                      aria-label={`Open ${sub.roleName ?? sub.title} worker`}
                      onClick={() => onOpenWorker(sub.child!)}
                    >Open worker</button>}
                  </div>
                </div>;
              })}
            </div>}
            {openWorker && <div className="persona-row">{openWorker}</div>}
          </div>}
        </div>;
      })}
    </div>
  </section>;
}
