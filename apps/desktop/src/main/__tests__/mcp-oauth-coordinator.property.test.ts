import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { McpOAuthSessionCoordinator } from "../mcp-connections/mcp-oauth-session-coordinator";
import type {
  McpCredentialVault,
  McpOAuthCredential,
} from "../mcp-connections/mcp-credential-vault";

type OAuthCommand =
  | { kind: "fetch401" }
  | { kind: "fetch200" }
  | { kind: "setVaultWritable"; writable: boolean }
  | { kind: "disconnect" }
  | { kind: "authorize"; via: "loopback" | "paste" };

const oauthCommandArb: fc.Arbitrary<OAuthCommand> = fc.oneof(
  fc.constant({ kind: "fetch401" as const }),
  fc.constant({ kind: "fetch200" as const }),
  fc.record({ kind: fc.constant("setVaultWritable" as const), writable: fc.boolean() }),
  fc.constant({ kind: "disconnect" as const }),
  fc.record({ kind: fc.constant("authorize" as const), via: fc.constantFrom("loopback" as const, "paste" as const) }),
);

const scenarioArb = fc.array(oauthCommandArb, { minLength: 2, maxLength: 16, size: "max" });

/**
 * Models an OAuth2 authorization server with single-use rotating refresh tokens
 * (replaying a retired refresh token fails with invalid_grant) and a credential
 * vault that can transiently reject writes.
 */
async function replayOAuthModel(commands: readonly OAuthCommand[]): Promise<void> {
  let tokenSeq = 1;
  let activeAccess = `access-${tokenSeq}`;
  let activeRefresh = `refresh-${tokenSeq}`;
  const retiredRefreshTokens = new Set<string>();
  let vaultWritable = true;
  let storedCredential: McpOAuthCredential | undefined = {
    resourceUrl: "https://mcp.example.com/mcp",
    redirectUrl: "http://127.0.0.1:4100/oauth/callback",
    tokens: {
      access_token: activeAccess,
      refresh_token: activeRefresh,
      token_type: "bearer",
    },
  };
  let disconnected = false;
  let force401 = false;

  const vault: Pick<McpCredentialVault, "read" | "write" | "delete"> = {
    read: async () => (storedCredential ? structuredClone(storedCredential) : undefined),
    write: async (_id, credential) => {
      if (!vaultWritable) throw new Error("keychain transiently unavailable");
      storedCredential = structuredClone(credential);
    },
    delete: async () => {
      storedCredential = undefined;
    },
  };

  const authFn = (async (provider: OAuthClientProvider, opts: { authorizationCode?: string }) => {
    if (opts.authorizationCode) {
      // A fresh browser authorization issues an independent grant; only switch
      // the oracle's active grant once saveTokens durably persists it.
      const nextSeq = tokenSeq + 1;
      const nextAccess = `access-${nextSeq}`;
      const nextRefresh = `refresh-${nextSeq}`;
      await provider.saveTokens?.({
        access_token: nextAccess,
        refresh_token: nextRefresh,
        token_type: "bearer",
      });
      retiredRefreshTokens.add(activeRefresh);
      tokenSeq = nextSeq;
      activeAccess = nextAccess;
      activeRefresh = nextRefresh;
      return "AUTHORIZED" as const;
    }
    const existing = await provider.tokens();
    if (!existing?.refresh_token) {
      await provider.redirectToAuthorization(new URL("https://mcp.example.com/authorize?state=s1"));
      return "REDIRECT" as const;
    }
    if (retiredRefreshTokens.has(existing.refresh_token) || existing.refresh_token !== activeRefresh) {
      throw new Error("invalid_grant: refresh token was already rotated and retired");
    }
    // Single-use refresh token rotation: upstream retires old refresh token immediately.
    retiredRefreshTokens.add(existing.refresh_token);
    tokenSeq += 1;
    activeAccess = `access-${tokenSeq}`;
    activeRefresh = `refresh-${tokenSeq}`;
    await provider.saveTokens?.({
      access_token: activeAccess,
      refresh_token: activeRefresh,
      token_type: "bearer",
    });
    return "AUTHORIZED" as const;
  }) as unknown as typeof auth;

  const fetchFn = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const authHeader = new Headers(init?.headers).get("authorization");
    if (force401 || authHeader !== `Bearer ${activeAccess}`) {
      force401 = false;
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("ok", { status: 200 });
  };

  const coordinator = new McpOAuthSessionCoordinator({
    authFn,
    connectionId: "mbt-oauth",
    serverUrl: new URL("https://mcp.example.com/mcp"),
    fetchFn,
    vault: vault as unknown as McpCredentialVault,
  });

  const authorizedFetch = coordinator.authorizedFetch();

  for (const [step, cmd] of commands.entries()) {
    if (cmd.kind === "setVaultWritable") {
      vaultWritable = cmd.writable;
      continue;
    }
    if (cmd.kind === "disconnect") {
      await coordinator.disconnect();
      disconnected = true;
      expect(storedCredential, `step ${step}: disconnect clears vault`).toBeUndefined();
      expect(coordinator.state, `step ${step}: disconnect state`).toBe("disconnected");
      continue;
    }
    if (cmd.kind === "authorize") {
      if (!vaultWritable) {
        // An initial authorization whose write fails cannot become durable.
        await expect(
          coordinator.authorize({
            redirectUrl: new URL("http://127.0.0.1:4100/oauth/callback"),
            onRedirect: async () => undefined,
            waitForCode: async () => "auth-code",
          }),
        ).rejects.toThrow(/keychain transiently unavailable/);
        continue;
      }
      await coordinator.authorize({
        redirectUrl: new URL("http://127.0.0.1:4100/oauth/callback"),
        onRedirect: async () => undefined,
        waitForCode: async () => "auth-code",
      });
      disconnected = false;
      expect(storedCredential?.tokens?.refresh_token, `step ${step}: authorize persisted`).toBe(activeRefresh);
      expect(coordinator.state, `step ${step}: authorize ready`).toBe("ready");
      continue;
    }
    if (disconnected) {
      await expect(authorizedFetch("https://mcp.example.com/mcp")).rejects.toThrow();
      expect(storedCredential, `step ${step}: disconnected vault never resurrected`).toBeUndefined();
      continue;
    }
    if (cmd.kind === "fetch401") {
      force401 = true;
      if (vaultWritable) {
        const response = await authorizedFetch("https://mcp.example.com/mcp");
        expect(response.status, `step ${step}: refresh recovers on writable vault`).toBe(200);
        expect(storedCredential?.tokens?.refresh_token, `step ${step}: rotated refresh persisted`).toBe(activeRefresh);
        expect(coordinator.state, `step ${step}: ready after writable refresh`).toBe("ready");
      } else {
        // Transient vault write failure surfaces an error, NEVER triggers invalid_grant
        // by replaying a retired refresh token on subsequent calls.
        let caught: unknown;
        try {
          await authorizedFetch("https://mcp.example.com/mcp");
        } catch (error) {
          caught = error;
        }
        expect(caught, `step ${step}: unwritable vault must surface storage failure`).toBeDefined();
        expect(
          String(caught),
          `step ${step}: must NEVER replay a retired refresh token (invalid_grant)`,
        ).not.toMatch(/invalid_grant|reauthorize/i);
        expect(
          coordinator.state,
          `step ${step}: transient storage error must not transition to reauthorization_required`,
        ).not.toBe("reauthorization_required");
      }
      continue;
    }
    if (cmd.kind === "fetch200") {
      // With an active access token in memory (even if vault was transiently unwritable),
      // a normal 200 request succeeds and flushes any unsaved rotated credential if vault recovered.
      const response = await authorizedFetch("https://mcp.example.com/mcp");
      expect(response.status, `step ${step}: fetch200 succeeds with live activeAccess`).toBe(200);
      if (vaultWritable) {
        expect(
          storedCredential?.tokens?.refresh_token,
          `step ${step}: unsaved rotated token flushed once vault recovered`,
        ).toBe(activeRefresh);
      }
    }
  }
}

// Pinned shrunk counterexample (seed: 243705818): a second 401 while vault writes
// are still failing previously replayed the retired refresh token and failed with
// invalid_grant instead of refreshing from the rotated in-memory unsavedCredential.
const repeatedOutageRefreshCase: OAuthCommand[] = [
  { kind: "setVaultWritable", writable: false },
  { kind: "fetch401" },
  { kind: "fetch401" },
];

// Pinned recovery case: live rotated access token serves 200 requests during an
// outage and flushes durably as soon as vault writes recover.
const outageRecoveryFlushCase: OAuthCommand[] = [
  { kind: "setVaultWritable", writable: false },
  { kind: "fetch401" },
  { kind: "fetch200" },
  { kind: "setVaultWritable", writable: true },
  { kind: "fetch200" },
];

// Pinned disconnect case: disconnecting while an unsaved rotated credential is in
// memory clears it permanently and never resurrects it once storage recovers.
const disconnectClearsUnsavedCase: OAuthCommand[] = [
  { kind: "setVaultWritable", writable: false },
  { kind: "fetch401" },
  { kind: "disconnect" },
  { kind: "setVaultWritable", writable: true },
  { kind: "fetch200" },
];

describe("McpOAuthSessionCoordinator model-based properties", () => {
  it("keeps rotated single-use refresh tokens active across repeated transient vault outages", () =>
    replayOAuthModel(repeatedOutageRefreshCase));

  it("serves requests with the in-memory rotated token during a vault outage and flushes on recovery", () =>
    replayOAuthModel(outageRecoveryFlushCase));

  it("never resurrects an unsaved rotated token after disconnect", () =>
    replayOAuthModel(disconnectClearsUnsavedCase));

  it("preserves single-use rotated refresh tokens across repeated transient vault outages", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replayOAuthModel), {
      numRuns: Number(process.env.MBT_RUNS ?? 10),
    });
  });
});
