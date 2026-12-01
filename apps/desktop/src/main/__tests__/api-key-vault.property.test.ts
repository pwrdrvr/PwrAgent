import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiKeySecretName,
  computeApiKeySha256Prefix,
  type ApiKeyFeatureId,
} from "@pwragent/shared/api-keys";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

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

type ModelKey = {
  id: string;
  name: string;
  rawValue: string;
  allowedFeatures: Set<ApiKeyFeatureId>;
  hasAuthError: boolean;
};

type VaultModel = {
  keys: Map<string, ModelKey>;
  audioKeyId?: string;
  decisionsKeyId?: string;
  legacyAudio?: string;
  legacyDecisions?: string;
  codexBaseUrl: string;
  codexKeyId?: string;
  rawSecretsSeen: Set<string>;
  seq: number;
};

type VaultReal = {
  configPath: string;
  secretStore: MemoryDesktopSecretStore;
  service: DesktopSettingsService;
};

async function assertInvariants(m: VaultModel, r: VaultReal): Promise<void> {
  // 1. Zero secret leakage in TOML or settings snapshot.
  const tomlText = fs.existsSync(r.configPath) ? fs.readFileSync(r.configPath, "utf8") : "";
  const snapshot = await r.service.readSettingsProjection();
  const snapshotJson = JSON.stringify(snapshot);
  for (const secret of m.rawSecretsSeen) {
    expect(tomlText).not.toContain(secret);
    expect(snapshotJson).not.toContain(secret);
  }

  // 2. Snapshot keys match model keys (allowedFeatures, sha256 prefix, authError presence).
  const snapKeys = snapshot.apiKeys?.keys ?? [];
  expect(snapKeys.length).toBe(m.keys.size);
  for (const snapKey of snapKeys) {
    const modelKey = m.keys.get(snapKey.id);
    expect(modelKey).toBeDefined();
    expect(snapKey.valueSha256Prefix).toBe(computeApiKeySha256Prefix(modelKey!.rawValue));
    expect(new Set(snapKey.allowedFeatures)).toEqual(modelKey!.allowedFeatures);
    expect(Boolean(snapKey.lastAuthError)).toBe(modelKey!.hasAuthError);
    expect(await r.secretStore.getSecret(apiKeySecretName(snapKey.id))).toBe(modelKey!.rawValue);
  }

  // 3. No dangling or disallowed bindings on any feature.
  expect(snapshot.models.audioTranscriptionApiKeyId).toBe(m.audioKeyId);
  expect(snapshot.models.openaiDecisions?.apiKeyId).toBe(m.decisionsKeyId);
  const codexProvider = snapshot.models.codex.providers?.find((p) => p.id === "gw");
  expect(codexProvider?.apiKeyId).toBe(m.codexKeyId);

  // 4. Ordered fallback resolution matches the reference model.
  const expectedAudio = m.audioKeyId ? m.keys.get(m.audioKeyId)?.rawValue : m.legacyAudio;
  const expectedDecisions = m.decisionsKeyId ? m.keys.get(m.decisionsKeyId)?.rawValue : m.legacyDecisions;
  expect(await r.service.resolveOpenAITranscriptionApiKey()).toBe(expectedAudio);
  expect(await r.service.resolveOpenAIDecisionsApiKey()).toBe(expectedDecisions);
}

const OPENAI_FEATURES: readonly ApiKeyFeatureId[] = [
  "audio_transcription",
  "openai_decisions",
  "codex_model_provider",
];

describe("API key vault state-machine model (PWR-252)", () => {
  it("preserves secret isolation, fallback resolution, origin guards, and atomic cleanup across arbitrary operation sequences", async () => {
    const featureSubsetArb = fc.subarray([...OPENAI_FEATURES], { minLength: 0, maxLength: 3 });

    const commandArb = fc.commands([
      // Create OpenAI key with optional auto-bind
      fc.record({
        features: featureSubsetArb,
        autoBindAudio: fc.boolean(),
        autoBindDecisions: fc.boolean(),
      }).map(({ features, autoBindAudio, autoBindDecisions }): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => m.keys.size < 4,
        run: async (m, r) => {
          m.seq += 1;
          const name = `OpenAI Key ${m.seq}`;
          const rawValue = `sk-proj-secretval${String(m.seq).padStart(4, "0")}abcdef123456`;
          m.rawSecretsSeen.add(rawValue);
          const bindFeatures: Array<{ feature: ApiKeyFeatureId }> = [];
          if (autoBindAudio && features.includes("audio_transcription")) {
            bindFeatures.push({ feature: "audio_transcription" });
          }
          if (autoBindDecisions && features.includes("openai_decisions")) {
            bindFeatures.push({ feature: "openai_decisions" });
          }
          const created = await r.service.createApiKey({
            provider: "openai",
            name,
            value: rawValue,
            allowedFeatures: [...features],
            bindFeatures,
          });
          const id = created.key!.id;
          m.keys.set(id, {
            id,
            name,
            rawValue,
            allowedFeatures: new Set(features),
            hasAuthError: false,
          });
          // Non-destructive auto-bind only binds features that have neither a named key nor a legacy slot.
          if (
            bindFeatures.some((b) => b.feature === "audio_transcription")
            && !m.audioKeyId
            && !m.legacyAudio
          ) {
            m.audioKeyId = id;
          }
          if (
            bindFeatures.some((b) => b.feature === "openai_decisions")
            && !m.decisionsKeyId
            && !m.legacyDecisions
          ) {
            m.decisionsKeyId = id;
          }
          await assertInvariants(m, r);
        },
        toString: () => `createKey(${features.join(",")})`,
      })),

      // Update allowedFeatures on an existing key (atomically clears invalidated bindings)
      fc.record({
        keyIdx: fc.nat(3),
        features: featureSubsetArb,
      }).map(({ keyIdx, features }): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => m.keys.size > 0,
        run: async (m, r) => {
          const entries = [...m.keys.values()];
          const target = entries[keyIdx % entries.length]!;
          await r.service.updateApiKey({
            id: target.id,
            allowedFeatures: [...features],
          });
          target.allowedFeatures = new Set(features);
          if (m.audioKeyId === target.id && !target.allowedFeatures.has("audio_transcription")) {
            m.audioKeyId = undefined;
          }
          if (m.decisionsKeyId === target.id && !target.allowedFeatures.has("openai_decisions")) {
            m.decisionsKeyId = undefined;
          }
          if (m.codexKeyId === target.id && !target.allowedFeatures.has("codex_model_provider")) {
            m.codexKeyId = undefined;
          }
          await assertInvariants(m, r);
        },
        toString: () => `updateAllowedFeatures(${keyIdx}, [${features.join(",")}])`,
      })),

      // Promote legacy audio key into a named key
      fc.constant(null).map((): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => Boolean(m.legacyAudio) && m.keys.size < 4,
        run: async (m, r) => {
          const promoted = await r.service.promoteLegacyApiKey({ feature: "audio_transcription" });
          const promotedKey = promoted.key!;
          const rawValue = m.legacyAudio!;
          m.keys.set(promotedKey.id, {
            id: promotedKey.id,
            name: promotedKey.name,
            rawValue,
            allowedFeatures: new Set(promotedKey.allowedFeatures),
            hasAuthError: false,
          });
          m.audioKeyId = promotedKey.id;
          m.legacyAudio = undefined;
          await assertInvariants(m, r);
        },
        toString: () => "promoteLegacyAudio()",
      })),

      // Explicitly bind an eligible key to Audio transcription
      fc.nat(3).map((keyIdx): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => [...m.keys.values()].some((k) => k.allowedFeatures.has("audio_transcription")),
        run: async (m, r) => {
          const eligible = [...m.keys.values()].filter((k) => k.allowedFeatures.has("audio_transcription"));
          const target = eligible[keyIdx % eligible.length]!;
          await r.service.writeConfigPatchTargeted({
            models: { audioTranscriptionApiKeyId: target.id },
          });
          m.audioKeyId = target.id;
          await assertInvariants(m, r);
        },
        toString: () => `bindAudio(${keyIdx})`,
      })),

      // Bind an eligible key to Codex custom provider
      fc.nat(3).map((keyIdx): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => [...m.keys.values()].some((k) => k.allowedFeatures.has("codex_model_provider")),
        run: async (m, r) => {
          const eligible = [...m.keys.values()].filter((k) => k.allowedFeatures.has("codex_model_provider"));
          const target = eligible[keyIdx % eligible.length]!;
          await r.service.writeConfigPatchTargeted({
            models: {
              codex: {
                providers: [{
                  id: "gw",
                  name: "Gateway",
                  baseUrl: m.codexBaseUrl,
                  apiKeyId: target.id,
                }],
              },
            },
          });
          m.codexKeyId = target.id;
          await assertInvariants(m, r);
        },
        toString: () => `bindCodexProvider(${keyIdx})`,
      })),

      // Change Codex provider URL (origin change unbinds; path-only preserves)
      fc.boolean().map((changeOrigin): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: () => true,
        run: async (m, r) => {
          m.seq += 1;
          const nextUrl = changeOrigin
            ? `https://host-${m.seq}.example.com/v1`
            : `${new URL(m.codexBaseUrl).origin}/v${m.seq}`;
          await r.service.writeConfigPatchTargeted({
            models: {
              codex: {
                providers: [{
                  id: "gw",
                  name: "Gateway",
                  baseUrl: nextUrl,
                  ...(m.codexKeyId ? { apiKeyId: m.codexKeyId } : {}),
                }],
              },
            },
          });
          if (changeOrigin) {
            m.codexKeyId = undefined;
          }
          m.codexBaseUrl = nextUrl;
          await assertInvariants(m, r);
        },
        toString: () => `changeCodexUrl(origin=${changeOrigin})`,
      })),

      // Record an auth error on an existing key
      fc.nat(3).map((keyIdx): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => m.keys.size > 0,
        run: async (m, r) => {
          const entries = [...m.keys.values()];
          const target = entries[keyIdx % entries.length]!;
          r.service.recordApiKeyAuthError(target.id, { message: "HTTP 401 unauthorized", statusCode: 401 });
          target.hasAuthError = true;
          await assertInvariants(m, r);
        },
        toString: () => `recordAuthError(${keyIdx})`,
      })),

      // Rotate key value in place (preserves bindings, clears auth error)
      fc.nat(3).map((keyIdx): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => m.keys.size > 0,
        run: async (m, r) => {
          const entries = [...m.keys.values()];
          const target = entries[keyIdx % entries.length]!;
          m.seq += 1;
          const nextValue = `sk-proj-rotated${String(m.seq).padStart(4, "0")}zyxwvu987654`;
          m.rawSecretsSeen.add(nextValue);
          await r.service.rotateApiKey({ id: target.id, value: nextValue });
          target.rawValue = nextValue;
          target.hasAuthError = false;
          await assertInvariants(m, r);
        },
        toString: () => `rotateKey(${keyIdx})`,
      })),

      // Delete key (atomically clears all bindings and removes secret slot)
      fc.nat(3).map((keyIdx): fc.AsyncCommand<VaultModel, VaultReal> => ({
        check: (m) => m.keys.size > 0,
        run: async (m, r) => {
          const entries = [...m.keys.values()];
          const target = entries[keyIdx % entries.length]!;
          await r.service.deleteApiKey({ id: target.id });
          m.keys.delete(target.id);
          if (m.audioKeyId === target.id) m.audioKeyId = undefined;
          if (m.decisionsKeyId === target.id) m.decisionsKeyId = undefined;
          if (m.codexKeyId === target.id) m.codexKeyId = undefined;
          expect(await r.secretStore.hasSecret(apiKeySecretName(target.id))).toBe(false);
          await assertInvariants(m, r);
        },
        toString: () => `deleteKey(${keyIdx})`,
      })),
    ], { maxCommands: 10 });

    await fc.assert(
      fc.asyncProperty(commandArb, async (cmds) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-api-keys-mbt-"));
        tempRoots.push(root);
        const configPath = path.join(root, "config.toml");
        const secretStore = new MemoryDesktopSecretStore();
        await secretStore.setSecret("openaiTranscriptionApiKey", "sk-legacy-audio-fallback-0001");
        let clock = Date.UTC(2026, 10, 1, 12, 0, 0);
        const service = new DesktopSettingsService({
          configPath,
          env: {},
          secretStore,
          now: () => {
            clock += 1000;
            return clock;
          },
        });
        await service.writeConfigPatchTargeted({
          models: {
            codex: {
              providers: [{ id: "gw", name: "Gateway", baseUrl: "https://host-0.example.com/v1" }],
            },
          },
        });

        const model: VaultModel = {
          keys: new Map(),
          legacyAudio: "sk-legacy-audio-fallback-0001",
          codexBaseUrl: "https://host-0.example.com/v1",
          rawSecretsSeen: new Set([
            "sk-legacy-audio-fallback-0001",
          ]),
          seq: 0,
        };
        const real: VaultReal = { configPath, secretStore, service };

        await fc.asyncModelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: 20 },
    );
  });
});
