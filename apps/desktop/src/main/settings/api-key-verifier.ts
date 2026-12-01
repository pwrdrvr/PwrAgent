import {
  API_KEY_PROVIDER_META,
  detectJwtExpiresAt,
  normalizeApiKeyExpiresAt,
  validateApiKeyBaseUrl,
  type ApiKeyProvider,
} from "@pwragent/shared/api-keys";
import { DECISION_JEV_ENDPOINT } from "@pwragent/shared/decision-models";
import {
  MATHOS_PLATFORM_DEFAULT_ORIGIN,
  normalizeMathosPlatformOrigin,
} from "@pwragent/shared/research-harness";
import type { TestApiKeyResponse } from "@pwragent/shared/contracts/settings";

const VERIFY_TIMEOUT_MS = 10_000;

export type ApiKeyVerifyOptions = {
  provider: ApiKeyProvider;
  apiKey: string;
  organizationId?: string;
  projectId?: string;
  baseUrl?: string;
  mathosOrigin?: string;
  fetch?: typeof globalThis.fetch;
};

type FetchLike = typeof globalThis.fetch;

async function readErrorBody(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).slice(0, 400).trim();
    if (!text) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const nested = record.error;
        if (nested && typeof nested === "object" && typeof (nested as Record<string, unknown>).message === "string") {
          return (nested as Record<string, unknown>).message as string;
        }
        if (typeof record.message === "string") return record.message;
        if (typeof record.error === "string") return record.error;
      }
    } catch {
      // Plain text error body
    }
    return text;
  } catch {
    return undefined;
  }
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Promise<Response> {
  return await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  });
}

function authFailureSummary(provider: ApiKeyProvider, status: number): string {
  const label = API_KEY_PROVIDER_META[provider].label;
  if (status === 401) return `${label} rejected this API key (HTTP 401).`;
  if (status === 403) return `${label} denied access for this API key (HTTP 403).`;
  if (status === 429) return `${label} rate-limited the verification check (HTTP 429).`;
  return `${label} returned HTTP ${status}.`;
}

/**
 * Opt-in, zero-cost verification probe for an API key. Uses read-only auth or
 * model-listing endpoints and never sends billed text generation prompts.
 * Never includes the raw API key in any returned string.
 */
export async function verifyApiKey(
  options: ApiKeyVerifyOptions,
): Promise<TestApiKeyResponse & { statusCode?: number }> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const key = options.apiKey.trim();
  const jwtExpiresAt = detectJwtExpiresAt(key);
  const jwtFields = jwtExpiresAt
    ? { detectedExpiresAt: jwtExpiresAt, detectedExpiresAtSource: "detected" as const }
    : {};

  try {
    switch (options.provider) {
      case "openrouter": {
        const response = await fetchWithTimeout(
          fetchImpl,
          "https://openrouter.ai/api/v1/auth/key",
          { Authorization: `Bearer ${key}`, Accept: "application/json" },
        );
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("openrouter", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        const payload = (await response.json().catch(() => undefined)) as
          | { data?: { label?: unknown; expires_at?: unknown; is_free_tier?: unknown } }
          | undefined;
        const data = payload?.data;
        const rawExpires = typeof data?.expires_at === "string"
          ? normalizeApiKeyExpiresAt(data.expires_at)
          : undefined;
        const accountLabel = typeof data?.label === "string" && data.label.trim()
          ? data.label.trim()
          : undefined;
        const detectedExpiresAt = rawExpires ?? jwtExpiresAt;
        return {
          ok: true,
          statusCode: response.status,
          summary: "OpenRouter key verified.",
          ...(accountLabel ? { accountLabel } : {}),
          ...(detectedExpiresAt
            ? { detectedExpiresAt, detectedExpiresAtSource: "detected" as const }
            : {}),
        };
      }

      case "openai": {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        };
        if (options.organizationId?.trim()) {
          headers["OpenAI-Organization"] = options.organizationId.trim();
        }
        if (options.projectId?.trim()) {
          headers["OpenAI-Project"] = options.projectId.trim();
        }
        const response = await fetchWithTimeout(fetchImpl, "https://api.openai.com/v1/models", headers);
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("openai", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "OpenAI API key verified.",
          ...jwtFields,
        };
      }

      case "anthropic": {
        const response = await fetchWithTimeout(fetchImpl, "https://api.anthropic.com/v1/models", {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          Accept: "application/json",
        });
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("anthropic", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "Anthropic API key verified.",
          ...jwtFields,
        };
      }

      case "xai": {
        const response = await fetchWithTimeout(fetchImpl, "https://api.x.ai/v1/models", {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        });
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("xai", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "xAI API key verified.",
          ...jwtFields,
        };
      }

      case "google": {
        const response = await fetchWithTimeout(
          fetchImpl,
          "https://generativelanguage.googleapis.com/v1beta/models",
          {
            "x-goog-api-key": key,
            Accept: "application/json",
          },
        );
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("google", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "Google API key verified.",
          ...jwtFields,
        };
      }

      case "typesafe": {
        const response = await fetchWithTimeout(
          fetchImpl,
          `${DECISION_JEV_ENDPOINT}/v1/models`,
          {
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
          },
        );
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("typesafe", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "TypeSafe API key verified.",
          ...jwtFields,
        };
      }

      case "mathos": {
        const normalizedOrigin = normalizeMathosPlatformOrigin(options.mathosOrigin);
        const origin = normalizedOrigin.ok ? normalizedOrigin.origin : MATHOS_PLATFORM_DEFAULT_ORIGIN;
        const response = await fetchWithTimeout(
          fetchImpl,
          `${origin}/api/v1/compute/auth/teams`,
          {
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
          },
        );
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("mathos", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "MathOS Platform API key verified.",
          ...jwtFields,
        };
      }

      case "custom": {
        if (!options.baseUrl?.trim()) {
          return {
            ok: true,
            summary: jwtExpiresAt
              ? "JWT bearer key parsed locally (no endpoint URL set to probe)."
              : "No base URL set to probe. Add a base URL to test connectivity.",
            ...jwtFields,
          };
        }
        const validated = validateApiKeyBaseUrl(options.baseUrl);
        if (!validated.ok || !validated.value) {
          return {
            ok: false,
            summary: validated.ok ? "Enter a base URL to test." : validated.error,
            ...jwtFields,
          };
        }
        const target = `${validated.value}/models`;
        const response = await fetchWithTimeout(fetchImpl, target, {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        });
        if (!response.ok) {
          const detail = await readErrorBody(response);
          return {
            ok: false,
            statusCode: response.status,
            summary: authFailureSummary("custom", response.status),
            ...(detail ? { detail } : {}),
            ...jwtFields,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          summary: "Custom endpoint accepted this API key.",
          ...jwtFields,
        };
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      summary: `Could not reach ${API_KEY_PROVIDER_META[options.provider].label}: ${message}`,
      ...jwtFields,
    };
  }
}
