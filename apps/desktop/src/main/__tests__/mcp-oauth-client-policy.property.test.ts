import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyProviderAuthorizationParams,
  isConfiguredIssuerAllowed,
  isLoopbackHostname,
  isTokenEndpointTrusted,
  parsePastedOAuthCallbackUrl,
  parseTrustedOAuthUrl,
  prepareRemoteOAuthClient,
} from "../mcp-connections/mcp-oauth-client-policy";

const hostLabelArb = fc
  .stringMatching(/^[a-z][a-z0-9]{1,8}$/)
  .filter((value) => value !== "localhost");

const domainArb = fc
  .tuple(hostLabelArb, fc.constantFrom("example.com", "example.org", "example.net", "acme.dev"))
  .map(([sub, root]) => `${sub}.${root}`);

describe("mcp-oauth-client-policy properties", () => {
  it("never permits a configured client secret to be sent to an unpinned third-party issuer", () => {
    fc.assert(
      fc.property(domainArb, domainArb, (serverHost, issuerHost) => {
        const serverUrl = `https://${serverHost}/mcp`;
        const discoveredIssuer = `https://${issuerHost}`;
        const allowed = isConfiguredIssuerAllowed(
          serverUrl,
          undefined,
          discoveredIssuer,
          true,
        );
        expect(allowed).toBe(serverHost === issuerHost);
      }),
      { numRuns: 100 },
    );
  });

  it("permits a third-party issuer when explicitly pinned (ignoring trailing slash) and rejects mismatches", () => {
    fc.assert(
      fc.property(domainArb, domainArb, domainArb, fc.boolean(), (serverHost, pinnedHost, discoveredHost, trailingSlash) => {
        const serverUrl = `https://${serverHost}/mcp`;
        const pinnedIssuer = `https://${pinnedHost}/auth${trailingSlash ? "/" : ""}`;
        const discoveredIssuer = `https://${discoveredHost}/auth`;
        const allowed = isConfiguredIssuerAllowed(
          serverUrl,
          { issuer: pinnedIssuer },
          discoveredIssuer,
          true,
        );
        expect(allowed).toBe(pinnedHost === discoveredHost);
      }),
      { numRuns: 100 },
    );
  });

  it("never permits a configured client secret to be sent to an unpinned third-party token endpoint", () => {
    fc.assert(
      fc.property(domainArb, domainArb, (issuerHost, tokenHost) => {
        const discoveredIssuer = `https://${issuerHost}`;
        const discoveredTokenEndpoint = `https://${tokenHost}/oauth/token`;
        const trusted = isTokenEndpointTrusted(
          undefined,
          discoveredIssuer,
          discoveredTokenEndpoint,
          true,
        );
        expect(trusted).toBe(issuerHost === tokenHost);
      }),
      { numRuns: 100 },
    );
  });

  it("allows token endpoint on pinned issuer origin or exact pinned tokenEndpoint URL", () => {
    expect(
      isTokenEndpointTrusted(
        undefined,
        "https://accounts.google.com",
        "https://accounts.google.com/o/oauth2/token",
        true,
      ),
    ).toBe(true);

    // Google uses accounts.google.com as issuer and oauth2.googleapis.com as token endpoint;
    // pinning tokenEndpoint explicitly authorizes oauth2.googleapis.com.
    expect(
      isTokenEndpointTrusted(
        {
          tokenEndpoint: "https://oauth2.googleapis.com/token",
        },
        "https://accounts.google.com",
        "https://oauth2.googleapis.com/token",
        true,
      ),
    ).toBe(true);

    // Without pinning oauth2.googleapis.com, a secret must not go there.
    expect(
      isTokenEndpointTrusted(
        undefined,
        "https://accounts.google.com",
        "https://oauth2.googleapis.com/token",
        true,
      ),
    ).toBe(false);
  });

  it("rejects untrusted OAuth URLs (plain non-loopback HTTP, userinfo, fragments, non-HTTP schemes)", () => {
    expect(parseTrustedOAuthUrl("https://auth.example.com/oauth")).toBeDefined();
    expect(parseTrustedOAuthUrl("http://127.0.0.1:8080/oauth")).toBeDefined();
    expect(parseTrustedOAuthUrl("http://localhost:8080/oauth")).toBeDefined();
    expect(parseTrustedOAuthUrl("http://[::1]:8080/oauth")).toBeDefined();
    expect(parseTrustedOAuthUrl("http://auth.example.com/oauth")).toBeUndefined();
    expect(parseTrustedOAuthUrl("https://user:pass@auth.example.com/oauth")).toBeUndefined();
    expect(parseTrustedOAuthUrl("https://auth.example.com/oauth#frag")).toBeUndefined();
    expect(parseTrustedOAuthUrl("javascript:alert(1)")).toBeUndefined();
    expect(parseTrustedOAuthUrl("file:///etc/passwd")).toBeUndefined();
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.999.0.1")).toBe(false);
  });

  it("appends offline refresh params for Google authorization URLs without clobbering existing params", () => {
    const google = applyProviderAuthorizationParams(
      new URL("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc"),
    );
    expect(google.searchParams.get("access_type")).toBe("offline");
    expect(google.searchParams.get("prompt")).toBe("consent");

    const googlePreserved = applyProviderAuthorizationParams(
      new URL("https://accounts.google.com/o/oauth2/v2/auth?access_type=online&prompt=select_account"),
    );
    expect(googlePreserved.searchParams.get("access_type")).toBe("online");
    expect(googlePreserved.searchParams.get("prompt")).toBe("select_account");

    const other = applyProviderAuthorizationParams(
      new URL("https://auth.example.com/authorize?client_id=abc"),
    );
    expect(other.searchParams.has("access_type")).toBe(false);
    expect(other.searchParams.has("prompt")).toBe(false);
  });

  it("validates pasted OAuth callback URLs strictly against redirect URI and state", () => {
    const redirect = new URL("http://127.0.0.1:53682/oauth/callback");
    const state = "state-token-123";

    // Full URL and schemeless address-bar copy both succeed.
    expect(
      parsePastedOAuthCallbackUrl(
        `http://127.0.0.1:53682/oauth/callback?code=auth-code-99&state=${state}`,
        redirect,
        state,
        "Linear",
      ),
    ).toEqual({ ok: true, code: "auth-code-99" });

    expect(
      parsePastedOAuthCallbackUrl(
        `127.0.0.1:53682/oauth/callback?code=auth-code-99&state=${state}`,
        redirect,
        state,
        "Linear",
      ),
    ).toEqual({ ok: true, code: "auth-code-99" });

    // Wrong state, wrong port, missing code, and declined error are handled accurately.
    expect(
      parsePastedOAuthCallbackUrl(
        `http://127.0.0.1:53682/oauth/callback?code=auth-code-99&state=other-state`,
        redirect,
        state,
        "Linear",
      ).ok,
    ).toBe(false);

    expect(
      parsePastedOAuthCallbackUrl(
        `http://127.0.0.1:9999/oauth/callback?code=auth-code-99&state=${state}`,
        redirect,
        state,
        "Linear",
      ).ok,
    ).toBe(false);

    const declined = parsePastedOAuthCallbackUrl(
      `http://127.0.0.1:53682/oauth/callback?error=access_denied&state=${state}`,
      redirect,
      state,
      "Linear",
    );
    expect(declined).toMatchObject({ ok: false, declined: true });
  });

  it("preserves, replaces, and clears stored OAuth client secrets in prepareRemoteOAuthClient", () => {
    const preserved = prepareRemoteOAuthClient({ clientId: "cid-1" }, "stored-secret");
    expect(preserved.config).toEqual({ clientId: "cid-1", hasClientSecret: true });
    expect(preserved.clientSecret).toBe("stored-secret");

    const cleared = prepareRemoteOAuthClient({ clientId: "cid-1", clientSecret: "" }, "stored-secret");
    expect(cleared.config).toEqual({ clientId: "cid-1" });
    expect(cleared.clientSecret).toBeUndefined();

    const replaced = prepareRemoteOAuthClient(
      {
        clientId: "cid-1",
        clientSecret: "new-secret",
        issuer: "https://accounts.google.com",
      },
      "stored-secret",
    );
    expect(replaced.config).toEqual({
      clientId: "cid-1",
      hasClientSecret: true,
      issuer: "https://accounts.google.com/",
    });
    expect(replaced.clientSecret).toBe("new-secret");
  });
});
