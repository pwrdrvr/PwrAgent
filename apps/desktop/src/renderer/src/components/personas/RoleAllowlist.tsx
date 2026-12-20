export function AllowlistChip({ tools }: { tools?: string[] }) {
  return <span className="chip">{tools === undefined ? "No role limit"
    : tools.length ? "Allowlist · " + tools.length : "No owner tools"}</span>;
}

export function RoleAllowlist({ tools, onRevoke }: {
  tools?: string[];
  onRevoke?: (tool: string) => void;
}) {
  return <>
    <strong className="settings-nav__group-label">Tool allowlist (limit, not a grant)</strong>
    {tools === undefined ? <div>No role limit. Worker permissions still apply.</div>
      : tools.length === 0 ? <div>None. Workers can’t call PwrAgent owner tools.</div>
      : tools.map((tool) => (
        <div className="persona-row" key={tool}>
          <code className="chip">{tool}</code>
          {onRevoke && <button className="button button--secondary" onClick={() => onRevoke(tool)}>Revoke…</button>}
        </div>
      ))}
  </>;
}
