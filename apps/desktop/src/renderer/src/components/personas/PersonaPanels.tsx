import { RoleAllowlist } from "./RoleAllowlist";
import { EffectiveGrants } from "./EffectiveGrants";
import { useMemo, useRef, useState } from "react";
import type { AssignedAgent } from "@pwragent/shared/assigned-agents";
import type { PersonaDirectory, PersonaMutation, PersonaRelationship, PersonaWorker } from "@pwragent/shared/persona-directory";
import { AgentThreadChip } from "../../features/navigation/AgentThreadChip";
import { TerminalIcon } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { indexDirectory, workerKey } from "./directory";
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
    <strong>Relationships</strong>
    {links.map(({ kind, label, target }, index) => <div key={index}>
      {names[kind]} · {target
        ? <button className="button button--secondary" onClick={() => onOpenThread(target.backend, target.threadId)}>{label}</button>
        : label}
    </div>)}
  </>;
}

function Worker({ worker, role, onOpenThread }: PanelProps & { worker: PersonaWorker; role?: AssignedAgent }) {
  return <div className="persona-worker">
    <div className="persona-row">
      {role && <strong>Worker · {role.name}</strong>}
      {worker.agentName && <><AgentThreadChip /> {worker.agentName}</>}
      {worker.fullAccess && <span className="chip"><TerminalIcon size={14} /> Full access</span>}
    </div>
    {!role && <strong>Thread</strong>}
    <div>{worker.name} · {worker.status} · {worker.projectKey ?? "All projects"}</div>
    <EffectiveGrants grants={worker.grants} />
    {worker.blockedReason && <div className="persona-warn">{worker.blockedReason}</div>}
    <button className="button button--secondary" onClick={() => onOpenThread(worker.backend, worker.threadId)}>Open thread</button>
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

function summary(role: AssignedAgent, directory: PersonaDirectory) {
  return [role.mode === "singleton" ? "Standing" : "Per task", role.projectKey ?? "All projects",
    role.mode === "singleton" && directory.queueDepth[role.id] !== undefined && "Queue " + directory.queueDepth[role.id]]
    .filter(Boolean).join(" · ");
}

function RoleDetails({ role, directory, index, disabled, mutate, edit, onOpenThread }: PanelProps & {
  role: AssignedAgent;
  directory: PersonaDirectory;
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
    <strong>{role.name}</strong>
    <div>{role.description}</div>
    <div>{summary(role, directory)} {role.paused && <span className="chip">Paused</span>}</div>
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
    <strong>Runs as</strong>
    <div>{role.defaultBackend} · {role.defaultModel} · {role.defaultReasoningEffort}
      {unavailable ? <span className="chip persona-warn">Unavailable</span>
        : backend?.available && models?.some((item) => item.id === role.defaultModel)
          ? <span className="chip">Available</span> : null}
    </div>
    {workers.slice(0, role.mode === "singleton" ? 1 : 5).map((worker) => <div key={workerKey(worker)}>
      <Worker worker={worker} role={role} onOpenThread={onOpenThread} />
      <Relationships links={index.links.get(workerKey(worker)) ?? []} onOpenThread={onOpenThread} />
    </div>)}
    <RoleAllowlist tools={role.toolAllowlist} onRevoke={disabled ? undefined : setConfirm} />
    <Relationships links={links} onOpenThread={onOpenThread} />
  </article>;
}

export function AgentsPanel({ onOpenThread }: PanelProps) {
  const { directory, busy, error, refresh, mutate, editable } = usePersonaDirectory();
  const [fullOnly, setFullOnly] = useState(false);
  const [selected, setSelected] = useState<{ roleId: string } | { agentKey: string }>();
  const [draft, setDraft] = useState<RoleDraft>();
  const index = useMemo(() => directory && indexDirectory(directory), [directory]);
  const roles = useMemo(() => directory?.roles.slice().sort((a, b) => a.name.localeCompare(b.name)) ?? [], [directory]);
  const role = selected && "roleId" in selected ? roles.find((item) => item.id === selected.roleId) : undefined;
  const agents = index?.unassigned.filter((worker) => worker.agentName && (!fullOnly || worker.fullAccess)) ?? [];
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
    {directory && index ? <div className="persona-directory" data-detail={Boolean(role || agent || draft)}>
      <div className="persona-list">
        <div className="persona-row"><strong>Roles</strong> · {directory.machine}
          {editable && <button className="button button--primary" disabled={busy || Boolean(draft)}
            onClick={() => setDraft({ action: "create" })}>Create</button>}
        </div>
        {roles.map((item) => <button key={item.id} className="persona-role" disabled={busy || Boolean(draft)}
          aria-pressed={item === role} onClick={() => setSelected({ roleId: item.id })}>
          <strong>{item.name} {item.paused && <span className="chip">Paused</span>}</strong>
          <span>{summary(item, directory)}</span>
        </button>)}
        <strong>Agent threads</strong>
        <div className="persona-row" role="group" aria-label="Agent thread filters">
          <button className="button button--secondary" aria-pressed={!fullOnly} onClick={() => setFullOnly(false)}>All</button>
          <button className="button button--secondary" aria-pressed={fullOnly} onClick={() => setFullOnly(true)}>Full access</button>
        </div>
        {agents.map((worker) => <button key={workerKey(worker)} className="persona-role" disabled={busy || Boolean(draft)}
          aria-pressed={worker === agent} onClick={() => setSelected({ agentKey: workerKey(worker) })}>
          <strong>{worker.agentName}</strong>
          <span className="persona-row">
            <AgentThreadChip />
            {worker.fullAccess && <span className="chip"><TerminalIcon size={14} /> Full access</span>}
          </span>
        </button>)}
      </div>
      <div className="persona-detail">
        {draft ? <RoleForm directory={directory} draft={draft} busy={busy} cancel={() => setDraft(undefined)} save={save} />
          : (role || agent) && <>
            <button className="button button--secondary persona-back" onClick={() => setSelected(undefined)}>‹ Agents</button>
            {role && <RoleDetails key={JSON.stringify([role.id, role.updatedAt])} role={role} directory={directory} index={index}
              disabled={busy || !editable} mutate={save} edit={setDraft} onOpenThread={onOpenThread} />}
            {agent && <article className="persona-card">
              <Worker worker={agent} onOpenThread={onOpenThread} />
              <Relationships agent links={index.links.get(workerKey(agent)) ?? []} onOpenThread={onOpenThread} />
            </article>}
          </>}
      </div>
    </div> : !error && "Loading agents…"}
  </section>;
}
