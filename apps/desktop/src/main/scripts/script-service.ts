import type { ScriptServiceRequest, ScriptServiceResponse } from "@pwragent/shared/script-services";
import { ScriptServicesController, type ActionSession } from "./script-services";
import { ModelStartRefused } from "@pwragent/owner-core/ordered-model-dispatch";
import { withModelProviderSlot } from "../model-provider-slot";
import { parseFactorySelection, parseTurnRouteContext, type TurnRouteDecision } from "@pwragent/shared/turn-routing";
import type { WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowConnector } from "@pwragent/shared/workflow-setup";
import { pinnedConnectors } from "./script-connectors";
import { randomUUID } from "node:crypto";
import {
  defineScript, ScriptRegistry, scriptObject, scriptSlug, type SelectedScript,
} from "@pwragent/owner-core/script-registry";
import { scriptScope, type ScriptCaller } from "@pwragent/owner-core/script-runtime";
import type { AutomationRecord } from "@pwragent/owner-core/automation-storage";
import type { AutomationAgentAssignment, AutomationScriptBinding } from "@pwragent/shared/contracts/automations";
import type { ScriptData, ScriptDefinition, ScriptPin, ScriptPrompt, ScriptRunRecord } from "@pwragent/shared/scripts";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { hasAcpStructuredHelper } from "../app-server/acp-structured-generation";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { scriptDeclared, scriptRequestAllowed } from "./script-access";
import type { ScriptHandler, ScriptOperation } from "../agent-tools/pwragent-script-agent-tools";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { cursorProject, manageScript, repositoryProject, scriptRunStore } from "./script-management";
import { resolveActiveProfileDir, resolvePwragentRoot } from "../profile";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { getScriptStorage } from "../storage/desktop-script-storage";
import { ScriptFileStore } from "./script-file-store";
import { FORGE_PR_READ_OPERATIONS } from "../pr-status/forge-pr-tool-contract";
import { FORGE_READ_OPERATIONS } from "../pr-status/forge-tool-contract";
import { CiReadCache, mergeCiVerdict } from "./ci-read-cache";
import { memoryConsolidate } from "./memory-consolidation-scripts";
import { builtinScripts } from "./builtin-scripts";
import { scriptWorkbench } from "./script-workbench";
import { compileScript } from "./script-worker";
import type { ScriptJournal } from "../workflows/workflow-script-journal";
import { checkWorkflowCapabilities } from "./script-steps";
import { runScript, runScriptFixture } from "./script-runner";

type Host = Pick<DesktopBackendRegistry, "assignedAgents" | "getThreadAgentMetadata" | "resolveThreadFileAccessRoots"
  | "currentTurnInputSource" | "turnRouting" | "isResearchDecisionsReady"
  | "resolveAgentCallerExecutionMode" | "callScriptTool" | "generateStructuredObject" | "generateScriptAcpAnswer">
  & Partial<Pick<DesktopBackendRegistry, "getProviderConcurrencyScheduler" | "onProviderConcurrencyAdmitted" | "getActiveTurnForThread">>;
type Actor = AutomationAgentAssignment & { turnId?: string };

type ForgeContext = {
  feedbackRevision?: string;
  project: string;
  repository: { host: string; provider: "github" | "gitlab"; owner: string; repo: string };
};

export const forgeReads: ReadonlySet<string> = new Set([...FORGE_PR_READ_OPERATIONS, ...FORGE_READ_OPERATIONS]);

function selectsRevision(args: ScriptData) {
  return args.revision !== undefined || args.version !== undefined;
}

function fixtureCaller(args: ScriptData, script: ScriptDefinition): ScriptCaller {
  function mock(stubs: unknown, name: string) {
    const values = scriptObject(stubs ?? {});
    if (!Object.hasOwn(values, name)) throw new Error("Missing script fixture: " + name);
    return values[name];
  }
  return {
    project: "fixture",
    decisionsAvailable: () => args.mockDecisions !== undefined,
    select: async () => mock(args.mockTools, "routing_rule_test"),
    tool: async (name, params) => {
      if (!scriptDeclared(script.manifest.capabilities, name, params, selectsRevision(args))) {
        throw new ScriptToolError("CAPABILITY_DENIED");
      }
      return mock(args.mockTools, name);
    },
    decision: async (spec) => mock(args.mockDecisions, String(spec.decisionId ?? "classify")),
    prompt: async () => {
      if (typeof args.mockPrompt !== "string") throw new Error("Missing script prompt fixture");
      return args.mockPrompt;
    },
  };
}

// The workbench, scheduler and workflow service share the owner's listener and per-key queue.
const controllers = new WeakMap<Host, ScriptServicesController>();

export class ScriptService {
  private readonly ciHistory = new CiReadCache();
  private readonly borrowedPrompts = new Map<string, Promise<void>>();
  readonly supportsWorkflowPins = true;

  constructor(
    private readonly host: Host,
    private readonly registry = new ScriptRegistry(
      getScriptStorage(), new ScriptFileStore(resolvePwragentRoot(), resolveActiveProfileDir()),
      builtinScripts, compileScript,
    ),
  ) {}

  private controller() {
    let controller = controllers.get(this.host);
    if (!controller) {
      controller = new ScriptServicesController(this.registry, (actor, surface, destroying) =>
        this.location(actor, "script_run", destroying ? ["script_get", "script_delete"]
          : surface === "mcp" ? ["script_action_call"] : surface === "owner" ? ["script_get"] : []),
      (script, project, actor, args, signal, actionSession) =>
        this.execute(script, project, actor, args, signal, { pinned: true, actionSession }));
      controllers.set(this.host, controller);
    }
    return controller;
  }

  async startServices() {
    if (this.registry.store.services) await this.controller().start();
  }

  stopServices() {
    controllers.get(this.host)?.stop();
    controllers.delete(this.host);
  }

  async services(actor: AutomationAgentAssignment, request: ScriptServiceRequest, expectedProject?: string): Promise<ScriptServiceResponse> {
    const owner = { backend: actor.backend, threadId: actor.threadId };
    return this.controller().manage(owner, request, expectedProject);
  }

  private async location(actor: Actor, operation: ScriptOperation = "script_run", required: ScriptOperation[] = []) {
    const { backend, threadId } = actor;
    const roots = await this.host.resolveThreadFileAccessRoots(backend, threadId);
    const [root] = roots;
    const mode = await this.host.resolveAgentCallerExecutionMode({ backend, threadId, turnId: actor.turnId });
    if (!isThreadExecutionMode(mode) || !await this.host.getThreadAgentMetadata({ backend, threadId })) {
      throw new Error("Expected an authorized Agent thread");
    }
    const allowed = this.host.assignedAgents?.store.tools(actor, { liveAssignment: true });
    if (allowed && (!allowed.includes(operation) || required.some(name => !allowed.includes(name))
      || ((operation === "script_copy" || operation === "script_restore") && !allowed.includes("script_upsert"))
      || ((operation === "script_copy" || operation === "script_action_list") && !allowed.includes("script_get")))) {
      throw new Error("Tool outside assigned role");
    }
    const author = buildThreadIdentityKey(backend, threadId);
    const canShare = !allowed && !checkAgentAccessRequest(mode, { executionMode: "full-access" });
    return { roots, root, mode, project: root ?? JSON.stringify([backend, threadId]), access: { author, canShare } };
  }

  desktop(host: DesktopBackendRegistry, request: import("@pwragent/shared/script-workbench").ScriptWorkbenchRequest) {
    return scriptWorkbench({
      host, registry: this.registry, handle: this.handle, locate: (actor, operation) => this.location(actor, operation),
      services: (actor, action, project) => this.services(actor, action, project),
    }, request);
  }

  readonly handle: ScriptHandler = async (operation, args, context) => {
    if (operation === "script_action_call") {
      return { value: await this.controller().call(context,
        { ...args, op: "call" } as Extract<ScriptServiceRequest, { op: "call" }>, "mcp", context.signal) };
    }
    const { root, project, access } = await this.location(context, operation);
    context.signal?.throwIfAborted();
    switch (operation) {
      case "script_action_list": {
        if (args.scope !== "agent" && args.scope !== "profile") throw new Error("Expected managed script scope");
        const script = this.registry.get(args.slug, root, { scope: args.scope }, access);
        const services = script.manifest.services;
        return {
          slug: script.manifest.slug, scope: script.scope, revision: script.revision, objectVersion: services?.objectVersion,
          actions: services?.actions.filter(action => action.expose?.includes("mcp")) ?? [],
        };
      }
      case "script_runs": {
        if (args.scope === "repository") {
          if (!root) throw new Error("Expected an authorized workspace");
          const slug = scriptSlug(args.slug);
          return this.registry.store.runs(scriptScope(repositoryProject(this.registry, root, slug), slug));
        }
        const script = this.registry.runIdentity(args, root, access);
        return this.registry.store.runs(scriptScope(cursorProject(this.registry, project, context, script), script.manifest.slug));
      }
      case "script_test": {
        if (args.source !== undefined && (typeof args.source !== "string" || args.version !== undefined
          || args.scope !== undefined || args.sourceHash !== undefined || args.revision !== undefined)) {
          throw new Error("Inline tests cannot select a published revision");
        }
        const script = typeof args.source === "string"
          ? defineScript({ ...args, slug: args.slug ?? "fixture" }, args.source)
          : this.registry.get(args.slug, root, args, access, true);
        return runScriptFixture(script, scriptObject(args.input ?? {}), fixtureCaller(args, script), context.signal);
      }
      case "script_run":
        return this.execute(this.registry.get(args.slug, root, args, access, true), project, context,
          scriptObject(args.input ?? {}), context.signal, { pinned: selectsRevision(args) });
      default:
        return manageScript(this.registry, operation, args, root, access);
    }
  };

  async previewResolver(actor: Actor) {
    const { root, access } = await this.location(actor, "script_get");
    return (slug: string, pin?: ScriptPin) => {
      const { scope, revision, manifest } = this.registry.get(slug, root, pin, access, true);
      const inactive = !!manifest.services && this.registry.get(slug, root, { scope }, access).revision !== revision;
      return { scope, revision, manifest, inactive };
    };
  }

  async connectors(actor: Actor, nodes: WorkflowNode[], selection: () => Promise<string[]>): Promise<WorkflowConnector[]> {
    if (!nodes.length) return [];
    const resolve = await this.previewResolver(actor).catch(() => undefined);
    return pinnedConnectors(nodes, (slug, pin) => resolve?.(slug, pin).manifest,
      selection, () => this.host.assignedAgents?.store.tools(actor, { liveAssignment: true }));
  }

  async workflow(
    actor: Actor, slug: string, input: ScriptData, signal: AbortSignal, pin?: ScriptPin,
    reportSpend?: ScriptCaller["reportSpend"],
    forge?: ForgeContext,
    reportPrompt?: (receipt: import("@pwragent/shared/prompt-template").PromptReceipt) => void,
    reportRoute?: (decision: TurnRouteDecision) => void,
    capabilityFree = false,
    journal?: ScriptJournal,
  ) {
    const location = await this.location(actor);
    signal.throwIfAborted();
    if ((pin || reportSpend) && !pin?.revision) throw new Error("Expected an exact workflow script pin");
    if (forge) {
      const { project, repository } = forge;
      if (!repository || !["github", "gitlab"].includes(repository.provider)
        || [project, repository.host, repository.owner, repository.repo].some(value => typeof value !== "string" || !value.trim())) {
        throw new Error("Missing Forge event project or repository");
      }
    }
    const project = forge?.project ?? location.project;
    // A Forge binding identifies an event. It cannot grant file access.
    const root = forge ? location.roots.find(path => path === project) : location.root;
    const script = this.registry.get(slug, root, pin, location.access, true);
    const { decisions, tools } = script.manifest.capabilities;
    if (capabilityFree && (!pin?.revision || Object.values(script.manifest.capabilities).some(value =>
      Array.isArray(value) ? value.length : !!value))) throw new Error("Message scripts must have no capabilities");
    const grants = journal?.recovering ? this.host.assignedAgents?.store.tools(actor, { liveAssignment: true }) : undefined;
    if (grants && ((decisions && !grants.includes("decisions_invoke"))
      || (script.manifest.capabilities.scripts && !grants.includes("script_run"))
      || tools?.some(name => !grants.includes(name)))) throw new ScriptToolError("CAPABILITY_DENIED");
    checkWorkflowCapabilities(script.manifest, !!journal, !!reportSpend);
    if (script.manifest.services) {
      if (!pin?.revision || (script.scope !== "agent" && script.scope !== "profile")
        || capabilityFree || project !== location.project
        || Object.keys(input).some(key => !["action", "key", "args"].includes(key))) {
        throw new Error("Expected a pinned workflow service action in this project");
      }
      return this.controller().call(actor, {
        ...input, op: "call", slug, scope: script.scope, revision: pin.revision,
      } as Extract<ScriptServiceRequest, { op: "call" }>, "workflow", signal, undefined,
      async (service, current, caller, args, abort, actionSession) => {
        if (current !== project) throw new Error("Workflow project changed");
        const record = await this.execute(service, project, caller, args, abort,
          { workflow: true, pinned: true, forge, reportSpend, reportRoute, actionSession });
        record.prompts?.forEach(receipt => reportPrompt?.(receipt));
        // The workflow receipt is absolute. Only the final execution may release
        // the step reservation, and only when neither execution used inference.
        if (!actionSession.inferenceUsed && (args.action !== "$migrate" || record.status !== "succeeded")) {
          reportSpend?.({ measuredMicros: 0, tokens: 0, estimatedMicros: 0 });
        }
        if (!reportPrompt && record.prompts?.some(p => p.skipped)) throw new Error("Missing required script evidence");
        return record;
      });
    }
    // Carry the owner-observed digest through copies and retries independently
    // of the graph's editable arguments. Manual runs have no admitted revision.
    if (forge?.feedbackRevision && script.scope === "builtin" && slug === "pr-review-screen") {
      input = { ...input, feedbackRevision: forge.feedbackRevision };
    }
    journal?.bind(script.revision, project, input);
    const execute = () => this.execute(script, project, actor, input, signal, {
      workflow: true, pinned: !!pin?.revision, forge, journal, reportRoute, nestedBudget: journal?.nestedBudget,
      reportSpend: reportSpend && (usage => {
        reportSpend(usage);
        journal?.admitted();
      }),
    });
    const result = script.scope === "builtin" && slug === "pr-ci-classify"
      ? await this.ciHistory.classify(cursorProject(this.registry, project, actor, script), signal, execute, input)
      : await execute();
    result.prompts?.slice(journal?.publishedPrompts ?? 0).forEach(receipt => reportPrompt?.(receipt));
    if (!journal && !result.agentPromptCount && !result.decisionCallCount) {
      reportSpend?.({ measuredMicros: 0, tokens: 0, estimatedMicros: 0 });
    }
    if (result.status !== "succeeded" && result.status !== "no_op") throw new Error("Workflow script failed");
    if (!reportPrompt && result.prompts?.some(p => p.skipped)) throw new Error("Missing required script evidence");
    return result.result;
  }

  async bind(actor: Actor, binding: AutomationScriptBinding): Promise<AutomationScriptBinding> {
    if (binding.executionMode !== "script") return binding;
    const { root, access } = await this.location(actor);
    const script = this.registry.get(binding.scriptSlug, root, { scope: binding.scriptScope }, access);
    if (script.manifest.services) throw new Error("Use a pinned workflow action for service scripts");
    compileScript(script);
    return { ...binding, scriptScope: script.scope, scriptRevision: script.revision };
  }

  async automate(record: AutomationRecord, signal: AbortSignal) {
    const { root, project, access } = await this.location(record);
    const script = this.registry.get(record.scriptSlug, root, { scope: record.scriptScope }, access);
    if (record.scriptRevision !== script.revision) throw new Error("Rebind the changed script");
    // Keep the published manifest intact for revision quarantine.
    return this.execute(script, project, record, scriptObject(record.scriptInput ?? {}),
      signal, { profile: record.executionProfile, runTimeoutMs: record.runTimeoutMs, pinned: true });
  }

  private execute(
    script: SelectedScript, project: string, actor: Actor, input: ScriptData,
    signal?: AbortSignal,
    { profile, workflow, forge, runTimeoutMs, reportSpend, reportRoute, pinned, actionSession, parentRunId, journal, nestedBudget = { remaining: 8 } }: {
      journal?: ScriptJournal;
      reportRoute?: (decision: TurnRouteDecision) => void;
      pinned?: boolean;
      actionSession?: ActionSession;
      parentRunId?: string;
      nestedBudget?: { remaining: number };
      reportSpend?: ScriptCaller["reportSpend"];
      profile?: AutomationRecord["executionProfile"]; workflow?: boolean; forge?: ForgeContext; runTimeoutMs?: number;
    } = {},
  ): Promise<ScriptRunRecord> {
    if (script.manifest.services && !actionSession) throw new Error("Use a declared script action");
    actionSession?.guard();
    const context = { backend: actor.backend, threadId: actor.threadId, turnId: actor.turnId ?? randomUUID() };
    // Derive identity and provenance on the owner. Script input can name a
    // selector, never impersonate the operator, a project or a transport.
    const provenance = workflow ? "workflow" : actor.turnId
      ? this.host.currentTurnInputSource?.(context) ?? "unknown" : "automation";
    const routes: TurnRouteDecision[] = [];
    const report = (decision: TurnRouteDecision) => {
      if (signal?.aborted) return;
      routes.push(structuredClone(decision));
      reportRoute?.(decision);
    };
    const route = (spec: ScriptData, stepKind: "prompt" | "handoff") => {
      const fallback = stepKind === "handoff" || hasAcpStructuredHelper(actor.backend) ? actor.backend : "codex";
      return parseTurnRouteContext(Object.fromEntries(Object.entries({
        callerKind: "script", role: spec.role, stepKind, provenance, selector: spec.selector,
        projectKey: project.startsWith("[") ? undefined : "directory:" + project,
        backend: spec.backend ?? profile?.backend ?? fallback,
        model: spec.model ?? profile?.model, reasoningEffort: spec.reasoningEffort ?? profile?.reasoningEffort,
        serviceTier: spec.serviceTier ?? (stepKind === "handoff" ? profile?.serviceTier : undefined),
      }).filter(([, value]) => value !== undefined)));
    };
    const select = async (spec: ScriptData, stepKind: "prompt" | "handoff") => {
      const request = route(spec, stepKind);
      const routing = this.host.turnRouting;
      if (spec.selection !== undefined && !routing) throw Error("Script routing unavailable");
      const selection = spec.selection === undefined
        ? routing?.groupSelection?.(request) : parseFactorySelection(spec.selection, spec);
      const decision = selection
        ? await routing!.admitSelection({ context: request, selection, report }, actor.threadId)
        : await routing?.test(request, undefined, true);
      if (decision?.diagnostics.length) throw new Error(decision.diagnostics.join(" "));
      const { backend, model, reasoningEffort, serviceTier, apiKeyId, authProfileId } = decision?.effective ?? request;
      if (apiKeyId || authProfileId || (stepKind === "prompt" && serviceTier)) {
        throw new Error("Unsupported script model credentials or service tier");
      }
      if (spec.selector && (!decision || (stepKind === "prompt" && !model))) {
        throw new Error("Select an available model for this helper");
      }
      return { backend, model, reasoningEffort, serviceTier };
    };
    const tool = async (name: string, args: ScriptData, abort: AbortSignal) => {
      actionSession?.guard();
      if (name === "call_mcp_tool" && ((workflow && !pinned)
        || !scriptDeclared(script.manifest.capabilities, name, args, pinned))) {
        throw new ScriptToolError("CAPABILITY_DENIED");
      }
      let handoff;
      if (name === "handoff_task" || name === "workflow_task_start") {
        if (args.selection !== undefined) {
          parseFactorySelection(args.selection, args);
          handoff = route(args, "handoff");
        } else if (args.selector !== undefined || args.role !== undefined) {
          const { selector, role, ...task } = args;
          const request = route(args, "handoff");
          const profile = this.host.turnRouting?.groupSelection?.(request);
          if (profile) {
            // Keep the original predicates in owner context. Do not flatten
            // a live group into an explicit override from an earlier preview.
            handoff = request;
            for (const key of ["backend", "model", "reasoningEffort", "serviceTier"]) delete task[key];
            args = { ...task, selection: parseFactorySelection(profile, task) };
          } else {
            const selected = await select({ ...task, selector, role }, "handoff");
            args = { ...task, ...Object.fromEntries(Object.entries(selected).filter(([, value]) => value !== undefined)) };
          }
        }
      }
      if (forge && forgeReads.has(name)) args = { ...args, repository: forge.repository };
      abort.throwIfAborted();
      // SelectedScript is a verified wrapper, not the original built-in object.
      const readThrough = script.scope === "builtin" && script.manifest.slug === "pr-ci-evidence"
        ? this.ciHistory.reader(name, args, JSON.stringify([project, actor.backend, actor.threadId])) : undefined;
      if (actionSession) await actionSession.authorize();
      return this.host.callScriptTool(context, name, args, abort, {
        capabilities: script.manifest.capabilities, profile, readThrough,
        ...(args.selection !== undefined ? { scriptRouting: {
          context: handoff, provenance, projectKey: project.startsWith("[") ? undefined : "directory:" + project, report,
        } } : {}),
        scriptProject: name.startsWith("prompt_template_") ? forge?.project : undefined,
      });
    };
    const merge = script.scope === "builtin" && script.manifest.slug === "pr-ci-classify" ? mergeCiVerdict : undefined;
    // Return the verified revision even when the memory plan must stay out of script history.
    const store = script.source === memoryConsolidate.source && script.manifest.slug === memoryConsolidate.manifest.slug
      ? undefined : scriptRunStore(this.registry.store, script.manifest, script.revision, merge, journal?.recovering, actionSession?.store);
    return runScript(script, input, {
      workflow, reportSpend, parentRunId, routes, deferPromptAdmission: true,
      workflowInferenceUsed: actionSession?.inferenceUsed,
      nested: async (spec, parent, abort) => {
        if (nestedBudget.remaining-- <= 0 || (profile?.toolAllowlist?.length && !profile.toolAllowlist.includes("script_run"))) {
          throw new ScriptToolError("CAPABILITY_DENIED");
        }
        const location = await this.location(actor);
        abort.throwIfAborted();
        const root = forge ? location.roots.find(path => path === forge.project) : location.root;
        if ((forge && !root) || (!forge && project !== location.project)) throw new ScriptToolError("CAPABILITY_DENIED");
        const child = this.registry.get(spec.slug, root, spec, location.access, true);
        const ceiling = script.manifest.capabilities;
        const requested = child.manifest.capabilities;
        // A nested call cannot open another model, delegate, write a cursor,
        // or acquire a tool. Only the parent's declared Forge reads may pass.
        if (requested.agentPrompt || requested.decisions || requested.kv
          || requested.tools?.some(name =>
            !ceiling.tools?.includes(name) || !forgeReads.has(name) || name === "download_ci_artifact")) {
          throw new ScriptToolError("CAPABILITY_DENIED");
        }
        const record = await this.execute(child, project, actor, scriptObject(spec.input ?? {}), abort,
          { parentRunId: parent, nestedBudget, profile, workflow, forge });
        if (record.status !== "succeeded" && record.status !== "no_op") throw new Error("Nested script failed");
        return record.result;
      },
      project: cursorProject(this.registry, project, actor, script),
      // The gateway is a transport. Check the underlying tool against its
      // qualified name in scriptRequestAllowed before forwarding the call.
      toolAllowlist: profile?.toolAllowlist?.length ? [...profile.toolAllowlist, "call_mcp_tool"] : undefined,
      tool,
      decisionsAvailable: async () => {
        const mode = await this.host.resolveAgentCallerExecutionMode(context);
        return scriptRequestAllowed(mode, "decisions_invoke", {}, profile, undefined, script.manifest.capabilities,
          this.host.assignedAgents?.store.tools(context, { liveAssignment: true })) && await this.host.isResearchDecisionsReady();
      },
      decision: (args, abort) => tool("decisions_invoke", args, abort),
      select: async (spec, abort) => {
        const step = spec.stepKind ?? "prompt";
        if (step !== "prompt" && step !== "handoff") throw new Error("Invalid script step");
        const selection = spec.selection === undefined ? undefined : parseFactorySelection(spec.selection, spec);
        const result = await tool("routing_rule_test", {
          context: route(spec, step), ...(selection ? { selection } : {}),
        }, abort);
        const preview = scriptObject(result);
        if (!Array.isArray(preview.diagnostics) || (!selection && preview.diagnostics.length)) throw new Error("Script routing unavailable");
        return { ...preview, provenance };
      },
      prompt: async (spec, abort, remainingMs, admit) => {
        const deadline = performance.now() + remainingMs;
        const request = route(spec, "prompt");
        const routing = this.host.turnRouting;
        const selection = spec.selection ?? routing?.groupSelection?.(request);
        const call = async (selected: Partial<ScriptPrompt>) => {
          if (actionSession) await actionSession.authorize();
          abort.throwIfAborted();
          const timeoutMs = Math.floor(deadline - performance.now());
          if (timeoutMs <= 0) throw Error("Script deadline exceeded");
          return this.prompt({ ...spec, ...selected }, project, abort, timeoutMs, admit, !!selection);
        };
        if (!selection || !routing) return call(await select(spec, "prompt"));

        const tags = { callerKind: "script", stepKind: "prompt" };
        const { backend } = await routing.prepareSelection(tags, request, selection, report);
        // A synchronous tool call holds the caller open. Borrow only the
        // matching active turn's slot, and leave release to that turn.
        const callerKey = buildThreadIdentityKey(backend, actor.threadId);
        const callerSlot = () => !workflow && !!actor.turnId && actor.backend === backend
          && this.host.getActiveTurnForThread?.(actor)?.turnId === actor.turnId
          && this.host.getProviderConcurrencyScheduler?.().isThreadInFlight(backend, callerKey);
        const borrowed = callerSlot();
        const run = () => routing.startSelected(tags, actor.threadId, abort, async () => {
          const location = await this.location(actor);
          abort.throwIfAborted();
          const root = forge ? location.roots.find(path => path === project) : location.root;
          if (forge ? !root : location.project !== project) throw new ScriptToolError("CAPABILITY_DENIED");
          const current = this.registry.get(script.manifest.slug, root,
            { scope: script.scope, revision: script.revision }, location.access, true);
          if (!current.manifest.capabilities.agentPrompt) throw new ScriptToolError("CAPABILITY_DENIED");
          const selected = await routing.route({ backend, threadId: actor.threadId, routing: tags }, {});
          if (selected.routedApiKeyId || selected.serviceTier || !selected.model) throw Error("Unsupported prompt route");
          if (borrowed && !callerSlot()) throw new ScriptToolError("CAPABILITY_DENIED");
          return call({ backend, ...selected });
        });
        if (borrowed) {
          // Concurrent tool calls on one turn share a single reservation.
          const previous = this.borrowedPrompts.get(callerKey);
          const done = Promise.withResolvers<void>();
          this.borrowedPrompts.set(callerKey, done.promise);
          try {
            await previous;
            return await run();
          } finally {
            if (this.borrowedPrompts.get(callerKey) === done.promise) this.borrowedPrompts.delete(callerKey);
            done.resolve();
          }
        }
        if (!this.host.getProviderConcurrencyScheduler || !this.host.onProviderConcurrencyAdmitted) {
          throw Error("Prompt capacity unavailable");
        }
        return withModelProviderSlot({
          getProviderConcurrencyScheduler: () => this.host.getProviderConcurrencyScheduler!(),
          onProviderConcurrencyAdmitted: fn => this.host.onProviderConcurrencyAdmitted!(fn),
        }, backend, randomUUID(), abort, run);
      },
    }, store, signal, runTimeoutMs, journal)
      .then((record) => ({ ...record, revision: script.revision, sourceHash: script.manifest.sourceHash }));
  }

  private async prompt(spec: ScriptPrompt, project: string, signal: AbortSignal, timeoutMs: number,
    admit?: Parameters<ScriptCaller["prompt"]>[3], exact = false) {
    const backend = spec.backend ?? "codex";
    if ((backend !== "codex" && !hasAcpStructuredHelper(backend)) || (spec.cwd && spec.cwd !== project)) {
      throw new Error("Expected a supported data-only helper and the current project");
    }
    signal.throwIfAborted();
    assertDesktopProviderAutomationAllowed({ provider: backend, callerOrigin: "automation" });
    const release = admit?.();
    const limit = spec.maxTokens ?? 1024;
    const request = {
      signal,
      ...(exact ? { requireExactModel: true } : {}),
      turnTimeoutMs: timeoutMs,
      system: "Answer in the text field using at most " + limit + " tokens.",
      prompt: spec.prompt, model: spec.model, reasoningEffort: spec.reasoningEffort,
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    };
    let response;
    try {
      response = backend === "codex"
        ? await this.host.generateStructuredObject({ ...request, helper: "automation_prompts", disableExecution: true, timeoutMs })
        : await this.host.generateScriptAcpAnswer({ ...request, backend, maxOutputChars: limit + 128 });
      if (exact && backend === "codex" && response.status === "unavailable"
        && response.reason === "configured_helper_model_unavailable"
        && response.helperTurnId === undefined && response.tokenUsage === undefined) {
        throw new ModelStartRefused("model_unavailable");
      }
    } catch (error) {
      if (error instanceof ModelStartRefused && release) release();
      throw error;
    }
    signal.throwIfAborted();
    if (response.status !== "ok") throw new Error("Script helper unavailable");
    const { text } = scriptObject(response.object);
    // The structured helper has no tokenizer API. UTF-8 bytes bound returned tokens conservatively.
    if (typeof text !== "string" || Buffer.byteLength(text) > limit) throw new Error("Script prompt output limit");
    return text;
  }
}
