import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import { factoryAgent, isTurnRouteSelector, type TurnRouteDecision } from "@pwragent/shared/turn-routing";
import type { WorkflowGraph, WorkflowAction } from "@pwragent/shared/workflow-graph";
import type { WorkflowRunPreview, WorkflowValues } from "@pwragent/shared/workflow-setup";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { checkWorkflowCapabilities } from "../scripts/script-steps";

type Row = WorkflowRunPreview["rows"][number];
type ResolveScript = Awaited<ReturnType<ScriptService["previewResolver"]>>;
type Turn = Extract<WorkflowAction, { type: "agent_turn" }>;
type Host = Pick<DesktopBackendRegistry, "turnRouting" | "assignedAgents" | "currentTurnInputSource"
  | "promptTemplateOwner" | "resolveThreadWorkspaceCwd">;

// Pick only display fields. In particular never forward catalog errors,
// credential references, routing contexts or prompt contents to this surface.
function modelSummary({ effective, trace, selection }: TurnRouteDecision): Row["route"] {
  return {
    backend: effective.backend, model: effective.model, effort: effective.reasoningEffort,
    source: trace?.source ?? selection?.modelSource,
    candidates: trace?.candidates?.map(target => [target.backend, target.model, target.reasoningEffort].filter(Boolean).join(" · ")),
    chosen: trace?.chosenIndex, skipped: trace?.skipped.map(candidate => candidate.index),
  };
}

function routeReader(host: Host, actor: WorkflowActor, allowed?: ReadonlySet<string>) {
  let project: Promise<string | undefined> | undefined;
  const results = new Map<string, Promise<Row["route"]>>();
  return (turn: Turn, selector?: string) => {
    const role = turn.role && isTurnRouteSelector(turn.role) ? turn.role : undefined;
    const worker = turn.target?.agent ?? factoryAgent(turn.selection?.worker);
    const key = JSON.stringify([role, selector, worker, turn.backend, turn.model, turn.reasoningEffort, turn.serviceTier, turn.selection]);
    async function resolve() {
      const routing = host.turnRouting;
      if (!routing) return;
      const provenance = host.currentTurnInputSource?.(actor) ?? "unknown";
      if (worker) {
        const initial = await host.assignedAgents?.previewWorker(actor, worker, allowed);
        if (!initial) return;
        const { projectKey, backend, model, reasoningEffort } = initial;
        const context = {
          callerKind: "workflow", provenance, backend, projectKey,
          stepKind: turn.selection?.worker?.kind === "worker" ? "agent_turn" : worker,
          role: turn.selection?.worker?.kind === "role" || turn.target ? worker : undefined,
        };
        const result = await routing.test(turn.selection ? context : { ...context, model, reasoningEffort },
          undefined, !!turn.selection && !initial.pinned, turn.selection);
        const current = await host.assignedAgents?.previewWorker(actor, worker, allowed);
        if (!result.diagnostics.length && JSON.stringify(initial) === JSON.stringify(current)) return modelSummary(result);
        return;
      }
      project ??= Promise.resolve(host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId));
      const cwd = await project;
      if (!cwd) return;
      const context = {
        callerKind: "workflow", stepKind: role ?? "agent_turn", projectKey: "directory:" + cwd,
        provenance,
      };
      const result = await routing.test(turn.selection ? { ...context, backend: actor.backend } : {
        ...context, backend: turn.backend!, role, selector, model: turn.model,
        reasoningEffort: turn.reasoningEffort, serviceTier: turn.serviceTier,
      }, undefined, !!(turn.selection || selector), turn.selection);
      if (!result.diagnostics.length) return modelSummary(result);
    }
    if (!results.has(key)) results.set(key, resolve().catch(() => undefined));
    return results.get(key)!;
  };
}

/** Manual launches use this Agent's project and the saved setup. No script,
 * tool, connector session, turn admission or trigger is invoked here. */
export async function previewWorkflowRun(
  graph: WorkflowGraph, setup: WorkflowValues, actor: WorkflowActor, host: Host,
  scripts: Pick<ScriptService, "previewResolver">, allowed?: ReadonlySet<string>,
): Promise<WorkflowRunPreview> {
  const rows: Row[] = [];
  const permits = (tool: string) => !allowed || allowed.has(tool);
  const route = routeReader(host, actor, allowed);
  const resolve = async () => (await host.promptTemplateOwner({ ...actor, transport: "mcp" }, false)).service.selectionReader();
  let prompts: ReturnType<typeof resolve> | undefined;
  let inspect: Promise<ResolveScript> | undefined;
  const pins = new Map<string, ReturnType<ResolveScript> | undefined>();
  const field = (key: string) => typeof setup[key] === "string" ? setup[key] : undefined;
  const binding = (value: unknown) => typeof value === "string" && value.startsWith("$setup.")
    ? field(value.slice(7)) : undefined;
  for (const node of graph.nodes) {
    const action = node.type === "foreach" ? node.action : node;
    const row: Row = { node: node.id, retry: node.retry };
    const unavailable: string[] = [];
    if (action.type === "script") {
      const { slug, pin } = action;
      const key = JSON.stringify([slug, pin?.scope, pin?.revision, pin?.version, pin?.sourceHash]);
      if (!pins.has(key) && permits("script_get")) {
        try {
          inspect ??= scripts.previewResolver(actor);
          pins.set(key, (await inspect)(slug, pin));
        } catch {
          pins.set(key, undefined);
        }
      }
      const script = pins.get(key);
      if (!script) unavailable.push("Script " + slug);
      else {
        const { manifest, revision, scope } = script;
        row.script = { slug, scope, revision, pinned: !!pin, version: manifest.version, sourceHash: manifest.sourceHash };
        try {
          checkWorkflowCapabilities(manifest, !!pin?.revision, action.inference === "bounded");
        } catch {
          unavailable.push("Script capabilities");
        }
        if (manifest.services) {
          const { actions, objectVersion } = manifest.services;
          const name = action.args?.action;
          const dynamic = typeof name === "string" && name.startsWith("$");
          const method = actions.find(item => item.name === name && item.expose?.includes("workflow"));
          row.service = { action: method?.name, objectVersion };
          if (script.inactive) unavailable.push("Inactive service revision");
          else if (!pin?.revision || (!method && !dynamic) || (objectVersion !== undefined) !== (action.args?.key !== undefined)) {
            unavailable.push("Service action");
          }
        }
        row.tools = [...manifest.capabilities.tools ?? []];
        if (manifest.capabilities.decisions) row.tools.push("decisions_invoke");
        if (manifest.capabilities.scripts) row.tools.push("script_run");
        row.runtimeModel = !!(manifest.capabilities.agentPrompt || manifest.capabilities.decisions);
        if (!permits("script_run")) unavailable.push("Script execution");
        // Only the owner's stock adapters define these arguments as
        // prompt/selector references. A custom script can use them as data.
        if (scope === "builtin" && row.runtimeModel) {
          row.template = binding(action.args?.template);
          row.selector = binding(action.args?.selector);
        }
      }
    } else if (action.type === "agent_turn") {
      const { template, selector } = action.setupBindings ?? {};
      row.template = template ? field(template) : action.template;
      row.literal = action.prompt !== undefined;
      row.selector = selector ? field(selector) : action.selector;
      row.worker = action.target?.agent ?? factoryAgent(action.selection?.worker);
      if (!permits("routing_rule_test")) unavailable.push("Model route");
      else {
        row.route = await route(action, row.selector);
        if (!row.route) unavailable.push("Model route");
      }
    } else if (action.type === "tool") row.tools = [action.name];
    else if (action.type === "decision") row.tools = ["decisions_invoke"];
    else continue;
    if (row.template) {
      if (permits("prompt_template_render")) {
        try {
          prompts ??= resolve();
          row.prompt = await (await prompts)(row.template);
        } catch { /* Do not expose owner lookup failures. */ }
      }
      if (!row.prompt) unavailable.push("Prompt " + row.template);
    }
    row.denied = row.tools?.filter(name => !permits(name));
    if (unavailable.length) row.unavailable = unavailable;
    rows.push(row);
  }
  return { rows, incomplete: graph.nodes.some(node => node.type === "sub_workflow") };
}
