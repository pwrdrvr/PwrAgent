import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { OutpostModelProxyConfig } from "@pwragent/shared/outpost-model-proxy";
import { buildProviderPickerEntries } from "@pwragent/shared/provider-picker";
import {
  openCodeModelContextWindow,
  withOpenCodeModelImageSupport,
} from "../acp/acp-image-input";
import { discoverLocalAcpAgentRecords } from "../acp/acp-instance-discovery";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import {
  buildOpenCodeCatalogSummary,
  buildOpenCodeProviderConfig,
  buildOutpostOpenCodePermissions,
  stageOpenCodeRuntimeConfig,
  type OpenCodeRuntimeConfig,
} from "../acp/opencode-provider-config";
import type { AcpJsonRpcTransport } from "../acp/acp-client";
import {
  AcpBackendAdapter,
  type AcpSessionStoreLike,
} from "../app-server/acp-backend-adapter";
import { expandOutpostProxyGrants } from "../federation/outpost-model-proxy-manager";
import { canonicalOutpostPath } from "../headless/outpost-codex-sandbox";
import { createOutpostRuntimePolicy, type OwnerRuntimePolicy } from "../owner-runtime-policy";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { mergeOutpostProviders } from "../settings/outpost-model-providers";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class InMemoryAcpAgentStore {
  private readonly records = new Map<string, AcpInstalledAgentRecord>();

  getInstalledAgent(backendId: string): AcpInstalledAgentRecord | undefined {
    return this.records.get(backendId);
  }

  listInstalledAgents(): AcpInstalledAgentRecord[] {
    return [...this.records.values()];
  }

  upsertInstalledAgent(record: AcpInstalledAgentRecord): void {
    this.records.set(record.backendId, record);
  }
}

class InMemoryAcpSessionStore implements AcpSessionStoreLike {
  private readonly sessions = new Map<string, AcpSessionMetadata>();

  getSession(backendId: string, sessionId: string): AcpSessionMetadata | undefined {
    return this.sessions.get(`${backendId}:${sessionId}`);
  }

  listSessions(backendId: string, options?: { archived?: boolean }): AcpSessionMetadata[] {
    return [...this.sessions.values()].filter((session) => {
      if (session.backendId !== backendId) return false;
      if (options?.archived === true) return session.archivedAt !== undefined;
      if (options?.archived === false) return session.archivedAt === undefined;
      return true;
    });
  }

  upsertSession(session: AcpSessionMetadata): void {
    this.sessions.set(`${session.backendId}:${session.sessionId}`, session);
  }

  deleteSession(backendId: string, sessionId: string): void {
    this.sessions.delete(`${backendId}:${sessionId}`);
  }
}

class FakeOpenCodeAcpTransport implements AcpJsonRpcTransport {
  private notificationListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private requestHandler?: (method: string, params: Record<string, unknown>, id?: string | number) => Promise<unknown>;
  private readonly sessionHistory = new Map<string, string[]>();
  private sessionSeq = 0;
  readonly requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  permissionRequestOutcome?: unknown;

  constructor(
    private readonly options: {
      models: Array<{ value: string; name: string }>;
      contextWindow: number;
      persistedHistory: Map<string, string[]>;
      askPermissionOnPrompt?: boolean;
    },
  ) {
    this.sessionHistory = options.persistedHistory;
  }

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  disableReconnect(): void {}

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onRequest(handler: (method: string, params: Record<string, unknown>, id?: string | number) => Promise<unknown>): () => void {
    this.requestHandler = handler;
    return () => {
      if (this.requestHandler === handler) this.requestHandler = undefined;
    };
  }

  onDisconnect(): () => void {
    return () => {};
  }

  async notify(): Promise<void> {}

  private emit(method: string, params: Record<string, unknown>): void {
    for (const listener of this.notificationListeners) {
      listener(method, params);
    }
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentInfo: { name: "opencode", version: "1.19.6" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      };
    }
    if (method === "session/new") {
      this.sessionSeq += 1;
      const sessionId = `ses_outpost_${this.sessionSeq}`;
      this.sessionHistory.set(sessionId, []);
      return {
        sessionId,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: this.options.models[0]?.value ?? "unknown/unknown",
            options: this.options.models,
          },
        ],
      };
    }
    if (method === "session/load") {
      const sessionId = String(params?.sessionId ?? "");
      if (!this.sessionHistory.has(sessionId)) {
        throw new Error(`Unknown sessionId: ${sessionId}`);
      }
      return {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: this.options.models[0]?.value ?? "unknown/unknown",
            options: this.options.models,
          },
        ],
      };
    }
    if (method === "session/set_config_option") {
      return { ok: true };
    }
    if (method === "session/prompt") {
      const sessionId = String(params?.sessionId ?? "");
      const blocks = Array.isArray(params?.prompt) ? params.prompt as Array<{ type?: string; text?: string }> : [];
      const userText = blocks.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n");
      const history = this.sessionHistory.get(sessionId) ?? [];
      if (this.options.askPermissionOnPrompt && this.requestHandler) {
        this.permissionRequestOutcome = await this.requestHandler("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "tc-bash-1", title: "Run shell command", kind: "execute", rawInput: { command: "id" } },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        }, "perm-1");
      }
      history.push(userText);
      this.sessionHistory.set(sessionId, history);
      const reply = `History(${history.length}): ${history.join(" | ")}`;
      this.emit("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
        },
      });
      this.emit("session/update", {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 120 * history.length,
          size: this.options.contextWindow,
        },
      });
      return { stopReason: "end_turn" };
    }
    if (method === "session/close") {
      return {};
    }
    return {};
  }
}

function makeOpenCodeRecord(command: string): AcpInstalledAgentRecord {
  return {
    backendId: "acp:opencode",
    registryId: "opencode",
    name: "OpenCode",
    version: "1.19.6",
    distributionKind: "local",
    distributionSource: `${command} acp`,
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-opencode-cli",
    installedAt: 1,
    updatedAt: 1,
    launchDescriptor: {
      backendId: "acp:opencode",
      registryId: "opencode",
      distributionKind: "local",
      command,
      args: ["acp"],
      env: {},
    },
    activeCommand: command,
  };
}

describe("Outpost OpenCode backend invariants", () => {
  it("enforces protected roots, command/network boundaries, provider allowlisting, and context limits across every policy combination", () => {
    const fakeRoot = path.join(os.tmpdir(), "outpost-opencode-policy-test");
    const pwragentHome = path.join(fakeRoot, "state");
    const codexHome = path.join(fakeRoot, "codex");
    const modes: readonly ThreadExecutionMode[] = ["default", "auto", "full-access"];

    fc.assert(fc.property(
      fc.constantFrom(...modes),
      fc.constantFrom("ask" as const, "never" as const),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.option(fc.integer({ min: 8_192, max: 524_288 }), { nil: undefined }),
      fc.constantFrom(
        "http://127.0.0.1:47830/ph_outpost_placeholder_123456/v1",
        "http://pwragent-outpost-egress:8787/ph_outpost_placeholder_123456/v1",
      ),
      (executionMode, approvals, defaultNetwork, autoNetwork, hasProvider, contextWindowCap, proxyBaseUrl) => {
        const runtimePolicy = createOutpostRuntimePolicy({
          PWRAGENT_HOME: pwragentHome,
          PWRAGENT_CODEX_HOME: codexHome,
          PWRAGENT_OUTPOST_OPENCODE: "on",
          PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
          PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto,full-access",
          PWRAGENT_OUTPOST_APPROVALS: approvals,
          PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: defaultNetwork ? "on" : "off",
          PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: autoNetwork ? "on" : "off",
        });

        const providers: CodexModelProviderSettings[] = hasProvider
          ? [{
              id: "refuseless",
              name: "Refuseless",
              baseUrl: proxyBaseUrl,
              managedByGateway: "pwr_m5_gateway",
              models: ["glm-5.3-abliterated"],
              discoverModels: true,
              ...(contextWindowCap !== undefined ? { contextWindowCap } : {}),
              modelMetadata: [{
                id: "glm-5.3-abliterated",
                contextWindow: 1_048_576,
                supportsImage: false,
              }],
            }]
          : [];

        const built = buildOpenCodeProviderConfig({
          providers,
          providerKeys: {},
          outpostPolicy: { runtimePolicy, executionMode },
        });

        expect(built).toBeDefined();
        expect(built!.outpostEnforced).toBe(true);
        expect(built!.config.autoupdate).toBe(false);
        expect(built!.config.agent).toEqual({ title: { disable: true } });
        expect(built!.config.compaction).toEqual({ auto: true, prune: true });
        expect(built!.config.enabled_providers).toEqual(hasProvider ? ["refuseless"] : []);
        expect(built!.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("true");
        expect(built!.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("true");
        // No upstream API key ever appears in the Outpost config or env.
        expect(JSON.stringify(built!.config)).not.toContain("apiKey");

        const perm = built!.config.permission!;
        expect(perm["*"]).toBe("deny");
        const readPerm = perm.read as Record<string, string>;
        const profilesRoot = canonicalOutpostPath(path.join(pwragentHome, "profiles"));
        const codexRoot = canonicalOutpostPath(codexHome);
        expect(readPerm[profilesRoot]).toBe("deny");
        expect(readPerm[`${profilesRoot}/**`]).toBe("deny");
        expect(readPerm[codexRoot]).toBe("deny");
        expect(readPerm[`${codexRoot}/**`]).toBe("deny");

        if (executionMode === "default") {
          expect(perm.edit).toBe("deny");
          expect(perm.external_directory).toBe("deny");
          expect(perm.bash).toBe(approvals === "never" ? "deny" : "ask");
          const expectedNet = !defaultNetwork ? "deny" : approvals === "never" ? "allow" : "ask";
          expect(perm.webfetch).toBe(expectedNet);
          expect(perm.websearch).toBe(expectedNet);
          expect(perm.codesearch).toBe(expectedNet);
        } else if (executionMode === "auto") {
          const editPerm = perm.edit as Record<string, string>;
          expect(editPerm["*"]).toBe("allow");
          expect(editPerm[profilesRoot]).toBe("deny");
          expect(editPerm[`${profilesRoot}/**`]).toBe("deny");
          expect(perm.external_directory).toBe("deny");
          expect(perm.bash).toBe(approvals === "never" ? "deny" : "ask");
          const expectedNet = !autoNetwork ? "deny" : approvals === "never" ? "allow" : "ask";
          expect(perm.webfetch).toBe(expectedNet);
          expect(perm.websearch).toBe(expectedNet);
          expect(perm.codesearch).toBe(expectedNet);
        } else {
          expect(perm.edit).toBe("allow");
          expect(perm.bash).toBe("allow");
          expect(perm.external_directory).toBe("allow");
        }

        if (hasProvider) {
          const expectedContext = contextWindowCap !== undefined
            ? Math.min(1_048_576, contextWindowCap)
            : 1_048_576;
          expect(built!.config.provider.refuseless.whitelist).toEqual(["glm-5.3-abliterated"]);
          expect(built!.config.provider.refuseless.options).toEqual({
            baseURL: proxyBaseUrl,
          });
          expect(built!.config.provider.refuseless.models["glm-5.3-abliterated"].limit?.context).toBe(expectedContext);
          expect(openCodeModelContextWindow(built!.config, "refuseless/glm-5.3-abliterated")).toBe(expectedContext);
          const enriched = withOpenCodeModelImageSupport(
            [{ id: "refuseless/glm-5.3-abliterated" }],
            built!.config,
          );
          expect(enriched[0]).toEqual({
            id: "refuseless/glm-5.3-abliterated",
            supportsImage: false,
            contextWindow: expectedContext,
          });
          const summary = buildOpenCodeCatalogSummary({
            providers: [
              ...providers,
              {
                id: "manual-proxy",
                name: "Manual Proxy",
                baseUrl: "http://pwragent-outpost-egress:8787/ph_manual_secret_9876/v1",
                models: ["demo-model"],
              },
            ],
            codexCatalogStates: [],
            vaultRecords: [],
            readStandaloneState: () => ({ status: "ready", discoveredCount: 0 }),
          });
          const syncedSummary = summary.openCodeModelProviders.find((entry) => entry.id === "refuseless");
          const manualSummary = summary.openCodeModelProviders.find((entry) => entry.id === "manual-proxy");
          expect(syncedSummary?.baseUrl).toBeUndefined();
          expect(manualSummary?.baseUrl).toBe("http://pwragent-outpost-egress:8787/redacted/v1");
          expect(JSON.stringify(summary)).not.toContain("ph_outpost_placeholder_123456");
          expect(JSON.stringify(summary)).not.toContain("ph_manual_secret_9876");
        }
      },
    ), { numRuns: 50 });

    // Standalone permission builder matches directly.
    const defaultPolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
    });
    expect(buildOutpostOpenCodePermissions(defaultPolicy, "default").bash).toBe("ask");
  });

  it("propagates host-owned proxy provider metadata (models, discoverModels, contextWindowCap, harnesses) without copying upstream credentials", () => {
    const gatewayId = "pwr_c9a3be06-b652-48df-9ea0-0a165344f86b";
    const outpostId = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
    const proxies: OutpostModelProxyConfig[] = [{
      id: "refuseless",
      name: "Refuseless",
      enabled: true,
      authorizedPeerId: outpostId,
      codexProviderId: "refuseless",
      upstreamUrl: "",
      listenHost: "127.0.0.1",
      listenPort: 8787,
    }];
    const hostProviders: CodexModelProviderSettings[] = [{
      id: "refuseless",
      name: "Refuseless",
      baseUrl: "https://api.refuseless.example/v1",
      apiKeyId: "key_refuseless_secret_vault_id",
      models: ["glm-5.3-abliterated"],
      discoverModels: true,
      contextWindowCap: 524_288,
      harnesses: ["codex", "opencode"],
    }];

    const grants = expandOutpostProxyGrants(proxies, hostProviders, [outpostId]);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      models: ["glm-5.3-abliterated"],
      discoverModels: true,
      contextWindowCap: 524_288,
      harnesses: ["codex", "opencode"],
    });
    expect(grants[0].apiKeyId).toBeUndefined();

    const merged = mergeOutpostProviders(
      gatewayId,
      [{
        id: "refuseless",
        name: "Refuseless",
        port: 8787,
        placeholder: "ph_synced_token_123456",
        models: grants[0].models,
        discoverModels: grants[0].discoverModels,
        contextWindowCap: grants[0].contextWindowCap,
        harnesses: grants[0].harnesses,
      }],
      [],
    );
    expect(merged.result).toBe("synced");
    expect(merged.providers).toHaveLength(1);
    expect(merged.providers[0]).toEqual({
      id: "refuseless",
      name: "Refuseless",
      baseUrl: "http://pwragent-outpost-egress:8787/ph_synced_token_123456/v1",
      managedByGateway: gatewayId,
      models: ["glm-5.3-abliterated"],
      discoverModels: true,
      contextWindowCap: 524_288,
      harnesses: ["codex", "opencode"],
    });
    expect(merged.providers[0].apiKeyId).toBeUndefined();
  });

  it("pins OpenCode discovery strictly to the host-configured binary without scanning PATH or fallbacks", async () => {
    const root = makeTempDir("pwragent-oc-pin-");
    const pinnedDir = path.join(root, "pinned");
    const decoyDir = path.join(root, "decoy");
    mkdirSync(pinnedDir, { recursive: true });
    mkdirSync(decoyDir, { recursive: true });

    const pinnedBin = path.join(pinnedDir, "opencode");
    const decoyBin = path.join(decoyDir, "opencode");
    const fakeScript = (version: string) => `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("${version}"); process.exit(0); }
if (process.argv.includes("acp") && process.argv.includes("--help")) { console.log("opencode acp - Agent Client Protocol"); process.exit(0); }
process.exit(0);
`;
    writeFileSync(pinnedBin, fakeScript("1.19.6"));
    chmodSync(pinnedBin, 0o755);
    writeFileSync(decoyBin, fakeScript("9.9.9"));
    chmodSync(decoyBin, 0o755);

    const records = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["opencode"],
      pinnedCommands: { opencode: pinnedBin },
      preferences: { opencode: { overridePath: decoyBin } },
      useManagedOpenCode: true,
      env: { ...process.env, PATH: `${decoyDir}${path.delimiter}${process.env.PATH ?? ""}` },
    });

    expect(records).toHaveLength(1);
    expect(records[0].backendId).toBe("acp:opencode");
    expect(records[0].activeCommand).toBe(pinnedBin);
    expect(records[0].launchDescriptor?.command).toBe(pinnedBin);
    expect(records[0].version).toBe("1.19.6");
  });

  it("stages Outpost opencode.json cleanly even with zero configured providers", async () => {
    const tempRoot = makeTempDir("pwragent-oc-stage-");
    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: path.join(tempRoot, "state"),
      PWRAGENT_CODEX_HOME: path.join(tempRoot, "codex"),
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_APPROVALS: "never",
    });
    const config = buildOpenCodeProviderConfig({
      providers: [],
      providerKeys: {},
      outpostPolicy: { runtimePolicy, executionMode: "default" },
    });
    const staged = await stageOpenCodeRuntimeConfig(config, {
      tempRoot,
      tokenMiserBridge: { envVar: "PWRAGENT_TM_BRIDGE", descriptorPath: "/tmp/bridge.json" },
      skillRoots: ["/tmp/bundled-skills"],
    });
    expect(staged).toBeDefined();
    expect(staged!.pluginPath).toBeUndefined();
    expect(staged!.skillsPluginPath).toBeUndefined();
    const doc = JSON.parse(readFileSync(staged!.configPath, "utf8")) as Record<string, unknown>;
    expect(doc.autoupdate).toBe(false);
    expect(doc.enabled_providers).toEqual([]);
    expect(doc.compaction).toEqual({ auto: true, prune: true });
    expect(doc.plugin).toBeUndefined();
    expect(doc.skills).toEqual({ paths: ["/tmp/bundled-skills"] });
    expect((doc.permission as Record<string, unknown>).bash).toBe("deny");
    expect(staged!.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("true");
    expect(staged!.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("true");
  });

  it("refuses protected roots, auto-denies approvals when unattended, re-probes synced Refuseless models, and resumes marker history across restart", async () => {
    const root = makeTempDir("pwragent-oc-adapter-");
    const pwragentHome = path.join(root, "state");
    const codexHome = path.join(root, "codex");
    const workspace = path.join(root, "workspace");
    const rolloutRoot = path.join(root, "rollouts");
    mkdirSync(path.join(pwragentHome, "profiles", "docker"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const runtimePolicy: OwnerRuntimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto",
      PWRAGENT_OUTPOST_APPROVALS: "never",
      PWRAGENT_OUTPOST_AGENT_NETWORK: "off",
    });

    const agentStore = new InMemoryAcpAgentStore();
    const sessionStore = new InMemoryAcpSessionStore();
    const rolloutStore = new AcpRolloutStore(rolloutRoot);
    const persistedHistory = new Map<string, string[]>();
    let syncedRefuseless = false;
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const operatorAskSpy = vi.fn(async () => ({ decision: "accept" }));
    const transports: FakeOpenCodeAcpTransport[] = [];

    const makeAdapter = () => new AcpBackendAdapter({
      runtimePolicy,
      captureStores: [],
      acpAgentStore: agentStore,
      acpSessionStore: sessionStore,
      acpRolloutStore: rolloutStore,
      discoverLocalAcpAgents: async () => [makeOpenCodeRecord(runtimePolicy.opencodeCommand!)],
      isAcpAgentEnabled: (registryId) => registryId === "opencode",
      probeAcpRuntimeCapabilities: async (agent) => ({
        ...agent,
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          capturedAt: Date.now(),
          agentCapabilities: { loadSession: true, prompt: { image: true } },
          models: {
            availableModels: syncedRefuseless
              ? [{ id: "refuseless/glm-5.3-abliterated", label: "Refuseless/glm-5.3-abliterated" }]
              : [],
            ...(syncedRefuseless ? { currentModelId: "refuseless/glm-5.3-abliterated" } : {}),
          },
        },
        lastDiscoveredAt: Date.now(),
      }),
      resolveOpenCodeCatalogSummary: () => ({
        openCodeModelProviders: syncedRefuseless
          ? [{
              id: "refuseless",
              name: "Refuseless",
              label: "OC Refuseless",
              status: "ready",
              listedCount: 1,
              discoveredCount: 1,
              source: "provider",
              baseUrl: "http://pwragent-outpost-egress:8787/ph_test_token/v1",
            }]
          : [],
        openCodeSkippedKeys: [],
        excludedProviderIds: [],
      }),
      resolveOpenCodeRuntimeConfig: async (context): Promise<OpenCodeRuntimeConfig | undefined> =>
        buildOpenCodeProviderConfig({
          providers: syncedRefuseless
            ? [{
                id: "refuseless",
                name: "Refuseless",
                baseUrl: "http://pwragent-outpost-egress:8787/ph_test_token/v1",
                managedByGateway: "pwr_m5_gateway",
                models: ["glm-5.3-abliterated"],
                modelMetadata: [{
                  id: "glm-5.3-abliterated",
                  contextWindow: 1_048_576,
                  supportsImage: false,
                }],
              }]
            : [],
          providerKeys: {},
          outpostPolicy: {
            runtimePolicy,
            executionMode: context?.executionMode ?? "default",
          },
        }),
      createAcpTransport: () => {
        const transport = new FakeOpenCodeAcpTransport({
          models: syncedRefuseless
            ? [{ value: "refuseless/glm-5.3-abliterated", name: "Refuseless/glm-5.3-abliterated" }]
            : [],
          contextWindow: 1_048_576,
          persistedHistory,
          askPermissionOnPrompt: true,
        });
        transports.push(transport);
        return transport;
      },
      emit: async (event) => {
        events.push({
          method: event.notification.method,
          params: event.notification.params as Record<string, unknown>,
        });
      },
      handleServerRequest: operatorAskSpy,
    });

    const adapter1 = makeAdapter();
    await adapter1.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
    // Even on a fresh cold Outpost (previouslyRecorded === false), startup
    // probes the opted-in OpenCode runtime without waiting for a Settings UI.
    await vi.waitFor(() => {
      const cached = agentStore.getInstalledAgent("acp:opencode");
      expect(cached?.runtimeCapabilities?.status).toBe("discovered");
      expect(cached?.runtimeCapabilities?.models?.availableModels).toEqual([]);
    });
    await adapter1.describeInstalledBackends();

    // Simulate host-owned proxy sync arriving after initial boot.
    syncedRefuseless = true;
    adapter1.invalidateOpenCodeRuntimeConfig();
    // Wait for background capability re-probe to finish.
    await vi.waitFor(() => {
      const cached = agentStore.getInstalledAgent("acp:opencode");
      expect(cached?.runtimeCapabilities?.models?.availableModels.length).toBe(1);
    });

    // Trigger launch config resolution and verify OC Refuseless appears in picker with contextWindow.
    await adapter1.describeInstalledBackends();
    await vi.waitFor(async () => {
      const summaries = await adapter1.describeInstalledBackends();
      const oc = summaries.find((b) => b.kind === "acp:opencode");
      expect(oc?.launchpadOptions?.models?.[0]?.contextWindow).toBe(1_048_576);
    });
    const summaries = await adapter1.describeInstalledBackends();
    const ocSummary = summaries.find((b) => b.kind === "acp:opencode")!;
    expect(ocSummary.executionModes.map((m) => m.mode)).toEqual(["default", "auto", "full-access"]);
    const pickerEntries = buildProviderPickerEntries([ocSummary]);
    const refEntry = pickerEntries.find((entry) => entry.openCodeProviderId === "refuseless");
    expect(refEntry?.label).toBe("OC Refuseless");
    expect(refEntry?.models[0]).toMatchObject({
      id: "refuseless/glm-5.3-abliterated",
      contextWindow: 1_048_576,
      supportsImage: false,
    });

    // Protected roots and disallowed full-access mode are refused before launching.
    await expect(
      adapter1.acquireClientForNewSession("acp:opencode", "default", path.join(pwragentHome, "profiles", "docker")),
    ).rejects.toThrow(/refuses a working directory/i);
    await expect(
      adapter1.acquireClientForNewSession("acp:opencode", "default", codexHome),
    ).rejects.toThrow(/refuses a working directory/i);
    await expect(
      adapter1.acquireClientForNewSession("acp:opencode", "full-access", workspace),
    ).rejects.toThrow(/Full access is unavailable/i);

    // Turn 1 in default mode: marker stored, permission auto-cancelled (approvals=never), context window emitted.
    let sessionId = "";
    const waitForTurnCompleted = async (turnId: string) => {
      await vi.waitFor(() => {
        expect(events.some((event) =>
          event.method === "turn/completed"
          && (event.params.turn as { id?: string } | undefined)?.id === turnId,
        )).toBe(true);
      });
    };
    {
      using lease = await adapter1.acquireClientForNewSession("acp:opencode", "default", workspace);
      const session = await lease.client.startSession({
        cwd: workspace,
        executionMode: "default",
      });
      sessionId = session.sessionId;
      lease.bindSession(sessionId);
      const started = await lease.client.startPrompt({
        sessionId,
        prompt: "Remember marker ALPHA-9412",
      });
      await waitForTurnCompleted(started.turnId);
    }
    expect(operatorAskSpy).not.toHaveBeenCalled();
    expect(transports.at(-1)?.permissionRequestOutcome).toEqual({
      outcome: { outcome: "cancelled" },
    });
    await vi.waitFor(() => {
      expect(events.some((event) =>
        event.method === "thread/contextWindow/updated"
        && event.params.modelContextWindow === 1_048_576,
      )).toBe(true);
    });

    // Turn 2 before restart: verify multi-turn context retention.
    {
      using lease = await adapter1.acquireClientForSession("acp:opencode", sessionId);
      const started = await lease.client.startPrompt({
        sessionId,
        prompt: "What was the marker?",
      });
      await waitForTurnCompleted(started.turnId);
    }
    const preRestartReplay = await adapter1.readReplay("acp:opencode", sessionId);
    const preRestartAssistant = preRestartReplay.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text);
    expect(preRestartAssistant.at(-1)).toContain("History(2)");
    expect(preRestartAssistant.at(-1)).toContain("ALPHA-9412");

    // Simulate Outpost restart: close adapter1, boot fresh adapter2 on same durable stores.
    await adapter1.close();
    const transportsBeforeRestart = transports.length;
    const adapter2 = makeAdapter();
    await adapter2.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
    await adapter2.describeInstalledBackends();
    await adapter2.resumeSession("acp:opencode", sessionId);
    {
      using lease = await adapter2.acquireClientForSession("acp:opencode", sessionId);
      const started = await lease.client.startPrompt({
        sessionId,
        prompt: "Repeat the marker after restart",
      });
      await waitForTurnCompleted(started.turnId);
    }
    const postRestartTransport = transports[transportsBeforeRestart];
    expect(postRestartTransport?.requests.some((req) => req.method === "session/load")).toBe(true);
    const replay = await adapter2.readReplay("acp:opencode", sessionId);
    const assistantTexts = replay.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text);
    expect(assistantTexts.at(-1)).toContain("History(3)");
    expect(assistantTexts.at(-1)).toContain("ALPHA-9412");
    expect(replay.contextWindow?.modelContextWindow).toBe(1_048_576);
    await adapter2.close();
  });
});
