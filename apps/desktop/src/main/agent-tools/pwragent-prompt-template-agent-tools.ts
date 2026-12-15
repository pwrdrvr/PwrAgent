import { z } from "zod";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { checkAgentAccessRequest } from "./agent-access-ceiling";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";

export type PromptTemplateOwner = (caller: AgentToolCallContext, preview: boolean) => Promise<{
  service: PromptTemplateService;
  mode: ThreadExecutionMode;
}>;

const named = z.strictObject({ name: z.string().min(1) });
const inputs = {
  list: z.strictObject({}),
  get: named,
  upsert: named.extend({
    body: z.string(),
    description: z.string().optional(),
    variables: z.array(z.strictObject({
      name: z.string(),
      required: z.boolean().optional(),
      description: z.string().optional(),
      default: z.string().optional(),
      enum: z.array(z.string()).optional(),
    })).optional(),
  }),
  preview: named.extend({
    vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  }),
  delete: named,
};

const descriptions = {
  list: "List personal and current repository prompts without their bodies.",
  get: "Read a saved prompt and its variable declarations by name.",
  upsert: "Create or replace a personal Markdown prompt. Use {{name}}, {{repo.name}}, or {{name | default: \"main\"}}. Requires Full Access.",
  preview: "Preview a saved prompt using current thread, repo, git, PR, issue and date context. Flat vars such as pr.number override context. Check errors before use.",
  delete: "Delete a personal prompt by name. Requires Full Access.",
};

const definitions = Object.entries(descriptions).map(([key, description]) => {
  const action = key as keyof typeof inputs;
  const write = action === "upsert" || action === "delete";
  return { action, write, description, inputSchema: z.toJSONSchema(inputs[action]) };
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
        const { service, mode } = await owner(caller, action === "preview");
        if (write) {
          const refusal = checkAgentAccessRequest(mode, { executionMode: "full-access" });
          if (refusal) return agentToolFailure(refusal);
        }
        switch (action) {
          case "list": {
            inputs.list.parse(args);
            const { prompts, errors } = await service.list();
            return agentToolSuccess({
              prompts: prompts.map(({ name, source, description }) => ({ name, source, description })),
              errors,
            });
          }
          case "get":
            return agentToolSuccess(await service.get(named.parse(args).name));
          case "upsert":
            return agentToolSuccess(await service.upsert(inputs.upsert.parse(args)));
          case "preview": {
            const { name, vars } = inputs.preview.parse(args);
            return agentToolSuccess(await service.preview(name, { vars }));
          }
          case "delete":
            return agentToolSuccess(await service.delete(named.parse(args).name));
        }
      } catch (error) {
        return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error ? error.message : String(error) });
      }
    },
  }));
}
