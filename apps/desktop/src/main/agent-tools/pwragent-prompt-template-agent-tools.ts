import type { PromptValues } from "@pwragent/shared/prompt-template";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { expectedPromptVersion, parseSavedPromptSaveRequest } from "../saved-prompts/saved-prompts-store";
import type { PromptTemplateService } from "../saved-prompts/prompt-template-service";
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

const named = objectSchema({ name: nameField }, ["name"]);
const expectedVersion = { type: "string", description: "Revision from get or list. Use new for create-only." };
const variables = {
  type: "array",
  items: objectSchema({
    name: nameField, required: { type: "boolean" }, description: stringField,
    default: stringField, enum: { type: "array", items: stringField },
  }, ["name"]),
};
const vars = { type: "object", additionalProperties: { anyOf: [stringField, { type: "number" }, { type: "boolean" }] } };
const inputs = {
  list: objectSchema({}, []),
  get: named,
  upsert: objectSchema({
    name: nameField,
    body: stringField,
    description: stringField,
    variables, expectedVersion,
  }, ["name", "body"]),
  render: objectSchema({ name: nameField, vars }, ["name"]),
  preview: objectSchema({ name: nameField, body: stringField, variables, vars }, []),
  delete: objectSchema({ name: nameField, expectedVersion }, ["name"]),
};

function isPromptValues(value: unknown): value is PromptValues {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((item) => typeof item === "string" || typeof item === "boolean"
      || (typeof item === "number" && Number.isFinite(item)));
}

const descriptions = {
  list: "List effective built-in, personal and current repository prompt templates.",
  render: "Render a named template with scalar vars and live context. Fail on missing or invalid required values.",
  get: "Read a prompt by name, including body, variables, source and version for guarded edits.",
  upsert: "Create or replace a personal Markdown prompt. Pass expectedVersion from get to reject stale edits. A global stock override applies to all projects. Use {{name}}, {{repo.name}}, or {{name | default: \"main\"}}. Requires Full Access.",
  preview: "Preview a saved name or an unsaved body with optional variable declarations in variables. Test values in vars override owner context, including dotted keys like pr.number. Check missing and errors before using the text.",
  delete: "Delete a personal prompt by name. Requires Full Access.",
};

const definitions = Object.entries(descriptions).map(([key, description]) => {
  const action = key as keyof typeof inputs;
  const write = action === "upsert" || action === "delete";
  return { action, write, description, inputSchema: inputs[action] };
});

export function buildPromptTemplateToolDefinitions(owner: PromptTemplateOwner): AgentToolDefinition[] {
  return definitions.map(({ action, write, description, inputSchema }) => ({
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: "prompt_template_" + action,
    description,
    inputSchema,
    annotations: { readOnlyHint: !write },
    async dispatch(args, caller) {
      try {
        if (Object.keys(args).some((key) => !Object.hasOwn(inputSchema.properties, key))) {
          throw new Error("Unexpected prompt template argument.");
        }
        const { service, mode } = await owner(caller, action === "preview" || action === "render");
        if (write) {
          const refusal = checkAgentAccessRequest(mode, { executionMode: "full-access" });
          if (refusal) return agentToolFailure(refusal);
        }
        if (action === "list") {
          const { prompts, errors } = await service.catalog();
          return agentToolSuccess({
            prompts: prompts.map(({ name, source, description, version }) => ({ name, source, description, version })),
            errors,
          });
        }
        const { name, vars } = args;
        if (action === "preview" && (args.body !== undefined || args.variables !== undefined)) {
          if (name !== undefined) throw new Error("Preview either a saved name or a draft body.");
          if (vars !== undefined && !isPromptValues(vars)) throw new Error("Expected scalar values in vars.");
          const draft = parseSavedPromptSaveRequest({ name: "draft", body: args.body, variables: args.variables });
          return agentToolSuccess(service.previewDraft(draft, vars));
        }
        if (typeof name !== "string" || !name) throw new Error("A prompt name is required.");
        switch (action) {
          case "get":
            return agentToolSuccess(await service.get(name));
          case "upsert":
            return agentToolSuccess(await service.upsert(parseSavedPromptSaveRequest(args)));
          case "render":
          case "preview": {
            if (vars !== undefined && !isPromptValues(vars)) throw new Error("Expected scalar values in vars.");
            if (action === "render") return agentToolSuccess({ text: await service.render(name, { vars }) });
            return agentToolSuccess(await service.preview(name, { vars }));
          }
          case "delete":
            return agentToolSuccess(await service.delete(name, expectedPromptVersion(args.expectedVersion).expectedVersion));
        }
      } catch (error) {
        return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error ? error.message : String(error) });
      }
    },
  }));
}
