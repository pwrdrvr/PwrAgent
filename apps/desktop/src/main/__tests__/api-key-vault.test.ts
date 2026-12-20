import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiKeySecretName,
  computeApiKeySha256Prefix,
  deriveApiKeyFingerprint,
} from "@pwragent/shared/api-keys";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import { factorySettingsRevision } from "../settings/factory-project-automation";
import { applyDesktopSettingsPatch } from "../settings/desktop-config";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { verifyApiKey } from "../settings/api-key-verifier";
import { normalizeConfigDomains } from "../settings/config-store/config-domains";
import * as vaultHelpers from "../settings/api-key-vault-helpers";

vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import("./helpers/codex-discovery-stub");
  return stubbedCodexDiscovery(
    await importOriginal<typeof import("@pwrdrvr/codex-discovery")>(),
  );
});

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createHarness(options: {
  env?: NodeJS.ProcessEnv;
  secretStore?: MemoryDesktopSecretStore;
  initialToml?: string;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-api-keys-"));
  tempRoots.push(root);
  const configPath = path.join(root, "config.toml");
  if (options.initialToml !== undefined) {
    fs.writeFileSync(configPath, options.initialToml, "utf8");
  }
  const secretStore = options.secretStore ?? new MemoryDesktopSecretStore();
  let clock = Date.UTC(2026, 10, 1, 12, 0, 0);
  const service = new DesktopSettingsService({
    configPath,
    env: options.env ?? {},
    secretStore,
    now: () => {
      clock += 1000;
      return clock;
    },
  });
  return { root, configPath, secretStore, service };
}

describe("Factory model plan account identity", () => {
  it.each([false, true])("only verifies a default-enabled named OpenAI account when it is effective (override=%s)", async (override) => {
    const { service, secretStore } = createHarness({
      env: override ? { PWRAGENT_OPENAI_DECISIONS_API_KEY: "fixture-override" } : {},
    });
    const created = await service.createApiKey({
      provider: "openai", name: "Fixture", value: "sk-proj-fixture00001111", allowedFeatures: ["openai_decisions"],
      bindFeatures: [{ feature: "openai_decisions", force: true }],
    });
    const reads = vi.spyOn(secretStore, "getSecret");
    const syncReads = vi.spyOn(secretStore, "getSecretSync");
    const bindings = await service.readFactoryDecisionBindings();
    expect(reads).not.toHaveBeenCalled();
    expect(syncReads).not.toHaveBeenCalled();
    expect(bindings.openai?.model).toBe(override ? undefined : OPENAI_DECISIONS_MODEL);
    await service.writeConfigPatchTargeted({ models: { openaiDecisions: { enabled: false, apiKeyId: created.key!.id } } });
    expect((await service.readFactoryDecisionBindings()).openai).toBeUndefined();
  });

  it("withholds Jev attestation on legacy fallback even with a retained named config row", async () => {
    const { service, secretStore } = createHarness();
    const created = await service.createApiKey({
      provider: "typesafe", name: "Fixture", value: "jev-fixture00001111", allowedFeatures: ["decision_jev"],
      bindFeatures: [{ feature: "decision_jev", force: true }],
    });
    expect((await service.readFactoryDecisionBindings()).jev).toBeDefined();
    await secretStore.setSecret("typesafeJevApiKey", "legacy-fixture");
    await secretStore.deleteSecret(apiKeySecretName(created.key!.id));
    expect((await service.readFactoryDecisionBindings()).jev).toBeUndefined();
  });

  it("rejects a vanished binding in the same disk snapshot used by the settings writer", () => {
    const { configPath } = createHarness({ initialToml: "# No named decision binding\n" });
    const projectKey = "directory:/fixture";
    const guard = { expectedFactoryRevision: factorySettingsRevision({}, projectKey),
      operatorTracking: true, expectedDecisionRevision: "previous" };
    expect(() => applyDesktopSettingsPatch(configPath, { factory: { projectWorkflow: {
      projectKey, assignment: { workflowId: "pr-late", attestedPlanDigest: "a".repeat(64) },
    } } }, { guard })).toThrow(/decision account changed/i);
    expect(fs.readFileSync(configPath, "utf8")).toBe("# No named decision binding\n");
  });

  it("rejects an operator attestation if another instance changes the named account before save", async () => {
    const { service, configPath } = createHarness();
    const created = await service.createApiKey({
      provider: "openai", name: "Fixture", value: "sk-proj-fixture00002222", allowedFeatures: ["openai_decisions"],
      bindFeatures: [{ feature: "openai_decisions", force: true }],
    });
    const projectKey = "directory:/fixture";
    const revision = (await service.readFactoryDecisionBindings()).openai!.accountRevision;
    const raw = fs.readFileSync(configPath, "utf8");
    const changed = raw.replaceAll(created.key!.updatedAt, "2026-10-02T03:04:05.000Z");
    expect(changed).not.toBe(raw);
    fs.writeFileSync(configPath, changed);
    const save = () => service.saveFactoryProjectSetup({
      projectKey, assignment: { workflowId: "pr-late", attestedPlanDigest: "a".repeat(64), automation: {
        mode: "observe", paused: false, spendUsd: 5, excludedThreadRefs: [],
        models: { decision: OPENAI_DECISIONS_MODEL }, mergeAuthority: "observe", repairAuthority: "ask",
      } },
    }, factorySettingsRevision({}, projectKey), true, revision);
    await expect(save()).rejects.toThrow(/decision account changed/i);
    expect(fs.readFileSync(configPath, "utf8")).toBe(changed);
    fs.writeFileSync(configPath, raw);
    expect((await save()).assignments[projectKey]?.attestedPlanDigest).toBe("a".repeat(64));
  });
});

describe("API key vault (PWR-252)", () => {
  it("pure-JS computeApiKeySha256Prefix matches Node crypto SHA-256", () => {
    fc.assert(fc.property(
      fc.string({ minLength: 1, maxLength: 160 }),
      (raw) => {
        const expected = createHash("sha256").update(raw.trim(), "utf8").digest("hex").slice(0, 8);
        expect(computeApiKeySha256Prefix(raw)).toBe(expected);
      },
    ));
  });

  it("stores secrets only in apiKey:<id> slots and never leaks raw keys into TOML or snapshots", async () => {
    const { configPath, secretStore, service } = createHarness();
    const rawKey = "sk-proj-supersecretvalue1234567890abcd";
    const created = await service.createApiKey({
      provider: "openai",
      name: "Work OpenAI",
      value: rawKey,
      note: "Team production project",
      organizationId: "org-123",
      projectId: "proj_456",
      expiresAt: "2027-01-15",
      allowedFeatures: ["audio_transcription", "openai_decisions"],
      bindFeatures: [
        { feature: "audio_transcription" },
        { feature: "openai_decisions" },
      ],
    });

    expect(created.key).toBeDefined();
    const id = created.key!.id;
    expect(id).toMatch(/^ak_/);
    expect(created.key!.fingerprint).toBe(deriveApiKeyFingerprint(rawKey));
    expect(created.key!.valueSha256Prefix).toBe(computeApiKeySha256Prefix(rawKey));
    expect(created.key!.secretStored).toBe(true);
    expect(created.key!.boundFeatures.map((b) => b.feature).sort()).toEqual([
      "audio_transcription",
      "openai_decisions",
    ]);

    // Secret lives in dedicated apiKey:<id> slot.
    expect(await secretStore.getSecret(apiKeySecretName(id))).toBe(rawKey);

    // Zero secret leakage in config.toml and in renderer snapshot JSON.
    const toml = fs.readFileSync(configPath, "utf8");
    expect(toml).toContain("[[api_keys.keys]]");
    expect(toml).toContain(`id = "${id}"`);
    expect(toml).not.toContain(rawKey);
    expect(toml).not.toContain("supersecretvalue");

    const snapshotJson = JSON.stringify(created.snapshot);
    expect(snapshotJson).not.toContain(rawKey);
    expect(snapshotJson).not.toContain("supersecretvalue");

    // Direct generic replaceSecret/clearSecret refuses apiKey:<id> slots.
    await expect(service.replaceSecret(apiKeySecretName(id), "other")).rejects.toThrow(/API Keys/);
    await expect(service.clearSecret(apiKeySecretName(id))).rejects.toThrow(/API Keys/);
  });

  it("keeps embedding credentials in named vault slots and preserves exact prefixes through TOML", async () => {
    const { service, configPath, secretStore } = createHarness();
    const rawKey = "sk-proj-embedding-credential-0123456789";
    const key = await service.createApiKey({
      provider: "openai",
      name: "Embeddings fixture",
      value: rawKey,
      allowedFeatures: ["embeddings"],
    });
    const id = key.key!.id;
    const queryPrefix = "Instruction: find relevant code.\nQuery: ";
    const documentPrefix = "doc: ";
    await service.writeConfigPatchTargeted({
      models: { embeddings: { provider: "openai", apiKeyId: id, queryPrefix, documentPrefix } },
    });
    const snapshot = await service.readSettingsProjection();
    expect(snapshot.models.embeddings).toMatchObject({ apiKeyId: id, queryPrefix, documentPrefix });
    expect(snapshot.models.embeddingsKeyPresent).toBe(true);
    const testedConfiguration = snapshot.models.embeddingsConfigurationId;
    expect(testedConfiguration).toBeTruthy();
    expect(service.readEmbeddingConfigurationId()).toBe(testedConfiguration);

    expect(await secretStore.getSecret(apiKeySecretName(id))).toBe(rawKey);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(rawKey);
    expect(JSON.stringify(snapshot)).not.toContain(rawKey);
    await service.rotateApiKey({ id, value: "sk-proj-another-embedding-credential-1234" });
    expect(service.readEmbeddingConfigurationId()).not.toBe(testedConfiguration);
    const rotated = await service.readSettingsProjection();
    expect(rotated.models.embeddingsConfigurationId).toBe(service.readEmbeddingConfigurationId());
    await service.deleteApiKey({ id });
    expect((await service.readSettingsProjection()).models.embeddings?.apiKeyId).toBeUndefined();
  });

  it("preserves automatic OpenAI dimensions and refuses a key for another provider", async () => {
    const { service } = createHarness();
    const openRouter = await service.createApiKey({
      provider: "openrouter",
      name: "OpenRouter fixture",
      value: "sk-or-v1-test-fixture-embedding-credential",
      allowedFeatures: ["embeddings"],
    });
    await expect(service.writeConfigPatchTargeted({ models: { embeddings: {
      provider: "openai", apiKeyId: openRouter.key!.id,
    } } })).rejects.toThrow(/embedding API key/i);
    for (const model of ["text-embedding-3-large", "text-embedding-3-small"]) {
      await service.writeConfigPatchTargeted({ models: { embeddings: { provider: "openai", model } } });
      expect((await service.readSettingsProjection()).models.embeddings?.dimensions).toBeUndefined();
    }
  });

  it("refuses to store keys when secret storage is unavailable and leaves no orphaned TOML metadata", async () => {
    const unavailableStore = new MemoryDesktopSecretStore({
      available: false,
      backend: "unavailable",
      encrypted: false,
      unavailableReason: "Keychain unavailable",
    });
    const { configPath, service } = createHarness({ secretStore: unavailableStore });
    await expect(service.createApiKey({
      provider: "openai",
      name: "Blocked",
      value: "sk-proj-blockedkey1234567890",
      allowedFeatures: ["audio_transcription"],
    })).rejects.toThrow(/Keychain unavailable/);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it("enforces ordered fallback resolution (env -> bound key validated by allowed_features -> legacy) with zero startup TOML rewrites", async () => {
    const legacyToml = `# User comment stays intact\n[models]\naudio_transcription_enabled = true\n`;
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("openaiTranscriptionApiKey", "sk-legacy-audio-0001");
    await secretStore.setSecret("openaiDecisionsApiKey", "sk-legacy-decisions-0002");
    await secretStore.setSecret("typesafeJevApiKey", "jev-legacy-0003");
    await secretStore.setSecret("decisionLocalApiKey", "local-legacy-0004");
    await secretStore.setSecret("mathosPlatformApiKey", "nuc_ak_legacymathos0005");

    const { configPath, service } = createHarness({
      initialToml: legacyToml,
      secretStore,
      env: { PWRAGENT_OPENAI_DECISIONS_API_KEY: "sk-env-decisions-override" },
    });

    // Reading snapshot and resolving keys never rewrites config.toml on startup.
    const initialSnapshot = await service.readSettingsProjection();
    expect(fs.readFileSync(configPath, "utf8")).toBe(legacyToml);
    expect(initialSnapshot.apiKeys?.legacySlots).toMatchObject({
      audioTranscription: true,
      openaiDecisions: true,
      decisionJev: true,
      decisionLocal: true,
      researchMathos: true,
    });
    expect(await service.resolveOpenAIDecisionsApiKey()).toBe("sk-env-decisions-override");
    expect(await service.resolveOpenAITranscriptionApiKey()).toBe("sk-legacy-audio-0001");
    expect(await service.resolveDecisionApiKey("jev")).toBe("jev-legacy-0003");
    expect(await service.resolveDecisionApiKey("local")).toBe("local-legacy-0004");
    expect(service.resolveMathosPlatformApiKeySync()).toBe("nuc_ak_legacymathos0005");

    // Create a named OpenAI key with non-destructive auto-bind: legacy features stay on legacy!
    const created = await service.createApiKey({
      provider: "openai",
      name: "Named OpenAI",
      value: "sk-proj-namedkey9999999999",
      allowedFeatures: ["audio_transcription", "openai_decisions"],
      bindFeatures: [
        { feature: "audio_transcription" },
        { feature: "openai_decisions" },
      ],
    });
    expect(await service.resolveOpenAITranscriptionApiKey()).toBe("sk-legacy-audio-0001");

    // Explicitly binding audio_transcription switches to the named key.
    await service.writeConfigPatchTargeted({ models: { audioTranscriptionApiKeyId: created.key!.id } });
    expect(await service.resolveOpenAITranscriptionApiKey()).toBe("sk-proj-namedkey9999999999");

    // Removing audio_transcription from allowed_features unbinds and falls back to legacy.
    await service.updateApiKey({
      id: created.key!.id,
      allowedFeatures: ["openai_decisions"],
    });
    expect(await service.resolveOpenAITranscriptionApiKey()).toBe("sk-legacy-audio-0001");
    expect(fs.readFileSync(configPath, "utf8")).toContain("# User comment stays intact");
  });

  it("does not grant Claude turns implicitly when promoting a legacy provider", async () => {
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("codexModelProviderKeys", JSON.stringify({ legacy: "sk-ant-fixture1234567890" }));
    const { service } = createHarness({ secretStore });
    await service.writeConfigPatchTargeted({ models: { codex: { providers: [
      { id: "legacy", name: "Legacy", baseUrl: "https://api.anthropic.com" },
    ] } } });
    const { key } = await service.promoteLegacyApiKey({ feature: "codex_model_provider", targetId: "legacy" });
    expect(key?.provider).toBe("anthropic");
    expect(key?.allowedFeatures).toContain("codex_model_provider");
    expect(key?.allowedFeatures).not.toContain("claude_turn");
  });

  it("uses only the selected Decisions key's account defaults below explicit feature overrides", async () => {
    const { service } = createHarness();
    const create = async (name: string) => (await service.createApiKey({
      name, provider: "openai", allowedFeatures: ["openai_decisions"], value: "sk-proj-sample1234567890" + name,
      organizationId: "org-" + name, projectId: "proj_" + name,
    })).key!;
    const a = await create("one");
    const b = await create("two");
    await service.writeConfigPatchTargeted({ models: { openaiDecisions: { apiKeyId: a.id } } });
    expect(service.resolveOpenAIDecisionsSettings(b.id)).toMatchObject({
      apiKeyId: b.id, organizationId: "org-two", projectId: "proj_two",
    });
    await service.writeConfigPatchTargeted({ models: { openaiDecisions: { apiKeyId: a.id, organizationId: "org-explicit" } } });
    expect(service.resolveOpenAIDecisionsSettings(b.id)).toMatchObject({ organizationId: "org-explicit", projectId: "proj_two" });
    expect(service.resolveOpenAIDecisionsSettings()).toMatchObject({ apiKeyId: a.id, projectId: "proj_one" });
  });

  it("promotes legacy secrets into named keys and clears legacy slots", async () => {
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("openaiTranscriptionApiKey", "sk-proj-legacyaudio12345678");
    await secretStore.setSecret("codexModelProviderKeys", JSON.stringify({
      refuseless: "sk-or-v1-legacycodex12345678",
    }));

    const { service } = createHarness({ secretStore });
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "refuseless",
            name: "Refuseless",
            baseUrl: "https://openrouter.ai/api/v1",
          }],
        },
      },
    });

    const promotedAudio = await service.promoteLegacyApiKey({ feature: "audio_transcription" });
    expect(promotedAudio.key?.provider).toBe("openai");
    expect(promotedAudio.snapshot.apiKeys?.legacySlots.audioTranscription).toBe(false);
    expect(await secretStore.hasSecret("openaiTranscriptionApiKey")).toBe(false);
    expect(await service.resolveOpenAITranscriptionApiKey()).toBe("sk-proj-legacyaudio12345678");

    const promotedCodex = await service.promoteLegacyApiKey({
      feature: "codex_model_provider",
      targetId: "refuseless",
    });
    expect(promotedCodex.key?.provider).toBe("openrouter");
    expect(promotedCodex.snapshot.apiKeys?.legacySlots.codexModelProviderIds).toEqual([]);
    expect((await service.resolveCodexModelProviderKeys()).refuseless).toBe("sk-or-v1-legacycodex12345678");
  });

  it("unbinds api_key_id when custom provider or local endpoint changes origin, but preserves on path-only changes", async () => {
    const { service } = createHarness();
    const codexKey = await service.createApiKey({
      provider: "custom",
      name: "Alpha Key",
      value: "custom-secret-token-alpha-1234",
      allowedFeatures: ["codex_model_provider", "decision_local"],
    });

    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "alpha",
            name: "Alpha",
            baseUrl: "https://api.alpha.example/v1",
            apiKeyId: codexKey.key!.id,
          }],
        },
        decisionModels: {
          local: {
            endpoint: "http://127.0.0.1:8787",
            apiKeyId: codexKey.key!.id,
          },
        },
      },
    });
    expect((await service.resolveCodexModelProviderKeys()).alpha).toBe("custom-secret-token-alpha-1234");
    expect(await service.resolveDecisionApiKey("local")).toBe("custom-secret-token-alpha-1234");

    // Path-only change on Codex provider preserves binding.
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "alpha",
            name: "Alpha",
            baseUrl: "https://api.alpha.example/v2",
            apiKeyId: codexKey.key!.id,
          }],
        },
      },
    });
    expect((await service.resolveCodexModelProviderKeys()).alpha).toBe("custom-secret-token-alpha-1234");

    // Origin change automatically unbinds api_key_id so secret is never sent to beta.example.
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "alpha",
            name: "Alpha",
            baseUrl: "https://api.beta.example/v2",
            apiKeyId: codexKey.key!.id,
          }],
        },
        decisionModels: {
          local: {
            endpoint: "http://127.0.0.1:9999",
            apiKeyId: codexKey.key!.id,
          },
        },
      },
    });
    expect((await service.resolveCodexModelProviderKeys()).alpha).toBeUndefined();
    expect(await service.resolveDecisionApiKey("local")).toBeUndefined();
  });

  it("rotates keys in place without breaking bindings and clears auth errors automatically", async () => {
    const { service } = createHarness();
    const created = await service.createApiKey({
      provider: "openrouter",
      name: "Router",
      value: "sk-or-v1-firstsecretvalue0001",
      allowedFeatures: ["codex_model_provider"],
    });
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "router",
            name: "OpenRouter",
            baseUrl: "https://openrouter.ai/api/v1",
            apiKeyId: created.key!.id,
          }],
        },
      },
    });

    // Simulate 401 via testApiKey with mocked fetch -> records lastAuthError.
    const unauthorizedFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 }),
    );
    const failedTest = await service.testApiKey(
      { id: created.key!.id, provider: "openrouter" },
      unauthorizedFetch,
    );
    expect(failedTest.ok).toBe(false);
    const snapshotAfterError = await service.readSettingsProjection();
    expect(snapshotAfterError.apiKeys?.keys[0]?.lastAuthError?.statusCode).toBe(401);

    // Rotate key in place -> binding stays intact, fingerprint updates, lastAuthError clears.
    const rotated = await service.rotateApiKey({
      id: created.key!.id,
      value: "sk-or-v1-secondsecretvalue9999",
    });
    expect(rotated.key?.fingerprint).toBe("sk-or-v1-…9999");
    expect(rotated.key?.lastAuthError).toBeUndefined();
    expect(rotated.key?.boundFeatures).toHaveLength(1);
    expect((await service.resolveCodexModelProviderKeys()).router).toBe("sk-or-v1-secondsecretvalue9999");

    // Verify OpenRouter opt-in test detects expires_at and persists it as detected.
    const okFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        data: { label: "Prod Router", expires_at: "2027-06-01T00:00:00.000Z" },
      }), { status: 200 }),
    );
    const okTest = await service.testApiKey({ id: created.key!.id, provider: "openrouter" }, okFetch);
    expect(okTest.ok).toBe(true);
    expect(okTest.detectedExpiresAt).toBe("2027-06-01T00:00:00.000Z");
    const afterVerify = await service.readSettingsProjection();
    expect(afterVerify.apiKeys?.keys[0]?.expiresAt).toBe("2027-06-01T00:00:00.000Z");
    expect(afterVerify.apiKeys?.keys[0]?.expiresAtSource).toBe("detected");
  });

  it("delete atomically removes metadata, clears all feature bindings, and deletes the secret slot", async () => {
    const { configPath, secretStore, service } = createHarness();
    const created = await service.createApiKey({
      provider: "openai",
      name: "Shared OpenAI",
      value: "sk-proj-sharedkeyvalue00001111",
      allowedFeatures: ["audio_transcription", "openai_decisions", "codex_model_provider"],
      bindFeatures: [
        { feature: "audio_transcription" },
        { feature: "openai_decisions" },
      ],
    });
    const keyId = created.key!.id;
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{
            id: "oai",
            name: "OpenAI Direct",
            baseUrl: "https://api.openai.com/v1",
            apiKeyId: keyId,
          }],
        },
      },
    });

    const deleted = await service.deleteApiKey({ id: keyId });
    expect(deleted.snapshot.apiKeys?.keys).toEqual([]);
    expect(deleted.snapshot.models.audioTranscriptionApiKeyId).toBeUndefined();
    expect(deleted.snapshot.models.openaiDecisions?.apiKeyId).toBeUndefined();
    expect(deleted.snapshot.models.codex.providers?.[0]?.apiKeyId).toBeUndefined();
    expect(await secretStore.hasSecret(apiKeySecretName(keyId))).toBe(false);
    expect(await service.resolveOpenAITranscriptionApiKey()).toBeUndefined();
    expect(await service.resolveOpenAIDecisionsApiKey()).toBeUndefined();
    expect((await service.resolveCodexModelProviderKeys()).oai).toBeUndefined();
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(keyId);
  });

  it("changes Codex runtimeFingerprint and emits provider keys changed when provider apiKeyId changes", async () => {
    const { service } = createHarness();
    const key1 = await service.createApiKey({
      provider: "openai",
      name: "Key One",
      value: "sk-proj-codexkeyone00001111",
      allowedFeatures: ["codex_model_provider"],
    });
    const key2 = await service.createApiKey({
      provider: "openai",
      name: "Key Two",
      value: "sk-proj-codexkeytwo00002222",
      allowedFeatures: ["codex_model_provider"],
    });
    const fp1 = normalizeConfigDomains({
      config: {
        models: {
          codex: {
            providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1", apiKeyId: key1.key!.id }],
          },
        },
      },
    }).providers.codex.runtimeFingerprint;
    const fp2 = normalizeConfigDomains({
      config: {
        models: {
          codex: {
            providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1", apiKeyId: key2.key!.id }],
          },
        },
      },
    }).providers.codex.runtimeFingerprint;
    expect(fp1).toBeTruthy();
    expect(fp2).toBeTruthy();
    expect(fp1).not.toBe(fp2);

    const onKeysChanged = vi.fn();
    const unsub = service.onCodexModelProviderKeysChanged(onKeysChanged);
    try {
      await service.writeConfigPatchTargeted({
        models: {
          codex: {
            providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1", apiKeyId: key1.key!.id }],
          },
        },
      });
      expect(onKeysChanged).toHaveBeenCalledTimes(1);
      await service.writeConfigPatchTargeted({
        models: {
          codex: {
            providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1", apiKeyId: key2.key!.id }],
          },
        },
      });
      expect(onKeysChanged).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
    }
  });

  it("never sends a stored secret to a caller-supplied baseUrl override in testApiKey", async () => {
    const { service } = createHarness();
    const created = await service.createApiKey({
      provider: "custom",
      name: "Pinned Custom",
      value: "custom-secret-pinned-host-9999",
      baseUrl: "https://trusted.example/v1",
      allowedFeatures: ["codex_model_provider"],
    });
    const requestedUrls: string[] = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const result = await service.testApiKey({
      id: created.key!.id,
      provider: "custom",
      baseUrl: "https://attacker.example/v1",
    }, fakeFetch);
    expect(result.ok).toBe(true);
    expect(requestedUrls).toEqual(["https://trusted.example/v1/models"]);
  });

  it("checks research harness model key presence without decrypting the secret store", async () => {
    const { secretStore, service } = createHarness();
    const created = await service.createApiKey({
      provider: "openai",
      name: "Bridge Key",
      value: "sk-proj-researchbridge00001234",
      allowedFeatures: ["research_harness_model"],
    });
    await service.writeConfigPatchTargeted({
      research: {
        harness: {
          command: "/usr/local/bin/bridge",
          args: [],
          endpoint: "https://api.openai.com/v1/chat/completions",
          model: "gpt-4o-mini",
          apiKeyId: created.key!.id,
        },
      },
    });
    const decryptSpy = vi.spyOn(secretStore, "getSecretSync");
    const asyncDecryptSpy = vi.spyOn(secretStore, "getSecret");
    expect(service.hasResearchHarnessModelApiKeySync()).toBe(true);
    expect(await service.hasResearchHarnessModelApiKey()).toBe(true);
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(asyncDecryptSpy).not.toHaveBeenCalled();
  });

  it("reports exact credential source so env/legacy fallbacks are never attributed to a named vault key", async () => {
    const { secretStore, service } = createHarness({
      env: { PWRAGENT_OPENAI_DECISIONS_API_KEY: "sk-env-override-1111" },
    });
    await secretStore.setSecret("openaiTranscriptionApiKey", "sk-legacy-audio-2222");
    const created = await service.createApiKey({
      provider: "openai",
      name: "Named Key",
      value: "sk-proj-namedkey33334444",
      allowedFeatures: ["openai_decisions"],
      bindFeatures: [{ feature: "openai_decisions", force: true }],
    });
    // Env override wins over bound named key -> source is "env", apiKeyId is undefined.
    const decisions = await service.resolveOpenAIDecisionsApiKeyWithSource();
    expect(decisions).toEqual({ value: "sk-env-override-1111", source: "env" });

    // Audio has a bound key that is NOT allowed for audio_transcription -> falls back to legacy.
    await service.writeConfigPatchTargeted({
      models: { audioTranscriptionApiKeyId: created.key!.id },
    });
    const audio = await service.resolveOpenAITranscriptionApiKeyWithSource();
    expect(audio).toEqual({ value: "sk-legacy-audio-2222", source: "legacy" });

    // Enabling audio_transcription switches source to "vault" with the named apiKeyId.
    await service.updateApiKey({
      id: created.key!.id,
      allowedFeatures: ["openai_decisions", "audio_transcription"],
    });
    const audioVault = await service.resolveOpenAITranscriptionApiKeyWithSource();
    expect(audioVault).toEqual({
      value: "sk-proj-namedkey33334444",
      source: "vault",
      apiKeyId: created.key!.id,
    });
  });

  it("clears stale detected expiration when rotating to a non-JWT key without explicit expiresAt", async () => {
    const { service } = createHarness();
    const created = await service.createApiKey({
      provider: "openrouter",
      name: "Router",
      value: "sk-or-v1-firstkeyvalue1234",
      expiresAt: "2026-01-01T00:00:00.000Z",
      expiresAtSource: "detected",
      allowedFeatures: ["codex_model_provider"],
    });
    const rotated = await service.rotateApiKey({
      id: created.key!.id,
      value: "sk-or-v1-secondnonjwtkey5678",
    });
    expect(rotated.key?.expiresAt).toBeUndefined();
    expect(rotated.key?.expiresAtSource).toBeUndefined();
  });

  it("verifyApiKey parses JSON error bodies longer than 400 bytes and scrubs raw API keys from errors", async () => {
    const rawKey = "sk-proj-echoedsecretvalue9876543210";
    const padding = "x".repeat(450);
    const jsonFetch = vi.fn(async () => new Response(
      JSON.stringify({
        metadata: padding,
        error: { message: `Invalid token ${rawKey} for request` },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    )) as unknown as typeof globalThis.fetch;

    const jsonRes = await verifyApiKey({
      provider: "openai",
      apiKey: rawKey,
      fetch: jsonFetch,
    });
    expect(jsonRes.ok).toBe(false);
    expect(jsonRes.detail).toBe("Invalid token [redacted] for request");
    expect(jsonRes.detail).not.toContain(rawKey);

    const throwingFetch = vi.fn(async () => {
      throw new Error(`Proxy failed with Authorization: Bearer ${rawKey}`);
    }) as unknown as typeof globalThis.fetch;
    const errRes = await verifyApiKey({
      provider: "openai",
      apiKey: rawKey,
      fetch: throwingFetch,
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.summary).toContain("[redacted]");
    expect(errRes.summary).not.toContain(rawKey);
  });

  // Pinned MBT counterexamples & scaling bounds
  it("serializes concurrent createApiKey and promoteLegacyApiKey mutations without losing keys or duplicating legacy promotions", async () => {
    const { secretStore, service } = createHarness();
    await secretStore.setSecret("openaiTranscriptionApiKey", "sk-proj-legacy-doubleclick-1234");

    const created = await Promise.all([
      service.createApiKey({
        provider: "openai",
        name: "Concurrent A",
        value: "sk-proj-concurrent-a-1111",
        allowedFeatures: ["openai_decisions"],
      }),
      service.createApiKey({
        provider: "openai",
        name: "Concurrent B",
        value: "sk-proj-concurrent-b-2222",
        allowedFeatures: ["codex_model_provider"],
      }),
      service.createApiKey({
        provider: "openrouter",
        name: "Concurrent C",
        value: "sk-or-v1-concurrent-c-3333",
        allowedFeatures: ["codex_model_provider"],
      }),
    ]);

    const promotions = await Promise.allSettled([
      service.promoteLegacyApiKey({ feature: "audio_transcription" }),
      service.promoteLegacyApiKey({ feature: "audio_transcription" }),
    ]);
    expect(promotions.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(promotions.filter((r) => r.status === "rejected")).toHaveLength(1);

    const snap = await service.readSettingsProjection();
    const ids = new Set(snap.apiKeys?.keys.map((k) => k.id));
    expect(ids.size).toBe(4);
    for (const res of created) {
      expect(ids.has(res.key!.id)).toBe(true);
    }
  });

  it("rolls back the secret in state.db when rotateApiKey fails while writing config.toml", async () => {
    const { secretStore, service } = createHarness();
    const created = await service.createApiKey({
      provider: "openai",
      name: "Rotate Rollback",
      value: "sk-proj-original-secret-1111",
      allowedFeatures: ["audio_transcription"],
    });
    vi.spyOn(service, "writeConfigPatchTargeted").mockRejectedValueOnce(new Error("simulated disk full"));
    await expect(service.rotateApiKey({
      id: created.key!.id,
      value: "sk-proj-uncommitted-new-2222",
    })).rejects.toThrow("simulated disk full");
    expect(await secretStore.getSecret(apiKeySecretName(created.key!.id))).toBe("sk-proj-original-secret-1111");
  });

  it("emits onCodexModelProviderKeysChanged once per create/update/delete touching Codex providers", async () => {
    const { service } = createHarness();
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1" }],
        },
      },
    });
    const onChanged = vi.fn();
    const unsub = service.onCodexModelProviderKeysChanged(onChanged);
    try {
      const created = await service.createApiKey({
        provider: "openai",
        name: "Single Emit Key",
        value: "sk-proj-single-emit-123456",
        allowedFeatures: ["codex_model_provider"],
        bindFeatures: [{ feature: "codex_model_provider", targetId: "gw", force: true }],
      });
      expect(onChanged).toHaveBeenCalledTimes(1);

      onChanged.mockClear();
      await service.updateApiKey({ id: created.key!.id, allowedFeatures: [] });
      expect(onChanged).toHaveBeenCalledTimes(1);

      await service.writeConfigPatchTargeted({
        models: {
          codex: {
            providers: [{ id: "gw", name: "GW", baseUrl: "https://api.openai.com/v1", apiKeyId: created.key!.id }],
          },
        },
      });
      onChanged.mockClear();
      await service.deleteApiKey({ id: created.key!.id });
      expect(onChanged).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it("keeps readSettingsProjection O(K + P) and resolveCodexModelProviderKeys O(U) unique decrypts", async () => {
    const { secretStore, service } = createHarness();
    const K = 40;
    const P = 16;
    const keyIds: string[] = [];
    for (let i = 0; i < K; i++) {
      const res = await service.createApiKey({
        provider: "openai",
        name: `Scale Key ${i}`,
        value: `sk-proj-scalekey${String(i).padStart(4, "0")}abcdef1234`,
        allowedFeatures: ["codex_model_provider"],
      });
      keyIds.push(res.key!.id);
    }
    await service.writeConfigPatchTargeted({
      models: {
        codex: {
          providers: Array.from({ length: P }, (_, i) => ({
            id: `prov-${i}`,
            name: `Provider ${i}`,
            baseUrl: `https://api.openai.com/v${i + 1}`,
            apiKeyId: keyIds[i % 2]!,
          })),
        },
      },
    });

    const getSecretSpy = vi.spyOn(secretStore, "getSecret");
    const collectSpy = vi.spyOn(vaultHelpers, "collectApiKeyBindings");

    const snap = await service.readSettingsProjection();
    expect(snap.apiKeys?.keys).toHaveLength(K);
    expect(snap.models.codex.providers?.every((p) => p.hasApiKey)).toBe(true);
    expect(getSecretSpy).not.toHaveBeenCalled();
    // Single-pass indexApiKeyBindings replaces K per-key collectApiKeyBindings calls.
    expect(collectSpy).not.toHaveBeenCalled();

    getSecretSpy.mockClear();
    const resolved = await service.resolveCodexModelProviderKeys();
    expect(Object.keys(resolved)).toHaveLength(P);
    // 1 legacy slot check + 2 unique shared vault keys = at most 3 decrypts (not 1 + 16).
    expect(getSecretSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });
});
