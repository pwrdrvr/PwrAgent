import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { EmbeddingError } from "@pwragent/owner-core/embeddings";
import type { ActiveEmbeddingSettings } from "./embedding-config";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type EmbeddingHttpRequest = (
  url: URL,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
) => Promise<IncomingMessage>;

export const requestEmbeddingHttp: EmbeddingHttpRequest = (url, headers, body, signal) => {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    // Use a direct connection. Redirects and environment proxies must never
    // receive an embeddings body or its origin-bound credential.
    const outgoing = request(url, {
      method: "POST",
      agent: false,
      signal,
      headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
    }, resolve);
    outgoing.on("error", reject);
    outgoing.end(body);
  });
};

async function readEmbeddingJson(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new EmbeddingError("invalid_response");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new EmbeddingError("invalid_response");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function postEmbeddingBatch(
  settings: ActiveEmbeddingSettings,
  inputs: readonly string[],
  headers: Record<string, string>,
  signal: AbortSignal,
  request: EmbeddingHttpRequest,
  recordAuthError: (status: number) => void,
): Promise<{ vectors: unknown[]; inputTokens?: number }> {
  const body = JSON.stringify({
    model: settings.model,
    input: inputs,
    encoding_format: "float",
    ...(settings.provider === "openai" || settings.provider === "openrouter"
      ? { dimensions: settings.dimensions } : {}),
  });
  const response = await request(new URL(`${settings.endpoint}/embeddings`), {
    "Content-Type": "application/json",
    ...headers,
  }, body, signal);
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    response.destroy();
    if (status === 401 || status === 403) recordAuthError(status);
    throw new EmbeddingError(status === 429 || status >= 500 || status === 0
      ? "unavailable" : "provider_rejected");
  }
  const payload = await readEmbeddingJson(response);
  if (!isObject(payload) || !Array.isArray(payload.data) || payload.data.length !== inputs.length) {
    throw new EmbeddingError("invalid_response");
  }
  const vectors = new Map<number, unknown>();
  for (const item of payload.data as unknown[]) {
    if (!isObject(item) || typeof item.index !== "number" || !Number.isInteger(item.index)
      || item.index < 0 || item.index >= inputs.length || vectors.has(item.index)) {
      throw new EmbeddingError("invalid_response");
    }
    vectors.set(item.index, item.embedding);
  }
  const inputTokens = isObject(payload.usage) && typeof payload.usage.prompt_tokens === "number"
    ? payload.usage.prompt_tokens : undefined;
  return { vectors: inputs.map((_, index) => vectors.get(index)), inputTokens };
}
