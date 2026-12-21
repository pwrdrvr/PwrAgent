/**
 * Shared rules for PwrAgent's opt-in OTLP/HTTP telemetry export, so Settings,
 * the agent tool and the launch-time environment accept the same collectors.
 */

/** Launch-time variables. Their names predate app-wide export. */
export const OTLP_EXPORT_ENDPOINT_ENV = "PWRAGENT_FEDERATION_OTLP_ENDPOINT";
export const OTLP_EXPORT_INTERVAL_MS_ENV = "PWRAGENT_FEDERATION_OTLP_INTERVAL_MS";
export const OTLP_EXPORT_ALLOW_REMOTE_ENV = "PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE";

export const OTLP_EXPORT_INTERVAL_DEFAULT_MS = 15_000;
export const OTLP_EXPORT_INTERVAL_MIN_MS = 1_000;
export const OTLP_EXPORT_INTERVAL_MAX_MS = 300_000;

export type OtlpEndpointRejection =
  | "invalid_url"
  | "unsupported_scheme"
  | "credentials_not_allowed"
  | "query_or_hash_not_allowed"
  | "loopback_required"
  | "remote_requires_https";

export type OtlpEndpointResult =
  | { ok: true; endpoint: string }
  | { ok: false; reason: OtlpEndpointRejection };

export function isLoopbackOtlpHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  if (/^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(lower)) {
    return lower.split(".").every((part) => Number(part) <= 255);
  }
  return false;
}

/**
 * Validate a collector's OTLP/HTTP base URL and strip a trailing slash or a
 * signal path (`/v1/metrics`, `/v1/logs`, `/v1/traces`). Credentials, query
 * strings and fragments are always rejected. A non-loopback host needs
 * `allowRemote` and HTTPS; only the launch environment can grant it.
 */
export function normalizeOtlpEndpoint(
  raw: string,
  options?: { allowRemote?: boolean },
): OtlpEndpointResult {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "unsupported_scheme" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials_not_allowed" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "query_or_hash_not_allowed" };
  }
  if (!isLoopbackOtlpHost(parsed.hostname)) {
    if (!options?.allowRemote) return { ok: false, reason: "loopback_required" };
    if (parsed.protocol !== "https:") return { ok: false, reason: "remote_requires_https" };
  }
  const path = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1\/(?:metrics|logs|traces)$/i, "");
  return { ok: true, endpoint: `${parsed.origin}${path}` };
}

export function clampOtlpExportIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return OTLP_EXPORT_INTERVAL_DEFAULT_MS;
  return Math.max(
    OTLP_EXPORT_INTERVAL_MIN_MS,
    Math.min(Math.trunc(value), OTLP_EXPORT_INTERVAL_MAX_MS),
  );
}

export function describeOtlpEndpointRejection(reason: OtlpEndpointRejection): string {
  switch (reason) {
    case "invalid_url":
      return "Enter a full URL, such as http://127.0.0.1:4318.";
    case "unsupported_scheme":
      return "Use http:// or https://.";
    case "credentials_not_allowed":
      return "Remove the user name and password from the URL.";
    case "query_or_hash_not_allowed":
      return "Remove the query string or fragment.";
    case "loopback_required":
    case "remote_requires_https":
      return "Use a collector on this machine: localhost, 127.0.0.1 or ::1.";
  }
}

export type TelemetryExportStatusRequest = {
  /** Send now: flush at once, skipping any collector backoff. */
  flushNow?: boolean;
  /** Return control to the saved setting after an agent's session choice. */
  endAgentSession?: boolean;
};

export type OtlpCollectorPreset = {
  id: "aspire" | "lgtm";
  label: string;
  endpoint: string;
  dashboardUrl: string;
  /** Starts the collector bound to loopback only. */
  command: string;
};

export const OTLP_COLLECTOR_PRESETS: readonly OtlpCollectorPreset[] = [
  {
    id: "aspire",
    label: "Aspire Dashboard",
    endpoint: "http://127.0.0.1:18889",
    dashboardUrl: "http://127.0.0.1:18888",
    command: [
      "docker run --rm -d --name pwragent-aspire \\",
      "  -p 127.0.0.1:18888:18888 -p 127.0.0.1:18889:18890 \\",
      "  -e DOTNET_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS=true \\",
      "  mcr.microsoft.com/dotnet/aspire-dashboard:latest",
    ].join("\n"),
  },
  {
    id: "lgtm",
    label: "Grafana LGTM",
    endpoint: "http://127.0.0.1:4318",
    dashboardUrl: "http://127.0.0.1:3000",
    command: [
      "docker run --rm -d --name pwragent-lgtm \\",
      "  -p 127.0.0.1:3000:3000 -p 127.0.0.1:4318:4318 \\",
      "  grafana/otel-lgtm:latest",
    ].join("\n"),
  },
];
