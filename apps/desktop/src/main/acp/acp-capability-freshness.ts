import {
  hasUnsupportedGrokModeCatalog,
  isSupportedGrokCliVersion,
} from "./acp-agent-capabilities.js";
import {
  acpDiscoveryActionRequiredMessage,
  formatGrokUnsupportedVersionError,
  OBSOLETE_GROK_MISSING_PERMISSION_MODE_ERROR_RE,
} from "./acp-discovery-error.js";
import type { AcpInstalledAgentRecord } from "./acp-registry-types.js";

/**
 * How long a persisted ACP runtime-capability probe stays "fresh" before a
 * refresh will re-launch the agent to re-probe it. Capabilities (model lists,
 * supported modes) change rarely, and each probe spawns a real agent process
 * over ACP — so we cache aggressively and only re-probe every couple of days.
 */
export const ACP_CAPABILITY_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours

/**
 * Return any explicit unsupported Grok CLI version carried on either the
 * installed record (`record.version`) or its cached runtime capabilities
 * (`runtimeCapabilities.agentInfo.version`).
 */
export function explicitUnsupportedGrokVersion(
  record:
    | Pick<AcpInstalledAgentRecord, "registryId" | "version" | "runtimeCapabilities">
    | undefined,
): string | undefined {
  if (!record || record.registryId !== "grok") {
    return undefined;
  }
  if (record.version !== undefined && !isSupportedGrokCliVersion(record.version)) {
    return record.version;
  }
  const runtimeVersion = record.runtimeCapabilities?.agentInfo?.version;
  if (runtimeVersion !== undefined && !isSupportedGrokCliVersion(runtimeVersion)) {
    return runtimeVersion;
  }
  return undefined;
}

/**
 * Whether a persisted Grok capability cache satisfies the current minimum
 * version floor and does not carry a planning-only or degenerate mode catalog
 * without a usable `permission_mode` selector. Incompatible planning-only or
 * below-floor catalogs cached before this requirement must be evicted across
 * startup, Settings, and probe error handling instead of being carried forward.
 */
export function hasSupportedCachedGrokCapabilities(
  record:
    | Pick<AcpInstalledAgentRecord, "registryId" | "version" | "runtimeCapabilities">
    | undefined,
): boolean {
  if (!record || record.registryId !== "grok" || !record.runtimeCapabilities) {
    return true;
  }
  const effectiveVersion =
    record.runtimeCapabilities.agentInfo?.version ?? record.version;
  if (
    explicitUnsupportedGrokVersion(record) !== undefined
    || !isSupportedGrokCliVersion(effectiveVersion)
  ) {
    return false;
  }
  return !hasUnsupportedGrokModeCatalog(record.runtimeCapabilities);
}

/**
 * Action-required restriction for an installed ACP record, combining
 * persisted discovery errors with Grok's explicit CLI version floor check
 * (across both top-level and cached runtime version evidence) so durable
 * pre-floor records cannot appear available or launch before fresh discovery
 * runs.
 */
export function installedAcpRecordActionRequiredMessage(
  record: Pick<
    AcpInstalledAgentRecord,
    "registryId" | "installStatus" | "version" | "lastDiscoveryError" | "runtimeCapabilities"
  >,
): string | undefined {
  const discoveryError = acpDiscoveryActionRequiredMessage(
    record.registryId,
    record.lastDiscoveryError,
  );
  if (discoveryError !== undefined) {
    return discoveryError;
  }
  if (record.registryId === "grok" && record.installStatus === "installed") {
    const unsupportedVersion = explicitUnsupportedGrokVersion(record);
    if (unsupportedVersion !== undefined) {
      return formatGrokUnsupportedVersionError(unsupportedVersion);
    }
  }
  return undefined;
}

/**
 * Whether a persisted Grok record carries the obsolete `permission_mode`
 * rejection written by an earlier build that rejected official Grok 1.0.70+
 * CLIs omitting ACP `modes` / `permission_mode`.
 */
export function hasObsoleteGrokMissingPermissionModeError(
  record:
    | Pick<AcpInstalledAgentRecord, "registryId" | "lastDiscoveryError">
    | undefined,
): boolean {
  return (
    record !== undefined
    && record.registryId === "grok"
    && record.lastDiscoveryError !== undefined
    && OBSOLETE_GROK_MISSING_PERMISSION_MODE_ERROR_RE.test(record.lastDiscoveryError)
  );
}

/**
 * Decide whether a persisted `lastDiscoveryError` should survive a
 * same-runtime discovery merge across startup and Settings refreshes. When an
 * incompatible cached Grok catalog is evicted, clear prior transient errors so
 * startup schedules one recovery probe while preserving actionable
 * restrictions and the steady-state retry policy for records already lacking a
 * cached catalog.
 */
export function retainedAcpDiscoveryErrorAfterMerge(params: {
  cached:
    | Pick<
        AcpInstalledAgentRecord,
        "registryId" | "installStatus" | "version" | "runtimeCapabilities" | "lastDiscoveryError"
      >
    | undefined;
  sameRuntime: boolean;
  carryCachedCapabilities: boolean;
}): string | undefined {
  const { cached, sameRuntime, carryCachedCapabilities } = params;
  if (!sameRuntime || !cached) {
    return undefined;
  }
  const evictedIncompatibleGrokCatalog =
    cached.registryId === "grok"
    && cached.runtimeCapabilities !== undefined
    && !carryCachedCapabilities;
  if (evictedIncompatibleGrokCatalog) {
    return installedAcpRecordActionRequiredMessage(cached);
  }
  // Clear an obsolete permission_mode rejection persisted by an earlier build
  // so startup discovery re-probes a supported official Grok CLI automatically.
  if (hasObsoleteGrokMissingPermissionModeError(cached)) {
    return installedAcpRecordActionRequiredMessage(cached);
  }
  return cached.lastDiscoveryError;
}

/**
 * Decide whether a discovered ACP agent needs its (expensive) runtime
 * capabilities re-probed, or whether the persisted capabilities can be reused.
 *
 * The expensive probe (`discoverAcpRuntimeCapabilities`) launches the agent
 * over ACP. We avoid it whenever we already hold a fresh, version-matched
 * result. A re-probe is warranted when:
 *
 *  - `force` is requested (the "Discover new" button), OR
 *  - the agent has never been probed (no persisted timestamp), OR
 *  - a prior probe completed but produced no capabilities — treated as a
 *    degraded/transient result on purpose, so the agent self-heals on the next
 *    refresh instead of caching an empty capability set for `maxAgeMs`, OR
 *  - the agent reported an authentication problem that the user can resolve
 *    (including records cached before the failure cleared stale capabilities), OR
 *  - the installed CLI version changed since the last probe (capabilities may
 *    have changed), OR
 *  - the persisted probe is older than `maxAgeMs`.
 *
 * @param cached            The currently-persisted record for this agent, if any.
 * @param discoveredVersion The CLI version from the latest cheap local discovery.
 * @param now               Current epoch millis (injectable for tests).
 */
export function shouldReprobeAcpCapabilities(
  cached: AcpInstalledAgentRecord | undefined,
  discoveredVersion: string | undefined,
  now: number,
  options?: { force?: boolean; maxAgeMs?: number; providerEnvRevision?: string },
): boolean {
  if (options?.force === true) {
    return true;
  }
  // Saved environment rows changed since the probe: the catalog may describe
  // another endpoint or account.
  if (cached && cached.providerEnvRevision !== options?.providerEnvRevision) {
    return true;
  }
  // Never probed, or a probe that completed but yielded no capabilities. The
  // latter is re-probed on purpose (degraded/transient self-heal) rather than
  // cached — see the doc comment above. Probe *errors* don't set
  // `lastDiscoveredAt`, so they fall under "never probed" and also re-probe.
  if (
    cached === undefined ||
    cached.runtimeCapabilities === undefined ||
    cached.lastDiscoveredAt === undefined ||
    acpDiscoveryActionRequiredMessage(cached.registryId, cached.lastDiscoveryError)
  ) {
    return true;
  }
  // Stale or incomplete Grok catalogs (for example cached before the version
  // floor or carrying only planning modes without permission_mode) must be
  // re-probed instead of staying cached for 48 hours.
  if (!hasSupportedCachedGrokCapabilities(cached)) {
    return true;
  }
  // CLI upgraded/downgraded since the last probe → capabilities may differ.
  if (
    discoveredVersion !== undefined &&
    cached.version !== undefined &&
    discoveredVersion !== cached.version
  ) {
    return true;
  }
  // Stale.
  const maxAgeMs = options?.maxAgeMs ?? ACP_CAPABILITY_MAX_AGE_MS;
  return now - cached.lastDiscoveredAt > maxAgeMs;
}

/**
 * Probe a known agent whose runtime changed during startup discovery or a
 * managed update. An automatically selected Antigravity runtime can inherit
 * model choices, and live replies can mark its capabilities discovered.
 * Only the probe's own outcome records that the executable was probed.
 *
 * The rule never fires in steady state. It requires that no probe has
 * run for the current runtime, and every probe outcome records one: a result
 * sets `lastDiscoveredAt`, and a failure sets `lastDiscoveryError`. Each
 * runtime is therefore probed at most once, and the next runtime change clears
 * those fields and re-arms it. An agent seen for the first time is left to
 * Settings and setup, which own first discovery.
 *
 * @param agent              The merged record startup discovery just persisted.
 * @param previouslyRecorded Whether a durable record for this agent existed
 *                           before this discovery pass.
 */
export function shouldProbeAcpCapabilitiesAfterRuntimeChange(
  agent: AcpInstalledAgentRecord,
  previouslyRecorded: boolean,
): boolean {
  return (
    previouslyRecorded
    && agent.installStatus === "installed"
    && agent.launchDescriptor !== undefined
    && (agent.runtimeCapabilities === undefined
      || (agent.registryId === "antigravity" && agent.launchDescriptor.managedAntigravityFallback === true))
    && agent.lastDiscoveredAt === undefined
    && agent.lastDiscoveryError === undefined
  );
}

/** Model IDs and efforts are useful across automatic managed upgrades. Native
 * modes, protocol capabilities and account errors belong to the old binary. */
export function retainedManagedAntigravityCatalog(
  previous: AcpInstalledAgentRecord | undefined,
  next: AcpInstalledAgentRecord,
): AcpInstalledAgentRecord["runtimeCapabilities"] {
  if (next.registryId !== "antigravity"
    || next.installStatus !== "installed"
    || next.launchDescriptor?.managedAntigravityFallback !== true
    || previous?.installStatus !== "installed"
    || previous.launchDescriptor?.managedAntigravityFallback !== true) return undefined;
  const models = withAntigravityModelCatalog(previous.runtimeCapabilities)?.models;
  return models?.availableModels.length ? { schemaVersion: 1, status: "stale", models } : undefined;
}

/** A sparse reply can update the protocol or mode without replacing the last
 * observed model selector, its selection, or its per-model reasoning data. */
export function retainAntigravityModelCatalog(
  capabilities: AcpInstalledAgentRecord["runtimeCapabilities"],
  catalog: AcpInstalledAgentRecord["runtimeCapabilities"],
): AcpInstalledAgentRecord["runtimeCapabilities"] {
  if (!capabilities || !catalog?.models) return capabilities;
  const isModelOption = (option: { category?: string }) => option.category === "model" || option.category === "thought_level";
  const configOptions = [
    ...(capabilities.configOptions ?? []).filter(option => !isModelOption(option)),
    ...(catalog.configOptions ?? []).filter(isModelOption),
  ];
  return { ...capabilities, models: catalog.models, configOptions: configOptions.length ? configOptions : undefined };
}

/** Never a real revision (those are hex digests), so a record holding it is always re-probed. */
export const MIXED_PROVIDER_ENV_REVISION = "mixed";

/**
 * The record update for capabilities learned from a live session rather than a
 * probe.
 *
 * A session reply reports that session's own menus. It never re-derives the
 * model catalog — `normalizeAcpRuntimeCapabilities` carries `models` forward
 * from the capabilities the client started with — so it is not a probe result
 * and must not stamp the probe clock. Stamping it keeps a catalog the last
 * probe got wrong permanently fresh for an agent in daily use, because every
 * turn renews the 48-hour window before it can expire: a Kimi record
 * catalogued before #2219 still listed `on` among K3's thought levels, and
 * named it K3's default, a day after the fix shipped.
 *
 * `lastDiscoveryError` is preserved for the same reason. It records what the
 * last probe did, and no session reply can answer for a probe.
 *
 * `launchEnvRevision` is the environment row revision the reporting process
 * started with. A process started under other rows than the last probe (one
 * still running after a Settings save) mixes its menus into that probe's
 * record, so the record stops matching any revision and is probed again.
 */
export function recordWithSessionRuntimeCapabilities(
  current: AcpInstalledAgentRecord,
  runtimeCapabilities: AcpInstalledAgentRecord["runtimeCapabilities"],
  now: number,
  reportedModelMenu = true,
  launchEnvRevision?: string,
): AcpInstalledAgentRecord {
  return {
    ...current,
    providerEnvRevision: launchEnvRevision === current.providerEnvRevision
      ? current.providerEnvRevision
      : MIXED_PROVIDER_ENV_REVISION,
    runtimeCapabilities: current.registryId === "antigravity"
      ? reportedModelMenu
        ? withAntigravityModelCatalog(runtimeCapabilities, current.runtimeCapabilities)
        : retainAntigravityModelCatalog(runtimeCapabilities, current.runtimeCapabilities)
      : runtimeCapabilities,
    updatedAt: Math.max(current.updatedAt, now),
  };
}

/** Modern agy exposes model families in configOptions and legacy model/effort
 * aliases in models. The family IDs are what the session's model selector sends. */
export function withAntigravityModelCatalog(
  capabilities: AcpInstalledAgentRecord["runtimeCapabilities"],
  prior?: AcpInstalledAgentRecord["runtimeCapabilities"],
): AcpInstalledAgentRecord["runtimeCapabilities"] {
  const modelOption = capabilities?.configOptions?.find((option) => option.category === "model");
  if (!capabilities || !modelOption?.values.length) return capabilities;
  const known = new Map((prior?.models?.availableModels ?? []).map((model) => [model.id, model]));
  const reported = new Map((capabilities.models?.availableModels ?? []).map((model) => [model.id, model]));
  const effort = capabilities.configOptions?.find((option) => option.category === "thought_level");
  return {
    ...capabilities,
    models: {
      currentModelId: modelOption.currentValue,
      availableModels: modelOption.values.map((model) => {
        const isCurrent = model.value === modelOption.currentValue;
        const cached = known.get(model.value);
        const details = { ...cached, ...reported.get(model.value) };
        // The client carries its initial effort metadata across replies.
        // A newer probe owns those fields until the session selects the ID.
        if (!isCurrent && cached && (cached.reasoningEfforts !== undefined || cached.supportsReasoning === false)) {
          details.reasoningEfforts = cached.reasoningEfforts;
          details.defaultReasoningEffort = cached.defaultReasoningEffort;
          details.supportsReasoning = cached.supportsReasoning;
        }
        return {
          ...details,
          id: model.value,
          label: model.label ?? details.label,
          current: isCurrent,
          ...(isCurrent ? {
            reasoningEfforts: effort?.values.map((level) => level.value),
            defaultReasoningEffort: effort?.currentValue,
            supportsReasoning: (effort?.values.length ?? 0) > 1,
          } : {}),
        };
      }),
    },
  };
}
