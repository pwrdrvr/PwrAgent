import { EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import { EMBEDDING_LIMITS, EMBEDDINGS_EMBED_TOOL } from "@pwragent/shared/embeddings";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

const MAX_TOOL_INPUTS = 4;

export function embeddingAgentTool(
  service: EmbeddingService,
  allowHosted: (caller: AgentToolCallContext) => Promise<boolean>,
): AgentToolDefinition | undefined {
  const advertisedSpace = service.describe();
  if (!advertisedSpace) return undefined;
  return {
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: EMBEDDINGS_EMBED_TOOL,
    description: advertisedSpace.locality === "local"
      ? "Embed explicit text with this owner's local encoder. Returns temporary vectors and their space ID."
      : "Embed explicit text using this owner's OpenAI account. Sends the supplied text to api.openai.com and incurs API charges.",
    deferLoading: true,
    inputSchema: {
      type: "object",
      properties: {
        purpose: { type: "string", enum: ["query", "document"] },
        inputs: { type: "array", items: { type: "string", minLength: 1, maxLength: EMBEDDING_LIMITS.maxInputBytes },
          minItems: 1, maxItems: MAX_TOOL_INPUTS },
        expectedSpaceId: { type: "string", description: "Optional space ID from a previous call using the same provider." },
      },
      required: ["purpose", "inputs"],
      additionalProperties: false,
    },
    async dispatch(args, caller) {
      const space = service.describe();
      if (!space || space.id !== advertisedSpace.id) {
        return agentToolFailure({ code: "unavailable", message: "The embedding tool configuration changed." });
      }
      const { purpose, inputs, expectedSpaceId } = args;
      if (!Object.keys(args).every((key) => key === "purpose" || key === "inputs" || key === "expectedSpaceId")
        || (purpose !== "query" && purpose !== "document")
        || !Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_TOOL_INPUTS
        || !inputs.every((input) => typeof input === "string")
        || (expectedSpaceId !== undefined && typeof expectedSpaceId !== "string")) {
        return agentToolFailure({ code: "invalid_arguments", message: "Supply up to four texts and a query or document purpose." });
      }
      if (caller.source === "script" && space.locality === "external") {
        return agentToolFailure({ code: "forbidden", message: "Scripts require local embeddings." });
      }
      if (!caller.threadId || (space.locality === "external" && !await allowHosted(caller))) {
        return agentToolFailure({ code: "forbidden", message: "Hosted embeddings require profile permission and a Full Access turn." });
      }
      try {
        const result = await service.embed({
          purpose, inputs, expectedSpaceId: expectedSpaceId ?? space.id,
          allowExternal: space.locality === "external",
        }, caller.signal);
        return agentToolSuccess({
          provider: space.provider, model: space.model, dimensions: space.dimensions, spaceId: space.id,
          vectors: result.vectors, usage: result.usage,
        });
      } catch (error) {
        return agentToolFailure(error instanceof EmbeddingError
          ? { code: error.code, message: error.message }
          : { code: "unavailable", message: "The embedding provider is unavailable." });
      }
    },
  };
}
