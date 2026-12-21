import type { StateDb } from "./state-db";
import {
  CONFIG_STORE_DURABLE_SCHEMA_VERSION,
  PROVIDER_IDS,
  deepFreeze,
  normalizeConfigDomains,
  type ConfigDomainMap,
  type ProviderId,
  type ProviderProjection,
} from "../settings/config-store/config-domains";

import type { DesktopConfigSnapshotStorage, DurableConfigSnapshot } from "../settings/config-store/durable-config-snapshot";

const CONFIG_SNAPSHOT_KEY = "latest";

export class DurableConfigSnapshotStore implements DesktopConfigSnapshotStorage {
  constructor(private readonly stateDb: StateDb) {}

  readConfig(): DurableConfigSnapshot | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT schema_version, config_revision, content_hash, updated_at, payload
         FROM desktop_config_snapshots
         WHERE snapshot_key = ?`,
      )
      .get(CONFIG_SNAPSHOT_KEY) as {
        schema_version: number;
        config_revision: string;
        content_hash: string;
        updated_at: number;
        payload: string;
      } | undefined;
    if (!row || row.schema_version !== CONFIG_STORE_DURABLE_SCHEMA_VERSION) {
      return undefined;
    }
    const domains = parseConfigDomains(row.payload);
    if (!domains) {
      return undefined;
    }
    return deepFreeze({
      configRevision: row.config_revision,
      contentHash: row.content_hash,
      domains,
      schemaVersion: row.schema_version,
      updatedAt: row.updated_at,
    });
  }

  writeConfig(snapshot: DurableConfigSnapshot): void {
    this.stateDb.raw
      .prepare(
        `INSERT INTO desktop_config_snapshots(
           snapshot_key,
           schema_version,
           config_revision,
           content_hash,
           updated_at,
           payload
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(snapshot_key) DO UPDATE SET
           schema_version = excluded.schema_version,
           config_revision = excluded.config_revision,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at,
           payload = excluded.payload`,
      )
      .run(
        CONFIG_SNAPSHOT_KEY,
        snapshot.schemaVersion,
        snapshot.configRevision,
        snapshot.contentHash,
        snapshot.updatedAt,
        JSON.stringify(snapshot.domains),
      );
  }

  readProviders(): Partial<Record<ProviderId, ProviderProjection>> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT provider_id, schema_version, payload
         FROM provider_discovery_snapshots`,
      )
      .all() as Array<{
        provider_id: string;
        schema_version: number;
        payload: string;
      }>;
    const providers: Partial<Record<ProviderId, ProviderProjection>> = {};
    for (const row of rows) {
      if (row.schema_version !== CONFIG_STORE_DURABLE_SCHEMA_VERSION) {
        continue;
      }
      const provider = parseProviderProjection(row.payload);
      if (provider && provider.provider === row.provider_id) {
        providers[provider.provider] = provider;
      }
    }
    return deepFreeze(providers);
  }

  updateProvider(
    provider: ProviderId,
    update: (current: ProviderProjection) => ProviderProjection | undefined,
  ): ProviderProjection | undefined {
    // Reserve the write before reading so another process cannot publish a
    // different discovery result between the read and the targeted update.
    return this.stateDb.raw.transaction(() => {
      const current = this.readProviders()[provider];
      const next = current && update(current);
      if (next) this.writeProvider(next);
      return next;
    }).immediate();
  }

  writeProvider(projection: ProviderProjection): void {
    const validatedAt = projection.lastKnownGood?.validatedAt;
    if (validatedAt === undefined) {
      return;
    }
    this.stateDb.raw
      .prepare(
        `INSERT INTO provider_discovery_snapshots(
           provider_id,
           schema_version,
           dependency_fingerprint,
           validated_at,
           payload
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           schema_version = excluded.schema_version,
           dependency_fingerprint = excluded.dependency_fingerprint,
           validated_at = excluded.validated_at,
           payload = excluded.payload`,
      )
      .run(
        projection.provider,
        CONFIG_STORE_DURABLE_SCHEMA_VERSION,
        projection.dependencyFingerprint,
        validatedAt,
        JSON.stringify(projection),
      );
  }
}

function parseConfigDomains(payload: string): ConfigDomainMap | undefined {
  const parsed = parseJson(payload);
  if (!isRecord(parsed)) {
    return undefined;
  }
  if (
    !isRecord(parsed.general)
    || !isRecord(parsed.onboarding)
    || !isRecord(parsed.providers)
    || !isRecord(parsed.experimental)
    || !isRecord(parsed.messaging)
    || !isRecord(parsed.federation)
    || !isRecord(parsed.models)
    || !isRecord(parsed.applications)
    || !isRecord(parsed.git)
    || !isRecord(parsed.updates)
    || !isRecord(parsed.worktrees)
    || !isRecord(parsed.ui)
    || !isRecord(parsed.integratedTerminal)
    || !isRecord(parsed.imageUploads)
    || (parsed.research !== undefined && !isRecord(parsed.research))
    || (parsed.factory !== undefined && !isRecord(parsed.factory))
    || (parsed.network !== undefined && !isRecord(parsed.network))
    || (parsed.observability !== undefined && !isRecord(parsed.observability))
    || !isRecord(parsed.general.appearance)
    || !isRecord(parsed.general.settings)
    || typeof parsed.onboarding.completed !== "boolean"
    || typeof parsed.onboarding.completedSource !== "string"
  ) {
    return undefined;
  }
  const providers = { ...parsed.providers };
  // Schema-v1 snapshots written before Antigravity did not have its projection.
  if (!Object.hasOwn(providers, "antigravity")) {
    providers.antigravity = normalizeConfigDomains({ config: {} }).providers.antigravity;
  }
  for (const provider of PROVIDER_IDS) {
    if (!parseProviderProjectionValue(providers[provider])) {
      return undefined;
    }
  }
  // Schema-v1 snapshots written before Harness settings have no research
  // domain, those written before Settings → Factory no factory domain, and
  // those written before Settings → Network & Proxy no network domain, and
  // those written before Telemetry export no observability domain.
  return deepFreeze({
    ...parsed,
    providers,
    research: parsed.research ?? {},
    factory: parsed.factory ?? {},
    network: parsed.network ?? {},
    observability: parsed.observability ?? {},
  } as ConfigDomainMap);
}

function parseProviderProjection(payload: string): ProviderProjection | undefined {
  return parseProviderProjectionValue(parseJson(payload));
}

function parseProviderProjectionValue(value: unknown): ProviderProjection | undefined {
  if (!isRecord(value) || !PROVIDER_IDS.includes(value.provider as ProviderId)) {
    return undefined;
  }
  if (
    typeof value.dependencyFingerprint !== "string"
    || !isRecord(value.configured)
    || typeof value.configured.enabled !== "boolean"
    || !isRecord(value.validation)
    || typeof value.validation.state !== "string"
  ) {
    return undefined;
  }
  return deepFreeze(value as ProviderProjection);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
