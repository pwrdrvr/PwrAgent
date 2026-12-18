import { createHash } from "node:crypto";
import {
  EMBEDDING_LIMITS,
  type EmbeddingPurpose,
  type EmbeddingRequest,
  type EmbeddingResult,
  type EmbeddingSpace,
} from "@pwragent/shared/embeddings";

export type EmbeddingFailure =
  | "unavailable"
  | "space_mismatch"
  | "external_not_allowed"
  | "invalid_input"
  | "invalid_response"
  | "provider_rejected"
  | "busy"
  | "cancelled"
  | "timeout";

const failureMessages: Record<EmbeddingFailure, string> = {
  unavailable: "The selected embedding provider is unavailable.",
  space_mismatch: "The selected embedding space has changed.",
  external_not_allowed: "External embeddings require owner authorization.",
  invalid_input: "The embedding inputs exceed the limits or contain empty text.",
  invalid_response: "The embedding provider returned an invalid batch.",
  provider_rejected: "The embedding provider rejected the request.",
  busy: "The embedding service is busy.",
  cancelled: "The embedding request was cancelled.",
  timeout: "The embedding request timed out.",
};

export class EmbeddingError extends Error {
  constructor(readonly code: EmbeddingFailure) {
    super(failureMessages[code]);
    this.name = "EmbeddingError";
  }
}

export interface EmbeddingService {
  describe(): EmbeddingSpace | null;
  embed(request: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult>;
}

export interface EmbeddingProvider {
  readonly space: EmbeddingSpace;
  /** Inputs are already prefixed and validated by the service. */
  embed(inputs: readonly string[], purpose: EmbeddingPurpose, signal: AbortSignal): Promise<{
    vectors: readonly unknown[];
    inputTokens?: number;
  }>;
}

export function createEmbeddingSpace(
  space: Omit<EmbeddingSpace, "id">,
  endpointIdentity: string,
): EmbeddingSpace {
  const identity = JSON.stringify([
    1, space.provider, space.model, space.dimensions, space.queryPrefix,
    space.documentPrefix, space.configVersion, space.locality, endpointIdentity,
  ]);
  return Object.freeze({
    ...space,
    id: `embedding:v1:${createHash("sha256").update(identity).digest("hex")}`,
  });
}

function prefixedInput(text: string, prefix: string) {
  if (typeof text !== "string" || text.length > EMBEDDING_LIMITS.maxInputBytes || !text.trim()) {
    throw new EmbeddingError("invalid_input");
  }
  const input = prefix + text;
  const bytes = Buffer.byteLength(input, "utf8");
  if (bytes > EMBEDDING_LIMITS.maxInputBytes) throw new EmbeddingError("invalid_input");
  return { input, bytes };
}

/** Validate the whole job before dispatch. The service adds the prefix exactly once at inference. */
export function embeddingBatches(texts: readonly string[], prefix: string): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let batchBytes = 0;
  for (const text of texts) {
    const { bytes } = prefixedInput(text, prefix);
    if (batch.length === EMBEDDING_LIMITS.maxInputs || batchBytes + bytes > EMBEDDING_LIMITS.maxBatchBytes) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(text);
    batchBytes += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function prepareInputs(request: EmbeddingRequest, space: EmbeddingSpace): string[] {
  if ((request.purpose !== "query" && request.purpose !== "document")
    || !Array.isArray(request.inputs)
    || request.inputs.length < 1 || request.inputs.length > EMBEDDING_LIMITS.maxInputs) {
    throw new EmbeddingError("invalid_input");
  }
  const prefix = request.purpose === "query" ? space.queryPrefix : space.documentPrefix;
  let batchBytes = 0;
  const inputs: string[] = [];
  for (const text of request.inputs) {
    const { input, bytes } = prefixedInput(text, prefix);
    batchBytes += bytes;
    if (batchBytes > EMBEDDING_LIMITS.maxBatchBytes) {
      throw new EmbeddingError("invalid_input");
    }
    inputs.push(input);
  }
  return inputs;
}

function validateVectors(
  value: readonly unknown[],
  count: number,
  dimensions: number,
): number[][] {
  if (!Array.isArray(value) || value.length !== count) throw new EmbeddingError("invalid_response");
  const vectors: number[][] = [];
  for (const vector of value) {
    if (!Array.isArray(vector) || vector.length !== dimensions) throw new EmbeddingError("invalid_response");
    const values: number[] = [];
    for (const item of vector) {
      if (typeof item !== "number" || !Number.isFinite(item)) throw new EmbeddingError("invalid_response");
      values.push(item);
    }
    vectors.push(values);
  }
  return vectors;
}

export function createEmbeddingService(
  select: () => EmbeddingProvider | null,
  capacity = { active: 0 },
): EmbeddingService {
  return {
    describe: () => select()?.space ?? null,
    async embed(request, signal) {
      if (signal?.aborted) throw new EmbeddingError("cancelled");
      if (capacity.active >= 2) throw new EmbeddingError("busy");
      const provider = select();
      if (!provider) throw new EmbeddingError("unavailable");
      const { space } = provider;
      if (space.id !== request.expectedSpaceId) throw new EmbeddingError("space_mismatch");
      if (space.locality === "external" && request.allowExternal !== true) {
        throw new EmbeddingError("external_not_allowed");
      }
      const inputs = prepareInputs(request, space);
      const timeout = AbortSignal.timeout(30_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      capacity.active++;
      try {
        const result = await provider.embed(inputs, request.purpose, requestSignal);
        if (requestSignal.aborted) throw new EmbeddingError(signal?.aborted ? "cancelled" : "timeout");
        const vectors = validateVectors(result.vectors, inputs.length, space.dimensions);
        const inputTokens = result.inputTokens;
        return {
          space,
          provider: space.provider,
          model: space.model,
          dimensions: space.dimensions,
          vectors,
          ...(inputTokens !== undefined && Number.isSafeInteger(inputTokens) && inputTokens >= 0
            ? { usage: { inputTokens } } : {}),
        };
      } catch (error) {
        if (requestSignal.aborted) throw new EmbeddingError(signal?.aborted ? "cancelled" : "timeout");
        if (error instanceof EmbeddingError) throw error;
        // Provider errors may include a response body, input or credentials.
        throw new EmbeddingError("unavailable");
      } finally {
        capacity.active--;
      }
    },
  };
}
