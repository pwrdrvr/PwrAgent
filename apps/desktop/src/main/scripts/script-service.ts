import { randomUUID } from "node:crypto";
import {
  defineScript, ScriptRegistry, scriptObject, scriptRevision, type SelectedScript,
} from "@pwragent/owner-core/script-registry";
import { scriptScope, type ScriptCaller } from "@pwragent/owner-core/script-runtime";
import type { AutomationRecord } from "@pwragent/owner-core/automation-storage";
import type { AutomationAgentAssignment, AutomationScriptBinding } from "@pwragent/shared/contracts/automations";
import type { ScriptData, ScriptDefinition, ScriptPin, ScriptPrompt } from "@pwragent/shared/scripts";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { hasAcpStructuredHelper } from "../app-server/acp-structured-generation";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { scriptDeclared } from "./script-access";
import type { ScriptHandler, ScriptOperation } from "../agent-tools/pwragent-script-agent-tools";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { manageScript, scriptRunStore } from "./script-management";
import { resolveActiveProfileDir, resolvePwragentRoot } from "../profile";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { getScriptStorage } from "../storage/desktop-script-storage";
import { ScriptFileStore } from "./script-file-store";
import { builtinScripts } from "./builtin-scripts";
import { compileScript } from "./script-worker";
import { runScript } from "./script-runner";

type Host = Pick<DesktopBackendRegistry, "assignedAgents" | "getThreadAgentMetadata" | "resolveThreadFileAccessRoots"
  | "resolveAgentCallerExecutionMode" | "callScriptTool" | "generateStructuredObject" | "generateScriptAcpAnswer">;
type Actor = AutomationAgentAssignment & { turnId?: string };

function cursorProject(project: string, actor: Actor, script: Pick<SelectedScript, "scope" | "manifest">): string {
  if (script.scope === "agent") return JSON.stringify(["agent", project, buildThreadIdentityKey(actor.backend, actor.threadId)]);
  if (script.scope === "repository") return JSON.stringify(["repository", project]);
  // list_todos belongs to one Agent thread even in a shared checkout.
  return script.manifest.slug === "stale-todo-sweeper" ? JSON.stringify([project, actor.backend, actor.threadId]) : project;
}

function fixtureCaller(args: ScriptData, script: ScriptDefinition): ScriptCaller {
  function mock(stubs: unknown, name: string) {
    const values = scriptObject(stubs ?? {});
    if (!Object.hasOwn(values, name)) throw new Error("Missing script fixture: " + name);
    return values[name];
  }
  return {
    project: "fixture",
    tool: async (name, params) => {
      if (!scriptDeclared(script.manifest.capabilities, name, params)) throw new ScriptToolError("CAPABILITY_DENIED");
      return mock(args.mockTools, name);
    },
    decision: async (spec) => mock(args.mockDecisions, String(spec.decisionId ?? "classify")),
    prompt: async () => {
      if (typeof args.mockPrompt !== "string") throw new Error("Missing script prompt fixture");
      return args.mockPrompt;
    },
  };
}

export class ScriptService {
  readonly supportsWorkflowPins = true;

  constructor(
    private readonly host: Host,
    private readonly registry = new ScriptRegistry(
      getScriptStorage(), new ScriptFileStore(resolvePwragentRoot(), resolveActiveProfileDir()),
      builtinScripts, compileScript,
    ),
  ) {}

  private async location(actor: Actor, operation: ScriptOperation = "script_run") {
    const { backend, threadId } = actor;
    const [root] = await this.host.resolveThreadFileAccessRoots(backend, threadId);
    const mode = await this.host.resolveAgentCallerExecutionMode({ backend, threadId, turnId: actor.turnId });
    if (!isThreadExecutionMode(mode) || !await this.host.getThreadAgentMetadata({ backend, threadId })) {
      throw new Error("Expected an authorized Agent thread");
    }
    const allowed = this.host.assignedAgents?.store.tools(actor);
    if (allowed && (!allowed.includes(operation)
      || ((operation === "script_copy" || operation === "script_restore") && !allowed.includes("script_upsert"))
      || (operation === "script_copy" && !allowed.includes("script_get")))) {
      throw new Error("Tool outside assigned role");
    }
    const author = buildThreadIdentityKey(backend, threadId);
    const canShare = !allowed && !checkAgentAccessRequest(mode, { executionMode: "full-access" });
    return { root, project: root ?? JSON.stringify([backend, threadId]), access: { author, canShare } };
  }

  readonly handle: ScriptHandler = async (operation, args, context) => {
    const { root, project, access } = await this.location(context, operation);
    context.signal?.throwIfAborted();
    switch (operation) {
      case "script_runs": {
        const script = this.registry.runIdentity(args, root, access);
        return this.registry.store.runs(scriptScope(cursorProject(project, context, script), script.manifest.slug));
      }
      case "script_test": {
        if (args.source !== undefined && (typeof args.source !== "string" || args.version !== undefined
          || args.scope !== undefined || args.sourceHash !== undefined || args.revision !== undefined)) {
          throw new Error("Inline tests cannot select a published revision");
        }
        const script = typeof args.source === "string"
          ? defineScript({ ...args, slug: args.slug ?? "fixture" }, args.source)
          : this.registry.get(args.slug, root, args, access, true);
        return runScript(script, scriptObject(args.input ?? {}), fixtureCaller(args, script), undefined, context.signal);
      }
      case "script_run":
        return this.execute(this.registry.get(args.slug, root, args, access, true), project, context,
          scriptObject(args.input ?? {}), context.signal);
      default:
        return manageScript(this.registry, operation, args, root, access);
    }
  };

  async workflow(actor: Actor, slug: string, input: ScriptData, signal: AbortSignal, pin?: ScriptPin) {
    const { root, project, access } = await this.location(actor);
    if (pin !== undefined && pin.revision === undefined && pin.version === undefined && pin.sourceHash === undefined) {
      throw new Error("Expected a workflow script pin");
    }
    const script = this.registry.get(slug, root, pin, access, true);
    const { agentPrompt, decisions, tools } = script.manifest.capabilities;
    if (agentPrompt || decisions || tools?.some((name) => name.startsWith("workflow_"))) {
      throw new Error("Workflow scripts must be deterministic");
    }
    signal.throwIfAborted();
    const result = await this.execute(script, project, actor, input, signal, undefined, true);
    if (result.status !== "succeeded" && result.status !== "no_op") throw new Error("Workflow script failed");
    return result.result;
  }

  async bind(actor: Actor, binding: AutomationScriptBinding): Promise<AutomationScriptBinding> {
    if (binding.executionMode !== "script") return binding;
    const { root, access } = await this.location(actor);
    const script = this.registry.get(binding.scriptSlug, root, {}, access);
    compileScript(script);
    return { ...binding, scriptRevision: scriptRevision(script.manifest) };
  }

  async automate(record: AutomationRecord, signal: AbortSignal) {
    const { root, project, access } = await this.location(record);
    const script = this.registry.get(record.scriptSlug, root, {}, access);
    if (record.scriptRevision !== scriptRevision(script.manifest)) throw new Error("Rebind the changed script");
    const timeoutMs = Math.min(script.manifest.timeoutMs, record.runTimeoutMs ?? Infinity);
    return this.execute({ ...script, manifest: { ...script.manifest, timeoutMs } },
      project, record, scriptObject(record.scriptInput ?? {}), signal, record.executionProfile);
  }

  private execute(
    script: SelectedScript, project: string, actor: Actor, input: ScriptData,
    signal?: AbortSignal, profile?: AutomationRecord["executionProfile"], workflow = false,
  ) {
    const context = { backend: actor.backend, threadId: actor.threadId, turnId: actor.turnId ?? randomUUID() };
    const tool = (name: string, args: ScriptData, abort: AbortSignal) =>
      this.host.callScriptTool(context, name, args, abort, { capabilities: script.manifest.capabilities, profile });
    return runScript(script, input, {
      workflow,
      project: cursorProject(project, actor, script),
      // The gateway is a transport. Check the underlying tool against its
      // qualified name in scriptRequestAllowed before forwarding the call.
      toolAllowlist: profile?.toolAllowlist?.length ? [...profile.toolAllowlist, "call_mcp_tool"] : undefined,
      tool,
      decision: (args, abort) => tool("decisions_invoke", args, abort),
      prompt: (spec, abort, remainingMs) => this.prompt(spec, project, abort, remainingMs),
    }, scriptRunStore(this.registry.store, script.manifest, script.revision), signal)
      .then((record) => ({ ...record, revision: script.revision, sourceHash: script.manifest.sourceHash }));
  }

  private async prompt(spec: ScriptPrompt, project: string, signal: AbortSignal, timeoutMs: number) {
    const backend = spec.backend ?? "codex";
    if ((backend !== "codex" && !hasAcpStructuredHelper(backend)) || (spec.cwd && spec.cwd !== project)) {
      throw new Error("Expected a supported data-only helper and the current project");
    }
    signal.throwIfAborted();
    assertDesktopProviderAutomationAllowed({ provider: backend, callerOrigin: "automation" });
    const limit = spec.maxTokens ?? 1024;
    const request = {
      signal,
      turnTimeoutMs: timeoutMs,
      system: "Answer in the text field using at most " + limit + " tokens.",
      prompt: spec.prompt, model: spec.model, reasoningEffort: spec.reasoningEffort,
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    };
    const response = backend === "codex"
      ? await this.host.generateStructuredObject({ ...request, helper: "automation_prompts", disableExecution: true, timeoutMs })
      : await this.host.generateScriptAcpAnswer({ ...request, backend, maxOutputChars: limit + 128 });
    signal.throwIfAborted();
    if (response.status !== "ok") throw new Error("Script helper unavailable");
    const { text } = scriptObject(response.object);
    // The structured helper has no tokenizer API. UTF-8 bytes bound returned tokens conservatively.
    if (typeof text !== "string" || Buffer.byteLength(text) > limit) throw new Error("Script prompt output limit");
    return text;
  }
}
