import { useEffect, useRef, useState } from "react";
import type { PersonaToolOption } from "@pwragent/shared/persona-directory";
import { useDismissableLayer } from "../../lib/useDismissableLayer";

const TOOL_GROUPS: readonly { id: string; label: string; match: (tool: PersonaToolOption) => boolean }[] = [
  { id: "delegate", label: "Delegate", match: (tool) => tool.category === "delegation" },
  { id: "read", label: "Read conversations", match: (tool) => tool.category === "threads" && tool.name !== "add_todo" },
  { id: "notes", label: "Notes and to-dos", match: (tool) => tool.category === "memory" || tool.name === "add_todo" },
  { id: "prompts", label: "Prompts", match: (tool) => tool.category === "prompts" },
  { id: "factory", label: "Factory", match: (tool) => tool.category === "factory" },
];

const WORK_STARTING_TOOLS = new Set(["assigned_agent_dispatch", "handoff_task", "add_todo"]);

export function AllowlistChip({ tools }: { tools?: string[] }) {
  return <span className="chip">{tools === undefined ? "No role limit"
    : tools.length ? "Allowlist · " + tools.length : "No owner tools"}</span>;
}

export function RoleAllowlist({
  roleName,
  tools,
  availableTools,
  busy,
  onGrant,
  onRevoke,
}: {
  roleName?: string;
  tools?: string[];
  availableTools?: PersonaToolOption[];
  busy?: boolean;
  onGrant?: (selected: string[]) => void;
  onRevoke?: (tool: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const confirmHeadingRef = useRef<HTMLElement>(null);

  const allowedSet = new Set(tools ?? []);
  const canAdd = Boolean(onGrant && availableTools?.length && tools !== undefined);
  const groups = TOOL_GROUPS.map((group) => ({
    ...group,
    items: (availableTools ?? []).filter(group.match),
  })).filter((group) => group.items.length > 0);

  const closeChecklist = () => {
    setAdding(false);
    setConfirming(false);
    setSelected([]);
    requestAnimationFrame(() => addButtonRef.current?.focus());
  };

  useDismissableLayer({
    open: adding,
    surfaceRef: panelRef,
    onDismiss: () => {
      if (!busy) closeChecklist();
    },
  });

  useEffect(() => {
    if (confirming) {
      confirmHeadingRef.current?.focus();
    } else if (adding) {
      const firstInput = panelRef.current?.querySelector<HTMLInputElement>("input[type='checkbox']:not(:disabled)");
      firstInput?.focus();
    }
  }, [adding, confirming]);

  const toggle = (name: string) => {
    setSelected((prev) => prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]);
  };

  const warnsWorkStart = selected.some((name) => WORK_STARTING_TOOLS.has(name));

  return <>
    <div className="persona-row">
      <strong className="settings-nav__group-label">Tool allowlist (limit, not a grant)</strong>
      {canAdd && !adding && (
        <button
          ref={addButtonRef}
          type="button"
          className="button button--secondary"
          disabled={busy}
          aria-expanded={adding}
          onClick={() => {
            setSelected([]);
            setConfirming(false);
            setAdding(true);
          }}
        >
          Add tools…
        </button>
      )}
    </div>
    {tools === undefined ? <div>No role limit. Worker permissions still apply.</div>
      : tools.length === 0 ? <div>None. Workers can’t call PwrAgent owner tools.</div>
      : tools.map((tool) => (
        <div className="persona-row" key={tool}>
          <code className="chip persona-grant-chip">{tool}</code>
          {onRevoke && <button type="button" className="button button--secondary" onClick={() => onRevoke(tool)}>Revoke…</button>}
        </div>
      ))}
    {adding && canAdd && (
      <div className="persona-subcard" ref={panelRef}>
        {confirming ? (
          <>
            <strong ref={confirmHeadingRef} tabIndex={-1}>
              Allow {roleName || "this role"} to call these owner tools?
            </strong>
            <div className="persona-row">
              {selected.map((name) => <code className="chip persona-grant-chip" key={name}>{name}</code>)}
            </div>
            {warnsWorkStart && (
              <div className="persona-warning-row">
                These let {roleName || "this role"} start work in other threads or add to-do cards for you.
              </div>
            )}
            <div className="persona-row">
              <button type="button" className="button button--secondary" disabled={busy}
                onClick={() => setConfirming(false)}>Cancel</button>
              <button type="button" className="button button--primary" disabled={busy || selected.length === 0}
                onClick={() => {
                  onGrant?.(selected);
                  closeChecklist();
                }}>Allow</button>
            </div>
          </>
        ) : (
          <>
            {groups.map((group) => (
              <div key={group.id} className="persona-tool-group">
                <strong className="settings-nav__group-label">{group.label}</strong>
                {group.items.map((tool) => {
                  const already = allowedSet.has(tool.name);
                  const checked = already || selected.includes(tool.name);
                  return (
                    <label key={tool.name} className="persona-tool-option" data-existing={already}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={already || busy}
                        onChange={() => toggle(tool.name)}
                      />
                      <span className="persona-tool-option__body">
                        <code className="persona-grant-chip">{tool.name}</code>
                        <span className="persona-muted">{tool.description}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            ))}
            <div className="persona-row">
              <button type="button" className="button button--secondary" disabled={busy} onClick={closeChecklist}>
                Cancel
              </button>
              <button type="button" className="button button--primary" disabled={busy || selected.length === 0}
                onClick={() => setConfirming(true)}>
                Allow{selected.length > 0 ? ` (${selected.length})` : ""}
              </button>
            </div>
          </>
        )}
      </div>
    )}
  </>;
}
