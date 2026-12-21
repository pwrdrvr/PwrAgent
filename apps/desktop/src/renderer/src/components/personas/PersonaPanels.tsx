import { useEffect, useMemo, useRef, useState } from "react";
import type { AssignedAgent } from "@pwragent/shared/assigned-agents";
import type {
  PersonaDirectory,
  PersonaDispatchRequest,
  PersonaDispatchResult,
  PersonaMutation,
  PersonaRelationship,
  PersonaWorker,
} from "@pwragent/shared/persona-directory";
import { AgentThreadChip } from "../../features/navigation/AgentThreadChip";
import { TerminalIcon } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { indexDirectory, workerKey } from "./directory";
import { EffectiveGrants } from "./EffectiveGrants";
import { PersonaWarning, ProjectLabel, projectIndex, runsAs, type ProjectIndex } from "./PersonaLabels";
import { AllowlistChip, RoleAllowlist } from "./RoleAllowlist";
import { RoleForm, type RoleDraft } from "./RoleForm";
import { isTaskActive, RoleTasksList, SendTaskForm } from "./RoleTasks";
import type { PanelProps } from "./SetupProposalCard";
import { usePersonaDirectory } from "./usePersonaDirectory";
import "./personas.css";

export { ApprovalsPanel } from "./SetupProposalCard";

const relation = {
  delegates: "Delegates to", workflow: "Runs workflow", automation: "Automation", route: "Routes classifications to",
};

function Relationships({ links, onOpenThread, agent }: PanelProps & { links: PersonaRelationship[]; agent?: boolean }) {
  const names = agent ? { ...relation, automation: "Started by", workflow: "Workflow steps" } : relation;
  if (!links.length) return null;
  return <>
    <strong className="settings-nav__group-label">Relationships</strong>
    {links.map(({ kind, label, target }, index) => <div key={index}>
      {names[kind]} · {target
        ? <button className="button button--secondary" onClick={() => onOpenThread(target.backend, target.threadId)}>{label}</button>
        : label}
    </div>)}
  </>;
}

function AgentsBack({ onBack }: { onBack: () => void }) {
  return <button className="button button--secondary persona-back" onClick={onBack}>‹ Agents</button>;
}

const threadStatuses = new Map([
  ["active", "Active"], ["idle", "Idle"], ["notLoaded", "Not loaded"], ["systemError", "System error"],
]);

function Worker({ worker, projects, role, onOpenThread, onBack }: PanelProps & {
  projects: ProjectIndex;
  worker: PersonaWorker; role?: AssignedAgent; onBack?: () => void;
}) {
  const status = threadStatuses.get(worker.status);
  const unavailable = worker.blockedReason === "Thread unavailable";
  return <div className="persona-worker">
    <div className="persona-row">
      {onBack && <AgentsBack onBack={onBack} />}
      {role && <strong>Worker · {role.name}</strong>}
      {worker.agentName && <><AgentThreadChip /> <strong>{worker.agentName}</strong></>}
      {worker.fullAccess && <span className="chip"><TerminalIcon size={14} /> Full access</span>}
    </div>
    {!role && <strong className="settings-nav__group-label">Thread</strong>}
    <div>{worker.name}{status && " · " + status}
      {worker.projectKey && <> · <ProjectLabel projects={projects} projectKey={worker.projectKey} detail /></>}
    </div>
    <EffectiveGrants grants={worker.grants} />
    {worker.blockedReason && (unavailable ? <div className="persona-unavailable">{worker.blockedReason}</div>
      : <PersonaWarning>{worker.blockedReason}</PersonaWarning>)}
    {!unavailable && <button className="button button--secondary"
      onClick={() => onOpenThread(worker.backend, worker.threadId)}>Open thread</button>}
  </div>;
}

function DeleteMenu({ remove, triggerRef }: {
  remove: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuNavigation({ open, menuRef, triggerRef, onClose: () => setOpen(false) });
  return <>
    <button ref={triggerRef} className="button button--secondary" aria-label="Role actions" aria-haspopup="menu"
      aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
    {open && <div role="menu" aria-label="Role actions" ref={menuRef}>
      <button className="button button--secondary" role="menuitem" onClick={() => {
        setOpen(false);
        remove();
      }}>Delete…</button>
    </div>}
  </>;
}

function RoleSummary({ role, projects, queue, detail }: {
  role: AssignedAgent;
  projects: ProjectIndex;
  queue?: number;
  detail?: boolean;
}) {
  return <span>{role.mode === "singleton" ? "Standing" : "Per task"} · {role.scope === "profile"
    ? "All projects" : <ProjectLabel projects={projects} projectKey={role.projectKey} detail={detail} />}
    {role.mode === "singleton" && queue !== undefined && " · Queue " + queue}
  </span>;
}

function RoleInstructionsSection({ role, directory }: {
  role: AssignedAgent;
  directory: PersonaDirectory;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"rendered" | "source">("rendered");
  const summary = directory.roleInstructions?.[role.id];
  const templateId = role.instructionsTemplateId;
  if (!templateId) {
    return <section className="persona-section" aria-label="Instructions">
      <strong className="settings-nav__group-label">Instructions</strong>
      <div className="persona-muted">No instructions. Workers get only the task.</div>
    </section>;
  }
  const hasError = Boolean(summary?.renderError);
  const isSkipped = Boolean(summary?.skipped);
  const canToggle = Boolean(summary?.renderedDiffers && !summary?.dependsOnProject && !hasError && !isSkipped && !summary?.missing);
  const statusSuffix = summary?.missing
    ? "Missing"
    : isSkipped
      ? "Off"
      : hasError
        ? null
        : summary?.version
          ? `v${summary.version.slice(0, 8)}`
          : "Saved";
  return <section className="persona-section" aria-label="Instructions">
    <button
      type="button"
      className="persona-disclosure"
      aria-expanded={open}
      onClick={() => setOpen((prev) => !prev)}
    >
      <span className="persona-disclosure__head">
        <strong className="settings-nav__group-label">Instructions</strong>
        {" "}
        <span className="persona-instructions-meta">
          <code className="persona-grant-chip">{templateId}</code>
          {" · "}
          {hasError
            ? <span className="persona-instructions-warn">⚠ Can’t fill in</span>
            : statusSuffix}
        </span>
      </span>
      {" "}
      <span className="persona-muted">{open ? "Hide" : "Show"}</span>
    </button>
    {open && (summary?.missing
      ? <PersonaWarning>Prompt template “{templateId}” is missing. Edit the role to update its instructions.</PersonaWarning>
      : hasError
        ? <div className="persona-field-group">
            <PersonaWarning>
              Couldn’t fill in the instructions: {summary?.renderError}. Tasks can’t be sent until this is fixed.
            </PersonaWarning>
            <div className="persona-muted">Template</div>
            <pre className="persona-instructions-body">{summary?.body ?? ""}</pre>
          </div>
        : isSkipped
          ? <div className="persona-field-group">
              <div className="persona-muted">Instructions are off for this role. Workers get only the task.</div>
              <div className="persona-muted">Template (not sent)</div>
              <pre className="persona-instructions-body">{summary?.body ?? ""}</pre>
            </div>
          : summary?.dependsOnProject
            ? <div className="persona-field-group">
                <div className="persona-muted">Project details are filled in when a task is sent.</div>
                <pre className="persona-instructions-body">{summary?.body ?? ""}</pre>
              </div>
            : canToggle
              ? <div className="persona-field-group">
                  <div className="persona-row persona-instructions-bar">
                    <span className="persona-muted">
                      {view === "rendered" ? "Sent to the worker before each task." : "Template"}
                    </span>
                    <div className="persona-row" role="group" aria-label="Instruction view">
                      <button
                        type="button"
                        className="button button--secondary"
                        aria-pressed={view === "rendered"}
                        onClick={() => setView("rendered")}
                      >As sent</button>
                      <button
                        type="button"
                        className="button button--secondary"
                        aria-pressed={view === "source"}
                        onClick={() => setView("source")}
                      >Template</button>
                    </div>
                  </div>
                  <pre className="persona-instructions-body">
                    {view === "rendered" ? (summary?.rendered ?? summary?.body ?? "") : (summary?.body ?? "")}
                  </pre>
                </div>
              : <div className="persona-field-group">
                  <div className="persona-muted">Sent to the worker before each task.</div>
                  <pre className="persona-instructions-body">{summary?.rendered ?? summary?.body ?? ""}</pre>
                </div>)}
  </section>;
}

function RoleDetails({
  role,
  directory,
  projects,
  index,
  disabled,
  dispatchable,
  mutate,
  dispatch,
  edit,
  focusRequestId,
  onFocusRequestIdChange,
  onOpenThread,
  onBack,
}: PanelProps & {
  onBack: () => void;
  role: AssignedAgent;
  directory: PersonaDirectory;
  projects: ProjectIndex;
  index: ReturnType<typeof indexDirectory>;
  disabled: boolean;
  dispatchable: boolean;
  mutate: (input: PersonaMutation) => void;
  dispatch: (input: PersonaDispatchRequest) => Promise<PersonaDispatchResult>;
  edit: (draft: RoleDraft) => void;
  focusRequestId?: string;
  onFocusRequestIdChange: (requestId: string | undefined) => void;
}) {
  const [confirm, setConfirm] = useState<string>();
  const [sendingTask, setSendingTask] = useState(false);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const deleteMenuRef = useRef<HTMLButtonElement>(null);
  const confirmHeadingRef = useRef<HTMLElement>(null);

  const identity = { id: role.id, updatedAt: role.updatedAt };
  const workers = index.workers.get(role.id) ?? [];
  const links = index.links.get(role.id) ?? [];
  const roleTasks = useMemo(
    () => (directory.tasks ?? []).filter((task) => task.roleId === role.id),
    [directory.tasks, role.id],
  );
  const backend = directory.backends.find((entry) => entry.kind === role.defaultBackend);
  const models = backend?.launchpadOptions?.models;
  const unavailable = Boolean(backend && !backend.discoveryPending && (!backend.available
    || (models?.length && !models.some((item) => item.id === role.defaultModel))));
  const runsAsLabel = runsAs(directory, role);
  const instructionSummary = directory.roleInstructions?.[role.id];
  const instructionBlocked = Boolean(instructionSummary?.renderError || instructionSummary?.missing);
  const canSendTask = dispatchable && !role.paused && !unavailable && !instructionBlocked && !disabled;

  useEffect(() => {
    if (confirm !== undefined) {
      confirmHeadingRef.current?.focus();
    }
  }, [confirm]);

  const closeConfirm = () => {
    const wasDelete = confirm === "";
    setConfirm(undefined);
    if (wasDelete) {
      requestAnimationFrame(() => deleteMenuRef.current?.focus());
    }
  };

  return <article className="persona-card">
    {/* 1. Header, description, summary, Runs as */}
    <header className="persona-row">
      <AgentsBack onBack={onBack} />
      <strong>{role.name}</strong>
      <AllowlistChip tools={role.toolAllowlist} />
    </header>
    <div>{role.description}</div>
    <div>
      <RoleSummary role={role} projects={projects} queue={directory.queueDepth[role.id]} detail />
      {" "}
      {role.paused && <span className="chip">Paused</span>}
    </div>
    <strong className="settings-nav__group-label">Runs as</strong>
    <div className="persona-row">{runsAsLabel}
      {unavailable ? <span className="chip persona-warn">Unavailable</span>
        : backend?.available && models?.some((item) => item.id === role.defaultModel)
          ? <span className="chip">Available</span> : null}
    </div>

    {/* 2. Actions: Send task (only primary button), Pause/Resume, Duplicate, Edit, ⋯ */}
    <div className="persona-row persona-action-bar">
      {dispatchable && <button
        ref={sendButtonRef}
        type="button"
        className="button button--primary"
        disabled={!canSendTask}
        onClick={() => setSendingTask(true)}
      >Send task</button>}
      {!disabled && <>
        <button className="button button--secondary" onClick={() => mutate({
          ...identity, action: role.paused ? "resume" : "pause",
        })}>{role.paused ? "Resume" : "Pause"}</button>
        <button className="button button--secondary" onClick={() => edit({ action: "duplicate", role })}>Duplicate</button>
        <button className="button button--secondary" onClick={() => edit({ action: "edit", role })}>Edit</button>
        <DeleteMenu triggerRef={deleteMenuRef} remove={() => setConfirm("")} />
      </>}
    </div>

    {confirm !== undefined && !disabled && <div className="persona-subcard" role="alertdialog" aria-label={confirm ? `Revoke ${confirm}` : `Delete ${role.name}`}>
      {confirm ? <strong ref={confirmHeadingRef} tabIndex={-1}>Revoke {confirm}?</strong> : <>
        <strong ref={confirmHeadingRef} tabIndex={-1}>Delete {role.name}?</strong>
        {workers.length > 0 && <div>Worker threads continue · {workers.map((worker) => worker.name).join(", ")}</div>}
        {links.length > 0 && <div>References may stop resolving · {links.map((link) => link.label).join(", ")}</div>}
      </>}
      <div className="persona-row">
        <button className="button button--secondary" onClick={closeConfirm}>Cancel</button>
        <button className="button button--secondary" onClick={() => {
          mutate(confirm ? { ...identity, action: "revoke", grant: confirm } : { ...identity, action: "remove" });
          setConfirm(undefined);
        }}>{confirm ? "Revoke" : "Delete"}</button>
      </div>
    </div>}

    {/* 3. Blocking line (Paused or Unavailable; Not loaded worker never blocks) */}
    {role.paused && <PersonaWarning>
      <div className="persona-row">
        <span>Paused. Resume to send tasks.</span>
        {!disabled && <button
          type="button"
          className="button button--secondary"
          onClick={() => mutate({ ...identity, action: "resume" })}
        >Resume</button>}
      </div>
    </PersonaWarning>}
    {unavailable && <PersonaWarning>
      {runsAsLabel} is unavailable. Duplicate the role to choose another model.
    </PersonaWarning>}
    {instructionSummary?.renderError && <PersonaWarning>
      Couldn’t fill in the instructions: {instructionSummary.renderError}. Tasks can’t be sent until this is fixed.
    </PersonaWarning>}
    {instructionSummary?.missing && <PersonaWarning>
      Prompt template “{instructionSummary.templateId}” is missing. Edit the role to update its instructions.
    </PersonaWarning>}

    {/* 4. Send task inline form */}
    {sendingTask && canSendTask && <SendTaskForm
      role={role}
      directory={directory}
      projects={projects}
      queueDepth={directory.queueDepth[role.id]}
      hasActiveTask={roleTasks.some((task) => isTaskActive(task.status))}
      dispatch={dispatch}
      onAccepted={(result) => {
        setSendingTask(false);
        onFocusRequestIdChange(result.requestId);
      }}
      onCancel={() => {
        setSendingTask(false);
        requestAnimationFrame(() => sendButtonRef.current?.focus());
      }}
    />}

    {/* 5. Tasks */}
    <RoleTasksList
      tasks={roleTasks}
      projects={projects}
      focusRequestId={focusRequestId}
      onFocusedRequest={() => onFocusRequestIdChange(undefined)}
      onOpenThread={onOpenThread}
    />

    {/* 6. Instructions (collapsed by default) */}
    <RoleInstructionsSection role={role} directory={directory} />

    {/* 7. Permissions: Tool allowlist, Worker access, Effective grants */}
    <RoleAllowlist
      roleName={role.name}
      tools={role.toolAllowlist}
      availableTools={directory.availableTools}
      busy={disabled}
      onGrant={disabled ? undefined : (tools) => mutate({ ...identity, action: "grant", tools })}
      onRevoke={disabled ? undefined : setConfirm}
    />
    {workers.slice(0, role.mode === "singleton" ? 1 : 5).map((worker) => <div key={workerKey(worker)}>
      <Worker projects={projects} worker={worker} role={role} onOpenThread={onOpenThread} />
      <Relationships links={index.links.get(workerKey(worker)) ?? []} onOpenThread={onOpenThread} />
    </div>)}

    {/* 8. Relationships */}
    <Relationships links={links} onOpenThread={onOpenThread} />
  </article>;
}

export function AgentsPanel({ onOpenThread }: PanelProps) {
  const { directory, busy, error, refresh, mutate, dispatch, editable, dispatchable } = usePersonaDirectory();
  const [selected, setSelected] = useState<{ roleId: string } | { agentKey: string }>();
  const [draft, setDraft] = useState<RoleDraft>();
  const [focusRequestId, setFocusRequestId] = useState<string>();
  const index = useMemo(() => directory && indexDirectory(directory), [directory]);
  const projects = useMemo(() => directory && projectIndex(directory), [directory]);
  const roles = useMemo(() => directory?.roles.slice().sort((a, b) => a.name.localeCompare(b.name)) ?? [], [directory]);
  const role = selected && "roleId" in selected ? roles.find((item) => item.id === selected.roleId) : undefined;
  const agents = index?.unassigned.filter((worker) => worker.agentName) ?? [];
  const agent = selected && "agentKey" in selected ? agents.find((item) => workerKey(item) === selected.agentKey) : undefined;
  async function save(input: PersonaMutation) {
    const next = await mutate(input);
    if (!next) return;
    setDraft(undefined);
    if (input.action === "create") {
      const created = next.roles.find((item) => item.slug === input.definition.slug
        && item.projectKey === input.definition.projectKey);
      setSelected(created && { roleId: created.id });
    } else if (input.action === "remove") setSelected(undefined);
  }
  return <section className="persona-panel" aria-label="Agents">
    {error && <div role="alert">{error} <button className="button button--secondary" onClick={refresh}>Reload</button></div>}
    {directory && index && projects ? <div className="persona-directory" data-detail={Boolean(role || agent || draft)}>
      <div className="persona-list">
        <div className="persona-row"><strong className="settings-nav__group-label">Roles {directory.machine}</strong>
          {editable && <button className="button button--primary" disabled={busy || Boolean(draft)}
            onClick={() => {
              setSelected(undefined);
              setDraft({ action: "create" });
            }}>Create</button>}
        </div>
        {roles.map((item) => <button key={item.id} className="persona-role" disabled={busy || Boolean(draft)}
          aria-pressed={item === role} onClick={() => setSelected({ roleId: item.id })}>
          <strong>{item.name} {item.paused && <span className="chip">Paused</span>}</strong>
          <RoleSummary role={item} projects={projects} queue={directory.queueDepth[item.id]} />
        </button>)}
        {agents.length > 0 && <strong className="settings-nav__group-label">Agent threads</strong>}
        {agents.map((worker) => <button key={workerKey(worker)} className="persona-role" disabled={busy || Boolean(draft)}
          aria-pressed={worker === agent} onClick={() => setSelected({ agentKey: workerKey(worker) })}>
          <strong>{worker.agentName}</strong>
          {worker.projectKey && <ProjectLabel projects={projects} projectKey={worker.projectKey} />}
          <span className="persona-row">
            <AgentThreadChip />
            {worker.fullAccess && <span className="chip"><TerminalIcon size={14} /> Full access</span>}
          </span>
        </button>)}
      </div>
      <div className="persona-detail">
        {draft ? <RoleForm projects={projects} directory={directory} draft={draft} busy={busy} cancel={() => setDraft(undefined)} save={save} />
          : (role || agent) && <>
            {role && <RoleDetails key={role.id} role={role} directory={directory} projects={projects} index={index}
              onBack={() => setSelected(undefined)} disabled={busy || !editable} dispatchable={dispatchable}
              mutate={save} dispatch={dispatch} edit={setDraft}
              focusRequestId={focusRequestId} onFocusRequestIdChange={setFocusRequestId}
              onOpenThread={onOpenThread} />}
            {agent && <article className="persona-card">
              <Worker projects={projects} worker={agent} onBack={() => setSelected(undefined)} onOpenThread={onOpenThread} />
              <Relationships agent links={index.links.get(workerKey(agent)) ?? []} onOpenThread={onOpenThread} />
            </article>}
          </>}
      </div>
    </div> : !error && "Loading agents…"}
  </section>;
}
