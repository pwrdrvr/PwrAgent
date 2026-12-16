// Reads the context size a local OpenAI-compatible server actually serves.
//
// llama.cpp's `llama-server` reports it at `GET /props` as
// `default_generation_settings.n_ctx` (per slot). A provider configured
// without a context window otherwise leaves OpenCode budgeting against no
// limit at all, so it never compacts early and a long turn fails with
// "request exceeds the available context size". Servers without `/props`
// (vLLM, Ollama, LM Studio) answer 404 and keep the local default.

const LOCAL_SERVER_PROBE_TIMEOUT_MS = 1_500;
const MIN_CONTEXT_WINDOW = 1_024;
const MAX_CONTEXT_WINDOW = 2_000_000;

/** Parse a `GET /props` body; undefined unless it names a plausible window. */
export function parseLocalModelServerContextWindow(body: unknown): number | undefined {
  if (!isRecord(body)) return undefined;
  const generation = isRecord(body.default_generation_settings)
    ? body.default_generation_settings
    : undefined;
  const value = generation?.n_ctx ?? body.n_ctx;
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= MIN_CONTEXT_WINDOW
    && value <= MAX_CONTEXT_WINDOW
    ? value
    : undefined;
}

/** The `/props` URL for a provider base URL such as `http://127.0.0.1:18081/v1`. */
export function localModelServerPropsUrl(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return new URL("/props", url.origin).href;
  } catch {
    return undefined;
  }
}

export async function probeLocalModelContextWindow(
  baseUrl: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<number | undefined> {
  const url = localModelServerPropsUrl(baseUrl);
  if (!url) return undefined;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(options?.timeoutMs ?? LOCAL_SERVER_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return parseLocalModelServerContextWindow(await response.json());
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
