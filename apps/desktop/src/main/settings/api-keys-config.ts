import {
  didEndpointOriginChange,
  isValidApiKeyId,
  normalizeApiKeyRecords,
  type ApiKeyRecord,
} from "@pwragent/shared/api-keys";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import type { OutpostModelProxyConfig } from "@pwragent/shared/outpost-model-proxy";
import {
  DECISION_LOCAL_DEFAULT_ENDPOINT,
  type DesktopDecisionModelSettings,
} from "@pwragent/shared/decision-models";
import type { TomlEdit, TomlEditScalar } from "./toml-editor";

/**
 * Parse `[[api_keys.keys]]` from TOML tables into normalized non-secret records.
 * Invalid rows are skipped individually so a bad hand-edit cannot disable the vault.
 */
export function parseApiKeyConfigRecords(value: unknown): ApiKeyRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records = normalizeApiKeyRecords(
    value.map((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
      const entry = row as Record<string, unknown>;
      return {
        id: entry.id,
        provider: entry.provider,
        name: entry.name,
        note: entry.note,
        fingerprint: entry.fingerprint,
        valueSha256Prefix: entry.value_sha256_prefix,
        organizationId: entry.organization_id,
        projectId: entry.project_id,
        baseUrl: entry.base_url,
        expiresAt: entry.expires_at,
        expiresAtSource: entry.expires_at_source,
        allowedFeatures: entry.allowed_features,
        createdAt: entry.created_at,
        updatedAt: entry.updated_at,
      };
    }),
  );
  return records.length > 0 ? records : undefined;
}

/**
 * Serialize non-secret `ApiKeyRecord` metadata into `[[api_keys.keys]]` TOML rows.
 * Raw secret values are NEVER part of this shape and can never be written here.
 */
export function apiKeyConfigTableEdits(keys: readonly ApiKeyRecord[]): TomlEdit[] {
  const normalized = normalizeApiKeyRecords(keys);
  if (normalized.length === 0) {
    return [{ op: "deleteTableArray", path: ["api_keys", "keys"] }];
  }
  const rows: Record<string, TomlEditScalar | readonly string[]>[] = normalized.map((key) => ({
    id: key.id,
    provider: key.provider,
    name: key.name,
    ...(key.note ? { note: key.note } : {}),
    fingerprint: key.fingerprint,
    value_sha256_prefix: key.valueSha256Prefix,
    ...(key.organizationId ? { organization_id: key.organizationId } : {}),
    ...(key.projectId ? { project_id: key.projectId } : {}),
    ...(key.baseUrl ? { base_url: key.baseUrl } : {}),
    ...(key.expiresAt ? { expires_at: key.expiresAt } : {}),
    ...(key.expiresAt && key.expiresAtSource ? { expires_at_source: key.expiresAtSource } : {}),
    allowed_features: key.allowedFeatures,
    created_at: key.createdAt,
    updated_at: key.updatedAt,
  }));
  return [{
    op: "setTableArray",
    path: ["api_keys", "keys"],
    value: rows,
  }];
}

/**
 * Origin-change safety for `[[models.codex.providers]]`: if a provider's
 * `baseUrl` changes origin and its `apiKeyId` is still the previously bound id,
 * unbind `apiKeyId` so the secret is never redirected to a different host.
 */
export function unbindCodexProviderKeysOnOriginChange(
  nextProviders: readonly CodexModelProviderSettings[],
  existingRows: unknown,
): CodexModelProviderSettings[] {
  if (!Array.isArray(existingRows) || existingRows.length === 0) {
    return [...nextProviders];
  }
  const previousById = new Map<string, { baseUrl?: string; apiKeyId?: string }>();
  for (const raw of existingRows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    previousById.set(id, {
      baseUrl: typeof row.base_url === "string" ? row.base_url : undefined,
      apiKeyId: typeof row.api_key_id === "string" && isValidApiKeyId(row.api_key_id)
        ? row.api_key_id
        : undefined,
    });
  }
  return nextProviders.map((provider) => {
    const previous = previousById.get(provider.id);
    if (
      previous?.apiKeyId
      && provider.apiKeyId === previous.apiKeyId
      && didEndpointOriginChange(previous.baseUrl, provider.baseUrl)
    ) {
      const { apiKeyId: _dropped, ...rest } = provider;
      return rest;
    }
    return provider;
  });
}

/**
 * Origin-change safety for `[models.decision]`: unbind `local_api_key_id` when
 * `local_endpoint` changes origin and the caller kept the previously bound key.
 */
export function unbindDecisionLocalKeyOnOriginChange(
  next: DesktopDecisionModelSettings | undefined,
  existingDecisionTable: Record<string, unknown> | undefined,
): DesktopDecisionModelSettings | undefined {
  if (!next?.local?.apiKeyId || !existingDecisionTable) return next;
  const previousKeyId = typeof existingDecisionTable.local_api_key_id === "string"
    ? existingDecisionTable.local_api_key_id
    : undefined;
  if (!previousKeyId || previousKeyId !== next.local.apiKeyId) return next;
  const previousEndpoint = typeof existingDecisionTable.local_endpoint === "string"
    && existingDecisionTable.local_endpoint.trim()
    ? existingDecisionTable.local_endpoint.trim()
    : DECISION_LOCAL_DEFAULT_ENDPOINT;
  const nextEndpoint = next.local.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
  if (!didEndpointOriginChange(previousEndpoint, nextEndpoint)) return next;
  const { apiKeyId: _dropped, ...localRest } = next.local;
  return {
    ...next,
    ...(Object.keys(localRest).length > 0 ? { local: localRest } : { local: undefined }),
  };
}

/**
 * Origin-change safety for `[[federation.outpost_model_proxies]]`: if a
 * proxy's `upstreamUrl` changes origin and keeps its previously bound
 * `apiKeyId`, unbind `apiKeyId` so the real upstream key is never silently
 * redirected to a different host.
 */
export function unbindOutpostModelProxyKeysOnOriginChange(
  nextProxies: readonly OutpostModelProxyConfig[],
  existingRows: unknown,
): OutpostModelProxyConfig[] {
  if (!Array.isArray(existingRows) || existingRows.length === 0) {
    return [...nextProxies];
  }
  const previousById = new Map<string, { upstreamUrl?: string; apiKeyId?: string }>();
  for (const raw of existingRows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    previousById.set(id, {
      upstreamUrl: typeof row.upstream_url === "string" ? row.upstream_url : undefined,
      apiKeyId: typeof row.api_key_id === "string" && isValidApiKeyId(row.api_key_id)
        ? row.api_key_id
        : undefined,
    });
  }
  return nextProxies.map((proxy) => {
    const previous = previousById.get(proxy.id);
    if (
      previous?.apiKeyId
      && proxy.apiKeyId === previous.apiKeyId
      && didEndpointOriginChange(previous.upstreamUrl, proxy.upstreamUrl)
    ) {
      const { apiKeyId: _dropped, ...rest } = proxy;
      return rest;
    }
    return proxy;
  });
}
