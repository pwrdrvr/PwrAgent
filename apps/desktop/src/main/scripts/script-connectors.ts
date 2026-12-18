import type { ScriptManifest } from "@pwragent/shared/scripts";
import { scriptConnectorGrant } from "@pwragent/shared/script-tools";
import type { WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowConnector, WorkflowPin } from "@pwragent/shared/workflow-setup";

/** Read the saved ceiling only. Never start an upstream session from Setup. */
export async function pinnedConnectors(
  nodes: WorkflowNode[], resolve: (slug: string, pin: WorkflowPin) => ScriptManifest | undefined,
  selection: () => Promise<string[]>, role: () => readonly string[] | undefined,
): Promise<WorkflowConnector[]> {
  const pins = new Map<string, WorkflowConnector | undefined>();
  for (const node of nodes) {
    const action = node.type === "foreach" ? node.action : node;
    if (action.type !== "script" || !action.pin) continue;
    const { slug, pin } = action;
    const { revision, sourceHash, scope, version } = pin;
    const key = JSON.stringify([slug, revision, sourceHash, scope, version]);
    if (pins.has(key)) {
      pins.get(key)?.nodeIds.push(node.id);
      continue;
    }
    let manifest: ScriptManifest | undefined;
    try { manifest = resolve(slug, pin); } catch { /* Do not disclose private script errors. */ }
    if (manifest && !manifest.capabilities.tools?.includes("call_mcp_tool")) {
      pins.set(key, undefined);
      continue;
    }
    pins.set(key, {
      slug, revision, nodeIds: [node.id], ...(manifest ? { version: manifest.version } : { unavailable: true }),
      grants: (manifest?.capabilities.connectorGrants ?? []).map(grant => ({ ...grant, state: "unknown" })),
    });
  }
  const result = [...pins.values()].filter((entry): entry is WorkflowConnector => !!entry);
  if (!result.some(row => row.grants.length)) return result;
  const selected = await selection().then(ids => new Set(ids), () => undefined);
  const tools = role();
  const allowed = tools && new Set(tools);
  if (allowed && !allowed.has("script_get")) {
    return result.map(({ nodeIds, slug, revision }) => ({ nodeIds, slug, revision, unavailable: true, grants: [] }));
  }
  for (const row of result) {
    for (const grant of row.grants) {
      const target = scriptConnectorGrant(grant.connectionId, grant.toolName);
      if (allowed && (!allowed.has("script_run") || !allowed.has("call_mcp_tool") || !target || !allowed.has(target))) {
        grant.state = "role_denied";
      } else if (selected) {
        grant.state = selected.has(grant.connectionId) ? "selected" : "not_selected";
      }
    }
    row.grants.sort((a, b) => Number(a.state === "selected") - Number(b.state === "selected"));
  }
  return result;
}
