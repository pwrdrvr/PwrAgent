import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { readResearchHarnessConfig } from "../settings/config-store/research-runtime-config";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import {
  providerLastKnownGoodMatchesConfig,
  resolvePrAutomationConfig,
  resolveSpendAlertPolicy,
  resolveToolOutputAlertPolicy,
} from "../settings/config-store/config-domains";
import { StateDb } from "../state/state-db";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("DesktopConfigStore", () => {
  it("compares the saved embedding choice before activation even when the watcher lags", async () => {
    const fixture = createFixture('[models.embeddings]\nprovider = "off"\n');
    const store = fixture.createStore();
    const expectedEmbeddings = store.read("models").embeddings;
    const newer = '[models.embeddings]\nprovider = "openai"\nmodel = "text-embedding-3-small"\n';
    fs.writeFileSync(fixture.configPath, newer);
    const patch = { models: { embeddings: { provider: "local", managedLocal: true } } } as const;
    await expect(store.write(patch, ["models"], { expectedEmbeddings })).rejects.toThrow(/embedding.*changed/i);
    expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(newer);
  });

  it("round trips manual, managed, manual and off through TOML without inheriting stale fields or grants", async () => {
    const fixture = createFixture("");
    const store = fixture.createStore();
    const manual = { provider: "local", endpoint: "http://127.0.0.1:8080/v1", model: "manual",
      dimensions: 72, documentPrefix: "d: ", queryPrefix: "q: ", mcpAccess: "local" } as const;
    await store.write({ models: { embeddings: manual } }, ["models"]);
    const expectedEmbeddings = store.read("models").embeddings;
    expect(expectedEmbeddings).toMatchObject(manual);
    fs.appendFileSync(fixture.configPath, "\n# unrelated edit\n");
    const managed = { provider: "local", managedLocal: true, mcpAccess: "local" } as const;
    await store.write({ models: { embeddings: managed } }, ["models"], { expectedEmbeddings });
    expect(fixture.createStore().read("models").embeddings).toEqual(managed);
    const text = fs.readFileSync(fixture.configPath, "utf8");
    expect(text).toContain("# unrelated edit");
    expect(text).toContain("managed_local = true");
    expect(text).not.toMatch(/endpoint|model =|dimensions|_prefix|config_version/);
    await store.write({ models: { embeddings: { ...manual, mcpAccess: "off" } } }, ["models"]);
    expect(fixture.createStore().read("models").embeddings).toMatchObject({ ...manual, mcpAccess: "off" });
    expect(fs.readFileSync(fixture.configPath, "utf8")).not.toContain("managed_local");
    await store.write({ models: { embeddings: managed } }, ["models"]);
    await store.write({ models: { embeddings: { provider: "off" } } }, ["models"]);
    expect(fixture.createStore().read("models").embeddings).toEqual({ provider: "off" });
    expect(fs.readFileSync(fixture.configPath, "utf8")).not.toMatch(/managed_local|mcp_access/);
  });

  it("serves the latest valid Harness domain and blocks admission after invalid edits", () => {
    const fixture = createFixture("");
    const store = fixture.createStore();
    fc.assert(fc.property(fc.array(fc.constantFrom("", " has spaces ", "$(literal)", "--socket"), { maxLength: 12 }), (args) => {
      const expected = { command: "/fixture/bridge", args, model: "fixture-model" };
      fs.writeFileSync(fixture.configPath, `[research.harness]\ncommand = "/fixture/bridge"\nargs = ${JSON.stringify(args)}\nmodel = "fixture-model"\n`);
      store.reloadFromDisk("watch");
      expect(readResearchHarnessConfig(store)).toEqual(expected);
      expect(new DurableConfigSnapshotStore(fixture.db).readConfig()?.domains.research.harness).toEqual(expected);
      expect(Object.isFrozen(store.read("research").harness?.args)).toBe(true);

      fs.writeFileSync(fixture.configPath, '[research.harness]\ncommand = "/replacement"\nargs = [1]\n');
      store.reloadFromDisk("watch");
      expect(store.read("research").harness).toEqual(expected);
      expect(() => readResearchHarnessConfig(store)).toThrow("invalid config.toml");

      fs.writeFileSync(fixture.configPath, "");
      store.reloadFromDisk("watch");
      expect(readResearchHarnessConfig(store)).toBeUndefined();
    }), { numRuns: 25 });
  });

  it("defaults the additive research domain when hydrating older schema-v1 snapshots", () => {
    const fixture = createFixture('[general.appearance]\ntheme = "dark"\n');
    fixture.createStore().dispose();
    const storage = new DurableConfigSnapshotStore(fixture.db);
    const snapshot = storage.readConfig()!;
    const { research: _research, ...oldDomains } = snapshot.domains;
    fixture.db.raw.prepare("UPDATE desktop_config_snapshots SET payload = ?").run(JSON.stringify(oldDomains));
    fs.writeFileSync(fixture.configPath, "[invalid\n");
    const restarted = fixture.createStore();
    expect(restarted.read("general").appearance.theme).toBe("dark");
    expect(restarted.read("research")).toEqual({});
    expect(() => readResearchHarnessConfig(restarted)).toThrow("invalid config.toml");
  });

  it("preserves unrelated last-known-good settings when a schema-v1 snapshot predates Antigravity", () => {
    fc.assert(fc.property(fc.constantFrom("dark", "light", "system"), (theme) => {
      const fixture = createFixture(`[general.appearance]\ntheme = "${theme}"\n[acp_agents.gemini]\nenabled = false\n`);
      fixture.createStore().dispose();
      const storage = new DurableConfigSnapshotStore(fixture.db);
      const snapshot = storage.readConfig()!;
      const { antigravity, ...providers } = snapshot.domains.providers;
      const oldDomains = { ...snapshot.domains, providers };
      fixture.db.raw.prepare("UPDATE desktop_config_snapshots SET payload = ?").run(JSON.stringify(oldDomains));
      fs.writeFileSync(fixture.configPath, "[invalid\n");
      const restarted = fixture.createStore();
      expect(restarted.fileStatus()).toMatchObject({ kind: "invalid", serving: "last-known-good" });
      expect(restarted.read("general").appearance.theme).toBe(theme);
      expect(restarted.read("providers")).toEqual({ ...providers, antigravity });
    }), { numRuns: 3 });
  });

  it("hydrates schema-v1 enterprise host arrays when config.toml is unreadable", () => {
    fc.assert(fc.property(fc.uniqueArray(fc.nat(), { maxLength: 4 }), (ids) => {
      const value = ids.map((id) => `ghe${id}.example.com`);
      const contents = `[git]\ngithub_enterprise_hosts = ${JSON.stringify(value)}\n`;
      const fixture = createFixture(contents);
      const original = fixture.createStore();
      const expected = original.read("git").githubEnterpriseHosts;
      original.dispose();
      const durable = new DurableConfigSnapshotStore(fixture.db).readConfig()!;
      const oldDomains = { ...durable.domains, git: { ...durable.domains.git, githubEnterpriseHosts: value } };
      fixture.db.raw.prepare("UPDATE desktop_config_snapshots SET payload = ?").run(JSON.stringify(oldDomains));
      fs.writeFileSync(fixture.configPath, "[invalid\n");
      const restarted = fixture.createStore();
      expect(restarted.fileStatus()).toMatchObject({ kind: "invalid", serving: "last-known-good" });
      expect(restarted.read("git").githubEnterpriseHosts).toEqual(expected);
      restarted.dispose();
    }), { numRuns: 8 });
  });

  it("serves immutable domain reads without filesystem or sqlite work", () => {
    const fixture = createFixture(`
[general.appearance]
theme = "dark"
density = "compact"
`);
    const store = fixture.createStore();
    const prepare = vi.spyOn(fixture.db.raw, "prepare");
    const readFile = vi.spyOn(fs, "readFileSync");
    const diagnostics = store.readDiagnostics();

    const general = store.read("general");
    const onboarding = store.read("onboarding");
    const providers = store.read("providers");

    expect(general.appearance).toMatchObject({
      theme: "dark",
      density: "compact",
    });
    expect(onboarding).toEqual({
      completed: true,
      completedSource: "migrated",
    });
    expect(providers.codex.validation.state).toBe("unknown");
    expect(Object.isFrozen(general)).toBe(true);
    expect(Object.isFrozen(general.appearance)).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(store.readDiagnostics()).toEqual(diagnostics);
  });

  it("normalizes hot policy consumers from narrow domains", () => {
    const fixture = createFixture(`
[general.tool_output_alerts]
repeated_large_output_minimum_calls = 999

[general.spend_alerts]
active_turn_spend_threshold_usd = 1.234

[git]
background_pr_polling = false
pr_auto_dispatch_budget_capacity = 0
`);
    const store = fixture.createStore();

    expect(resolveToolOutputAlertPolicy(store.read("general")))
      .toMatchObject({ repeatedLargeOutputMinimumCalls: 100 });
    expect(resolveSpendAlertPolicy(store.read("general")))
      .toMatchObject({ activeTurnSpendThresholdUsd: 1.23 });
    expect(resolvePrAutomationConfig(store.read("git"))).toMatchObject({
      backgroundPollingEnabled: false,
      budget: { capacity: 1 },
    });
  });

  it("retains the durable last-known-good snapshot after a malformed edit", () => {
    const fixture = createFixture(`
[general.appearance]
theme = "dark"
`);
    const store = fixture.createStore();
    fs.writeFileSync(fixture.configPath, "[general\nappearance = true\n", "utf8");

    store.reloadFromDisk("watch");

    expect(store.read("general").appearance.theme).toBe("dark");
    expect(store.fileStatus()).toMatchObject({
      kind: "invalid",
      serving: "last-known-good",
    });
    store.dispose();

    const restarted = fixture.createStore();
    expect(restarted.read("general").appearance.theme).toBe("dark");
    expect(restarted.fileStatus()).toMatchObject({
      kind: "invalid",
      serving: "last-known-good",
    });
  });

  it("notifies only subscribers whose domain changed", () => {
    const fixture = createFixture("[messaging]\nenabled = false\n");
    const store = fixture.createStore();
    const generalListener = vi.fn();
    const messagingListener = vi.fn();
    store.subscribe(["general"], generalListener);
    store.subscribe(["messaging"], messagingListener);
    fs.writeFileSync(fixture.configPath, "[messaging]\nenabled = true\n", "utf8");

    store.reloadFromDisk("watch");

    expect(generalListener).not.toHaveBeenCalled();
    expect(messagingListener).toHaveBeenCalledOnce();
    expect(messagingListener.mock.calls[0]?.[0]).toMatchObject({
      changedDomains: ["messaging"],
      values: { messaging: { enabled: true } },
    });
  });

  it("dedupes provider refreshes by provider fingerprint", async () => {
    const fixture = createFixture("");
    let resolveDiscovery: ((value: {
      candidates: readonly [];
      selectedCommand: string;
      selectedVersion: string;
    }) => void) | undefined;
    const discoverProvider = vi.fn(async () =>
      await new Promise<{
        candidates: readonly [];
        selectedCommand: string;
        selectedVersion: string;
      }>((resolve) => {
        resolveDiscovery = resolve;
      }),
    );
    const store = fixture.createStore({ discoverProvider });

    const first = store.refreshProvider(
      "codex",
      issueProviderDiscoveryPermit("startup"),
    );
    const second = store.refreshProvider(
      "codex",
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    expect(discoverProvider).toHaveBeenCalledOnce();
    resolveDiscovery?.({
      candidates: [],
      selectedCommand: "/opt/pwragent/codex",
      selectedVersion: "1.2.3",
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual(secondResult);
    expect(firstResult.validation.state).toBe("valid");
    expect(firstResult.lastKnownGood?.selectedCommand).toBe(
      "/opt/pwragent/codex",
    );
    expect(firstResult.lastKnownGood?.dependencyFingerprint).toBe(
      firstResult.dependencyFingerprint,
    );
    expect(providerLastKnownGoodMatchesConfig(firstResult)).toBe(true);

    const persisted = fixture.db.raw
      .prepare("SELECT payload FROM provider_discovery_snapshots WHERE provider_id = ?")
      .get("codex") as { payload: string };
    expect(persisted.payload).not.toContain("secret-value");
  });

  it("preserves Codex discovery across provider imports, edits, removal and restart", async () => {
    const fixture = createFixture("");
    const discoverProvider = vi.fn(async () => ({
      candidates: [],
      selectedCommand: "/opt/pwragent/codex",
      selectedVersion: "1.2.3",
    }));
    const store = fixture.createStore({ discoverProvider });
    await store.refreshProvider("codex", issueProviderDiscoveryPermit("startup"));
    const original = store.read("providers").codex;
    const bonsai = {
      id: "bonsai",
      name: "Bonsai (local)",
      baseUrl: "http://127.0.0.1:18080/v1",
      local: true,
      models: ["fixture.gguf"],
    };

    for (const providers of [[bonsai], [{ ...bonsai, baseUrl: "http://127.0.0.1:18081/v1" }], []]) {
      const before = store.read("providers").codex;
      await store.write({ models: { codex: { providers } } }, ["providers"]);
      const after = store.read("providers").codex;
      expect(after.runtimeFingerprint).not.toBe(before.runtimeFingerprint);
      expect(after.dependencyFingerprint).toBe(original.dependencyFingerprint);
      expect(after.lastKnownGood).toEqual(original.lastKnownGood);
      expect(after.validation.state).toBe("valid");
      expect(providerLastKnownGoodMatchesConfig(after)).toBe(true);
    }
    await store.write({ models: { codex: { providers: [bonsai] } } }, ["providers"]);
    store.dispose();
    const restarted = fixture.createStore({ discoverProvider });
    expect(providerLastKnownGoodMatchesConfig(restarted.read("providers").codex)).toBe(true);
    expect(discoverProvider).toHaveBeenCalledOnce();

    await restarted.write({ models: { codex: { path: "/opt/other/codex" } } }, ["providers"]);
    expect(restarted.read("providers").codex.validation.state).toBe("stale");
    expect(providerLastKnownGoodMatchesConfig(restarted.read("providers").codex)).toBe(false);
  });

  it("accepts an in-flight executable discovery after a Codex launch config change", async () => {
    const fixture = createFixture("");
    let complete!: (result: { candidates: []; selectedCommand: string }) => void;
    const store = fixture.createStore({
      discoverProvider: async () => await new Promise<{
        candidates: [];
        selectedCommand: string;
      }>((resolve) => { complete = resolve; }),
    });
    const discovery = store.refreshProvider("codex", issueProviderDiscoveryPermit("startup"));
    await store.write({ models: { codex: { configOverrides: ['model="fixture"'] } } }, ["providers"]);
    const runtimeFingerprint = store.read("providers").codex.runtimeFingerprint;
    complete({ candidates: [], selectedCommand: "/opt/pwragent/codex" });
    await discovery;

    const after = store.read("providers").codex;
    expect(after.validation.state).toBe("valid");
    expect(after.runtimeFingerprint).toBe(runtimeFingerprint);
    expect(providerLastKnownGoodMatchesConfig(after)).toBe(true);
  });

  it("refreshes an isolated provider's catalog settings without invalidating executable discovery", async () => {
    const fixture = createFixture("");
    const discoverProvider = vi.fn(async () => ({ candidates: [], selectedCommand: "/opt/pwragent/codex" }));
    const store = fixture.createStore({ discoverProvider });
    await store.refreshProvider("codex", issueProviderDiscoveryPermit("startup"));
    const original = store.read("providers").codex;
    const provider = {
      id: "bonsai", name: "Bonsai", baseUrl: "http://127.0.0.1:18080/v1", models: ["fixture.gguf"],
      compatibility: "bonsai" as const,
    };
    const replacement = { ...provider, models: ["replacement.gguf"] };
    const withCatalog = { ...replacement, catalogPath: "/tmp/models.json" };
    const withMetadata = { ...withCatalog, modelMetadata: [{ id: "replacement.gguf", contextWindow: 65536, supportsSearchTool: true }] };
    let previous = original.runtimeFingerprint;
    for (const entry of [provider, replacement, withCatalog, withMetadata]) {
      await store.write({ models: { codex: { providers: [entry] } } }, ["providers"]);
      const current = store.read("providers").codex;
      expect(current.runtimeFingerprint).not.toBe(previous);
      expect(current.dependencyFingerprint).toBe(original.dependencyFingerprint);
      expect(current.validation.state).toBe("valid");
      previous = current.runtimeFingerprint;
    }
    await store.write({ models: { codex: { providers: [{
      ...withMetadata, rates: [{ model: "replacement.gguf", inputPerMillion: 0 }],
    }] } } }, ["providers"]);
    expect(store.read("providers").codex.runtimeFingerprint).toBe(previous);
    expect(discoverProvider).toHaveBeenCalledOnce();
  });

  it("hydrates a newer durable provider row over the config snapshot", async () => {
    const fixture = createFixture("");
    const discoverProvider = vi.fn(async () => ({
      candidates: [{
        command: "/opt/pwragent/codex",
        source: "path",
        version: "1.2.3",
      }],
      selectedCommand: "/opt/pwragent/codex",
      selectedVersion: "1.2.3",
    }));
    const store = fixture.createStore({ discoverProvider });
    await store.refreshProvider(
      "codex",
      issueProviderDiscoveryPermit("startup"),
    );
    store.dispose();

    const discoverAfterRestart = vi.fn(async () => ({ candidates: [] }));
    const restarted = fixture.createStore({
      discoverProvider: discoverAfterRestart,
    });

    expect(
      restarted.read("providers").codex.lastKnownGood?.selectedCommand,
    ).toBe("/opt/pwragent/codex");
    expect(
      restarted.read("providers").codex.lastKnownGood?.selectedVersion,
    ).toBe("1.2.3");
    expect(discoverAfterRestart).not.toHaveBeenCalled();
  });

  it("rejects provider refresh without an issued discovery permit", async () => {
    const fixture = createFixture("");
    const discoverProvider = vi.fn(async () => ({ candidates: [] }));
    const store = fixture.createStore({ discoverProvider });

    await expect(
      store.refreshProvider("codex", undefined as never),
    ).rejects.toThrow("requires an explicit discovery permit");
    expect(discoverProvider).not.toHaveBeenCalled();
  });

  it("invalidates an externally changed provider without refreshing it", async () => {
    const fixture = createFixture(`
[acp_agents.qwen]
cli_path = "/opt/qwen-one"
`);
    const discoverProvider = vi.fn(async ({ projection }) => ({
      candidates: [],
      selectedCommand: projection.configured.commandOverride,
      selectedVersion: "1.0.0",
    }));
    const store = fixture.createStore({ discoverProvider });
    await store.refreshProvider(
      "qwen",
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    const codexFingerprint = store.read("providers").codex.dependencyFingerprint;
    fs.writeFileSync(
      fixture.configPath,
      "[acp_agents.qwen]\ncli_path = \"/opt/qwen-two\"\n",
      "utf8",
    );

    store.reloadFromDisk("self-write");

    expect(discoverProvider).toHaveBeenCalledOnce();
    expect(
      discoverProvider.mock.calls.map(([call]) => call.provider),
    ).toEqual(["qwen"]);
    expect(store.read("providers").qwen.lastKnownGood?.selectedCommand).toBe(
      "/opt/qwen-one",
    );
    expect(store.read("providers").qwen.validation.state).toBe("stale");
    expect(
      providerLastKnownGoodMatchesConfig(store.read("providers").qwen),
    ).toBe(false);
    expect(store.read("providers").codex.dependencyFingerprint).toBe(
      codexFingerprint,
    );
  });

  it("restores matching last-known-good state when provider config is reverted", async () => {
    const fixture = createFixture(`
[acp_agents.qwen]
cli_path = "/opt/qwen-one"
`);
    const discoverProvider = vi.fn(async ({ projection }) => ({
      candidates: [],
      selectedCommand: projection.configured.commandOverride,
      selectedVersion: "1.0.0",
    }));
    const store = fixture.createStore({ discoverProvider });
    await store.refreshProvider(
      "qwen",
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    fs.writeFileSync(
      fixture.configPath,
      "[acp_agents.qwen]\ncli_path = \"/opt/qwen-two\"\n",
      "utf8",
    );
    store.reloadFromDisk("watch");
    expect(store.read("providers").qwen.validation.state).toBe("stale");

    fs.writeFileSync(
      fixture.configPath,
      "[acp_agents.qwen]\ncli_path = \"/opt/qwen-one\"\n",
      "utf8",
    );
    store.reloadFromDisk("watch");

    const restored = store.read("providers").qwen;
    expect(restored.validation.state).toBe("valid");
    expect(providerLastKnownGoodMatchesConfig(restored)).toBe(true);
    expect(restored.lastKnownGood?.selectedCommand).toBe("/opt/qwen-one");
    expect(discoverProvider).toHaveBeenCalledOnce();
  });

  it("does not let a stale provider completion overwrite a newer fingerprint", async () => {
    const fixture = createFixture(`
[acp_agents.qwen]
cli_path = "/opt/qwen-one"
`);
    const pending: Array<{
      command: string | undefined;
      resolve: (value: {
        candidates: readonly [];
        selectedCommand: string | undefined;
      }) => void;
    }> = [];
    const discoverProvider = vi.fn(async ({ projection }) =>
      await new Promise<{
        candidates: readonly [];
        selectedCommand: string | undefined;
      }>((resolve) => {
        pending.push({
          command: projection.configured.commandOverride,
          resolve,
        });
      }),
    );
    const store = fixture.createStore({ discoverProvider });

    const staleRefresh = store.refreshProvider(
      "qwen",
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    fs.writeFileSync(
      fixture.configPath,
      "[acp_agents.qwen]\ncli_path = \"/opt/qwen-two\"\n",
      "utf8",
    );
    store.reloadFromDisk("self-write");
    const currentRefresh = store.refreshProvider(
      "qwen",
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await vi.waitFor(() => {
      expect(pending).toHaveLength(2);
    });

    const currentDiscovery = pending[1];
    const staleDiscovery = pending[0];
    if (!currentDiscovery || !staleDiscovery) {
      throw new Error("expected both provider discoveries to be pending");
    }
    currentDiscovery.resolve({
      candidates: [],
      selectedCommand: currentDiscovery.command,
    });
    await currentRefresh;
    await vi.waitFor(() => {
      expect(store.read("providers").qwen.lastKnownGood?.selectedCommand).toBe(
        "/opt/qwen-two",
      );
    });
    staleDiscovery.resolve({
      candidates: [],
      selectedCommand: staleDiscovery.command,
    });
    await staleRefresh;

    expect(store.read("providers").qwen.lastKnownGood?.selectedCommand).toBe(
      "/opt/qwen-two",
    );
  });

  it("does not discover providers or reread secrets for an ordinary update", () => {
    const fixture = createFixture("[messaging]\nenabled = false\n");
    const discoverProvider = vi.fn(async () => ({ candidates: [] }));
    const readSecretPresence = vi.fn(() => ({
      discordBotToken: {
        configured: true,
        source: "keychain" as const,
        writable: true,
      },
    }));
    const store = fixture.createStore({
      discoverProvider,
      readSecretPresence,
    });
    readSecretPresence.mockClear();
    fs.writeFileSync(
      fixture.configPath,
      "[messaging]\nenabled = true\n",
      "utf8",
    );

    store.reloadFromDisk("self-write");

    expect(store.read("messaging").enabled).toBe(true);
    expect(discoverProvider).not.toHaveBeenCalled();
    expect(readSecretPresence).not.toHaveBeenCalled();
  });

  it("writes and publishes an ordinary setting without broad enrichment", async () => {
    const fixture = createFixture(`
[general.appearance]
theme = "system"

[messaging]
enabled = false
`);
    const discoverProvider = vi.fn(async () => ({ candidates: [] }));
    const readSecretPresence = vi.fn(() => ({
      discordBotToken: {
        configured: true,
        source: "keychain" as const,
        writable: true,
      },
    }));
    const store = fixture.createStore({
      discoverProvider,
      readSecretPresence,
    });
    const messagingListener = vi.fn();
    store.subscribe(["messaging"], messagingListener);
    readSecretPresence.mockClear();
    const readFile = vi.spyOn(fs, "readFileSync");

    const result = await store.write(
      { messaging: { enabled: true } },
      ["messaging"],
    );

    expect(result).toMatchObject({
      changedDomains: ["messaging"],
      normalizedPatch: { messaging: { enabled: true } },
      values: { messaging: { enabled: true } },
      scheduledProviderRefreshes: [],
    });
    expect(store.read("messaging").enabled).toBe(true);
    expect(messagingListener).toHaveBeenCalledOnce();
    expect(discoverProvider).not.toHaveBeenCalled();
    expect(readSecretPresence).not.toHaveBeenCalled();
    const configReads = readFile.mock.calls.filter(
      ([target]) => target === fixture.configPath,
    );
    readFile.mockRestore();
    expect(configReads).toHaveLength(1);
  });

  it("invalidates a changed provider without launching discovery", async () => {
    const fixture = createFixture(`
[acp_agents.qwen]
cli_path = "/opt/qwen-one"
`);
    const discoverProvider = vi.fn(async ({ projection }) => ({
      candidates: [],
      selectedCommand: projection.configured.commandOverride,
      selectedVersion: "1.0.0",
    }));
    const store = fixture.createStore({ discoverProvider });

    const result = await store.write(
      { acpAgents: { qwen: { cliPath: "/opt/qwen-two" } } },
      ["providers"],
    );

    expect(result.changedDomains).toEqual(["providers"]);
    expect(result.normalizedPatch).toEqual({
      acpAgents: { qwen: { cliPath: "/opt/qwen-two" } },
    });
    expect(result.scheduledProviderRefreshes).toEqual([]);
    expect(discoverProvider).not.toHaveBeenCalled();
    expect(store.read("providers").qwen.validation.state).toBe("unknown");
  });

  it("repairs an invalid external edit without discarding the last good state", () => {
    const fixture = createFixture("[general.appearance]\ntheme = \"dark\"\n");
    const store = fixture.createStore();
    fs.writeFileSync(fixture.configPath, "[general\n", "utf8");
    store.reloadFromDisk("watch");
    expect(store.fileStatus().kind).toBe("invalid");

    fs.writeFileSync(
      fixture.configPath,
      "[general.appearance]\ntheme = \"light\"\n",
      "utf8",
    );
    store.reloadFromDisk("watch");

    expect(store.fileStatus().kind).toBe("valid");
    expect(store.read("general").appearance.theme).toBe("light");
  });

  it("publishes config status changes when normalized domains do not change", () => {
    const source = "[general.appearance]\ntheme = \"dark\"\n";
    const fixture = createFixture(source);
    const store = fixture.createStore();
    const listener = vi.fn();
    store.subscribeUpdates(listener);
    fs.writeFileSync(fixture.configPath, "[general\n", "utf8");

    store.reloadFromDisk("watch");

    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      changedDomains: [],
      configFile: expect.objectContaining({ kind: "invalid" }),
    }));
    fs.writeFileSync(fixture.configPath, source, "utf8");
    store.reloadFromDisk("watch");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      changedDomains: [],
      configFile: expect.objectContaining({ kind: "valid" }),
    }));
  });

  it("observes an atomic external config replacement", async () => {
    const fixture = createFixture("[messaging]\nenabled = false\n");
    const store = fixture.createStore();
    store.startWatching();
    const replacement = `${fixture.configPath}.next`;
    fs.writeFileSync(replacement, "[messaging]\nenabled = true\n", "utf8");
    fs.renameSync(replacement, fixture.configPath);

    await vi.waitFor(() => {
      expect(store.read("messaging").enabled).toBe(true);
    });
  });

  it("keeps two store instances coherent through the shared config file", async () => {
    const fixture = createFixture("[messaging]\nenabled = false\n");
    const watcherCallbacks = new Set<() => void>();
    const createFileWatcher = vi.fn(({ onChange }: { onChange: () => void }) => {
      watcherCallbacks.add(onChange);
      return {
        close: () => {
          watcherCallbacks.delete(onChange);
        },
      };
    });
    const first = fixture.createStore({ createFileWatcher });
    const second = fixture.createStore({ createFileWatcher });
    first.startWatching();
    second.startWatching();
    fs.writeFileSync(fixture.configPath, "[messaging]\nenabled = true\n", "utf8");
    for (const onChange of watcherCallbacks) {
      onChange();
    }

    expect(first.read("messaging").enabled).toBe(true);
    expect(second.read("messaging").enabled).toBe(true);
  });

  it("aborts in-flight provider refreshes when disposed", async () => {
    const fixture = createFixture("");
    let observedSignal: AbortSignal | undefined;
    const discoverProvider = vi.fn(async ({ signal }) => {
      observedSignal = signal;
      return await new Promise<{ candidates: readonly [] }>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    });
    const store = fixture.createStore({ discoverProvider });
    const refresh = store.refreshProvider(
      "codex",
      issueProviderDiscoveryPermit("startup"),
    );

    store.dispose();
    await refresh;

    expect(observedSignal?.aborted).toBe(true);
  });

  it("never serializes secret-presence details into durable config state", () => {
    const fixture = createFixture("[messaging]\nenabled = true\n");
    fixture.createStore({
      readSecretPresence: () => ({
        discordBotToken: {
          configured: false,
          source: "unset",
          unavailableReason: "secret-value-must-not-persist",
          writable: false,
        },
      }),
    });

    const payload = fixture.db.raw
      .prepare("SELECT payload FROM desktop_config_snapshots WHERE snapshot_key = ?")
      .pluck()
      .get("latest") as string;
    expect(payload).not.toContain("secret-value-must-not-persist");
    expect(payload).not.toContain("discordBotToken");
  });
});

describe("DesktopConfigStore write cost", () => {
  it("publishes Harness edits once and keeps repeated adapter config reads free", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-harness-config-budget-"));
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "");
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    try {
      fs.writeFileSync(configPath, '[research.harness]\ncommand = "/fixture/bridge"\nargs = ["--import"]\n');
      const changed = await measureSqliteWrites(async () => store.reloadFromDisk("watch"));
      expectSqliteWriteBudget({ scenario: "research-harness-config-revision", note: "one existing config snapshot commit per changed Harness configuration revision", writes: changed.writes });
      const readFile = vi.spyOn(fs, "readFileSync");
      const reads = await measureSqliteWrites(async () => {
        for (let i = 0; i < 1_000; i++) expect(readResearchHarnessConfig(store)?.command).toBe("/fixture/bridge");
      });
      expect(readFile).not.toHaveBeenCalled();
      readFile.mockRestore();
      expectSqliteWriteBudget({ scenario: "research-harness-config-reads", note: "1000 adapter status/admission config reads use the immutable owner snapshot without filesystem or SQLite work", writes: reads.writes });
    } finally {
      store.dispose();
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes one durable row for one changed config revision", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-config-budget-"));
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "[messaging]\nenabled = false\n", "utf8");
    // A write budget records WAL growth, which only a real file has.
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    try {
      resetSqliteWriteMetrics();
      const { writes } = await measureSqliteWrites(async () => {
        await store.write({ messaging: { enabled: true } }, ["messaging"]);
      });
      expectSqliteWriteBudget({
        note:
          "one atomic durable config publication per changed config revision; "
          + "ordinary domain reads write nothing",
        scenario: "config-store-config-revision",
        writes,
      });
    } finally {
      store.dispose();
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes one provider row at a successful discovery boundary", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-provider-budget-"));
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, "", "utf8");
    // A write budget records WAL growth, which only a real file has.
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new DesktopConfigStore({
      configPath,
      storage: new DurableConfigSnapshotStore(db),
      discoverProvider: async () => ({
        candidates: [],
        selectedCommand: "/opt/pwragent/codex",
      }),
    });
    try {
      resetSqliteWriteMetrics();
      const { writes } = await measureSqliteWrites(async () => {
        await store.refreshProvider(
          "codex",
          issueProviderDiscoveryPermit("startup"),
        );
      });
      expectSqliteWriteBudget({
        note:
          "one provider-scoped last-known-good publication per successful "
          + "discovery; refresh metadata remains in memory",
        scenario: "config-store-provider-refresh",
        writes,
      });
      resetSqliteWriteMetrics();
      const repeated = await measureSqliteWrites(async () => {
        await store.refreshProvider(
          "codex",
          issueProviderDiscoveryPermit("settings-user-action"),
        );
      });
      expect(repeated.writes.commits).toBe(0);
      expect(repeated.writes.statements).toBe(0);
    } finally {
      store.dispose();
      db.close();
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function createFixture(initialConfig: string): {
  configPath: string;
  createStore: (
    options?: Pick<
      ConstructorParameters<typeof DesktopConfigStore>[0],
      "createFileWatcher" | "discoverProvider" | "readSecretPresence"
    >,
  ) => DesktopConfigStore;
  db: StateDb;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-config-store-"));
  const configPath = path.join(root, "config.toml");
  fs.writeFileSync(configPath, initialConfig, "utf8");
  const db = openInMemoryStateDb();
  const stores: DesktopConfigStore[] = [];
  cleanups.push(() => {
    for (const store of stores) {
      store.dispose();
    }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    configPath,
    db,
    createStore: (options) => {
      const store = new DesktopConfigStore({
        configPath,
        storage: new DurableConfigSnapshotStore(db),
        ...options,
      });
      stores.push(store);
      return store;
    },
  };
}
