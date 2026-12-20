import { AllowlistChip, RoleAllowlist } from "./RoleAllowlist";
import { EffectiveGrants } from "./EffectiveGrants";
import { useMemo, useRef, useState } from "react";
import type { AssignedAgent } from "@pwragent/shared/assigned-agents";
import type { PersonaDirectory, PersonaMutation, PersonaRelationship, PersonaWorker } from "@pwragent/shared/persona-directory";
import { AgentThreadChip } from "../../features/navigation/AgentThreadChip";
import { TerminalIcon } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { indexDirectory, workerKey } from "./directory";
import { PersonaWarning, ProjectLabel, projectIndex, runsAs, type ProjectIndex } from "./PersonaLabels";
import { RoleForm, type RoleDraft } from "./RoleForm";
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

function DeleteMenu({ remove }: { remove: () => void }) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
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

function RoleDetails({ role, directory, projects, index, disabled, mutate, edit, onOpenThread, onBack }: PanelProps & {
  onBack: () => void;
  role: AssignedAgent;
  directory: PersonaDirectory;
  projects: ProjectIndex;
  index: ReturnType<typeof indexDirectory>;
  disabled: boolean;
  mutate: (input: PersonaMutation) => void;
  edit: (draft: RoleDraft) => void;
}) {
  const [confirm, setConfirm] = useState<string>();
  const identity = { id: role.id, updatedAt: role.updatedAt };
  const workers = index.workers.get(role.id) ?? [];
  const links = index.links.get(role.id) ?? [];
  const backend = directory.backends.find((entry) => entry.kind === role.defaultBackend);
  const models = backend?.launchpadOptions?.models;
  const unavailable = backend && !backend.discoveryPending && (!backend.available
    || (models?.length && !models.some((item) => item.id === role.defaultModel)));
  return <article className="persona-card">
    <header className="persona-row">
      <AgentsBack onBack={onBack} />
      <strong>{role.name}</strong>
      <AllowlistChip tools={role.toolAllowlist} />
    </header>
    <div>{role.description}</div>
    <div><RoleSummary role={role} projects={projects} queue={directory.queueDepth[role.id]} detail /> {role.paused && <span className="chip">Paused</span>}</div>
    {!disabled && <div className="persona-row">
      <button className="button button--secondary" onClick={() => mutate({
        ...identity, action: role.paused ? "resume" : "pause",
      })}>{role.paused ? "Resume" : "Pause"}</button>
      <button className="button button--secondary" onClick={() => edit({ action: "duplicate", role })}>Duplicate</button>
      <button className="button button--secondary" onClick={() => edit({ action: "edit", role })}>Edit</button>
      <DeleteMenu remove={() => setConfirm("")} />
    </div>}
    {confirm !== undefined && !disabled && <div className="persona-card">
      {confirm ? <strong>Revoke {confirm}?</strong> : <>
        <strong>Delete {role.name}?</strong>
        {workers.length > 0 && <div>Worker threads continue · {workers.map((worker) => worker.name).join(", ")}</div>}
        {links.length > 0 && <div>References may stop resolving · {links.map((link) => link.label).join(", ")}</div>}
      </>}
      <div className="persona-row">
        <button className="button button--secondary" onClick={() => setConfirm(undefined)}>Cancel</button>
        <button className="button button--secondary" onClick={() => {
          mutate(confirm ? { ...identity, action: "revoke", grant: confirm } : { ...identity, action: "remove" });
          setConfirm(undefined);
        }}>{confirm ? "Revoke" : "Delete"}</button>
      </div>
    </div>}
    <strong className="settings-nav__group-label">Runs as</strong>
    <div className="persona-row">{runsAs(directory, role)}
      {unavailable ? <span className="chip persona-warn">Unavailable</span>
        : backend?.available && models?.some((item) => item.id === role.defaultModel)
          ? <span className="chip">Available</span> : null}
    </div>
    {workers.slice(0, role.mode === "singleton" ? 1 : 5).map((worker) => <div key={workerKey(worker)}>
      <Worker projects={projects} worker={worker} role={role} onOpenThread={onOpenThread} />
      <Relationships links={index.links.get(workerKey(worker)) ?? []} onOpenThread={onOpenThread} />
    </div>)}
    <RoleAllowlist tools={role.toolAllowlist} onRevoke={disabled ? undefined : setConfirm} />
    <Relationships links={links} onOpenThread={onOpenThread} />
  </article>;
}

export function AgentsPanel({ onOpenThread }: PanelProps) {
  const { directory, busy, error, refresh, mutate, editable } = usePersonaDirectory();
  const [selected, setSelected] = useState<{ roleId: string } | { agentKey: string }>();
  const [draft, setDraft] = useState<RoleDraft>();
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
            {role && <RoleDetails key={JSON.stringify([role.id, role.updatedAt])} role={role} directory={directory} projects={projects} index={index}
              onBack={() => setSelected(undefined)} disabled={busy || !editable} mutate={save} edit={setDraft} onOpenThread={onOpenThread} />}
            {agent && <article className="persona-card">
              <Worker projects={projects} worker={agent} onBack={() => setSelected(undefined)} onOpenThread={onOpenThread} />
              <Relationships agent links={index.links.get(workerKey(agent)) ?? []} onOpenThread={onOpenThread} />
            </article>}
          </>}
      </div>
    </div> : !error && "Loading agents…"}
  </section>;
}
