import {
  EmbeddingError,
  createEmbeddingService,
  type EmbeddingProvider,
} from "@pwragent/owner-core/embeddings";
import { computeApiKeySha256Prefix, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { eligibleEmbeddingKey, embeddingSpaceForSettings, resolveEmbeddingSettings } from "./embedding-config";
import { postEmbeddingBatch, requestEmbeddingHttp, type EmbeddingHttpRequest } from "./embedding-http";
import type { ManagedEmbeddingConnection } from "./managed-embedding-process";

type EmbeddingRuntimePorts = {
  readSettings(): EmbeddingSettings | undefined;
  readKeyRecords(): readonly ApiKeyRecord[];
  keyPresent(id: string): boolean;
  resolveKey(id: string, endpoint: string): Promise<string | undefined>;
  recordAuthError(id: string, status: number): void;
  request?: EmbeddingHttpRequest;
  managedConnection?: () => ManagedEmbeddingConnection | undefined;
};

type OwnerEmbeddingSettings = Pick<import("../settings/desktop-settings-service").DesktopSettingsService,
  "readModelsConfig" | "readApiKeyRecords" | "hasNamedApiKeySecretSync" | "resolveNamedApiKeyById" | "recordApiKeyAuthError">;

export function createOwnerEmbeddingRuntime(
  settings: OwnerEmbeddingSettings,
  isRunning: () => boolean,
  request?: EmbeddingHttpRequest,
  managedConnection?: () => ManagedEmbeddingConnection | undefined,
) {
  return createEmbeddingRuntime({
    readSettings: () => isRunning() ? settings.readModelsConfig().embeddings : undefined,
    readKeyRecords: () => settings.readApiKeyRecords(),
    keyPresent: (keyId) => settings.hasNamedApiKeySecretSync(keyId),
    resolveKey: (keyId, endpoint) => settings.resolveNamedApiKeyById(keyId, "embeddings", endpoint),
    recordAuthError: (keyId, statusCode) => settings.recordApiKeyAuthError(keyId, {
      statusCode, feature: "embeddings", message: "The embedding provider rejected this API key.",
    }),
    request, managedConnection,
  });
}

export function createEmbeddingRuntime(ports: EmbeddingRuntimePorts) {
  function selectProvider(requireMcp = false): EmbeddingProvider | null {
    const settings = resolveEmbeddingSettings(ports.readSettings());
    if (!settings) return null;
    const managed = settings.managedLocal ? ports.managedConnection?.() : undefined;
    if (settings.managedLocal && (!managed || managed.closed.aborted)) return null;
    if (requireMcp) {
      if (settings.mcpAccess === "off" || settings.mcpAccess !== settings.provider) return null;
      if (settings.provider === "openai") {
        const record = eligibleEmbeddingKey(settings, ports.readKeyRecords());
        if (!record || !ports.keyPresent(record.id)) return null;
      }
    }
    const { provider, endpoint } = settings;
    const space = embeddingSpaceForSettings(settings);
    return {
      space,
      async embed(inputs, _purpose, signal) {
        const headers: Record<string, string> = {};
        let record: ApiKeyRecord | undefined;
        if (provider !== "local") {
          record = eligibleEmbeddingKey(settings, ports.readKeyRecords());
          if (!record) throw new EmbeddingError("unavailable");
          const key = await ports.resolveKey(record.id, endpoint);
          signal.throwIfAborted();
          const current = resolveEmbeddingSettings(ports.readSettings());
          const liveKey = current && eligibleEmbeddingKey(current, ports.readKeyRecords());
          if (!key || !liveKey || liveKey.id !== record.id
            || liveKey.valueSha256Prefix !== record.valueSha256Prefix
            || computeApiKeySha256Prefix(key) !== liveKey.valueSha256Prefix
            || liveKey.organizationId !== record.organizationId || liveKey.projectId !== record.projectId
            || selectProvider(requireMcp)?.space.id !== space.id) throw new EmbeddingError("unavailable");
          headers.Authorization = `Bearer ${key}`;
          if (provider === "openai" && record.organizationId) headers["OpenAI-Organization"] = record.organizationId;
          if (provider === "openai" && record.projectId) headers["OpenAI-Project"] = record.projectId;
        }
        if (managed) {
          if (ports.managedConnection?.() !== managed || managed.closed.aborted) throw new EmbeddingError("unavailable");
          return await postEmbeddingBatch({ ...settings, endpoint: managed.endpoint }, inputs,
            { Authorization: managed.authorization }, AbortSignal.any([signal, managed.closed]),
            ports.request ?? requestEmbeddingHttp, () => {});
        }
        return await postEmbeddingBatch(settings, inputs, headers, signal, ports.request ?? requestEmbeddingHttp, (status) => {
          const live = record && eligibleEmbeddingKey(settings, ports.readKeyRecords());
          if (live && live.valueSha256Prefix === record?.valueSha256Prefix) ports.recordAuthError(live.id, status);
        });
      },
    };
  }

  // Both callers use the same configured provider and share its capacity.
  const capacity = { active: 0 };
  const embeddings = createEmbeddingService(() => selectProvider(), capacity);
  const mcp = createEmbeddingService(() => selectProvider(true), capacity);
  return { embeddings, mcp };
}
