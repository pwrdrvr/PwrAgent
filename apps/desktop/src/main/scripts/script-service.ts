import { randomUUID } from "node:crypto";
import {
  defineScript, ScriptRegistry, scriptObject, scriptRevision, scriptSlug,
} from "@pwragent/owner-core/script-registry";
import { scriptScope, type ScriptCaller } from "@pwragent/owner-core/script-runtime";
import type { AutomationRecord } from "@pwragent/owner-core/automation-storage";
import type { AutomationAgentAssignment, AutomationScriptBinding } from "@pwragent/shared/contracts/automations";
import type { ScriptData, ScriptDefinition, ScriptPrompt } from "@pwragent/shared/scripts";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { hasAcpStructuredHelper } from "../app-server/acp-structured-generation";
import { scriptRequestAllowed } from "./script-access";
import type { ScriptHandler } from "../agent-tools/pwragent-script-agent-tools";
import { resolvePwragentRoot } from "../profile";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { getScriptStorage } from "../storage/desktop-script-storage";
import { ScriptFileStore } from "./script-file-store";
import { builtinScripts } from "./builtin-scripts";
import { compileScript } from "./script-worker";
import { runScript } from "./script-runner";

type Host = Pick<DesktopBackendRegistry, "getThreadAgentMetadata" | "resolveThreadFileAccessRoots"
  | "scriptMcpServers" | "resolveAgentCallerExecutionMode" | "callScriptTool" | "generateStructuredObject" | "generateScriptAcpAnswer">;
type Actor = AutomationAgentAssignment & { turnId?: string };

function cursorProject(project: string, actor: Actor, slug: string): string {
  // list_todos belongs to one Agent thread even in a shared checkout.
  return slug === "stale-todo-sweeper" ? JSON.stringify([project, actor.backend, actor.threadId]) : project;
}

function fixtureCaller(args: ScriptData): ScriptCaller {
  function mock(stubs: unknown, name: string) {
    const values = scriptObject(stubs ?? {});
    if (!Object.hasOwn(values, name)) throw new Error("Missing script fixture: " + name);
    return values[name];
  }
  return {
    project: "fixture",
    tool: async (name) => mock(args.mockTools, name),
    decision: async (spec) => mock(args.mockDecisions, String(spec.decisionId ?? "classify")),
    prompt: async () => {
      if (typeof args.mockPrompt !== "string") throw new Error("Missing script prompt fixture");
      return args.mockPrompt;
    },
  };
}

export class ScriptService {
  constructor(
    private readonly host: Host,
    private readonly registry = new ScriptRegistry(
      getScriptStorage(), new ScriptFileStore(resolvePwragentRoot()), builtinScripts, compileScript,
    ),
  ) {}

  private async location({ backend, threadId }: Actor) {
    if (!await this.host.getThreadAgentMetadata({ backend, threadId })) throw new Error("Expected an Agent thread");
    const [root] = await this.host.resolveThreadFileAccessRoots(backend, threadId);
    return { root, project: root ?? JSON.stringify([backend, threadId]) };
  }

  readonly handle: ScriptHandler = async (operation, args, context) => {
    const { root, project } = await this.location(context);
    switch (operation) {
      case "script_list": return this.registry.list(root);
      case "script_get": return this.registry.get(args.slug, root);
      case "script_upsert": return this.registry.upsert(args, root);
      case "script_delete":
        this.registry.delete(args.slug);
        return { deleted: true };
      case "script_runs": {
        const slug = scriptSlug(args.slug);
        return this.registry.store.runs(scriptScope(cursorProject(project, context, slug), slug));
      }
      case "script_test": {
        const script = typeof args.source === "string"
          ? defineScript({ ...args, slug: args.slug ?? "fixture" }, args.source)
          : this.registry.get(args.slug, root);
        return runScript(script, scriptObject(args.input ?? {}), fixtureCaller(args), undefined, context.signal);
      }
      case "script_run":
        return this.execute(this.registry.get(args.slug, root), project, context, scriptObject(args.input ?? {}), context.signal);
    }
  };

  async workflow(actor: Actor, slug: string, input: ScriptData, signal: AbortSignal) {
    const { root, project } = await this.location(actor);
    const script = this.registry.get(slug, root);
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
    const { root } = await this.location(actor);
    const script = this.registry.get(binding.scriptSlug, root);
    compileScript(script);
    return { ...binding, scriptRevision: scriptRevision(script.manifest) };
  }

  async automate(record: AutomationRecord, signal: AbortSignal) {
    const { root, project } = await this.location(record);
    const script = this.registry.get(record.scriptSlug, root);
    if (record.scriptRevision !== scriptRevision(script.manifest)) throw new Error("Rebind the changed script");
    const timeoutMs = Math.min(script.manifest.timeoutMs, record.runTimeoutMs ?? Infinity);
    return this.execute({ ...script, manifest: { ...script.manifest, timeoutMs } },
      project, record, scriptObject(record.scriptInput ?? {}), signal, record.executionProfile);
  }

  private execute(
    script: ScriptDefinition, project: string, actor: Actor, input: ScriptData,
    signal?: AbortSignal, profile?: AutomationRecord["executionProfile"], workflow = false,
  ) {
    const context = { backend: actor.backend, threadId: actor.threadId, turnId: actor.turnId ?? randomUUID() };
    const tool = async (name: string, args: ScriptData, abort: AbortSignal) => {
      const mode = await this.host.resolveAgentCallerExecutionMode(context);
      const servers = (profile?.mcpAllowlist?.length || profile?.toolAllowlist?.length)
        && (name === "call_mcp_tool" || name === "read_mcp_context" || name === "search_mcp_tools")
        ? await this.host.scriptMcpServers(context) : undefined;
      if (!scriptRequestAllowed(mode, name, args, profile, servers)) {
        throw new Error("Script exceeds caller access");
      }
      abort.throwIfAborted();
      return this.host.callScriptTool(context, name, args, abort);
    };
    return runScript(script, input, {
      workflow,
      project: cursorProject(project, actor, script.manifest.slug),
      // The gateway is a transport. Check the underlying tool against its
      // qualified name in scriptRequestAllowed before forwarding the call.
      toolAllowlist: profile?.toolAllowlist?.length ? [...profile.toolAllowlist, "call_mcp_tool"] : undefined,
      tool,
      decision: (args, abort) => tool("decisions_invoke", args, abort),
      prompt: (spec, abort, remainingMs) => this.prompt(spec, project, abort, remainingMs),
    }, this.registry.store, signal);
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
