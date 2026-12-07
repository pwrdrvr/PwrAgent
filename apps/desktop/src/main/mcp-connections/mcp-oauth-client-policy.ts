import type {
  McpOAuthClientConfig,
  McpOAuthClientInput,
} from "@pwragent/shared/contracts/mcp-connections";

const MAX_CLIENT_ID_LENGTH = 512;
const MAX_CLIENT_SECRET_LENGTH = 4_096;

/**
 * Where PwrAgent may send an upstream OAuth credential or discovery request:
 * HTTPS anywhere, or plain HTTP strictly to this machine's loopback address.
 * Userinfo and fragments are always rejected.
 */
export function parseTrustedOAuthUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.hash) return undefined;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return url;
  return undefined;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((part) => Number(part) <= 255);
  }
  return false;
}

/** RFC 8414 / 9728 issuer comparison: exact except an optional trailing slash. */
export function sameOAuthIdentifier(left: string, right: string): boolean {
  return left.replace(/\/$/, "") === right.replace(/\/$/, "");
}

export type PreparedRemoteOAuthClient = {
  config: McpOAuthClientConfig;
  clientSecret?: string;
};

/**
 * Validate a pre-registered OAuth client configuration.
 * - `clientSecret === undefined` preserves `existingSecret`.
 * - `clientSecret === ""` clears any stored secret (public client).
 * - Non-empty `clientSecret` replaces it.
 */
export function prepareRemoteOAuthClient(
  input: McpOAuthClientInput,
  existingSecret?: string,
): PreparedRemoteOAuthClient {
  const clientId = typeof input.clientId === "string" ? input.clientId.trim() : "";
  if (!clientId) {
    throw new Error("Enter an OAuth client ID.");
  }
  if (clientId.length > MAX_CLIENT_ID_LENGTH) {
    throw new Error(`OAuth client ID must be ${MAX_CLIENT_ID_LENGTH} characters or fewer.`);
  }

  let clientSecret: string | undefined;
  if (input.clientSecret === undefined) {
    clientSecret = existingSecret && existingSecret.length > 0 ? existingSecret : undefined;
  } else {
    const trimmedSecret = input.clientSecret.trim();
    if (trimmedSecret.length > MAX_CLIENT_SECRET_LENGTH) {
      throw new Error(`OAuth client secret must be ${MAX_CLIENT_SECRET_LENGTH} characters or fewer.`);
    }
    clientSecret = trimmedSecret.length > 0 ? trimmedSecret : undefined;
  }

  const issuerRaw = typeof input.issuer === "string" ? input.issuer.trim() : "";
  const issuer = issuerRaw ? parseTrustedOAuthUrl(issuerRaw)?.href : undefined;
  if (issuerRaw && !issuer) {
    throw new Error("OAuth issuer must be an HTTPS URL (or loopback HTTP) without credentials.");
  }

  const tokenEndpointRaw = typeof input.tokenEndpoint === "string" ? input.tokenEndpoint.trim() : "";
  const tokenEndpoint = tokenEndpointRaw ? parseTrustedOAuthUrl(tokenEndpointRaw)?.href : undefined;
  if (tokenEndpointRaw && !tokenEndpoint) {
    throw new Error("OAuth token endpoint must be an HTTPS URL (or loopback HTTP) without credentials.");
  }

  return {
    config: {
      clientId,
      ...(clientSecret ? { hasClientSecret: true } : {}),
      ...(issuer ? { issuer } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
    },
    ...(clientSecret ? { clientSecret } : {}),
  };
}

/**
 * Whether a discovered OAuth issuer is trusted for a configured OAuth client.
 *
 * When a client secret is configured, discovery alone must NEVER redirect that
 * secret to an unpinned third-party origin: either `oauthClient.issuer` is
 * pinned to match the discovered issuer, or the issuer shares the MCP server's
 * own origin.
 */
export function isConfiguredIssuerAllowed(
  serverUrl: string,
  oauthClient: Pick<McpOAuthClientConfig, "issuer"> | undefined,
  discoveredIssuer: string,
  hasClientSecret: boolean,
): boolean {
  const parsedIssuer = parseTrustedOAuthUrl(discoveredIssuer);
  if (!parsedIssuer) return false;
  if (oauthClient?.issuer) {
    return sameOAuthIdentifier(oauthClient.issuer, parsedIssuer.href);
  }
  if (!hasClientSecret) return true;
  const parsedServer = parseTrustedOAuthUrl(serverUrl);
  return parsedServer !== undefined && parsedIssuer.origin === parsedServer.origin;
}

/**
 * Whether a discovered OAuth token endpoint is trusted for sending client
 * credentials. If `oauthClient.tokenEndpoint` is pinned, it must match
 * verbatim; otherwise when a client secret is configured, the token endpoint
 * must stay on the discovered issuer's origin.
 */
export function isTokenEndpointTrusted(
  oauthClient: Pick<McpOAuthClientConfig, "tokenEndpoint"> | undefined,
  discoveredIssuer: string,
  tokenEndpoint: string,
  hasClientSecret: boolean,
): boolean {
  const parsedEndpoint = parseTrustedOAuthUrl(tokenEndpoint);
  if (!parsedEndpoint) return false;
  if (oauthClient?.tokenEndpoint) {
    const pinned = parseTrustedOAuthUrl(oauthClient.tokenEndpoint);
    return pinned !== undefined && pinned.href === parsedEndpoint.href;
  }
  if (!hasClientSecret) return true;
  const parsedIssuer = parseTrustedOAuthUrl(discoveredIssuer);
  return parsedIssuer !== undefined && parsedEndpoint.origin === parsedIssuer.origin;
}

/**
 * Apply provider-specific OAuth authorization parameters where standards alone
 * omit refresh tokens. Google only returns a refresh token when asked for
 * `access_type=offline` and `prompt=consent`.
 */
export function applyProviderAuthorizationParams(authorizationUrl: URL): URL {
  const host = authorizationUrl.hostname.toLowerCase();
  if (host === "google.com" || host.endsWith(".google.com")) {
    const next = new URL(authorizationUrl.href);
    if (!next.searchParams.has("access_type")) {
      next.searchParams.set("access_type", "offline");
    }
    if (!next.searchParams.has("prompt")) {
      next.searchParams.set("prompt", "consent");
    }
    return next;
  }
  return authorizationUrl;
}

export type ParsedOAuthCallbackResult =
  | { ok: true; code: string }
  | { ok: false; message: string; declined?: boolean };

/**
 * Validate a pasted OAuth callback URL against the pending authorization's
 * exact redirect URI and state token. Browsers sometimes omit `http://` when
 * copying from the address bar, so a schemeless loopback URL is accepted.
 */
export function parsePastedOAuthCallbackUrl(
  rawInput: string,
  expectedRedirectUrl: URL,
  expectedState: string,
  displayName: string,
): ParsedOAuthCallbackResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: "Paste the full address your browser landed on after approving sign-in.",
    };
  }
  let parsed: URL | undefined;
  for (const candidate of [trimmed, `http://${trimmed}`]) {
    try {
      const url = new URL(candidate);
      if (url.protocol === "http:" || url.protocol === "https:") {
        parsed = url;
        break;
      }
    } catch {
      // Try next candidate.
    }
  }
  if (!parsed) {
    return {
      ok: false,
      message: "That isn't a valid URL. Paste the full address from your browser's address bar.",
    };
  }
  const expectedBase = `${expectedRedirectUrl.origin}${expectedRedirectUrl.pathname}`;
  const actualBase = `${parsed.origin}${parsed.pathname}`;
  if (actualBase !== expectedBase || parsed.searchParams.get("state") !== expectedState) {
    return {
      ok: false,
      message: "That address doesn't match this sign-in attempt. Paste the page your browser opened after approving.",
    };
  }
  const error = parsed.searchParams.get("error");
  if (error) {
    const declined = error === "access_denied";
    return {
      ok: false,
      declined,
      message: declined
        ? `Sign-in to ${displayName} was declined.`
        : `${displayName} returned an OAuth error (${error.slice(0, 64)}). Start sign-in again.`,
    };
  }
  const code = parsed.searchParams.get("code");
  if (!code) {
    return {
      ok: false,
      message: "That callback address is missing its authorization code. Paste the complete URL from your browser.",
    };
  }
  return { ok: true, code };
}
