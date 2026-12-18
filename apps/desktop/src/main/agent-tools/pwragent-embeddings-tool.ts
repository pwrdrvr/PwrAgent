import { EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import { EMBEDDING_LIMITS, EMBEDDINGS_EMBED_TOOL } from "@pwragent/shared/embeddings";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { MAX_EMBEDDING_FILE_INPUTS } from "../embeddings/embedding-documents";
import { embedFiles } from "../embeddings/embedding-files";
import { DecisionFileError, type DecisionFileAccess } from "../openai-decisions/decision-io-files";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

const MAX_TOOL_INPUTS = 4;

export function embeddingAgentTool(
  service: EmbeddingService,
  hasFullAccess: (caller: AgentToolCallContext) => Promise<boolean>,
  resolveFileAccess?: (caller: AgentToolCallContext, fullAccess: boolean) => Promise<DecisionFileAccess | undefined>,
): AgentToolDefinition | undefined {
  const advertisedSpace = service.describe();
  if (!advertisedSpace) return undefined;
  const fileMode = advertisedSpace.locality === "local" && resolveFileAccess !== undefined;
  return {
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: EMBEDDINGS_EMBED_TOOL,
    description: advertisedSpace.locality === "local"
      ? "Embed up to four texts inline with the local encoder. Returns vectors and their space ID."
        + (fileMode ? " For larger batches, prepare inputsFile with a workspace script and pass a new outputFile. Only metadata returns inline." : "")
      : "Embed explicit text using this owner's OpenAI account. Sends the supplied text to api.openai.com and incurs API charges.",
    deferLoading: true,
    scriptAvailable: advertisedSpace.locality === "local",
    inputSchema: {
      type: "object",
      properties: {
        purpose: { type: "string", enum: ["query", "document"] },
        inputs: { type: "array", items: { type: "string", minLength: 1, maxLength: EMBEDDING_LIMITS.maxInputBytes },
          minItems: 1, maxItems: MAX_TOOL_INPUTS },
        ...(fileMode ? {
          inputsFile: { type: "string", description: `Absolute JSON array or JSONL path, up to ${MAX_EMBEDDING_FILE_INPUTS} rows, 8 MiB. Use strings or, for documents, {"path":"notes.pdf"} relative to the manifest or absolute. UTF-8 and PDF text split automatically. Use workspace paths. Full Access permits outside absolute source paths and scratch/temp manifests.` },
          outputFile: { type: "string", description: "New absolute .json (metadata and ordered vectors) or .jsonl/.ndjson (index, spaceId, vector per row) in an allowed directory. Document chunks include sourceIndex, chunkIndex and PDF page in rows or JSON sources. Required with inputsFile." },
        } : {}),
        expectedSpaceId: { type: "string", description: "Optional space ID from a previous call using the same provider." },
      },
      required: fileMode ? ["purpose"] : ["purpose", "inputs"],
      additionalProperties: false,
    },
    async dispatch(args, caller) {
      const space = service.describe();
      if (!space || space.id !== advertisedSpace.id) {
        return agentToolFailure({ code: "unavailable", message: "The embedding tool configuration changed." });
      }
      const { purpose, inputs, inputsFile, outputFile, expectedSpaceId } = args;
      const files = inputsFile !== undefined || outputFile !== undefined;
      if ((purpose !== "query" && purpose !== "document")
        || !Object.keys(args).every(key => ["purpose", "inputs", "inputsFile", "outputFile", "expectedSpaceId"].includes(key))
        || (expectedSpaceId !== undefined && typeof expectedSpaceId !== "string")) {
        return agentToolFailure({ code: "invalid_arguments", message: "Supply query or document and one input source." });
      }
      if (files) {
        if (!fileMode || !resolveFileAccess || caller.source === "script" || !caller.threadId || !caller.turnId) {
          return agentToolFailure({ code: "forbidden", message: "Embedding files require a local provider and an agent turn." });
        }
        if (inputs !== undefined || typeof inputsFile !== "string" || typeof outputFile !== "string") {
          return agentToolFailure({ code: "invalid_arguments", message: "Pass inputsFile and outputFile together, without inputs." });
        }
        if (expectedSpaceId !== undefined && expectedSpaceId !== space.id) {
          return agentToolFailure({ code: "space_mismatch", message: "The selected embedding space has changed." });
        }
        try {
          const fullAccess = await hasFullAccess(caller);
          const access = await resolveFileAccess(caller, fullAccess);
          if (!access?.allowedRoots.length) return agentToolFailure({ code: "forbidden", message: "No accessible workspace." });
          return agentToolSuccess(await embedFiles({ service, space, purpose, inputsFile, outputFile, access, fullAccess, signal: caller.signal }));
        } catch (error) {
          if (error instanceof EmbeddingError) return agentToolFailure({ code: error.code, message: error.message });
          return agentToolFailure({
            code: error instanceof DecisionFileError ? error.code : "file_error",
            message: "Check the input format, allowed directories and a new writable outputFile path.",
          });
        }
      }
      if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_TOOL_INPUTS
        || !inputs.every((input) => typeof input === "string")) {
        return agentToolFailure({ code: "invalid_arguments", message: "Supply up to four texts and a query or document purpose." });
      }
      if (caller.source === "script" && space.locality === "external") {
        return agentToolFailure({ code: "forbidden", message: "Scripts require local embeddings." });
      }
      if (!caller.threadId || (space.locality === "external" && !await hasFullAccess(caller))) {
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
