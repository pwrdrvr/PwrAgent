import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { apiKeySecretName, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
  OPENCODE_CONFIG_SCHEMA_URL,
  OPENCODE_MATHOS_DEFAULT_BASE_URL,
  OPENCODE_OPENAI_COMPATIBLE_NPM,
  OPENCODE_OPENROUTER_DEFAULT_BASE_URL,
  OPENCODE_TOKEN_MISER_PLUGIN_FILENAME,
  opencodeProviderApiKeyEnv,
  readEligibleOpenCodeVaultEntries,
  resolveOpenCodeRuntimeConfigFromSettings,
  stageOpenCodeRuntimeConfig,
} from "../acp/opencode-provider-config";
import { OPENCODE_SESSION_PLUGIN_FILENAME } from "../acp/opencode-session-plugin";
import { acpAgentCapabilitiesForRegistryId } from "../acp/acp-agent-capabilities";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import {
  AcpBackendAdapter,
  buildAcpLaunchpadOptions,
  type AcpRuntimeClient,
} from "../app-server/acp-backend-adapter";
import {
  TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV,
  parseOpenCodePostToolUsePayload,
  parseOpenCodePreToolUsePayload,
} from "../token-miser/token-miser-hook-bridge";
import {
  TOKEN_MISER_OPENCODE_MODEL_VISIBLE_CAP_BYTES,
  tokenMiserProviderModelVisibleCapBytes,
} from "../token-miser/token-miser-types";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pwragent-opencode-cfg-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeVaultRecord(overrides: Partial<ApiKeyRecord> & Pick<ApiKeyRecord, "id" | "name" | "provider">): ApiKeyRecord {
  return {
    fingerprint: "sk-…1234",
    valueSha256Prefix: "abcdef12",
    allowedFeatures: ["codex_model_provider"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("opencode-provider-config", () => {
  it("maps Refuseless, Abliteration.ai, MathOS, and local providers with Chat Completions + reasoning_content", () => {
    const secrets = {
      refuseless: "sk-refuseless-live-secret-999",
      abliteration: "sk-abliteration-live-secret-888",
      mathos: "sk-mathos-live-secret-777",
    };

    const result = buildOpenCodeProviderConfig({
      providers: [
        {
          id: "refuseless",
          name: "Refuseless",
          baseUrl: "https://api.refuseless.com/v1",
          models: ["glm-5", "kimi-k2.5"],
          contextWindowCap: 131_072,
          modelMetadata: [
            { id: "glm-5", label: "GLM 5", contextWindow: 200_000, supportsImage: true },
          ],
        },
        {
          id: "abliteration",
          name: "Abliteration.ai",
          baseUrl: "https://api.abliteration.ai/v1",
          models: ["deepseek-r1"],
        },
        {
          id: "mathos",
          name: "MathOS",
          baseUrl: "https://os.openmathmodel.org/v1",
          models: ["openmath-reasoning"],
        },
        {
          id: "local-vllm",
          name: "Local vLLM",
          baseUrl: "http://127.0.0.1:8000/v1",
          models: ["qwen3-coder"],
        },
      ],
      providerKeys: secrets,
    });

    expect(result).toBeDefined();
    expect(result!.providerCount).toBe(4);
    expect(result!.config.$schema).toBe(OPENCODE_CONFIG_SCHEMA_URL);

    // Every raw secret is kept strictly in env, never inside the JSON document.
    const serializedConfig = JSON.stringify(result!.config);
    for (const secret of Object.values(secrets)) {
      expect(serializedConfig).not.toContain(secret);
    }

    const refuseless = result!.config.provider.refuseless!;
    expect(refuseless.npm).toBe(OPENCODE_OPENAI_COMPATIBLE_NPM);
    expect(refuseless.options).toEqual({
      baseURL: "https://api.refuseless.com/v1",
      apiKey: `{env:${opencodeProviderApiKeyEnv("refuseless")}}`,
    });
    expect(result!.env[opencodeProviderApiKeyEnv("refuseless")]).toBe(secrets.refuseless);
    expect(refuseless.models["glm-5"]).toEqual({
      name: "GLM 5",
      tool_call: true,
      reasoning: true,
      interleaved: { field: "reasoning_content" },
      modalities: { input: ["text", "image"], output: ["text"] },
      // Respects provider contextWindowCap (min(200_000, 131_072)).
      limit: { context: 131_072, output: 32_768 },
    });
    expect(refuseless.models["kimi-k2.5"]).toEqual({
      name: "kimi-k2.5",
      tool_call: true,
      reasoning: true,
      interleaved: { field: "reasoning_content" },
      limit: { context: 131_072, output: 32_768 },
    });

    // Provider without a secret omits apiKey cleanly.
    expect(result!.config.provider["local-vllm"]!.options).toEqual({
      baseURL: "http://127.0.0.1:8000/v1",
    });
    expect(result!.env[opencodeProviderApiKeyEnv("local-vllm")]).toBeUndefined();
  });

  it("includes eligible standalone API key vault entries and deduplicates covered endpoints", async () => {
    const mathosRecord = makeVaultRecord({ id: "k-mathos", name: "MathOS Vault", provider: "mathos" });
    const openrouterRecord = makeVaultRecord({ id: "k-or", name: "OpenRouter Vault", provider: "openrouter" });
    const customRecord = makeVaultRecord({
      id: "k-custom",
      name: "Refuseless Gateway",
      provider: "custom",
      baseUrl: "https://api.refuseless.com/v1",
    });
    const blockedFeatureRecord = makeVaultRecord({
      id: "k-blocked",
      name: "Blocked Provider",
      provider: "custom",
      baseUrl: "https://blocked.example.com/v1",
      allowedFeatures: ["decision_local"],
    });
    const missingUrlCustomRecord = makeVaultRecord({
      id: "k-no-url",
      name: "No URL Custom",
      provider: "custom",
    });
    const incompatibleProviderRecord = makeVaultRecord({
      id: "k-typesafe",
      name: "TypeSafe Key",
      provider: "typesafe",
      allowedFeatures: ["decision_jev"],
    });

    const secrets: Record<string, string> = {
      [apiKeySecretName("k-mathos")]: "sk-vault-mathos",
      [apiKeySecretName("k-or")]: "sk-vault-openrouter",
      [apiKeySecretName("k-custom")]: "sk-vault-refuseless",
      [apiKeySecretName("k-blocked")]: "sk-vault-blocked",
      [apiKeySecretName("k-no-url")]: "sk-vault-no-url",
      [apiKeySecretName("k-typesafe")]: "sk-vault-typesafe",
    };

    const vaultEntries = await readEligibleOpenCodeVaultEntries({
      records: [
        mathosRecord,
        openrouterRecord,
        customRecord,
        blockedFeatureRecord,
        missingUrlCustomRecord,
        incompatibleProviderRecord,
      ],
      getSecret: async (name) => secrets[name],
    });
    expect(vaultEntries.map((entry) => entry.record.id)).toEqual(["k-mathos", "k-or", "k-custom"]);

    const built = buildOpenCodeProviderConfig({
      // Explicit MathOS provider already covers https://os.openmathmodel.org/v1 -> should dedupe vault MathOS.
      providers: [
        {
          id: "mathos",
          name: "Configured MathOS",
          baseUrl: `${OPENCODE_MATHOS_DEFAULT_BASE_URL}/`,
          models: ["mathos-1"],
        },
      ],
      providerKeys: { mathos: "sk-configured-mathos" },
      vaultEntries,
    });

    expect(built).toBeDefined();
    expect(Object.keys(built!.config.provider)).toEqual(["mathos", "openrouter", "refuseless-gateway"]);
    expect(built!.config.provider.openrouter!.options.baseURL).toBe(OPENCODE_OPENROUTER_DEFAULT_BASE_URL);
    expect(built!.config.provider["refuseless-gateway"]!.options.baseURL).toBe("https://api.refuseless.com/v1");
    expect(built!.env[opencodeProviderApiKeyEnv("mathos")]).toBe("sk-configured-mathos");
    expect(built!.env[opencodeProviderApiKeyEnv("openrouter")]).toBe("sk-vault-openrouter");
    expect(built!.env[opencodeProviderApiKeyEnv("refuseless-gateway")]).toBe("sk-vault-refuseless");

    // Never leaks vault secrets into JSON.
    const json = JSON.stringify(built!.config);
    for (const secret of [...Object.values(secrets), "sk-configured-mathos"]) {
      expect(json).not.toContain(secret);
    }
  });

  it("returns undefined when no valid providers or vault entries exist", async () => {
    const resolved = await resolveOpenCodeRuntimeConfigFromSettings({
      resolveCodexModelProviders: () => [],
      resolveCodexModelProviderKeys: async () => ({}),
      resolveEligibleOpenCodeVaultEntries: async () => [],
    });
    expect(resolved).toBeUndefined();
  });

  it("stages a private secret-free opencode.json with restricted permissions in temp dir", async () => {
    const tempRoot = await makeTempDir();
    const runtimeConfig = buildOpenCodeProviderConfig({
      providers: [
        {
          id: "refuseless",
          name: "Refuseless",
          baseUrl: "https://api.refuseless.com/v1",
          models: ["glm-5"],
        },
      ],
      providerKeys: { refuseless: "sk-super-secret-value" },
    });
    expect(runtimeConfig).toBeDefined();

    const staged = await stageOpenCodeRuntimeConfig(runtimeConfig!, { tempRoot });
    expect(staged).toBeDefined();
    tempDirs.push(staged!.directory);

    expect(staged!.directory.startsWith(tempRoot)).toBe(true);
    expect(staged!.env.OPENCODE_CONFIG).toBe(staged!.configPath);
    expect(staged!.env[opencodeProviderApiKeyEnv("refuseless")]).toBe("sk-super-secret-value");

    const fileContents = await readFile(staged!.configPath, "utf8");
    expect(fileContents).not.toContain("sk-super-secret-value");
    expect(fileContents).toContain(`{env:${opencodeProviderApiKeyEnv("refuseless")}}`);

    if (process.platform !== "win32") {
      const dirStat = await stat(staged!.directory);
      const fileStat = await stat(staged!.configPath);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });

  it("injects OPENCODE_CONFIG and secret env vars at AcpStdioJsonRpcTransport launch and cleans up on close", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let fakeChild: (EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number | undefined;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      killed: boolean;
      kill: () => boolean;
    }) | undefined;

    const runtimeConfig = buildOpenCodeProviderConfig({
      providers: [
        {
          id: "mathos",
          name: "MathOS",
          baseUrl: "https://os.openmathmodel.org/v1",
          models: ["mathos-v1"],
        },
      ],
      providerKeys: { mathos: "sk-transport-secret" },
    });

    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:opencode",
        registryId: "opencode",
        distributionKind: "local",
        command: "/fake/opencode",
        args: ["acp"],
        env: {},
      },
      baseEnv: {},
      resolveOpenCodeRuntimeConfig: async () => runtimeConfig,
      spawn: (_command, _args, options) => {
        capturedEnv = options.env;
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: undefined as number | undefined,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          killed: false,
          kill: () => {
            child.killed = true;
            child.exitCode = 0;
            queueMicrotask(() => {
              child.emit("exit", 0, null);
              child.emit("close", 0, null);
            });
            return true;
          },
        });
        fakeChild = child;
        return child as unknown as ChildProcess;
      },
    });

    await transport.connect();
    expect(fakeChild).toBeDefined();
    expect(capturedEnv?.OPENCODE_CONFIG).toBeDefined();
    expect(capturedEnv?.[opencodeProviderApiKeyEnv("mathos")]).toBe("sk-transport-secret");

    const stagedConfigPath = capturedEnv!.OPENCODE_CONFIG!;
    const stagedDir = path.dirname(stagedConfigPath);
    const written = await readFile(stagedConfigPath, "utf8");
    expect(written).not.toContain("sk-transport-secret");
    expect(written).toContain("https://os.openmathmodel.org/v1");

    await transport.close();
    await expect(stat(stagedDir)).rejects.toThrow();
  });

  it("supplies staged OpenCode provider configuration to the pooled ACP process", async () => {
    const tempDir = await makeTempDir();
    const fixture = path.join(tempDir, "acp-fixture.cjs");
    const capturePath = path.join(tempDir, "config-path");
    await writeFile(fixture, [
      "const { writeFileSync } = require('node:fs');",
      "writeFileSync(process.argv[2], process.env.OPENCODE_CONFIG ?? '');",
      "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
      "  const { id } = JSON.parse(line);",
      "  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }));",
      "});",
    ].join("\n"));
    const agent: AcpInstalledAgentRecord = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      version: "1.4.2",
      installStatus: "installed",
      authStatus: "not-required",
      distributionKind: "local",
      distributionSource: process.execPath,
      verificationStatus: "verified",
      allowlistRuleId: "local-opencode-cli",
      launchDescriptor: {
        backendId: "acp:opencode",
        registryId: "opencode",
        distributionKind: "local",
        command: process.execPath,
        args: [fixture, capturePath],
        env: {},
      },
      installedAt: 1,
      updatedAt: 1,
    };
    const baseUrl = "https://models.example.test/v1";
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: () => undefined,
      },
      acpRolloutStore: null,
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: () => undefined },
      discoverLocalAcpAgents: async () => [agent],
      resolveBaseEnv: () => ({}),
      resolveOpenCodeRuntimeConfig: () => buildOpenCodeProviderConfig({
        providers: [{ id: "fixture", name: "Fixture", baseUrl, models: ["fixture-model"] }],
        providerKeys: { fixture: "sk-fixture" },
      }),
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });

    try {
      await adapter.getClient("acp:opencode");
      const configPath = await readFile(capturePath, "utf8");
      expect(configPath).not.toBe("");
      expect(await readFile(configPath, "utf8")).toContain(baseUrl);
    } finally {
      await adapter.close();
    }
  });

  it("emits onOpenCodeVaultConfigChanged when standalone OpenCode-eligible vault keys change without triggering Codex reconnect", async () => {
    const tempDir = await makeTempDir();
    const secretStore = new MemoryDesktopSecretStore();
    const settingsService = new DesktopSettingsService({
      configPath: path.join(tempDir, "config.toml"),
      secretStore,
    });

    let openCodeNotifications = 0;
    let codexKeyNotifications = 0;
    settingsService.onOpenCodeVaultConfigChanged(() => {
      openCodeNotifications += 1;
    });
    settingsService.onCodexModelProviderKeysChanged(() => {
      codexKeyNotifications += 1;
    });

    const created = await settingsService.createApiKey({
      name: "Standalone MathOS",
      provider: "mathos",
      value: "sk-mathos-standalone-1",
      allowedFeatures: ["codex_model_provider"],
    });
    expect(created.key?.id).toBeDefined();
    expect(openCodeNotifications).toBe(1);
    expect(codexKeyNotifications).toBe(0);

    await settingsService.rotateApiKey({
      id: created.key!.id,
      value: "sk-mathos-standalone-2",
    });
    expect(openCodeNotifications).toBe(2);
    expect(codexKeyNotifications).toBe(0);

    await settingsService.updateApiKey({
      id: created.key!.id,
      name: "MathOS Renamed",
    });
    expect(openCodeNotifications).toBe(3);
    expect(codexKeyNotifications).toBe(0);

    await settingsService.deleteApiKey({ id: created.key!.id });
    expect(openCodeNotifications).toBe(4);
    expect(codexKeyNotifications).toBe(0);
  });

  it("replaces idle pooled OpenCode ACP clients after invalidateOpenCodeRuntimeConfig without interrupting active turns", async () => {
    let createdCount = 0;
    const closedIds: number[] = [];
    let firstClientActive = false;

    const opencodeAgent: AcpInstalledAgentRecord = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      version: "1.4.2",
      installStatus: "installed",
      authStatus: "not-required",
      distributionKind: "local",
      distributionSource: "/managed/opencode",
      verificationStatus: "verified",
      allowlistRuleId: "local-opencode-cli",
      launchDescriptor: {
        backendId: "acp:opencode",
        registryId: "opencode",
        distributionKind: "local",
        command: "/managed/opencode",
        args: ["acp"],
        env: {},
      },
      installedAt: 1,
      updatedAt: 1,
    };

    const adapter = new AcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: (backendId) => (backendId === "acp:opencode" ? opencodeAgent : undefined),
        listInstalledAgents: () => [opencodeAgent],
        upsertInstalledAgent: () => undefined,
      },
      acpRolloutStore: null,
      acpSessionStore: null,
      discoverLocalAcpAgents: async () => [opencodeAgent],
      createAcpClient: () => {
        const id = ++createdCount;
        let disconnected = false;
        const client: Partial<AcpRuntimeClient> = {
          get disconnected() {
            return disconnected;
          },
          initialize: async () => undefined,
          dispose: async () => {
            disconnected = true;
            closedIds.push(id);
          },
          hasActiveTurns: () => id === 1 && firstClientActive,
          hasActiveOperations: () => false,
          supportsSessionLoad: () => true,
        };
        return client as AcpRuntimeClient;
      },
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    try {
      const client1 = await adapter.getClient("acp:opencode");
      expect(createdCount).toBe(1);

      // Without invalidation, the pooled client is reused.
      expect(await adapter.getClient("acp:opencode")).toBe(client1);
      expect(createdCount).toBe(1);

      // Invalidate while a turn is active -> active client stays routed until idle.
      firstClientActive = true;
      adapter.invalidateOpenCodeRuntimeConfig();
      expect(await adapter.getClient("acp:opencode")).toBe(client1);
      expect(createdCount).toBe(1);
      expect(closedIds).toEqual([]);

      // Once idle, the next lookup disposes client 1 and spawns client 2 with fresh config.
      firstClientActive = false;
      const client2 = await adapter.getClient("acp:opencode");
      expect(client2).not.toBe(client1);
      expect(createdCount).toBe(2);
      expect(closedIds).toEqual([1]);

      // Subsequent lookup reuses client 2 until another invalidation.
      expect(await adapter.getClient("acp:opencode")).toBe(client2);
      expect(createdCount).toBe(2);
    } finally {
      await adapter.close();
    }
  });

  it("emits discovered models for standalone vault entries instead of empty models maps", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [],
      providerKeys: {},
      vaultEntries: [
        {
          record: makeVaultRecord({ id: "k-mathos", name: "MathOS", provider: "mathos" }),
          secret: "sk-mathos-standalone",
          discoveredModels: [
            { id: "mathos-coder-large", label: "MathOS Coder Large", contextWindow: 131_072 },
          ],
        },
      ],
    });
    expect(built).toBeDefined();
    expect(built!.config.provider.mathos?.models["mathos-coder-large"]).toEqual({
      name: "MathOS Coder Large",
      tool_call: true,
      reasoning: true,
      interleaved: { field: "reasoning_content" },
      limit: { context: 131_072, output: 32_768 },
    });
    expect(JSON.stringify(built!.config)).not.toContain("sk-mathos-standalone");
  });

  it("stages the OpenCode Token Miser plugin and prepends bundled rg on PATH without leaking secrets", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let fakeChild: (EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number | undefined;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      killed: boolean;
      kill: () => boolean;
    }) | undefined;
    const bundledToolsDir = await makeTempDir("pwragent-bundled-tools-");
    await writeFile(path.join(bundledToolsDir, "rg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    let bridgeStarted = false;

    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:opencode",
        registryId: "opencode",
        distributionKind: "local",
        command: "/fake/opencode",
        args: ["acp"],
        env: {},
      },
      baseEnv: { PATH: "/usr/bin:/bin" },
      bundledToolsDirectory: bundledToolsDir,
      platform: "darwin",
      opencodeTokenMiserHook: {
        bridgeDescriptorPath: "/tmp/pwragent-test-bridge.json",
        ensureBridgeStarted: async () => {
          bridgeStarted = true;
        },
      },
      spawn: (_command, _args, options) => {
        capturedEnv = options.env;
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: undefined as number | undefined,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          killed: false,
          kill: () => {
            child.killed = true;
            child.exitCode = 0;
            queueMicrotask(() => {
              child.emit("exit", 0, null);
              child.emit("close", 0, null);
            });
            return true;
          },
        });
        fakeChild = child;
        return child as unknown as ChildProcess;
      },
    });

    await transport.connect();
    try {
      expect(bridgeStarted).toBe(true);
      expect(capturedEnv?.PATH?.startsWith(`${bundledToolsDir}${path.delimiter}`)).toBe(true);
      expect(capturedEnv?.[TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV]).toBe("/tmp/pwragent-test-bridge.json");
      const configPath = capturedEnv?.OPENCODE_CONFIG;
      expect(configPath).toBeTruthy();
      const parsedConfig = JSON.parse(await readFile(configPath!, "utf8")) as {
        plugin?: string[];
      };
      expect(parsedConfig.plugin).toEqual([
        expect.stringContaining(OPENCODE_SESSION_PLUGIN_FILENAME),
        expect.stringContaining(OPENCODE_TOKEN_MISER_PLUGIN_FILENAME),
      ]);
      const pluginPath = path.join(path.dirname(configPath!), OPENCODE_TOKEN_MISER_PLUGIN_FILENAME);
      const pluginSource = await readFile(pluginPath, "utf8");
      expect(pluginSource).toContain("/v1/opencode/pre-tool-use");
      expect(pluginSource).toContain("/v1/opencode/post-tool-use");
      expect(pluginSource).toContain("tool.execute.before");
      expect(pluginSource).toContain("tool.execute.after");
    } finally {
      await transport.close();
      expect(fakeChild?.killed).toBe(true);
    }
  });

  it("annotates OpenCode models with OC <name> provider labels and strips redundant prefixes", () => {
    const launchpad = buildAcpLaunchpadOptions(
      {
        schemaVersion: 1,
        status: "discovered",
        configOptions: [
          {
            id: "model",
            label: "Model",
            type: "select",
            category: "model",
            currentValue: "refuseless/deepseek-v4.1-flash-fast",
            values: [
              { value: "opencode/big-pickle", label: "OpenCode/Big Pickle" },
              { value: "refuseless/deepseek-v4.1-flash-fast", label: "Refuseless/DeepSeek V4.1 Flash Fast" },
              { value: "mathos/mathos-1", label: "MathOS/MathOS 1" },
            ],
          },
        ],
      },
      "opencode",
    );
    expect(launchpad?.models).toEqual([
      {
        id: "opencode/big-pickle",
        label: "Big Pickle",
        current: false,
      },
      {
        id: "refuseless/deepseek-v4.1-flash-fast",
        label: "DeepSeek V4.1 Flash Fast",
        current: true,
        providerId: "refuseless",
        providerLabel: "OC Refuseless",
      },
      {
        id: "mathos/mathos-1",
        label: "MathOS 1",
        current: false,
        providerId: "mathos",
        providerLabel: "OC MathOS",
      },
    ]);
  });

  it("enables managedReview, steerTurn, and OpenCode Token Miser cap/payload parsing", () => {
    expect(acpAgentCapabilitiesForRegistryId("opencode")).toEqual({
      conversationRewind: false,
      liveWorkspaceHandoff: false,
      managedReview: true,
      steerTurn: true,
    });
    expect(tokenMiserProviderModelVisibleCapBytes("acp:opencode")).toBe(
      TOKEN_MISER_OPENCODE_MODEL_VISIBLE_CAP_BYTES,
    );
    expect(
      parseOpenCodePreToolUsePayload({
        sessionID: "ses_1",
        callID: "call_1",
        tool: "bash",
        command: "pnpm test",
      }),
    ).toEqual({
      sessionId: "ses_1",
      toolUseId: "call_1",
      toolName: "bash",
      command: "pnpm test",
    });
    expect(
      parseOpenCodePreToolUsePayload({
        sessionID: "ses_1",
        callID: "call_2",
        tool: "grep",
        command: "needle",
      }),
    ).toBeUndefined();
    expect(
      parseOpenCodePostToolUsePayload({
        sessionID: "ses_1",
        callID: "call_1",
        tool: "bash",
        output: "summary",
      }),
    ).toEqual({
      sessionId: "ses_1",
      toolUseId: "call_1",
      output: "summary",
    });
  });

  it("steers an active OpenCode turn via concurrent session/prompt and waits for both prompts before completing", async () => {
    const promptResolvers: Array<(value: unknown) => void> = [];
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const updates: Array<Record<string, unknown>> = [];
    const promptErrors: Array<unknown> = [];
    let notifyHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const client = new AcpAgentClient({
      backendId: "acp:opencode",
      supportsTurnSteering: true,
      transport: {
        request: (method, params) => {
          requests.push({ method, params: params ?? {} });
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "OpenCode", version: "1.19.6" },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: "oc-ses-1" });
          }
          if (method === "session/prompt") {
            return new Promise((resolve) => {
              promptResolvers.push(resolve);
            });
          }
          return Promise.resolve({});
        },
        notify: async () => undefined,
        onNotification: (handler) => {
          notifyHandler = handler;
          return () => {
            notifyHandler = undefined;
          };
        },
        onRequest: () => () => undefined,
        onDisconnect: () => () => undefined,
      },
      store,
      onSessionUpdate: (event) => {
        updates.push(event as unknown as Record<string, unknown>);
      },
      onPromptError: (event) => {
        promptErrors.push(event.error);
      },
    });

    try {
      await client.initialize();
      const created = await client.startSession({ cwd: "/tmp/ws", executionMode: "default" });
      const turn = await client.startPrompt({
        sessionId: created.sessionId,
        prompt: "First prompt",
        promptContent: [{ type: "text", text: "First prompt" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(promptResolvers).toHaveLength(1);
      expect(client.supportsTurnSteering()).toBe(true);

      const steerResult = await client.steerSession({
        sessionId: created.sessionId,
        expectedTurnId: turn.turnId,
        interjectionId: "steer-1",
        text: "Focus on tests",
        prompt: "Focus on tests",
        content: [{ type: "text", text: "Focus on tests" }],
      });
      expect(steerResult).toEqual({ delivery: "currentTurn" });
      expect(promptResolvers).toHaveLength(2);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        updates.some((u) => {
          const update = u.update as { kind?: string; prompt?: string } | undefined;
          return update?.kind === "pwragent_steered_user_prompt" && update.prompt === "Focus on tests";
        }),
      ).toBe(true);

      notifyHandler?.("session/update", {
        sessionId: "oc-ses-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Focusing on tests now." },
        },
      });

      // Resolving primary prompt while steer prompt is still running must keep turn active.
      promptResolvers[0]!({ stopReason: "end_turn" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.hasActiveTurns()).toBe(true);

      // Resolving the concurrent steer prompt completes the turn cleanly.
      promptResolvers[1]!({ stopReason: "end_turn" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(promptErrors).toEqual([]);
      expect(client.hasActiveTurns()).toBe(false);
      expect(
        updates.some((u) => (u.update as { kind?: string } | undefined)?.kind === "turn_finished"),
      ).toBe(true);
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("surfaces asynchronous OpenCode steer session/prompt failures via onPromptError instead of finishing completed", async () => {
    const promptHandlers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const updates: Array<Record<string, unknown>> = [];
    const promptErrors: Array<unknown> = [];
    let notifyHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const client = new AcpAgentClient({
      backendId: "acp:opencode",
      supportsTurnSteering: true,
      transport: {
        request: (method) => {
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "OpenCode", version: "1.19.6" },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: "oc-ses-err" });
          }
          if (method === "session/prompt") {
            return new Promise((resolve, reject) => {
              promptHandlers.push({ resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        notify: async () => undefined,
        onNotification: (handler) => {
          notifyHandler = handler;
          return () => {
            notifyHandler = undefined;
          };
        },
        onRequest: () => () => undefined,
        onDisconnect: () => () => undefined,
      },
      store,
      onSessionUpdate: (event) => {
        updates.push(event as unknown as Record<string, unknown>);
      },
      onPromptError: (event) => {
        promptErrors.push(event.error);
      },
    });

    try {
      await client.initialize();
      const created = await client.startSession({ cwd: "/tmp/ws", executionMode: "default" });
      const turn = await client.startPrompt({
        sessionId: created.sessionId,
        prompt: "First prompt",
        promptContent: [{ type: "text", text: "First prompt" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await client.steerSession({
        sessionId: created.sessionId,
        expectedTurnId: turn.turnId,
        interjectionId: "steer-err-1",
        text: "Steer that fails asynchronously",
        prompt: "Steer that fails asynchronously",
        content: [{ type: "text", text: "Steer that fails asynchronously" }],
      });
      notifyHandler?.("session/update", {
        sessionId: "oc-ses-err",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working..." },
        },
      });
      // Primary prompt resolves, but the concurrent steer prompt fails asynchronously.
      promptHandlers[0]!.resolve({ stopReason: "end_turn" });
      await new Promise((resolve) => setTimeout(resolve, 15));
      promptHandlers[1]!.reject(new Error("429 rate limited during steered turn"));
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(client.hasActiveTurns()).toBe(false);
      expect(promptErrors).toHaveLength(1);
      expect(String((promptErrors[0] as Error).message)).toContain("429 rate limited");
      expect(
        updates.some((u) => (u.update as { kind?: string } | undefined)?.kind === "turn_finished"),
      ).toBe(false);
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("cancels and awaits pending OpenCode steer prompts when the primary session/prompt rejects first", async () => {
    const promptHandlers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const cancelledSessions: string[] = [];
    const promptErrors: Array<unknown> = [];
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const client = new AcpAgentClient({
      backendId: "acp:opencode",
      supportsTurnSteering: true,
      transport: {
        request: (method) => {
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "OpenCode", version: "1.19.6" },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: "oc-ses-cancel" });
          }
          if (method === "session/prompt") {
            return new Promise((resolve, reject) => {
              promptHandlers.push({ resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        notify: async (method, params) => {
          if (method === "session/cancel") {
            cancelledSessions.push(String(params?.sessionId ?? ""));
            promptHandlers[1]?.resolve({ stopReason: "cancelled" });
          }
        },
        onNotification: () => () => undefined,
        onRequest: () => () => undefined,
        onDisconnect: () => () => undefined,
      },
      store,
      onPromptError: (event) => {
        promptErrors.push(event.error);
      },
    });

    try {
      await client.initialize();
      const created = await client.startSession({ cwd: "/tmp/ws", executionMode: "default" });
      const turn = await client.startPrompt({
        sessionId: created.sessionId,
        prompt: "First prompt",
        promptContent: [{ type: "text", text: "First prompt" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await client.steerSession({
        sessionId: created.sessionId,
        expectedTurnId: turn.turnId,
        interjectionId: "steer-cancel-1",
        text: "Steer in flight",
        prompt: "Steer in flight",
        content: [{ type: "text", text: "Steer in flight" }],
      });
      promptHandlers[0]!.reject(new Error("primary turn failed"));
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(cancelledSessions).toEqual(["oc-ses-cancel"]);
      expect(client.hasActiveTurns()).toBe(false);
      expect(promptErrors).toHaveLength(1);
      expect(String((promptErrors[0] as Error).message)).toContain("primary turn failed");
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("builds in-memory OpenCode catalog summaries combining configured providers, standalone vault entries, and skipped keys", () => {
    const summary = buildOpenCodeCatalogSummary({
      providers: [
        { id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.example/v1", apiKeyId: "ak_bound01" },
      ],
      codexCatalogStates: [
        {
          id: "refuseless",
          name: "Refuseless",
          status: "ready",
          listedCount: 0,
          discoveredCount: 14,
          harnessSupport: "opencode-only",
        },
      ],
      vaultRecords: [
        {
          id: "ak_bound01",
          provider: "custom",
          name: "Refuseless prod",
          baseUrl: "https://api.refuseless.example/v1",
          fingerprint: "sk-…0001",
          valueSha256Prefix: "11111111",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ak_mathos01",
          provider: "mathos",
          name: "MathOS personal",
          fingerprint: "nuc_…0002",
          valueSha256Prefix: "22222222",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ak_mathos02",
          provider: "mathos",
          name: "MathOS work",
          fingerprint: "nuc_…0003",
          valueSha256Prefix: "33333333",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ak_nobase01",
          provider: "custom",
          name: "LM Studio",
          fingerprint: "sk-…0004",
          valueSha256Prefix: "44444444",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ak_anth01",
          provider: "anthropic",
          name: "Anthropic main",
          fingerprint: "sk-…0005",
          valueSha256Prefix: "55555555",
          allowedFeatures: ["codex_model_provider"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      readStandaloneState: (baseUrl) =>
        baseUrl === OPENCODE_MATHOS_DEFAULT_BASE_URL
          ? { status: "ready", discoveredCount: 6, readAt: 1_700_000_000_000 }
          : { status: "pending" },
    });

    expect(summary.openCodeModelProviders).toEqual([
      expect.objectContaining({
        id: "refuseless",
        label: "OC Refuseless",
        source: "provider",
        status: "ready",
        discoveredCount: 14,
        harnessSupport: "opencode-only",
      }),
      expect.objectContaining({
        id: "mathos",
        label: "OC MathOS personal",
        source: "vault",
        apiKeyId: "ak_mathos01",
        apiKeyName: "MathOS personal",
        status: "ready",
        discoveredCount: 6,
      }),
    ]);
    expect(summary.openCodeSkippedKeys).toEqual([
      { apiKeyName: "MathOS work", reason: "covered", coveredBy: "OC MathOS personal" },
      { apiKeyName: "LM Studio", reason: "no-base-url" },
      { apiKeyName: "Anthropic main", reason: "incompatible" },
    ]);
  });

  it("isolates immediate OpenCode steer rejections from parent turns and concurrent accepted steers", async () => {
    const promptHandlers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const promptErrors: Array<unknown> = [];
    let promptCount = 0;
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const client = new AcpAgentClient({
      backendId: "acp:opencode",
      supportsTurnSteering: true,
      transport: {
        request: (method) => {
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "OpenCode", version: "1.19.6" },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: "oc-ses-iso" });
          }
          if (method === "session/prompt") {
            promptCount += 1;
            if (promptCount === 2) {
              // Steer #1 rejects immediately before setImmediate.
              return Promise.reject(new Error("Immediate steer rejection"));
            }
            return new Promise((resolve, reject) => {
              promptHandlers.push({ resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        notify: async () => undefined,
        onNotification: () => () => undefined,
        onRequest: () => () => undefined,
        onDisconnect: () => () => undefined,
      },
      store,
      onSessionUpdate: () => undefined,
      onPromptError: (event) => {
        promptErrors.push(event.error);
      },
    });

    try {
      await client.initialize();
      const created = await client.startSession({ cwd: "/tmp/ws", executionMode: "default" });
      const turn = await client.startPrompt({
        sessionId: created.sessionId,
        prompt: "Primary prompt",
        promptContent: [{ type: "text", text: "Primary prompt" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Steer #1 rejects immediately and throws directly to the caller.
      await expect(
        client.steerSession({
          sessionId: created.sessionId,
          expectedTurnId: turn.turnId,
          interjectionId: "steer-imm-1",
          text: "Bad steer",
          prompt: "Bad steer",
          content: [{ type: "text", text: "Bad steer" }],
        }),
      ).rejects.toThrow("Immediate steer rejection");

      // Steer #2 is accepted into the active turn, then fails asynchronously later.
      await client.steerSession({
        sessionId: created.sessionId,
        expectedTurnId: turn.turnId,
        interjectionId: "steer-async-2",
        text: "Accepted steer",
        prompt: "Accepted steer",
        content: [{ type: "text", text: "Accepted steer" }],
      });

      promptHandlers[0]!.resolve({ stopReason: "end_turn" });
      promptHandlers[1]!.reject(new Error("Accepted steer async failure"));
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(promptErrors).toHaveLength(1);
      expect(String(promptErrors[0])).toContain("Accepted steer async failure");
      expect(client.hasActiveTurns()).toBe(false);
    } finally {
      await client.dispose();
      db.close();
    }
  });
});
