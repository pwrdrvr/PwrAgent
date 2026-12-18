import { createHash } from "node:crypto";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ScriptData, ScriptManifest, ScriptRunRecord } from "@pwragent/shared/scripts";
import type {
  ScriptDraft, ScriptOwner, ScriptSummary, ScriptTarget, ScriptWorkbenchRequest, ScriptWorkbenchResponse,
} from "@pwragent/shared/script-workbench";
import { SCRIPT_CONNECTOR_GRANT_PATTERN, scriptConnectorGrant } from "@pwragent/shared/script-tools";
import { defineScript, scriptObject, scriptRevision, scriptSlug, type ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { scriptPin, storageKey, versionNumber, type ScriptAccess } from "@pwragent/owner-core/script-selection";
import { workflowSpend } from "@pwragent/owner-core/automation-savings-ledger";
import { scriptScope } from "@pwragent/owner-core/script-runtime";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptHandler, ScriptOperation } from "../agent-tools/pwragent-script-agent-tools";
import { localAgentToolRefusal } from "../member-containment";
import { scriptGatewayAvailable, scriptOperationAllowed } from "./script-access";
import { cursorProject } from "./script-management";
import { scriptQuarantine } from "./script-quarantine";
import { describeScriptSdk } from "./script-sdk";
import { compileScript } from "./script-worker";

type Operation = ScriptOperation | "script_sdk";
type Location = { project: string; root?: string; access: ScriptAccess; mode: string };
type Ports = {
  registry: ScriptRegistry;
  handle: ScriptHandler;
  host: Pick<DesktopBackendRegistry, "assignedAgents" | "scriptMcpServers" | "desktopScriptTools" | "scriptConnectorTools">;
  locate: (actor: ScriptOwner, operation: ScriptOperation) => Promise<Location>;
  services: (actor: ScriptOwner, request: import("@pwragent/shared/script-services").ScriptServiceRequest, project: string) =>
    Promise<import("@pwragent/shared/script-services").ScriptServiceResponse>;
};

const operations: Record<ScriptWorkbenchRequest["op"], Operation> = {
  access: "script_get", list: "script_list", get: "script_get", history: "script_history", runs: "script_runs",
  connector: "script_sdk", sdk: "script_sdk", validate: "script_test", test: "script_test", run: "script_run",
  publish: "script_upsert", copy: "script_copy", restore: "script_restore", delete: "script_delete",
  services: "script_get",
};

class Denied extends Error {}

function writable(value: unknown) {
  if (value !== "agent" && value !== "profile") throw Error("Read-only script");
  return value;
}

function target(value: ScriptTarget, exact = true) {
  const pin = scriptPin(value);
  if (exact && (!pin.version || !pin.revision || !pin.scope || !pin.sourceHash)) throw Error("Incomplete script pin");
  return { slug: scriptSlug(value.slug), ...pin };
}

function draft(value: ScriptDraft) {
  const { slug, source, name, description, timeoutMs, inputSchema, capabilities, services } = value;
  return { slug, source, name, description, timeoutMs, inputSchema, capabilities, ...(services && { services }) };
}

function publication(manifest: ScriptManifest): ScriptSummary {
  if (!manifest.publication) throw Error("Missing publication");
  return { ...manifest, revision: scriptRevision(manifest), scope: manifest.publication.scope };
}

function grants(host: Ports["host"], actor: ScriptOwner) {
  const role = host.assignedAgents?.store.tools(actor, { liveAssignment: true });
  const allowed = role && new Set(role);
  const permits = (name: string) => !localAgentToolRefusal(name) && (!allowed || (allowed.has(name)
    && name !== "assigned_agent_upsert" && name !== "assigned_agent_delete"));
  return { allowed, permits };
}

async function sdk(ports: Ports, actor: ScriptOwner, tool?: string): Promise<ScriptWorkbenchResponse> {
  const { host } = ports;
  if (!grants(host, actor).permits("script_sdk")) throw new Denied();
  await ports.locate(actor, "script_get");
  const [catalog, selected] = await Promise.all([
    host.desktopScriptTools(actor, tool ? [tool] : undefined),
    host.scriptMcpServers(actor),
  ]);
  const { access, mode } = await ports.locate(actor, "script_get");
  const { allowed, permits } = grants(host, actor);
  if (!permits("script_sdk")) throw new Denied();
  const byConnection = new Map<string, string[]>();
  for (const grant of allowed ?? []) {
    const id = SCRIPT_CONNECTOR_GRANT_PATTERN.exec(grant)?.[1];
    if (!id) continue;
    const list = byConnection.get(id) ?? [];
    list.push(grant);
    byConnection.set(id, list);
  }
  const connectors = selected.flatMap(({ connectionId, name }) => connectionId && permits("call_mcp_tool")
    ? [{ connectionId, name, grants: allowed && (byConnection.get(connectionId) ?? []) }]
    : []);
  const gateway = scriptGatewayAvailable(connectors.map(c => c.connectionId), allowed);
  const available = catalog.filter(({ name }) => permits(name) && scriptOperationAllowed(name, mode)
    && (name !== "call_mcp_tool" || gateway));
  const details = tool ? available.filter(t => t.name === tool) : [];
  if (tool && !details.length) throw new Denied();
  const schema = describeScriptSdk(details, tool ? [tool] : []);
  return {
    op: "sdk", definitions: "definitions" in schema ? schema.definitions ?? "" : "",
    tool: "usage" in schema && "inputSchema" in schema && schema.inputSchema ? {
      usage: schema.usage ?? "", description: schema.description ?? "", inputSchema: schema.inputSchema,
      outputDescription: schema.outputDescription ?? "",
    } : undefined,
    access: {
      mode, canShare: access.canShare, operations: [...new Set(Object.values(operations))].filter(permits),
      connectors, tools: available.map(t => t.name).sort(),
    },
  };
}

async function dispatch(ports: Ports, request: ScriptWorkbenchRequest): Promise<ScriptWorkbenchResponse> {
  const { backend, threadId } = request.actor;
  if (!isAppServerBackendKind(backend) || typeof threadId !== "string" || !threadId.trim() || threadId.length > 1024
    || !Object.hasOwn(operations, request.op) || JSON.stringify(request).length > 1_048_576) throw new Denied();
  // Strip caller-supplied context (especially turn, role, root and publication authority).
  const actor = { backend, threadId };
  const { registry, host, handle } = ports;
  const { op } = request;
  const operation = operations[op];
  if (op === "sdk") return sdk(ports, actor, request.tool);
  if (op === "connector") {
    const { connectionId } = request;
    async function authorize() {
      await ports.locate(actor, "script_get");
      const selected = await host.scriptMcpServers(actor);
      const { mode } = await ports.locate(actor, "script_get");
      const { allowed, permits } = grants(host, actor);
      if (!permits("script_sdk") || !permits("script_run") || !permits("call_mcp_tool")
        || !scriptOperationAllowed("call_mcp_tool", mode)
        || !selected.some(server => server.connectionId === connectionId)
        || !scriptGatewayAvailable([connectionId], allowed)) throw new Denied();
      return permits;
    }
    if (typeof connectionId !== "string" || !connectionId) throw new Denied();
    await authorize();
    const tools = await host.scriptConnectorTools(connectionId);
    const permits = await authorize();
    return { op, grants: tools.flatMap(({ toolName, schemaRevision }) => {
      const grant = scriptConnectorGrant(connectionId, toolName);
      return grant && permits(grant) ? [{ connectionId, toolName, schemaRevision }] : [];
    }) };
  }
  if (operation === "script_sdk") throw new Denied();
  const { access, project, root, mode } = await ports.locate(actor, operation);
  const { permits } = grants(host, actor);
  if (!permits(operation) || (["copy", "restore", "delete", "runs", "run", "services"].includes(op) && !permits("script_get"))
    || ((op === "copy" || op === "restore") && !permits("script_upsert"))) throw new Denied();
  const context = { ...actor, transport: "mcp" as const };
  switch (op) {
    case "access":
      return { op, access: { mode, canShare: access.canShare, operations: [...new Set(Object.values(operations))].filter(permits) } };
    case "list": {
      const items = registry.list(root, { scope: request.scope, after: request.after }, access);
      return { op, items, next: items.length >= 100 ? items.at(-1)?.slug : undefined };
    }
    case "get": {
      const pin = target(request.target, false);
      const { scope, revision, manifest, source } = registry.get(pin.slug, root, pin, access);
      const head = scope === "agent" || scope === "profile"
        ? registry.store.current(storageKey(pin.slug, scope, access))?.version ?? 0 : manifest.version;
      return { op, item: { ...manifest, scope, revision }, head, source, quarantined: scriptQuarantine(manifest, "").blocked() };
    }
    case "history": {
      const items = registry.history({
        slug: request.slug, scope: writable(request.scope), beforeVersion: request.beforeVersion,
      }, access);
      return { op, items, next: items.length >= 50 ? items.at(-1)?.version : undefined };
    }
    case "runs": {
      const pin = target(request.target);
      const selected = registry.get(pin.slug, root, pin, access);
      const key = cursorProject(registry, project, actor, selected);
      const items = registry.store.runs(scriptScope(key, pin.slug));
      const events = registry.store.scriptSavings?.(items.map(item => item.runId)) ?? [];
      const savings = new Map(events.map(event => [event.runId, workflowSpend([event], "regular").saved]));
      return { op, items: items.map(item => ({ ...item, savedMicros: savings.get(item.runId) })) };
    }
    case "validate": {
      const args = draft(request.draft);
      const definition = defineScript(args, args.source);
      compileScript(definition);
      return { op, sourceHash: definition.manifest.sourceHash };
    }
    case "test":
    case "run": {
      let args: ScriptData;
      if (op === "test") {
        const { mockTools, mockDecisions, mockPrompt } = request.fixtures;
        args = { ...draft(request.draft), mockTools, mockDecisions, mockPrompt };
        if (typeof args.source !== "string") throw Error("Expected source");
      } else {
        args = target(request.target);
      }
      const record = await handle(op === "test" ? "script_test" : "script_run",
        { ...args, input: scriptObject(request.input) }, context) as ScriptRunRecord;
      const live = await ports.locate(actor, operation);
      const after = grants(host, actor);
      if (!after.permits(operation) || (op === "run" && (!after.permits("script_get") || live.project !== project))) throw new Denied();
      return { op, record };
    }
    case "publish":
      return { op, item: publication(registry.upsert({
        ...draft(request.draft), scope: writable(request.scope), expectedVersion: versionNumber(request.expectedVersion, 0),
      }, root, access)) };
    case "copy":
      return { op, item: publication(registry.copy({
        ...target(request.target), targetSlug: request.targetSlug, targetScope: writable(request.targetScope),
      }, root, access)) };
    case "restore":
      return { op, item: publication(registry.restore({
        ...target(request.target), expectedVersion: versionNumber(request.expectedVersion, 0),
      }, root, access)) };
    case "delete": {
      const pin = target(request.target);
      registry.get(pin.slug, root, pin, access, true);
      registry.delete(pin.slug, { scope: writable(pin.scope), expectedVersion: pin.version }, access, root);
      return { op };
    }
    case "services": {
      if (!permits("script_run") || (request.request.op === "destroy" && !permits("script_delete"))) throw new Denied();
      const workspace = createHash("sha256").update(JSON.stringify([backend, threadId, project])).digest("hex");
      if (request.request.op !== "list" && request.workspace !== workspace) throw new Denied();
      const result = await ports.services(actor, request.request, project);
      const live = await ports.locate(actor, "script_get");
      const after = grants(host, actor);
      if (live.project !== project || !after.permits("script_get") || !after.permits("script_run")
        || ("token" in result && !live.access.canShare)) throw new Denied();
      return { op, workspace, result };
    }
  }
}

export async function scriptWorkbench(ports: Ports, request: ScriptWorkbenchRequest): Promise<ScriptWorkbenchResponse> {
  try {
    return await dispatch(ports, request);
  } catch (error) {
    // Only expose fixed owner diagnostics. Never serialize exceptions, paths, guest input or provider replies.
    const message = error instanceof Error ? error.message : "";
    if (message === "Stale script version") return { op: "error", code: "stale", message: "The published version changed. Compare with the current version before publishing." };
    if (error instanceof Denied || /assigned role|authorized Agent|Full Access|CAPABILITY_DENIED|Script workspace changed|Script owner changed|Script access changed/.test(message)) {
      return { op: "error", code: "denied", message: "Access denied. Check the local Agent and its grants." };
    }
    if (message.startsWith("Invalid script capability")) {
      return { op: "error", code: "invalid", message: "Check the capability names, tool grants and connector revisions." };
    }
    if (message === "Invalid script service request or declaration" || message.startsWith("Use action schemas")) {
      return { op: "error", code: "invalid", message: "Check action names and schemas. Services require an empty input schema and cannot use KV or nested scripts." };
    }
    if (error instanceof SyntaxError) {
      const position = /\(\d+:\d+\)$/.exec(message)?.[0] ?? "";
      return { op: "error", code: "invalid", message: ("Invalid script syntax " + position).trim() };
    }
    if (/^(Invalid script (slug|scope|digest|version|metadata, source or timeout)|Read-only script|Script pin mismatch|Unknown script revision|Expected export default async function\(ctx\) without imports|Script is retired|Copy requires a new slug|Script schema too large|Expected an object input schema|Invalid script capability)$/.test(message)) {
      return { op: "error", code: "invalid", message };
    }
    return { op: "error", code: "unavailable", message: "Script unavailable. Check the scope, revision, input and owner permissions." };
  }
}
