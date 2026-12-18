import { rmSync, writeFileSync } from "node:fs";
import { apiKeySecretName, computeApiKeySha256Prefix } from "@pwragent/shared/api-keys";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../storage/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { Readable } from "node:stream";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import { type EmbeddingSettings, normalizeEmbeddingEndpoint } from "@pwragent/shared/embeddings";
import { embeddingAgentTool } from "../agent-tools/pwragent-embeddings-tool";
import { createEmbeddingRuntime, createOwnerEmbeddingRuntime } from "../embeddings/embedding-runtime";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import type { EmbeddingHttpRequest } from "../embeddings/embedding-http";
import { scriptRequestAllowed } from "../scripts/script-access";

const keyId = "ak_fixture1";
const fixtureKey: ApiKeyRecord = {
  id: keyId, provider: "openai", name: "Fixture", fingerprint: "test",
  valueSha256Prefix: computeApiKeySha256Prefix("fixture-key"), allowedFeatures: ["embeddings"], createdAt: "", updatedAt: "",
};
const embedRequest = (expectedSpaceId: string) => ({
  purpose: "query" as const, inputs: ["test one", "test two"], expectedSpaceId, allowExternal: true,
});
const mcpCaller = { backend: "codex", threadId: "synthetic-thread", turnId: "test-turn", transport: "mcp" } as const;

function response(statusCode: number, json: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(json))]), { statusCode }) as unknown as IncomingMessage;
}

function fixture() {
  let settings: EmbeddingSettings = { provider: "off" };
  let key = fixtureKey;
  let keyPresent = true;
  const request = vi.fn<EmbeddingHttpRequest>(async () => response(200, {
    data: [{ index: 1, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }],
    usage: { prompt_tokens: 3 },
  }));
  const recordAuthError = vi.fn();
  const resolveKey = vi.fn(async (_id: string, _endpoint: string): Promise<string | undefined> => "fixture-key");
  const readSettings = vi.fn(() => settings);
  const runtime = createEmbeddingRuntime({
    readSettings,
    readKeyRecords: () => [key],
    keyPresent: () => keyPresent,
    resolveKey, recordAuthError, request,
  });
  return {
    ...runtime, readSettings, recordAuthError, request, resolveKey,
    setSettings: (next: EmbeddingSettings) => { settings = next; },
    setKey: (next: ApiKeyRecord) => { key = next; },
    setKeyPresent: (present: boolean) => { keyPresent = present; },
  };
}

type AdmissionCommand = "owner" | "mcp" | "finish";

async function replayAdmission(commands: readonly AdmissionCommand[]) {
  const f = fixture();
  f.setSettings({ provider: "local", endpoint: "http://127.0.0.1:8080", model: "fixture", dimensions: 2, mcpAccess: "local" });
  const input = embedRequest(f.embeddings.describe()!.id);
  f.readSettings.mockClear();
  const held: (() => void)[] = [];
  f.request.mockImplementation(() => {
    const next = Promise.withResolvers<IncomingMessage>();
    held.push(() => next.resolve(response(200, {
      data: [{ index: 0, embedding: [0, 1] }, { index: 1, embedding: [1, 0] }],
    })));
    return next.promise;
  });
  const active: Promise<string>[] = [];
  let admits = 0;
  try {
    for (const command of commands) {
      if (command === "finish") {
        held.shift()?.();
        const completed = active.shift();
        if (completed) await expect(completed).resolves.toBe("ok");
        continue;
      }
      const service = command === "owner" ? f.embeddings : f.mcp;
      const result = service.embed(input).then(() => "ok", (error: { code: string }) => error.code);
      if (active.length === 2) {
        // A busy request must settle without sending a third transport call.
        expect(f.request).toHaveBeenCalledTimes(admits);
        await expect(result).resolves.toBe("busy");
      } else {
        admits++;
        active.push(result);
      }
      expect({ requests: f.request.mock.calls.length, settingsReads: f.readSettings.mock.calls.length })
        .toEqual({ requests: admits, settingsReads: admits });
    }
  } finally {
    for (const release of held) release();
    await Promise.all(active);
  }
}

describe("embedding provider boundary", () => {
  it("shares two transport slots across owner and MCP and rejects excess work before resolving settings", async () => {
    await replayAdmission(["owner", "mcp", "owner", "mcp", "finish", "mcp", "finish", "finish"]);
  });

  it("avoids provider selection for saturated owner-only bursts", async () => {
    await replayAdmission(["owner", "owner", "owner", "owner"]);
  });

  it("agrees with a shared admission queue through mixed submissions and provider completions", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<AdmissionCommand>("owner", "mcp", "finish"), {
      minLength: 4, maxLength: 40, size: "max",
    }), replayAdmission), { numRuns: 5 });
  });

  it("defaults off and isolates OpenAI, compatible hosted, and local credentials", async () => {
    const f = fixture();
    expect(f.embeddings.describe()).toBeNull();
    expect(f.mcp.describe()).toBeNull();
    f.setSettings({ provider: "openai", endpoint: "https://other.example/v1", dimensions: 2, apiKeyId: keyId });
    const hosted = f.embeddings.describe()!;
    await expect(f.embeddings.embed(embedRequest(hosted.id))).resolves.toMatchObject({ vectors: [[0, 1], [1, 0]] });
    expect(f.request.mock.calls[0]?.[0].href).toBe("https://api.openai.com/v1/embeddings");
    expect(f.request.mock.calls[0]?.[1].Authorization).toBe("Bearer fixture-key");
    expect(f.mcp.describe()).toBeNull();

    f.setSettings({ provider: "custom", endpoint: "https://other.example/v1", model: "fake", dimensions: 2, apiKeyId: keyId });
    const custom = f.embeddings.describe()!;
    await expect(f.embeddings.embed(embedRequest(custom.id))).rejects.toMatchObject({ code: "unavailable" });
    f.setKey({ ...fixtureKey, provider: "custom", baseUrl: "https://first.example/v1" });
    await expect(f.embeddings.embed(embedRequest(custom.id))).rejects.toMatchObject({ code: "unavailable" });
    expect(f.request).toHaveBeenCalledTimes(1);
    f.setKey({ ...fixtureKey, provider: "custom", baseUrl: "https://other.example/another-path" });
    await expect(f.embeddings.embed(embedRequest(custom.id))).resolves.toMatchObject({ provider: "custom" });
    expect(f.request.mock.calls[1]?.[0].href).toBe("https://other.example/v1/embeddings");

    f.setSettings({ provider: "local", model: "fake", dimensions: 2, endpoint: "http://127.0.0.1:8080", apiKeyId: keyId });
    await expect(f.embeddings.embed(embedRequest(f.embeddings.describe()!.id))).resolves.toMatchObject({ provider: "local" });
    expect(f.request.mock.calls[2]?.[1].Authorization).toBeUndefined();
    expect(f.resolveKey).toHaveBeenCalledTimes(2);
  });

  it("advertises the MCP tool only when the owner grant matches the selected ready provider", () => {
    const f = fixture();
    for (const provider of ["off", "local", "openai", "openrouter", "custom"] as const) {
      for (const mcpAccess of ["off", "local", "openai"] as const) {
        for (const keyPresent of [false, true]) {
          const endpoint = provider === "local" ? "http://127.0.0.1:8080/v1" : "https://example.invalid/v1";
          f.setSettings({
            provider, mcpAccess, apiKeyId: keyId, endpoint, dimensions: 2,
            model: provider === "openai" ? "text-embedding-3-small" : "synthetic-model",
          });
          f.setKeyPresent(keyPresent);
          const shouldAdvertise = (provider === "local" && mcpAccess === "local")
            || (provider === "openai" && mcpAccess === "openai" && keyPresent);
          expect(Boolean(embeddingAgentTool(f.mcp, async () => false))).toBe(shouldAdvertise);
        }
      }
    }
    expect(f.resolveKey).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("never follows a redirect and keeps provider errors and credentials out of errors", async () => {
    const f = fixture();
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId });
    const request = embedRequest(f.embeddings.describe()!.id);
    f.request.mockResolvedValueOnce(Object.assign(response(307, "secret body"), { headers: { location: "https://other.example" } }));
    await expect(f.embeddings.embed(request)).rejects.toMatchObject({ code: "provider_rejected" });
    expect(f.request).toHaveBeenCalledTimes(1);
    f.request.mockResolvedValueOnce(response(401, { error: "fixture-key" }));
    await expect(f.embeddings.embed(request)).rejects.toMatchObject({ message: "The embedding provider rejected the request." });
    expect(f.recordAuthError).toHaveBeenCalledWith(keyId, 401);
    f.request.mockRejectedValueOnce(new Error("fixture-key"));
    await expect(f.embeddings.embed(request)).rejects.toMatchObject({ message: "The selected embedding provider is unavailable." });
  });

  it("does not send a second request when the real loopback transport receives a redirect", async () => {
    const paths: string[] = [];
    const server = createServer((request, reply) => {
      paths.push(request.url ?? "");
      request.resume();
      if (request.url === "/v1/embeddings") {
        reply.writeHead(307, { Location: "/second-destination" }).end();
      } else {
        reply.writeHead(400).end();
      }
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address.");
      const { embeddings } = createEmbeddingRuntime({
        readSettings: () => ({ provider: "local", endpoint: `http://127.0.0.1:${address.port}`, model: "fixture", dimensions: 2 }),
        readKeyRecords: () => [],
        keyPresent: () => false,
        resolveKey: async () => undefined,
        recordAuthError: () => {},
      });
      await expect(embeddings.embed(embedRequest(embeddings.describe()!.id)))
        .rejects.toMatchObject({ code: "provider_rejected" });
      expect(paths).toEqual(["/v1/embeddings"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("checks the current owner grant again after reading the credential", async () => {
    const f = fixture();
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId, mcpAccess: "openai" });
    f.resolveKey.mockImplementationOnce(async () => {
      f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId, mcpAccess: "off" });
      return "fixture-key";
    });
    const tool = embeddingAgentTool(f.mcp, async () => true)!;
    await expect(tool.dispatch({ purpose: "query", inputs: ["test one", "test two"] }, mcpCaller))
      .resolves.toMatchObject({ ok: false, code: "unavailable" });
    expect(f.request).not.toHaveBeenCalled();
  });

  it("does not send a newly rotated secret with the previous vault metadata", async () => {
    const f = fixture();
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId });
    const pendingSecret = Promise.withResolvers<string>();
    f.resolveKey.mockReturnValueOnce(pendingSecret.promise);
    const pending = f.embeddings.embed(embedRequest(f.embeddings.describe()!.id));
    // The vault can replace the secret while its TOML metadata is still being committed.
    pendingSecret.resolve("different-fixture-key");
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    expect(f.request).not.toHaveBeenCalled();
    f.setKey({ ...fixtureKey, valueSha256Prefix: computeApiKeySha256Prefix("different-fixture-key") });
    f.resolveKey.mockResolvedValueOnce("different-fixture-key");
    await expect(f.embeddings.embed(embedRequest(f.embeddings.describe()!.id))).resolves.toMatchObject({ provider: "openai" });
    expect(f.request.mock.calls[0]?.[1].Authorization).toBe("Bearer different-fixture-key");
  });

  it("requires trusted OpenAI authorization and only allows local script calls", async () => {
    const f = fixture();
    const args = { purpose: "document", inputs: ["test one", "test two"] };
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId, mcpAccess: "local" });
    expect(embeddingAgentTool(f.mcp, async () => true)).toBeUndefined();
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId, mcpAccess: "openai" });
    const denied = embeddingAgentTool(f.mcp, async () => false)!;
    await expect(denied.dispatch(args, mcpCaller)).resolves.toMatchObject({ code: "forbidden" });
    const granted = embeddingAgentTool(f.mcp, async () => true)!;
    await expect(granted.dispatch({ ...args, allowExternal: true }, mcpCaller))
      .resolves.toMatchObject({ code: "invalid_arguments" });
    await expect(granted.dispatch(args, { ...mcpCaller, source: "script" })).resolves.toMatchObject({ code: "forbidden" });
    expect(f.request).not.toHaveBeenCalled();
    await expect(granted.dispatch(args, mcpCaller)).resolves.toMatchObject({ ok: true });
    expect(scriptRequestAllowed("default", "embeddings_embed", args, { toolAllowlist: ["decisions_invoke"] })).toBe(false);
    f.setSettings({ provider: "local", model: "fake", dimensions: 2, endpoint: "http://127.0.0.1:8080", mcpAccess: "local" });
    await expect(embeddingAgentTool(f.mcp, async () => false)!.dispatch(args, { ...mcpCaller, source: "script" }))
      .resolves.toMatchObject({ ok: true });
  });

  it("preserves script origin through the real MCP server and router", async () => {
    const f = fixture();
    f.setSettings({ provider: "openai", dimensions: 2, apiKeyId: keyId, mcpAccess: "openai" });
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "embeddings", router: new AgentToolRouter([embeddingAgentTool(f.mcp, async () => true)!]) }],
      discoverScriptTools: async (_caller, entries) => ({
        visible: new Set(entries.map(entry => entry.tool)), executionMode: "full-access",
      }),
      authorizeToolCall: async () => null,
      resolveCallContext: () => mcpCaller,
    });
    const args = { purpose: "query", inputs: ["test one", "test two"] };
    try {
      await expect(server.scriptCatalog(mcpCaller, ["embeddings_embed"])).resolves.toMatchObject({ available: false });
      await expect(server.callFromScript(mcpCaller, "embeddings_embed", args, new AbortController().signal))
        .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
      expect(f.request).not.toHaveBeenCalled();
      f.setSettings({ provider: "local", model: "fixture", dimensions: 2, endpoint: "http://127.0.0.1:8080", mcpAccess: "local" });
      await expect(server.scriptCatalog(mcpCaller, ["embeddings_embed"])).resolves.toMatchObject({
        available: true, inputSchema: { required: ["purpose", "inputs"] },
      });
      await expect(server.callFromScript(mcpCaller, "embeddings_embed", args, new AbortController().signal))
        .resolves.toMatchObject({ provider: "local", vectors: [[0, 1], [1, 0]] });
      expect(f.request).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });

  it.each(["http://localhost:8080", "http://127.1", "http://0x7f.1", "http://127.0.0.1.nip.io",
    "http://[::ffff:127.0.0.1]", "http://127.0.0.1:8080/other", "http://foo@127.0.0.1", "http://127.0.0.1/?key=fixture"])(
    "rejects a local endpoint outside the explicit numeric loopback API (%s)",
    (endpoint) => expect(normalizeEmbeddingEndpoint("local", endpoint)).toBeUndefined(),
  );
});

it("commits zero SQLite writes while reading the vault, embedding, and handling a rejected key", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("pwragent-embedding-budget-");
  const db = StateDb.open(dbPath);
  try {
    const storage = new DbBackedSafeStorageSecretStore({
      decryptString: (value) => value.toString("utf8"),
      encryptString: (value) => Buffer.from(value, "utf8"),
      getSelectedStorageBackend: () => "keychain",
      isEncryptionAvailable: () => true,
    }, db);
    await storage.setSecret(apiKeySecretName(keyId), "fixture-key");
    const configPath = join(tempDir, "config.toml");
    writeFileSync(configPath, `
[models.embeddings]
provider = "openai"
dimensions = 2
api_key_id = "${keyId}"

[[api_keys.keys]]
id = "${keyId}"
name = "Fixture"
provider = "openai"
fingerprint = "fixture"
value_sha256_prefix = "${fixtureKey.valueSha256Prefix}"
allowed_features = ["embeddings"]
created_at = "2026-12-16T00:00:00.000Z"
updated_at = "2026-12-16T00:00:00.000Z"
`);
    const settings = new DesktopSettingsService({ configPath, secretStore: storage, env: {} });
    const authError = vi.spyOn(settings, "recordApiKeyAuthError");
    const request = vi.fn<EmbeddingHttpRequest>()
      .mockResolvedValueOnce(response(200, {
        data: [{ index: 0, embedding: [0, 1] }, { index: 1, embedding: [1, 0] }],
      })).mockResolvedValueOnce(response(401, {}));
    const { embeddings } = createOwnerEmbeddingRuntime(settings, () => true, request);
    const input = embedRequest(embeddings.describe()!.id);
    const { writes } = await measureSqliteWrites(async () => {
      expect((await embeddings.embed(input)).vectors).toEqual([[0, 1], [1, 0]]);
      await expect(embeddings.embed(input)).rejects.toMatchObject({ code: "provider_rejected" });
      expect(authError).toHaveBeenCalledWith(keyId, expect.objectContaining({ statusCode: 401 }));
    });
    expectSqliteWriteBudget({
      scenario: "embeddings-call",
      note: "Hosted embeddings success and 401 with an existing named vault key. Zero writes or WAL growth per call.",
      writes,
    });
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
