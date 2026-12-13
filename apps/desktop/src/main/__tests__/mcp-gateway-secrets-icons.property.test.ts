import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { McpConnectionRecord } from "@pwragent/shared/contracts/mcp-connections";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { McpServerIconCache, stdioIconCacheKey } from "../mcp-connections/mcp-server-icons";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type GatewayCmd =
  | { kind: "update"; targetOrigin: "a" | "b"; keepSecretHeader: boolean; omitHeaders: boolean; setAutoReauth?: boolean; newOAuthSecret?: string | null }
  | { kind: "probe"; targetOrigin: "a" | "b" }
  | { kind: "setVaultReadFail"; fail: boolean }
  | { kind: "setVaultWriteFail"; fail: boolean }
  | { kind: "coldRestart" };

const gatewayCmdArb: fc.Arbitrary<GatewayCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("update" as const),
    targetOrigin: fc.constantFrom("a" as const, "b" as const),
    keepSecretHeader: fc.boolean(),
    omitHeaders: fc.boolean(),
    setAutoReauth: fc.option(fc.boolean(), { nil: undefined }),
    newOAuthSecret: fc.option(fc.constantFrom("oauth-sec-1", "oauth-sec-2", null), { nil: undefined }),
  }),
  fc.record({ kind: fc.constant("probe" as const), targetOrigin: fc.constantFrom("a" as const, "b" as const) }),
  fc.record({ kind: fc.constant("setVaultReadFail" as const), fail: fc.boolean() }),
  fc.record({ kind: fc.constant("setVaultWriteFail" as const), fail: fc.boolean() }),
  fc.constant({ kind: "coldRestart" as const }),
);

const gatewayScenarioArb = fc.array(gatewayCmdArb, { minLength: 2, maxLength: 14, size: "max" });

const ORIGIN_URL = {
  a: "https://alpha.mcp.example/mcp",
  b: "https://beta.mcp.example/mcp",
} as const;

async function replayGatewaySecretsModel(commands: readonly GatewayCmd[]): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "pwragent-mbt-gateway-"));
  tempDirs.push(dir);
  let savedRecords: McpConnectionRecord[] = [];
  let storedBlob: string | undefined;
  let failRead = false;
  let failWrite = false;
  const leakedToOrigin: Array<{ origin: string; apiKey: string }> = [];

  let credBlob: string | undefined;
  const settings = {
    getCodexSandboxMode: () => "workspace-write" as const,
    getMcpGatewayEnabled: () => true,
    getMcpGatewayConnections: () => structuredClone(savedRecords),
    setMcpGatewayConnections: (next: McpConnectionRecord[]) => {
      savedRecords = structuredClone(next);
    },
    resolveMcpConnectionCredentials: async () => credBlob,
    saveMcpConnectionCredentials: async (blob: string) => {
      credBlob = blob;
    },
    clearMcpConnectionCredentials: async () => {
      credBlob = undefined;
    },
    resolveMcpRemoteConnectionSecrets: async () => {
      if (failRead) throw new Error("remote secret read failed");
      return storedBlob;
    },
    saveMcpRemoteConnectionSecrets: async (blob: string) => {
      if (failWrite) throw new Error("remote secret write failed");
      storedBlob = blob;
    },
    clearMcpRemoteConnectionSecrets: async () => {
      if (failWrite) throw new Error("remote secret clear failed");
      storedBlob = undefined;
    },
  };

  const sandboxer = {
    readStatus: async () => ({ configured: false, state: "disconnected" as const }),
    onStatusChanged: () => () => undefined,
    startSignIn: async () => {
      throw new Error("unused");
    },
    cancelSignIn: async () => undefined,
    disconnect: async () => undefined,
    createTransport: async () => {
      throw new Error("unused");
    },
    getCleanupOnPrClose: () => true,
    setCleanupOnPrClose: async () => true,
  };

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const apiKey = new Headers(init?.headers).get("x-api-key");
    if (apiKey) leakedToOrigin.push({ origin: url.origin, apiKey });
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "Mock" } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const configPath = path.join(dir, "config.toml");
  const makeService = () => {
    const registry = new McpConnectionRegistry({ configPath });
    registry.setSandboxerTransport("local_cli");
    return {
      registry,
      service: new McpConnectionGatewayService({
        sandboxer: sandboxer as never,
        registry,
        settings: settings as never,
        fetchFn,
        leaseManager: null,
      }),
    };
  };

  let { registry, service } = makeService();
  const created = await service.createConnection({
    displayName: "Model Server",
    serverUrl: ORIGIN_URL.a,
    authMode: "oauth",
    headers: [{ name: "X-API-Key", secret: true, value: "secret-for-a" }],
    oauthClient: { clientId: "cid-a", clientSecret: "oauth-sec-a" },
  });
  await service.updateConnection({ connectionId: created.id, autoReauthorize: true });

  // Track which origin each secret value was issued for.
  const secretIssuedOrigin = new Map<string, string>([["secret-for-a", new URL(ORIGIN_URL.a).origin]]);
  let headerSeq = 0;

  const readVaultDirect = (): Record<string, { headers?: Record<string, string>; oauthClientSecret?: string }> => {
    if (!storedBlob) return {};
    return (JSON.parse(storedBlob) as { connections: Record<string, { headers?: Record<string, string>; oauthClientSecret?: string }> }).connections;
  };

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "setVaultReadFail") {
        failRead = cmd.fail;
        continue;
      }
      if (cmd.kind === "setVaultWriteFail") {
        failWrite = cmd.fail;
        continue;
      }
      if (cmd.kind === "coldRestart") {
        await service.close();
        ({ registry, service } = makeService());
        continue;
      }
      if (cmd.kind === "probe") {
        const beforeCount = leakedToOrigin.length;
        try {
          await service.probeConnection({
            connectionId: created.id,
            serverUrl: ORIGIN_URL[cmd.targetOrigin],
            headers: [{ name: "X-API-Key", secret: true }],
          });
        } catch {
          // Expected when origin differs or secret missing.
        }
        for (const sent of leakedToOrigin.slice(beforeCount)) {
          const issuedFor = secretIssuedOrigin.get(sent.apiKey);
          if (issuedFor) {
            expect(sent.origin, `step ${step}: probe leaked ${sent.apiKey} across origin`).toBe(issuedFor);
          }
        }
        continue;
      }
      if (cmd.kind === "update") {
        const snapshotBefore = structuredClone(registry.get(created.id)!);
        const blobBefore = storedBlob;
        const targetUrl = ORIGIN_URL[cmd.targetOrigin];
        const nextSecretVal = `secret-${cmd.targetOrigin}-${++headerSeq}`;
        const reqHeaders = cmd.omitHeaders
          ? undefined
          : cmd.keepSecretHeader
            ? [{ name: "X-API-Key", secret: true }]
            : [{ name: "X-API-Key", secret: true, value: nextSecretVal }];
        const reqOAuth = cmd.newOAuthSecret === undefined
          ? undefined
          : cmd.newOAuthSecret === null
            ? null
            : { clientId: "cid-a", clientSecret: cmd.newOAuthSecret };

        let succeeded = false;
        try {
          await service.updateConnection({
            connectionId: created.id,
            serverUrl: targetUrl,
            ...(reqHeaders !== undefined ? { headers: reqHeaders } : {}),
            ...(reqOAuth !== undefined ? { oauthClient: reqOAuth } : {}),
            ...(cmd.setAutoReauth !== undefined ? { autoReauthorize: cmd.setAutoReauth } : {}),
          });
          succeeded = true;
        } catch {
          // On failure, BOTH registry record and vault blob must remain unchanged!
          expect(
            registry.get(created.id),
            `step ${step}: failed updateConnection must roll back registry record cleanly`,
          ).toEqual(snapshotBefore);
          expect(
            storedBlob,
            `step ${step}: failed updateConnection must leave vault unchanged`,
          ).toBe(blobBefore);
        }

        if (succeeded) {
          if (!cmd.omitHeaders && !cmd.keepSecretHeader) {
            secretIssuedOrigin.set(nextSecretVal, new URL(targetUrl).origin);
          }
          // Invariant: config metadata and vault contents MUST stay in sync!
          const after = registry.get(created.id)!;
          const vaultEntry = readVaultDirect()[created.id];
          const hasSecretHeaderInConfig = Boolean(after.headers?.some((h) => h.secret));
          const hasSecretHeaderInVault = Boolean(vaultEntry?.headers && Object.keys(vaultEntry.headers).length > 0);
          expect(
            hasSecretHeaderInVault,
            `step ${step}: vault secret headers must match config headers`,
          ).toBe(hasSecretHeaderInConfig);

          const hasOAuthSecretInConfig = after.oauthClient?.hasClientSecret === true;
          const hasOAuthSecretInVault = Boolean(vaultEntry?.oauthClientSecret);
          expect(
            hasOAuthSecretInVault,
            `step ${step}: vault oauthClientSecret must match config hasClientSecret`,
          ).toBe(hasOAuthSecretInConfig);

          // Invariant: if origin changed, old origin's header secret must NEVER remain in vault.
          if (new URL(snapshotBefore.serverUrl).origin !== new URL(after.serverUrl).origin && vaultEntry?.headers) {
            for (const val of Object.values(vaultEntry.headers)) {
              const issuedFor = secretIssuedOrigin.get(val);
              if (issuedFor) {
                expect(
                  issuedFor,
                  `step ${step}: old origin secret carried across origin change`,
                ).toBe(new URL(after.serverUrl).origin);
              }
            }
          }
        }
      }
    }
  } finally {
    await service.close();
  }
}

// Pinned shrunk counterexample (seed: -967957496): rolling back a failed
// remoteSecrets.write via registry.update cleared autoReauthorize: true when
// serverUrl had changed.
const rollbackPreservesAutoReauthorizeCase: GatewayCmd[] = [
  { kind: "setVaultWriteFail", fail: true },
  {
    kind: "update",
    targetOrigin: "b",
    keepSecretHeader: false,
    omitHeaders: false,
    setAutoReauth: undefined,
    newOAuthSecret: undefined,
  },
];

// Pinned shrunk counterexample (seed: 47794458): when remoteSecrets.read failed
// on a cold service during an origin change, updateConnection saw both previous
// and next secrets as empty, skipped remoteSecrets.write, and left old-origin
// secrets orphaned in the vault under the repointed connectionId.
const originChangeNeverOrphansSecretsOnReadFailureCase: GatewayCmd[] = [
  { kind: "setVaultReadFail", fail: true },
  { kind: "coldRestart" },
  { kind: "setVaultWriteFail", fail: false },
  {
    kind: "update",
    targetOrigin: "b",
    keepSecretHeader: false,
    omitHeaders: true,
    setAutoReauth: undefined,
    newOAuthSecret: undefined,
  },
];

// Pinned same-origin read-failure case: an unrelated edit on the same origin
// must fail closed when remoteSecrets.read throws instead of overwriting stored
// secret headers with `{}`.
const sameOriginUpdateFailsClosedOnVaultReadFailureCase: GatewayCmd[] = [
  { kind: "setVaultReadFail", fail: true },
  { kind: "coldRestart" },
  {
    kind: "update",
    targetOrigin: "a",
    keepSecretHeader: false,
    omitHeaders: true,
    setAutoReauth: undefined,
    newOAuthSecret: "oauth-sec-2",
  },
];

describe("MCP gateway secrets & icon cache MBT + scaling probes", () => {
  it("restores autoReauthorize and the exact prior record when remoteSecrets.write fails after an origin change", () =>
    replayGatewaySecretsModel(rollbackPreservesAutoReauthorizeCase));

  it("never leaves old-origin secrets orphaned in the vault when remoteSecrets.read fails during an origin change", () =>
    replayGatewaySecretsModel(originChangeNeverOrphansSecretsOnReadFailureCase));

  it("refuses to silently wipe stored secret headers when a same-origin edit hits a vault read failure", () =>
    replayGatewaySecretsModel(sameOriginUpdateFailsClosedOnVaultReadFailureCase));

  it("preserves secret-origin isolation, vault-config parity, and atomic rollback across updates and vault failures", async () => {
    await fc.assert(fc.asyncProperty(gatewayScenarioArb, replayGatewaySecretsModel), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });

  it("never resurrects a forgotten icon from an in-flight resolveFavicon race", async () => {
    let releaseFetch!: () => void;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cache = new McpServerIconCache({
      fetchFn: async () => {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });

    const pending = cache.resolveFavicon("https://race.mcp.example/mcp");
    await Promise.resolve();
    // Connection is removed or repointed while favicon fetch is still in flight.
    cache.forget("https://race.mcp.example/mcp");
    releaseFetch();
    await pending;

    expect(cache.peek("https://race.mcp.example/mcp")).toBeUndefined();
    expect(cache.hasFresh("https://race.mcp.example/mcp")).toBe(false);
  });

  it("keeps cached server icons when one of several accounts sharing a URL is removed or repointed, and forgets once the last leaves", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pwragent-mbt-icons-multi-"));
    tempDirs.push(dir);
    const sharedUrl = "https://shared-account.mcp.example/mcp";
    const otherUrl = "https://other-account.mcp.example/mcp";
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const iconCache = new McpServerIconCache({
      fetchFn: async () =>
        new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    });
    const registry = new McpConnectionRegistry({ configPath: path.join(dir, "config.toml") });
    registry.setSandboxerTransport("local_cli");
    const service = new McpConnectionGatewayService({
      sandboxer: {
        readStatus: async () => ({ configured: false, state: "disconnected" as const }),
        onStatusChanged: () => () => undefined,
        startSignIn: async () => { throw new Error("unused"); },
        cancelSignIn: async () => undefined,
        disconnect: async () => undefined,
        createTransport: async () => { throw new Error("unused"); },
        getCleanupOnPrClose: () => true,
        setCleanupOnPrClose: async () => true,
      } as never,
      registry,
      settings: {
        getCodexSandboxMode: () => "workspace-write" as const,
        getMcpGatewayEnabled: () => true,
        getMcpGatewayConnections: () => [],
        setMcpGatewayConnections: () => undefined,
        resolveMcpConnectionCredentials: async () => undefined,
        saveMcpConnectionCredentials: async () => undefined,
        clearMcpConnectionCredentials: async () => undefined,
        resolveMcpRemoteConnectionSecrets: async () => undefined,
        saveMcpRemoteConnectionSecrets: async () => undefined,
        clearMcpRemoteConnectionSecrets: async () => undefined,
      } as never,
      serverIcons: iconCache,
      leaseManager: null,
    });
    try {
      const work = await service.createConnection({ displayName: "Work", serverUrl: sharedUrl, authMode: "none" });
      const client = await service.createConnection({ displayName: "Client", serverUrl: sharedUrl, authMode: "none" });
      const personal = await service.createConnection({ displayName: "Personal", serverUrl: sharedUrl, authMode: "none" });

      await service.resolveConnectionIcons({ connectionIds: [work.id, client.id, personal.id] });
      expect(iconCache.peek(sharedUrl)).toBeDefined();

      // Removing one sibling must keep the cached icon for remaining siblings at sharedUrl.
      await service.removeConnection(client.id);
      expect(iconCache.peek(sharedUrl)).toBeDefined();

      // Repointing a second sibling away must still keep the icon for the last remaining sibling.
      await service.updateConnection({ connectionId: personal.id, serverUrl: otherUrl });
      expect(iconCache.peek(sharedUrl)).toBeDefined();

      // Removing the final connection at sharedUrl must evict the cached icon.
      await service.removeConnection(work.id);
      expect(iconCache.peek(sharedUrl)).toBeUndefined();
    } finally {
      await service.close();
    }
  });

  it("resolves, exposes, and evicts local stdio app icons through McpConnectionGatewayService", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pwragent-mbt-icons-stdio-"));
    tempDirs.push(dir);
    const fakeIcon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const iconCache = new McpServerIconCache({
      localAppIcons: {
        resolveForStdioCommand: async (command) =>
          command.includes("PwrDisk.app") ? fakeIcon : undefined,
        resolveForLoopbackUrl: async () => undefined,
        resolveForIpcUrl: async () => undefined,
      },
    });
    const registry = new McpConnectionRegistry({ configPath: path.join(dir, "config.toml") });
    registry.setSandboxerTransport("local_cli");
    const service = new McpConnectionGatewayService({
      sandboxer: {
        readStatus: async () => ({ configured: false, state: "disconnected" as const }),
        onStatusChanged: () => () => undefined,
        startSignIn: async () => { throw new Error("unused"); },
        cancelSignIn: async () => undefined,
        disconnect: async () => undefined,
        createTransport: async () => { throw new Error("unused"); },
        getCleanupOnPrClose: () => true,
        setCleanupOnPrClose: async () => true,
      } as never,
      registry,
      settings: {
        getCodexSandboxMode: () => "workspace-write" as const,
        getMcpGatewayEnabled: () => true,
        getMcpGatewayConnections: () => [],
        setMcpGatewayConnections: () => undefined,
        resolveMcpConnectionCredentials: async () => undefined,
        saveMcpConnectionCredentials: async () => undefined,
        clearMcpConnectionCredentials: async () => undefined,
        resolveMcpRemoteConnectionSecrets: async () => undefined,
        saveMcpRemoteConnectionSecrets: async () => undefined,
        clearMcpRemoteConnectionSecrets: async () => undefined,
        resolveMcpStdioConnectionSecrets: async () => undefined,
        saveMcpStdioConnectionSecrets: async () => undefined,
        clearMcpStdioConnectionSecrets: async () => undefined,
      } as never,
      serverIcons: iconCache,
      leaseManager: null,
    });
    try {
      const pwrDisk = registry.createStdio({
        displayName: "PwrDisk",
        launch: { command: "/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", args: ["mcp"], env: [] },
      });
      const resolved = await service.resolveConnectionIcons({ connectionIds: [pwrDisk.id] });
      expect(resolved.icons[pwrDisk.id]).toBe(fakeIcon);

      const listed = await service.listConnections();
      const row = listed.find((entry) => entry.id === pwrDisk.id);
      expect(row?.iconDataUrl).toBe(fakeIcon);

      const cacheKey = stdioIconCacheKey("/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", ["mcp"]);
      expect(iconCache.peek(cacheKey)).toBe(fakeIcon);

      await service.removeConnection(pwrDisk.id);
      expect(iconCache.peek(cacheKey)).toBeUndefined();
    } finally {
      await service.close();
    }
  });

  it("scales favicon and advertised icon fetches sub-linearly per origin and avoids repeated vault decryption per request", async () => {
    let iconFetches = 0;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const iconCache = new McpServerIconCache({
      fetchFn: async () => {
        iconFetches += 1;
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });

    // 10 distinct MCP endpoints on the SAME host should share 1 favicon fetch, not 10.
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        iconCache.resolveFavicon(`https://shared.corp.example/mcp-${idx}`),
      ),
    );
    expect(iconFetches).toBe(1);

    // Repeated rememberAdvertisedIcon for the same URL + advertisedSrc should reuse fresh cache.
    iconFetches = 0;
    for (let i = 0; i < 5; i += 1) {
      await iconCache.rememberAdvertisedIcon(
        "https://adv.corp.example/mcp",
        "https://adv.corp.example/logo.png",
      );
    }
    expect(iconFetches).toBe(1);
  });

  it("caches McpRemoteSecretVault reads in memory so R outbound requests do not decrypt the secret store R times", async () => {
    const { McpRemoteSecretVault } = await import("../mcp-connections/mcp-remote-secret-vault");
    let decryptReads = 0;
    let blob: string | undefined;
    const vault = new McpRemoteSecretVault({
      settings: {
        resolveMcpRemoteConnectionSecrets: async () => {
          decryptReads += 1;
          return blob;
        },
        saveMcpRemoteConnectionSecrets: async (next) => {
          blob = next;
        },
        clearMcpRemoteConnectionSecrets: async () => {
          blob = undefined;
        },
      },
    });
    for (let i = 0; i < 10; i += 1) {
      await vault.write(`conn-${i}`, { headers: { "X-API-Key": `secret-${i}` } });
    }
    decryptReads = 0;
    for (let r = 0; r < 20; r += 1) {
      const entry = await vault.read(`conn-${r % 10}`);
      expect(entry.headers?.["X-API-Key"]).toBe(`secret-${r % 10}`);
    }
    expect(decryptReads).toBeLessThanOrEqual(1);
  });
});
