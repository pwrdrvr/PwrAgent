import { isPromptValues, type PromptScope } from "@pwragent/shared/prompt-template";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { expectedPromptVersion, parseSavedPromptSaveRequest } from "../saved-prompts/saved-prompts-store";
import { checkPromptData, safePromptLabel, type PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { checkAgentAccessRequest } from "./agent-access-ceiling";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";

export type PromptTemplateOwner = (caller: AgentToolCallContext, preview: boolean) => Promise<{
  service: PromptTemplateService;
  mode: ThreadExecutionMode;
}>;

// The headless catalog is built during startup. Keep optional schema libraries
// out of that graph and reuse the store validator for saves.
const stringField = { type: "string" };
const nameField = { ...stringField, minLength: 1 };
function objectSchema(properties: Record<string, unknown>, required: string[]) {
  return { type: "object", properties, required, additionalProperties: false };
}

const scope = { type: "string", enum: ["agent", "repository", "global"] };
const reason = { type: "string", minLength: 1, maxLength: 512 };
const version = { type: "string", pattern: "^[a-f0-9]{64}$" };
const expectedVersion = { type: "string", description: "Revision from get or list. Use new for create-only." };
const variables = {
  type: "array",
  items: objectSchema({
    name: nameField, required: { type: "boolean" }, description: stringField,
    default: stringField, enum: { type: "array", items: stringField },
  }, ["name"]),
};
const vars = { type: "object", additionalProperties: { anyOf: [stringField, { type: "number" }, { type: "boolean" }, { type: "object" }] } };
const ruleMode = { type: "string", enum: ["render", "skip", "fallback"] };
const inputs = {
  list: objectSchema({ scope, includeShadowed: { type: "boolean" } }, []),
  get: objectSchema({ name: nameField, scope: { ...scope, enum: [...scope.enum, "builtin"] }, version }, ["name"]),
  upsert: objectSchema({
    name: nameField, body: stringField, description: stringField, variables, expectedVersion, reason, scope,
    mode: ruleMode,
  }, ["name"]),
  render: objectSchema({ name: nameField, vars }, ["name"]),
  preview: objectSchema({ name: nameField, body: stringField, variables, vars, prompt: stringField, draftKey: nameField, scope, mode: ruleMode }, []),
  delete: objectSchema({ name: nameField, expectedVersion, reason, scope }, ["name"]),
  history: objectSchema({ name: nameField, scope, before: version }, ["name", "scope"]),
  restore: objectSchema({ name: nameField, scope, version, expectedVersion, reason },
    ["name", "scope", "version", "expectedVersion", "reason"]),
};

const descriptions = {
  list: "List prompt overrides and active built-in defaults. Set includeShadowed to also see overridden defaults.",
  render: "Render a template with nested vars and live context. Never dispatch a skipped result.",
  get: "Inspect the effective prompt or a specific scope. Include scope and version to inspect history.",
  upsert: 'Save with a reason and expectedVersion (new to create). Use {{pr.count}}, {{> fragment}}, {{value | default: "main"}}. Use event.* or * for broader rules, fallback to continue, skip to suppress. Requires Full Access.',
  preview: "Preview a saved name, literal prompt or draft body with variables. To test a scoped draft, pass name (event key), draftKey (override key), scope, body and mode. Nested vars override owner context. Inspect errors and receipt before dispatch.",
  delete: "Remove an override with a reason and expectedVersion. Keeps history and built-in defaults. Requires Full Access.",
  history: "List changes newest first with author, timestamp and reason. Pass next as before for older changes.",
  restore: "Publish a historical version as a new revision. Pass the current expectedVersion and a reason. Requires Full Access.",
};

type Action = keyof typeof inputs;

async function executePromptCommand(
  service: PromptTemplateService, mode: ThreadExecutionMode, action: Action, args: Record<string, unknown>,
) {
  if (!Object.hasOwn(inputs, action) || !args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some(k => !Object.hasOwn(inputs[action].properties, k))) {
    throw new Error("Unexpected prompt template argument.");
  }
  checkPromptData(args);
  const { name, vars, version, scope: requested } = args;
  if (action === "get" && requested === "builtin" && typeof name === "string"
    && (version === undefined || typeof version === "string")) {
    return service.builtinRevision(name, version);
  }
  if (requested !== undefined && requested !== "global" && requested !== "repository" && requested !== "agent") {
    throw new Error("Unknown prompt scope.");
  }
  const scope: PromptScope | undefined = requested;
  if (action === "list") {
    if (args.includeShadowed !== undefined && typeof args.includeShadowed !== "boolean") {
      throw new Error("Expected a boolean for includeShadowed.");
    }
    const { prompts, errors } = await service.catalog(scope, args.includeShadowed === true);
    return { prompts: prompts.map(p => ({ name: p.name, source: p.source, scope: p.scope, description: p.description && safePromptLabel(p.description),
      version: p.version, mode: "mode" in p ? p.mode : undefined })), errors, unreadable: errors?.length ?? 0 };
  }
  if (vars !== undefined && (!isPromptValues(vars) || Object.values(vars).some(v => v === null || Array.isArray(v)))) {
    throw new Error("Expected named prompt values or nested objects.");
  }
  if (action === "preview" && args.prompt !== undefined) {
    if (Object.keys(args).length !== 1 || typeof args.prompt !== "string") throw new Error("Expected a literal only.");
    return { ...await service.resolve({ prompt: args.prompt }), source: "literal", errors: [], missing: [], resolved: [] };
  }
  if (action === "preview" && (args.body !== undefined || args.variables !== undefined || args.mode !== undefined || args.draftKey !== undefined || scope)) {
    const { draftKey, mode = "render" } = args;
    if (mode !== "render" && mode !== "skip" && mode !== "fallback") throw new Error("Invalid prompt mode.");
    const draft = parseSavedPromptSaveRequest({ name: "draft", body: mode === "render" ? args.body : mode, variables: args.variables });
    if (typeof name === "string" && scope && typeof draftKey === "string" && draftKey) {
      return service.preview(name, { vars }, { ...draft, key: draftKey, scope, mode });
    }
    if (name !== undefined || scope || draftKey || mode !== "render") throw new Error("A scoped draft needs name, draftKey and scope.");
    return service.preview(undefined, { vars }, draft);
  }
  if (typeof name !== "string" || !name) throw new Error("A prompt name is required.");
  switch (action) {
    case "preview": return service.preview(name, { vars });
    case "render": return service.resolve({ template: name, vars });
    case "get":
      if (version === undefined) return service.get(name, undefined, scope);
      if (!scope || typeof version !== "string") throw new Error("Expected scope and revision.");
      return service.revision(name, scope, version);
    case "history":
      if (!scope || (args.before !== undefined && typeof args.before !== "string")) throw new Error("Expected scope and optional cursor.");
      return (await service.history(name, scope)).list(args.before);
  }
  const refusal = checkAgentAccessRequest(mode, { executionMode: "full-access" });
  if (refusal) throw new Error(refusal.message);
  const { expectedVersion } = expectedPromptVersion(args.expectedVersion);
  // Existing scripts predate scoped, reasoned edits and can still supply
  // an optional expectedVersion. Every new mutation form requires both.
  const legacy = !scope && args.mode === undefined && args.reason === undefined
    && !name.endsWith("*") && action !== "restore";
  const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;
  if (!legacy && (!reason || reason.length > 512 || !expectedVersion)) throw new Error("Provide a reason and expectedVersion.");
  switch (action) {
    case "upsert": {
      const mode = args.mode ?? "render";
      if (mode !== "render" && mode !== "skip" && mode !== "fallback") throw new Error("Invalid prompt mode.");
      const draft = parseSavedPromptSaveRequest({ ...args, name: "draft", body: mode === "render" ? args.body : mode });
      return service.upsert({ ...draft, name, mode, scope, reason });
    }
    case "restore":
      if (!scope || typeof version !== "string" || !reason || !expectedVersion) throw new Error("Expected scope and revision.");
      return service.restore(name, scope, version, expectedVersion, reason);
    case "delete": return service.delete(name, expectedVersion, scope, reason);
  }
}

export async function promptCommand(
  service: PromptTemplateService, mode: ThreadExecutionMode, action: Action, args: Record<string, unknown>,
) {
  const result = await executePromptCommand(service, mode, action, args);
  checkPromptData(result);
  return result;
}

export function buildPromptTemplateToolDefinitions(owner: PromptTemplateOwner): AgentToolDefinition[] {
  return (Object.keys(inputs) as Action[]).map(action => {
    const write = ["upsert", "delete", "restore"].includes(action);
    return {
      namespace: PWRAGENT_TOOL_NAMESPACE,
      name: "prompt_template_" + action,
      description: descriptions[action],
      inputSchema: inputs[action],
      annotations: { readOnlyHint: !write },
      async dispatch(args, caller) {
        try {
          const { service, mode } = await owner(caller, action === "preview" || action === "render");
          const refusal = write && checkAgentAccessRequest(mode, { executionMode: "full-access" });
          if (refusal) return agentToolFailure(refusal);
          return agentToolSuccess(await promptCommand(service, mode, action, args));
        } catch (error) {
          return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error && !("code" in error)
            ? safePromptLabel(error.message) : "Prompt operation failed." });
        }
      },
    };
  });
}
