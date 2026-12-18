import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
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
import { MAX_QUEUE_FLUSH_ATTEMPTS } from "../app-server/backend-registry-runtime-helpers";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { expandOutpostProxyGrants } from "../federation/outpost-model-proxy-manager";
import { canonicalOutpostPath } from "../headless/outpost-codex-sandbox";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";
import { createOutpostRuntimePolicy, type OwnerRuntimePolicy } from "../owner-runtime-policy";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { mergeOutpostProviders } from "../settings/outpost-model-providers";
import { TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV } from "../token-miser/token-miser-hook-bridge";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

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

    const binName = process.platform === "win32" ? "opencode.cmd" : "opencode";
    const pinnedBin = path.join(pinnedDir, binName);
    const decoyBin = path.join(decoyDir, binName);
    const fakeScript = (version: string) =>
      process.platform === "win32"
        ? `@echo off\r\nif "%~1"=="--version" (\r\n  echo ${version}\r\n  exit /b 0\r\n)\r\nif "%~1"=="acp" (\r\n  echo opencode acp - Agent Client Protocol\r\n  exit /b 0\r\n)\r\nexit /b 0\r\n`
        : `#!/usr/bin/env node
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
    expect(staged!.skillsLoaded).toBe(true);
    const doc = JSON.parse(readFileSync(staged!.configPath, "utf8")) as Record<string, unknown>;
    expect(doc.autoupdate).toBe(false);
    expect(doc.enabled_providers).toEqual([]);
    expect(doc.compaction).toEqual({ auto: true, prune: true });
    expect(doc.plugin).toBeUndefined();
    expect(doc.skills).toEqual({ paths: ["/tmp/bundled-skills"] });
    expect((doc.permission as Record<string, unknown>).bash).toBe("deny");
    expect(staged!.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("true");
    expect(staged!.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("true");
    expect(staged!.env.PWRAGENT_TM_BRIDGE).toBeUndefined();

    const stagedWithoutSkills = await stageOpenCodeRuntimeConfig(config, {
      tempRoot,
      tokenMiserBridge: { envVar: "PWRAGENT_TM_BRIDGE", descriptorPath: "/tmp/bridge.json" },
    });
    expect(stagedWithoutSkills?.skillsLoaded).toBe(false);
    expect(stagedWithoutSkills?.env.PWRAGENT_TM_BRIDGE).toBeUndefined();

    // AcpStdioJsonRpcTransport marks pwragentSkillsLoaded=true when Outpost stages native skills.paths
    // and never leaks the suppressed Token Miser bridge env var into the child process.
    const capture: { env?: NodeJS.ProcessEnv } = {};
    const fakeSpawn = ((_cmd: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      capture.env = options.env;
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
      return child as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:opencode",
        registryId: "opencode",
        distributionKind: "local",
        command: "/opt/outpost-tools/node_modules/.bin/opencode",
        args: ["acp"],
        env: {},
      },
      baseEnv: {},
      enforceOpenCodeRuntimeConfig: true,
      resolveOpenCodeRuntimeConfig: async () => config,
      resolveOpenCodeSkillRoots: async () => ["/tmp/bundled-skills"],
      opencodeTokenMiserHook: {
        bridgeDescriptorPath: "/tmp/bridge.json",
        ensureBridgeStarted: async () => {},
      },
      spawn: fakeSpawn,
    });
    try {
      await transport.connect();
      expect(transport.pwragentSkillsLoaded).toBe(true);
      expect(capture.env?.[TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV]).toBeUndefined();
      expect(capture.env?.OPENCODE_DISABLE_AUTOUPDATE).toBe("true");
      expect(capture.env?.OPENCODE_DISABLE_MODELS_FETCH).toBe("true");
      const stagedDoc = JSON.parse(readFileSync(capture.env!.OPENCODE_CONFIG!, "utf8")) as {
        plugin?: string[];
        skills?: { paths?: string[] };
      };
      expect(stagedDoc.plugin).toBeUndefined();
      expect(stagedDoc.skills?.paths).toEqual(["/tmp/bundled-skills"]);
    } finally {
      await transport.close();
    }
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

  it("refuses ancestor directories containing protected roots on both adapter and client boundaries", async () => {
    const root = makeTempDir("pwragent-oc-ancestor-");
    const pwragentHome = path.join(root, "state");
    const codexHome = path.join(root, "codex");
    const workspace = path.join(root, "workspace");
    const sibling = path.join(root, "state-other");
    mkdirSync(path.join(pwragentHome, "profiles", "docker"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sibling, { recursive: true });

    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto",
    });

    const agentStore = new InMemoryAcpAgentStore();
    const sessionStore = new InMemoryAcpSessionStore();
    const persistedHistory = new Map<string, string[]>();
    const adapter = new AcpBackendAdapter({
      runtimePolicy,
      captureStores: [],
      acpAgentStore: agentStore,
      acpSessionStore: sessionStore,
      discoverLocalAcpAgents: async () => [makeOpenCodeRecord(runtimePolicy.opencodeCommand!)],
      isAcpAgentEnabled: (registryId) => registryId === "opencode",
      createAcpTransport: () => new FakeOpenCodeAcpTransport({
        models: [{ value: "refuseless/glm-5.3-abliterated", name: "Refuseless/glm-5.3-abliterated" }],
        contextWindow: 1_048_576,
        persistedHistory,
      }),
      emit: async () => {},
      handleServerRequest: async () => ({}),
    });
    await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));

    try {
      const ancestors = [pwragentHome, root, path.parse(root).root];
      for (const ancestor of ancestors) {
        await expect(
          adapter.acquireClientForNewSession("acp:opencode", "default", ancestor),
        ).rejects.toThrow(/refuses a working directory/i);
      }

      // Sibling outside protected roots is allowed, and adding an ancestor as an additional directory is refused.
      using lease = await adapter.acquireClientForNewSession("acp:opencode", "default", sibling);
      const session = await lease.client.startSession({
        cwd: sibling,
        executionMode: "default",
      });
      lease.bindSession(session.sessionId);
      for (const ancestor of ancestors) {
        await expect(
          lease.client.startSession({
            cwd: ancestor,
            executionMode: "default",
          }),
        ).rejects.toThrow(/refuses a working directory/i);
        expect(() => {
          lease.client.setSessionAdditionalDirectories?.(session.sessionId, [ancestor]);
        }).toThrow(/refuses a working directory/i);
      }
      expect(() => {
        lease.client.setSessionAdditionalDirectories?.(session.sessionId, [workspace]);
      }).not.toThrow();
    } finally {
      await adapter.close();
    }
  });

  it("restoreWorktreeSession preserves Outpost OpenCode process mode, launch identity, and multi-slot claim", async () => {
    const root = makeTempDir("pwragent-oc-restore-");
    const pwragentHome = path.join(root, "state");
    const codexHome = path.join(root, "codex");
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(pwragentHome, "profiles", "docker"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto,full-access",
    });

    const agentStore = new InMemoryAcpAgentStore();
    const sessionStore = new InMemoryAcpSessionStore();
    const persistedHistory = new Map<string, string[]>();
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const adapter = new AcpBackendAdapter({
      runtimePolicy,
      captureStores: [],
      acpAgentStore: agentStore,
      acpSessionStore: sessionStore,
      discoverLocalAcpAgents: async () => [makeOpenCodeRecord(runtimePolicy.opencodeCommand!)],
      isAcpAgentEnabled: (registryId) => registryId === "opencode",
      resolveOpenCodeRuntimeConfig: async (context) => buildOpenCodeProviderConfig({
        providers: [],
        providerKeys: {},
        outpostPolicy: {
          runtimePolicy,
          executionMode: context?.executionMode ?? "default",
        },
      }),
      createAcpTransport: () => new FakeOpenCodeAcpTransport({
        models: [{ value: "refuseless/glm-5.3-abliterated", name: "Refuseless/glm-5.3-abliterated" }],
        contextWindow: 1_048_576,
        persistedHistory,
      }),
      emit: async (event) => {
        events.push({
          method: event.notification.method,
          params: event.notification.params as Record<string, unknown>,
        });
      },
      handleServerRequest: async () => ({}),
    });
    await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));

    try {
      let sessionId = "";
      {
        using lease = await adapter.acquireClientForNewSession("acp:opencode", "auto", workspace);
        const session = await lease.client.startSession({
          cwd: workspace,
          executionMode: "auto",
        });
        sessionId = session.sessionId;
        lease.bindSession(sessionId);
      }

      const stored = sessionStore.getSession("acp:opencode", sessionId)!;
      expect(stored.executionMode).toBe("auto");
      sessionStore.upsertSession({
        ...stored,
        archivedAt: Date.now(),
        status: "idle",
      });

      await adapter.restoreWorktreeSession("acp:opencode", sessionId);

      // Unarchive and send a follow-up prompt; if process mode, launchIdentity, or multi-slot claim
      // were dropped by restoreWorktreeSessionLocked, assertSessionAccess / assertSessionOwner throws.
      const restored = sessionStore.getSession("acp:opencode", sessionId)!;
      sessionStore.upsertSession({
        ...restored,
        archivedAt: undefined,
      });
      {
        using lease = await adapter.acquireClientForSession("acp:opencode", sessionId);
        const started = await lease.client.startPrompt({
          sessionId,
          prompt: "Post-restore check",
        });
        await vi.waitFor(() => {
          expect(events.some((event) =>
            event.method === "turn/completed"
            && (event.params.turn as { id?: string } | undefined)?.id === started.turnId,
          )).toBe(true);
        });
      }
      expect(sessionStore.getSession("acp:opencode", sessionId)?.executionMode).toBe("auto");
    } finally {
      await adapter.close();
    }
  });

  it("DesktopBackendRegistry preserves Outpost OpenCode full-access starts, downgrades to default, flushes queued changes, and holds failed downgrades", async () => {
    const root = makeTempDir("pwragent-oc-registry-");
    const pwragentHome = path.join(root, "state");
    const codexHome = path.join(root, "codex");
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(pwragentHome, "profiles", "docker"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto,full-access",
      PWRAGENT_OUTPOST_APPROVALS: "ask",
    });

    const previousHost = getOwnerHostServices();
    installOwnerHostServices({ ...previousHost, runtimePolicy });
    onTestFinished(() => installOwnerHostServices(previousHost));

    const agentStore = new InMemoryAcpAgentStore();
    const record: AcpInstalledAgentRecord = {
      ...makeOpenCodeRecord(runtimePolicy.opencodeCommand!),
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: Date.now(),
        agentCapabilities: { loadSession: true, prompt: { image: true } },
        modes: {
          availableModes: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
          currentModeId: "build",
        },
        models: {
          availableModels: [{ id: "refuseless/glm-5.3-abliterated", label: "Refuseless/glm-5.3-abliterated" }],
          currentModelId: "refuseless/glm-5.3-abliterated",
        },
      },
    };
    agentStore.upsertInstalledAgent(record);

    const sessionStore = new InMemoryAcpSessionStore();
    const overlayStore = createOverlayStoreMock();
    const persistedHistory = new Map<string, string[]>();
    let loadCalls = 0;
    let failLoadCount = 0;
    let activePrompt: { release: () => void } | undefined;
    let sessionSeq = 0;

    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore,
      acpAgentStore: agentStore,
      acpSessionStore: sessionStore,
      discoverLocalAcpAgents: async () => [record],
      isAcpAgentEnabled: (registryId) => registryId === "opencode",
      createAcpTransport: () => {
        const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
        const emit = (method: string, params: Record<string, unknown>) => {
          for (const listener of listeners) listener(method, params);
        };
        const transport: AcpJsonRpcTransport = {
          close: async () => {},
          disableReconnect: () => {},
          onNotification: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          onRequest: () => () => {},
          onDisconnect: () => () => {},
          notify: async () => {},
          request: async (method, params) => {
            if (method === "initialize") {
              return {
                protocolVersion: 1,
                agentInfo: { name: "opencode", version: "1.19.6" },
                agentCapabilities: { loadSession: true },
              };
            }
            if (method === "session/new") {
              sessionSeq += 1;
              const sessionId = `ses_oc_reg_${sessionSeq}`;
              persistedHistory.set(sessionId, []);
              return {
                sessionId,
                modes: {
                  availableModes: [
                    { id: "build", label: "Build" },
                    { id: "plan", label: "Plan" },
                  ],
                  currentModeId: "build",
                },
                configOptions: [{
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "refuseless/glm-5.3-abliterated",
                  options: [{ value: "refuseless/glm-5.3-abliterated", name: "Refuseless/glm-5.3-abliterated" }],
                }],
              };
            }
            if (method === "session/load") {
              loadCalls += 1;
              if (failLoadCount > 0) {
                failLoadCount -= 1;
                throw new Error("Simulated OpenCode slot load failure");
              }
              return {
                modes: {
                  availableModes: [
                    { id: "build", label: "Build" },
                    { id: "plan", label: "Plan" },
                  ],
                  currentModeId: "build",
                },
              };
            }
            if (method === "session/prompt") {
              const sessionId = String(params?.sessionId ?? "");
              if (sessionId !== "ses_oc_reg_1") {
                return { stopReason: "end_turn" };
              }
              const deferred = Promise.withResolvers<void>();
              activePrompt = { release: deferred.resolve };
              await deferred.promise;
              activePrompt = undefined;
              emit("session/update", {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ok" },
                },
              });
              return { stopReason: "end_turn" };
            }
            if (method === "session/cancel") {
              activePrompt?.release();
              return {};
            }
            if (method === "session/close") {
              return {};
            }
            return {};
          },
        };
        return transport;
      },
    });
    onTestFinished(async () => {
      activePrompt?.release();
      await registry.close();
    });

    const completedTurns = new Set<string>();
    const unsubscribe = registry.onEvent((event) => {
      if (event.backend === "acp:opencode" && event.notification.method === "turn/completed") {
        const turnId = (event.notification.params as { turn?: { id?: string } }).turn?.id;
        if (turnId) completedTurns.add(turnId);
      }
    });
    onTestFinished(() => unsubscribe());

    const runOneTurn = async (threadId: string, executionMode?: ThreadExecutionMode) => {
      const started = await registry.startTurn({
        backend: "acp:opencode",
        threadId,
        input: [{ type: "text", text: "ping" }],
        ...(executionMode ? { executionMode } : {}),
      });
      await vi.waitFor(() => {
        expect(activePrompt).toBeDefined();
      });
      activePrompt!.release();
      await vi.waitFor(() => {
        expect(completedTurns.has(started.turnId)).toBe(true);
      });
    };

    // 1. Full-access start must NOT be overwritten to "default" when OpenCode reports native mode "build".
    const startedThread = await registry.startThread({
      backend: "acp:opencode",
      cwd: workspace,
      executionMode: "full-access",
    });
    const threadId = startedThread.threadId;
    expect(startedThread.executionMode).toBe("full-access");
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("full-access");

    // Stale overlay state must not shadow authoritative session.executionMode in summary/list/handoff readers.
    await overlayStore.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "default",
    });
    const link = await registry.readNavigationThreadLink({ backend: "acp:opencode", threadId });
    expect(link?.thread.executionMode).toBe("full-access");
    const listed = await registry.listThreads({ backend: "acp:opencode" });
    expect(listed.find((t) => t.id === threadId)?.executionMode).toBe("full-access");
    expect(await registry.resolveAgentCallerExecutionMode({ backend: "acp:opencode", threadId })).toBe("full-access");

    // A turn in the full-access thread must succeed on the full-access process slot.
    await runOneTurn(threadId);

    // 2. Property check: arbitrary idle execution-mode transitions (including downgrades back to default)
    // always move to the requested mode, and re-selecting the same mode is a no-op without session/load.
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom<ThreadExecutionMode>("default", "auto", "full-access"), {
          minLength: 4,
          maxLength: 8,
        }),
        async (sequence) => {
          for (const target of sequence) {
            const before = sessionStore.getSession("acp:opencode", threadId)?.executionMode ?? "default";
            const loadsBefore = loadCalls;
            const res = await registry.setThreadExecutionMode({
              backend: "acp:opencode",
              threadId,
              executionMode: target,
            });
            expect(res.executionMode).toBe(target);
            expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe(target);
            if (target === before) {
              expect(loadCalls).toBe(loadsBefore);
            } else {
              expect(loadCalls).toBe(loadsBefore + 1);
            }
          }
          // Explicitly verify downgrade back to default always succeeds.
          await registry.setThreadExecutionMode({
            backend: "acp:opencode",
            threadId,
            executionMode: "default",
          });
          expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("default");
        },
      ),
      { numRuns: 10 },
    );

    // 3. Active-turn queued execution-mode transition must defer mid-turn and flush automatically on turn end.
    await registry.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "auto",
    });
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("auto");

    const activeTurn = await registry.startTurn({
      backend: "acp:opencode",
      threadId,
      input: [{ type: "text", text: "hold turn" }],
    });
    await vi.waitFor(() => {
      expect(activePrompt).toBeDefined();
    });
    const loadsBeforeQueue = loadCalls;
    const queued = await registry.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "default",
    });
    expect(queued.executionMode).toBe("default");
    // Must not move mid-turn.
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("auto");
    expect(loadCalls).toBe(loadsBeforeQueue);

    // Complete turn -> queued downgrade flushes automatically.
    activePrompt!.release();
    await vi.waitFor(() => {
      expect(completedTurns.has(activeTurn.turnId)).toBe(true);
      expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("default");
    });
    expect(loadCalls).toBe(loadsBeforeQueue + 1);
    await runOneTurn(threadId);

    // 4. Failed privilege downgrade must NOT auto-cancel and must block subsequent privileged turns.
    await registry.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "full-access",
    });
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("full-access");

    // Single-turn lower-access reservation in full-access is refused.
    await expect(
      registry.startTurn({
        backend: "acp:opencode",
        threadId,
        input: [{ type: "text", text: "lower access turn" }],
        executionMode: "default",
      }),
    ).rejects.toThrow(/OpenCode cannot apply a lower access mode for one turn/i);

    const heldTurn = await registry.startTurn({
      backend: "acp:opencode",
      threadId,
      input: [{ type: "text", text: "active full-access turn" }],
    });
    await vi.waitFor(() => {
      expect(activePrompt).toBeDefined();
    });
    await registry.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "default",
    });
    // Fail initial flush plus MAX_QUEUE_FLUSH_ATTEMPTS retries.
    failLoadCount = MAX_QUEUE_FLUSH_ATTEMPTS + 2;
    activePrompt!.release();
    await vi.waitFor(() => {
      expect(completedTurns.has(heldTurn.turnId)).toBe(true);
    });

    for (let attempt = 0; attempt < MAX_QUEUE_FLUSH_ATTEMPTS + 1; attempt += 1) {
      await expect(
        registry.startTurn({
          backend: "acp:opencode",
          threadId,
          input: [{ type: "text", text: `blocked attempt ${attempt}` }],
        }),
      ).rejects.toThrow(/OpenCode must finish switching to a lower access mode/i);
    }
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("full-access");

    // Once load recovers, explicit downgrade retry clears the hold and allows the next turn in default mode.
    failLoadCount = 0;
    await registry.setThreadExecutionMode({
      backend: "acp:opencode",
      threadId,
      executionMode: "default",
    });
    expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe("default");
    await runOneTurn(threadId);
  });

  it("omits empty-models Outpost providers from opencode.json until discovery populates models", () => {
    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: "/tmp/outpost-empty-models-state",
      PWRAGENT_CODEX_HOME: "/tmp/outpost-empty-models-codex",
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
    });
    const built = buildOpenCodeProviderConfig({
      providers: [
        {
          id: "refuseless",
          name: "Refuseless",
          baseUrl: "http://pwragent-outpost-egress:8787/ph_token/v1",
          managedByGateway: "pwr_m5_gateway",
          discoverModels: true,
          models: [],
        },
      ],
      providerKeys: {},
      outpostPolicy: { runtimePolicy, executionMode: "default" },
    });
    expect(built).toBeDefined();
    expect(built!.config.enabled_providers).toEqual([]);
    expect(Object.keys(built!.config.provider)).toEqual([]);
  });

  it("coalesces Outpost invalidateOpenCodeRuntimeConfig bursts to O(1) probes and never probes on Desktop", async () => {
    const record = makeOpenCodeRecord("/opt/outpost-tools/node_modules/.bin/opencode");

    // 1. Desktop (runtimePolicy === undefined): N invalidations trigger 0 background probes.
    const desktopAgentStore = new InMemoryAcpAgentStore();
    desktopAgentStore.upsertInstalledAgent(record);
    const desktopProbe = vi.fn(async (agent: AcpInstalledAgentRecord) => agent);
    const desktopAdapter = new AcpBackendAdapter({
      captureStores: [],
      acpAgentStore: desktopAgentStore,
      acpSessionStore: new InMemoryAcpSessionStore(),
      discoverLocalAcpAgents: async () => [record],
      isAcpAgentEnabled: () => true,
      probeAcpRuntimeCapabilities: desktopProbe,
      emit: async () => {},
      handleServerRequest: async () => ({}),
    });
    for (let i = 0; i < 25; i += 1) {
      desktopAdapter.invalidateOpenCodeRuntimeConfig();
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(desktopProbe).not.toHaveBeenCalled();
    await desktopAdapter.close();

    // 2. Outpost: bursts of N = 10, 20, 40 invalidations while a probe is in flight coalesce to <= 2 probes.
    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: "/tmp/outpost-burst-state",
      PWRAGENT_CODEX_HOME: "/tmp/outpost-burst-codex",
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
    });
    for (const burstSize of [10, 20, 40]) {
      const outpostAgentStore = new InMemoryAcpAgentStore();
      outpostAgentStore.upsertInstalledAgent(record);
      let modelVersion = 0;
      let probeCount = 0;
      let firstProbeGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
      const outpostAdapter = new AcpBackendAdapter({
        runtimePolicy,
        captureStores: [],
        acpAgentStore: outpostAgentStore,
        acpSessionStore: new InMemoryAcpSessionStore(),
        discoverLocalAcpAgents: async () => [record],
        isAcpAgentEnabled: (id) => id === "opencode",
        probeAcpRuntimeCapabilities: async (agent) => {
          probeCount += 1;
          const capturedVersion = modelVersion;
          if (probeCount === 1) {
            firstProbeGate = Promise.withResolvers<void>();
            await firstProbeGate.promise;
          }
          return {
            ...agent,
            runtimeCapabilities: {
              schemaVersion: 1,
              status: "discovered",
              discoveredAt: Date.now(),
              models: {
                availableModels: [{ id: `refuseless/model-v${capturedVersion}`, label: `v${capturedVersion}` }],
                currentModelId: `refuseless/model-v${capturedVersion}`,
              },
            },
          };
        },
        emit: async () => {},
        handleServerRequest: async () => ({}),
      });

      modelVersion = 1;
      outpostAdapter.invalidateOpenCodeRuntimeConfig();
      await vi.waitFor(() => {
        expect(firstProbeGate).toBeDefined();
      });
      for (let i = 2; i <= burstSize; i += 1) {
        modelVersion = i;
        outpostAdapter.invalidateOpenCodeRuntimeConfig();
      }
      firstProbeGate!.resolve();
      await vi.waitFor(() => {
        const stored = outpostAgentStore.getInstalledAgent("acp:opencode");
        expect(stored?.runtimeCapabilities?.models?.currentModelId).toBe(`refuseless/model-v${burstSize}`);
      });
      expect(probeCount).toBeLessThanOrEqual(2);
      await outpostAdapter.close();
    }
  });

  it("model-based state machine: DesktopBackendRegistry Outpost OpenCode execution modes stay consistent across active turns, queues, downgrades, and stale overlays", async () => {
    const modeRank: Record<ThreadExecutionMode, number> = {
      default: 0,
      auto: 1,
      "full-access": 2,
    };
    const lowerMode = (a: ThreadExecutionMode, b: ThreadExecutionMode): ThreadExecutionMode =>
      modeRank[a] <= modeRank[b] ? a : b;

    type MbtOp =
      | { kind: "select"; mode: ThreadExecutionMode }
      | { kind: "startTurn"; override?: ThreadExecutionMode }
      | { kind: "completeTurn" }
      | { kind: "staleOverlay"; mode: ThreadExecutionMode }
      | { kind: "toggleLoadFailure"; fail: boolean };

    const modeArb = fc.constantFrom<ThreadExecutionMode>("default", "auto", "full-access");
    const opArb: fc.Arbitrary<MbtOp> = fc.oneof(
      fc.record({ kind: fc.constant("select" as const), mode: modeArb }),
      fc.record({
        kind: fc.constant("startTurn" as const),
        override: fc.option(modeArb, { nil: undefined }),
      }),
      fc.constant({ kind: "completeTurn" as const }),
      fc.record({ kind: fc.constant("staleOverlay" as const), mode: modeArb }),
      fc.record({ kind: fc.constant("toggleLoadFailure" as const), fail: fc.boolean() }),
    );
    const scenarioArb = fc.tuple(
      modeArb,
      fc.array(opArb, { minLength: 6, maxLength: 16, size: "max" }),
    );

    const root = makeTempDir("pwragent-oc-mbt-");
    const pwragentHome = path.join(root, "state");
    const codexHome = path.join(root, "codex");
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(pwragentHome, "profiles", "docker"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const runtimePolicy = createOutpostRuntimePolicy({
      PWRAGENT_HOME: pwragentHome,
      PWRAGENT_CODEX_HOME: codexHome,
      PWRAGENT_OUTPOST_OPENCODE: "on",
      PWRAGENT_OPENCODE_COMMAND: "/opt/outpost-tools/node_modules/.bin/opencode",
      PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto,full-access",
      PWRAGENT_OUTPOST_APPROVALS: "ask",
    });

    const previousHost = getOwnerHostServices();
    installOwnerHostServices({ ...previousHost, runtimePolicy });
    onTestFinished(() => installOwnerHostServices(previousHost));

    const record: AcpInstalledAgentRecord = {
      ...makeOpenCodeRecord(runtimePolicy.opencodeCommand!),
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: Date.now(),
        agentCapabilities: { loadSession: true, prompt: { image: true } },
        modes: {
          availableModes: [{ id: "build", label: "Build" }],
          currentModeId: "build",
        },
        models: {
          availableModels: [{ id: "refuseless/glm-5.3-abliterated", label: "Refuseless/glm-5.3-abliterated" }],
          currentModelId: "refuseless/glm-5.3-abliterated",
        },
      },
    };

    const replay = async ([initialMode, ops]: [ThreadExecutionMode, MbtOp[]]) => {
      const agentStore = new InMemoryAcpAgentStore();
      agentStore.upsertInstalledAgent(record);
      const sessionStore = new InMemoryAcpSessionStore();
      const overlayStore = createOverlayStoreMock();
      let loadFails = false;
      let activeTurnState: { turnId: string; release: () => void } | undefined;
      let loadCallsDuringActiveTurn = 0;
      let sessionSeq = 0;
      let mainSessionId: string | undefined;

      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        overlayStore,
        acpAgentStore: agentStore,
        acpSessionStore: sessionStore,
        discoverLocalAcpAgents: async () => [record],
        isAcpAgentEnabled: (id) => id === "opencode",
        createAcpTransport: () => {
          const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
          const emit = (method: string, params: Record<string, unknown>) => {
            for (const listener of listeners) listener(method, params);
          };
          return {
            close: async () => {},
            disableReconnect: () => {},
            onNotification: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            onRequest: () => () => {},
            onDisconnect: () => () => {},
            notify: async () => {},
            request: async (method, params) => {
              if (method === "initialize") {
                return {
                  protocolVersion: 1,
                  agentInfo: { name: "opencode", version: "1.19.6" },
                  agentCapabilities: { loadSession: true },
                };
              }
              if (method === "session/new") {
                sessionSeq += 1;
                const sessionId = `ses_mbt_${sessionSeq}`;
                if (!mainSessionId) mainSessionId = sessionId;
                return {
                  sessionId,
                  modes: {
                    availableModes: [{ id: "build", label: "Build" }],
                    currentModeId: "build",
                  },
                };
              }
              if (method === "session/load") {
                if (activeTurnState) loadCallsDuringActiveTurn += 1;
                if (loadFails) throw new Error("Simulated MBT load failure");
                return {
                  modes: {
                    availableModes: [{ id: "build", label: "Build" }],
                    currentModeId: "build",
                  },
                };
              }
              if (method === "session/prompt") {
                const sessionId = String(params?.sessionId ?? "");
                if (mainSessionId && sessionId !== mainSessionId) {
                  return { stopReason: "end_turn" };
                }
                const deferred = Promise.withResolvers<void>();
                activeTurnState = { turnId: "", release: deferred.resolve };
                await deferred.promise;
                activeTurnState = undefined;
                emit("session/update", {
                  sessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "ok" },
                  },
                });
                return { stopReason: "end_turn" };
              }
              if (method === "session/cancel") {
                activeTurnState?.release();
                return {};
              }
              if (method === "session/close") return {};
              return {};
            },
          };
        },
      });

      const completedTurns = new Set<string>();
      const failedTurns: Array<{ turnId?: string; message?: string }> = [];
      const unsubscribe = registry.onEvent((event) => {
        if (event.backend === "acp:opencode" && event.notification.method === "turn/completed") {
          const turnId = (event.notification.params as { turn?: { id?: string } }).turn?.id;
          if (turnId) completedTurns.add(turnId);
        }
        if (event.backend === "acp:opencode" && event.notification.method === "turn/failed") {
          const turn = (event.notification.params as { turn?: { id?: string; error?: { message?: string } } }).turn;
          failedTurns.push({ turnId: turn?.id, message: turn?.error?.message });
        }
      });

      const model: {
        applied: ThreadExecutionMode;
        active: boolean;
        loaded: boolean;
        queued?: ThreadExecutionMode;
        queuedAttempts: number;
      } = {
        applied: initialMode,
        active: false,
        loaded: true,
        queued: undefined,
        queuedAttempts: 0,
      };

      try {
        const started = await registry.startThread({
          backend: "acp:opencode",
          cwd: workspace,
          executionMode: initialMode,
        });
        const threadId = started.threadId;

        const verifyAllLayers = async (stepLabel: string) => {
          const stored = sessionStore.getSession("acp:opencode", threadId)?.executionMode;
          const summary = (await registry.readNavigationThreadLink({ backend: "acp:opencode", threadId }))?.thread.executionMode;
          const listed = (await registry.listThreads({ backend: "acp:opencode" }))
            .find((t) => t.id === threadId)?.executionMode;
          const callerEffective = await registry.resolveAgentCallerExecutionMode({
            backend: "acp:opencode",
            threadId,
          });
          const expectedCaller = model.queued ? lowerMode(model.applied, model.queued) : model.applied;
          expect({ stepLabel, stored, summary, listed, callerEffective, loadCallsDuringActiveTurn }).toEqual({
            stepLabel,
            stored: model.applied,
            summary: model.applied,
            listed: model.applied,
            callerEffective: expectedCaller,
            loadCallsDuringActiveTurn: 0,
          });
        };

        await verifyAllLayers("init");

        for (const [index, op] of ops.entries()) {
          if (op.kind === "toggleLoadFailure") {
            loadFails = op.fail;
          } else if (op.kind === "staleOverlay") {
            await overlayStore.setThreadExecutionMode({
              backend: "acp:opencode",
              threadId,
              executionMode: op.mode,
            });
          } else if (op.kind === "select") {
            if (op.mode === model.applied) {
              const res = await registry.setThreadExecutionMode({
                backend: "acp:opencode",
                threadId,
                executionMode: op.mode,
              });
              expect(res.executionMode).toBe(model.applied);
              model.queued = undefined;
              model.queuedAttempts = 0;
            } else if (model.active) {
              const res = await registry.setThreadExecutionMode({
                backend: "acp:opencode",
                threadId,
                executionMode: op.mode,
              });
              expect(res.executionMode).toBe(op.mode);
              if (model.queued !== op.mode) {
                model.queued = op.mode;
                model.queuedAttempts = 0;
              }
            } else if (loadFails) {
              await expect(
                registry.setThreadExecutionMode({
                  backend: "acp:opencode",
                  threadId,
                  executionMode: op.mode,
                }),
              ).rejects.toThrow(/Simulated MBT load failure/i);
              // Source slot detached the session before attempting target load so two slots
              // never concurrently own the same session; failed idle switch keeps applied mode.
              model.loaded = false;
            } else {
              const res = await registry.setThreadExecutionMode({
                backend: "acp:opencode",
                threadId,
                executionMode: op.mode,
              });
              expect(res.executionMode).toBe(op.mode);
              model.applied = op.mode;
              model.loaded = true;
              model.queued = undefined;
              model.queuedAttempts = 0;
            }
          } else if (op.kind === "startTurn") {
            if (model.active) continue;
            // Flushing any pending queue happens at startTurn entry.
            if (model.queued) {
              if (!loadFails) {
                model.applied = model.queued;
                model.loaded = true;
                model.queued = undefined;
                model.queuedAttempts = 0;
              } else {
                const isDowngrade = modeRank[model.queued] < modeRank[model.applied];
                model.loaded = false;
                model.queuedAttempts += 1;
                if (model.queuedAttempts >= MAX_QUEUE_FLUSH_ATTEMPTS && !isDowngrade) {
                  model.queued = undefined;
                  model.queuedAttempts = 0;
                }
              }
            }
            const downgradeHeld = model.queued !== undefined && modeRank[model.queued] < modeRank[model.applied];
            const lowerOverride = op.override !== undefined && modeRank[op.override] < modeRank[model.applied];
            if (downgradeHeld) {
              await expect(
                registry.startTurn({
                  backend: "acp:opencode",
                  threadId,
                  input: [{ type: "text", text: `step-${index}` }],
                  ...(op.override ? { executionMode: op.override } : {}),
                }),
              ).rejects.toThrow(/OpenCode must finish switching to a lower access mode/i);
            } else if (lowerOverride) {
              await expect(
                registry.startTurn({
                  backend: "acp:opencode",
                  threadId,
                  input: [{ type: "text", text: `step-${index}` }],
                  executionMode: op.override,
                }),
              ).rejects.toThrow(/OpenCode cannot apply a lower access mode for one turn/i);
            } else if (!model.loaded && loadFails) {
              await expect(
                registry.startTurn({
                  backend: "acp:opencode",
                  threadId,
                  input: [{ type: "text", text: `step-${index}` }],
                  ...(op.override ? { executionMode: op.override } : {}),
                }),
              ).rejects.toThrow(/Simulated MBT load failure/i);
            } else {
              const turn = await registry.startTurn({
                backend: "acp:opencode",
                threadId,
                input: [{ type: "text", text: `step-${index}` }],
                ...(op.override ? { executionMode: op.override } : {}),
              });
              await vi.waitFor(() => {
                expect(activeTurnState).toBeDefined();
              });
              activeTurnState!.turnId = turn.turnId;
              model.loaded = true;
              model.active = true;
            }
          } else if (op.kind === "completeTurn") {
            if (!model.active || !activeTurnState) continue;
            const turnId = activeTurnState.turnId;
            activeTurnState.release();
            await vi.waitFor(() => {
              expect({
                completed: completedTurns.has(turnId),
                turnId,
                completedTurns: [...completedTurns],
                failedTurns,
              }).toEqual({
                completed: true,
                turnId,
                completedTurns: [...completedTurns],
                failedTurns: [],
              });
            }, { timeout: 2000 });
            model.active = false;
            // Background flush runs on turn completion; wait for it to settle.
            if (model.queued) {
              if (!loadFails) {
                const target = model.queued;
                await vi.waitFor(() => {
                  expect(sessionStore.getSession("acp:opencode", threadId)?.executionMode).toBe(target);
                });
                model.applied = target;
                model.loaded = true;
                model.queued = undefined;
                model.queuedAttempts = 0;
              } else {
                // Allow background flush microtasks to run and fail once.
                await new Promise<void>((resolve) => setTimeout(resolve, 15));
                const isDowngrade = modeRank[model.queued] < modeRank[model.applied];
                model.loaded = false;
                model.queuedAttempts += 1;
                if (model.queuedAttempts >= MAX_QUEUE_FLUSH_ATTEMPTS && !isDowngrade) {
                  model.queued = undefined;
                  model.queuedAttempts = 0;
                }
              }
            }
          }
          await verifyAllLayers(`step-${index}:${op.kind}`);
        }
      } finally {
        activeTurnState?.release();
        unsubscribe();
        await registry.close();
      }
    };

    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
