import type { WorkflowConnector } from "@pwragent/shared/workflow-setup";

const labels = {
  selected: "Selected for Agent",
  not_selected: "Not selected for Agent",
  role_denied: "Blocked by role",
  unknown: "Selection unavailable",
};

export function WorkflowConnectors({ connectors = [], unavailable, onOpenAgent, busy, dirty }: {
  connectors?: WorkflowConnector[];
  unavailable?: boolean;
  onOpenAgent?: () => void;
  busy: boolean;
  dirty: boolean;
}) {
  if (!connectors.length && !unavailable) return null;
  const visible = connectors.filter(row => !row.unavailable);
  return <section className="wf-connectors">
    <h4>Connector access</h4>
    {(unavailable || visible.length !== connectors.length) && <p>Couldn’t read all pinned scripts or child workflows. Check the pins and the Agent’s read access.</p>}
    {!!visible.length && <>
      <p>Connector calls require a live Agent turn. Automatic runs and desktop runs can’t call these tools.
        The gateway checks the current role, selection, approval and tool definition on every call.</p>
      {visible.map(row => <div key={row.nodeIds[0]} className="wf-connector">
        <strong>{row.slug} v{row.version}</strong> · {row.nodeIds.join(", ")}
        {!row.grants.length && <p>Missing schema grant. Publish a script revision with the tool’s fingerprint and update this pin.</p>}
        {row.grants.map(grant => <details key={grant.connectionId + "/" + grant.toolName}>
          <summary><code>{grant.connectionId} · {grant.toolName}</code> · <span data-state={grant.state}>{labels[grant.state]}</span></summary>
          <small>Tool fingerprint</small>
          <code>{grant.schemaRevision}</code>
          <small>Pinned script revision</small>
          <code>{row.revision}</code>
        </details>)}
      </div>)}
      <div className="wf-tools">
        {onOpenAgent && <button type="button" disabled={busy || dirty} onClick={onOpenAgent}>Open Agent thread</button>}
        {onOpenAgent && dirty && <span>Save or discard edits before opening the Agent thread.</span>}
      </div>
      <details>
        <summary>Set up or revoke access</summary>
        <p>Select the connection in the Agent’s thread. Deselecting it blocks the connection across that thread’s workflows.</p>
        <p>Ask the Agent to use <code>search_mcp_tools</code> to check the tool’s <code>scriptSchemaRevision</code>.
          If it changed, review the definition before publishing a new script with <code>script_upsert</code>.
          Set <code>connectorGrants</code> in its capabilities and pin the new revision in the workflow.</p>
      </details>
    </>}
  </section>;
}
