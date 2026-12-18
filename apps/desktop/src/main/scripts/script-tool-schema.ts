import type { ScriptData } from "@pwragent/shared/scripts";
import { parseOpenAIDecisionAdHocDefinition, validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { validateJsonSchemaValue } from "../mcp-connections/mcp-gateway-catalog";

// Only the inline, metered decision surface is available to scripts. Workflows
// can supply a name and concurrency through their dedicated decision node.
export function scriptDecisionSchema(schema: ScriptData): ScriptData {
  const properties = schema.properties as ScriptData;
  return {
    ...schema,
    properties: Object.fromEntries(["decisionId", "version", "definition", "input", "inputs"]
      .map(key => [key, properties[key]])),
    allOf: [
      { oneOf: [{ required: ["decisionId"] }, { required: ["definition"] }] },
      { oneOf: [{ required: ["input"] }, { required: ["inputs"] }] },
    ],
  };
}

export async function validateScriptArguments(name: string, schema: ScriptData, args: ScriptData) {
  try {
    await validateJsonSchemaValue(schema, args);
    if (name === "decisions_invoke") {
      const { definition, decisionId, input, inputs } = args;
      if ([definition, decisionId, args.name].filter(v => v !== undefined).length !== 1
        || (input === undefined) === (inputs === undefined)
        || (decisionId !== undefined && (typeof decisionId !== "string" || !decisionId.trim()))
        || (definition !== undefined && args.version !== undefined)) {
        throw new ScriptToolError("VALIDATION_ERROR");
      }
      if (definition && !(definition as ScriptData).preset) {
        const parsed = parseOpenAIDecisionAdHocDefinition(definition);
        const items = Array.isArray(inputs) ? inputs : [input];
        if (!parsed.ok || items.some(item => !Array.isArray(item)
          && !validateOpenAIDecisionInput(parsed.value.inputSchema, item).ok)) {
          throw new ScriptToolError("VALIDATION_ERROR");
        }
      }
    }
  } catch {
    throw new ScriptToolError("VALIDATION_ERROR");
  }
}
