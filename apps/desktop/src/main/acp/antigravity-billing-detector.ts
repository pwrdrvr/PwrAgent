import {
  ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS,
  type AntigravityBillingDetectionStatus,
  type AntigravityBillingMode,
} from "@pwragent/shared/antigravity-billing";
import type { BackendAcpRuntimeCapabilities } from "@pwragent/shared/contracts/backend";
import type { AcpLaunchDescriptor } from "./acp-launch-descriptor.js";
import { normalizeAntigravityUsageStatus } from "./acp-provider-status.js";
import {
  readAntigravityHeadlessUsageJson,
  type AntigravityHeadlessUsageProcessOptions,
} from "./antigravity-usage.js";
import { withAntigravityUsageCooldown } from "./antigravity-usage-cooldown.js";

const ALTERNATE_ENV_SET = new Set<string>(ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS);

const CONSUMER_SIGNAL_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9])consumer(?![a-z0-9])/i,
  /(?<![a-z0-9])oauth(?![a-z0-9])/i,
  /(?<![a-z0-9])google[_ -]?oauth(?![a-z0-9])/i,
  /(?<![a-z0-9])subscription(?![a-z0-9])/i,
  /(?<![a-z0-9])google[_ -]?one(?![a-z0-9])/i,
  /(?<![a-z0-9])ai[_ -]?pro(?![a-z0-9])/i,
  /(?<![a-z0-9])ai[_ -]?ultra(?![a-z0-9])/i,
  /(?<![a-z0-9])personal(?![a-z0-9])/i,
  /(?<![a-z0-9])individual(?![a-z0-9])/i,
  /(?<![a-z0-9])free(?:[_ -]?tier)?(?![a-z0-9])/i,
];

const API_BILLING_SIGNAL_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9])api[_ -]?key(?![a-z0-9])/i,
  /(?<![a-z0-9])api[_ -]?billing(?![a-z0-9])/i,
  /(?<![a-z0-9])api[_ -]?rates?(?![a-z0-9])/i,
  /(?<![a-z0-9])pay[_ -]?as[_ -]?you[_ -]?go(?![a-z0-9])/i,
  /(?<![a-z0-9])vertex(?:[_ -]?ai)?(?![a-z0-9])/i,
  /(?<![a-z0-9])gemini[_ -]?api(?![a-z0-9])/i,
  /(?<![a-z0-9])service[_ -]?account(?![a-z0-9])/i,
  /(?<![a-z0-9])adc(?![a-z0-9])/i,
];

export type AntigravityBillingClassification = {
  billingMode: Exclude<AntigravityBillingMode, "unknown">;
  detail: string;
};

/**
 * Inspect explicit environment variables known to configure alternate
 * Antigravity credentials. Records variable names only (never secret values)
 * and never assumes env presence alone proves API-rate billing.
 *
 * Uses O(1) direct lookups on the fixed 5-variable set (avoiding O(E)
 * enumeration of `process.env` on every policy check), falling back to a
 * case-insensitive scan only for non-`process.env` plain objects on Windows.
 */
export function detectAntigravityAlternateCredentialEnvVars(
  env: NodeJS.ProcessEnv = process.env,
  options?: { caseSensitive?: boolean },
): string[] {
  const detected: string[] = [];
  const caseSensitive =
    options?.caseSensitive ?? (process.platform !== "win32" || env === process.env);
  if (caseSensitive) {
    for (const key of ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS) {
      const value = env[key];
      if (typeof value === "string" && value.trim().length > 0) {
        detected.push(key);
      }
    }
    return detected;
  }
  const found = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    const normalizedKey = key.toUpperCase();
    if (!ALTERNATE_ENV_SET.has(normalizedKey)) continue;
    if (typeof value === "string" && value.trim().length > 0) {
      found.add(normalizedKey);
    }
  }
  return [...found].sort();
}

/**
 * Inspect official ACP `initialize` capabilities/metadata for an explicit
 * active billing or auth mode. Never guesses from advertised `authMethods`
 * lists unless an entry explicitly marks itself active.
 */
export function classifyAntigravityAcpMetadata(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): AntigravityBillingClassification | undefined {
  if (!capabilities) return undefined;
  const raw = asRecord(capabilities.agentCapabilities?.raw);
  const agentInfo = asRecord(capabilities.agentInfo);
  const metaCandidates = [
    asRecord(raw?._meta),
    asRecord(raw?.meta),
    asRecord(raw?.antigravity),
    raw,
    agentInfo,
  ];
  const classifications: Array<AntigravityBillingClassification | undefined> =
    metaCandidates.map((candidate) =>
      classifyBillingRecord(candidate, "Antigravity ACP metadata"),
    );

  // Only inspect `authMethods` if an official field marks one active.
  const rawAuthMethods = Array.isArray(raw?.authMethods)
    ? raw.authMethods
    : Array.isArray(raw?.auth_methods)
      ? raw.auth_methods
      : undefined;
  if (rawAuthMethods) {
    for (const item of rawAuthMethods) {
      const record = asRecord(item);
      if (record?.active !== true && record?.selected !== true && record?.current !== true) {
        continue;
      }
      classifications.push(
        classifyBillingText(
          [readString(record, "id"), readString(record, "name"), readString(record, "type")]
            .filter(Boolean)
            .join(" "),
          "Antigravity ACP active auth method",
        ),
      );
    }
  }
  return mergeFailClosedClassifications(classifications);
}

/**
 * Classify the parsed JSON payload from `agy --print /usage --output-format json`.
 *
 * Fail-closed rules:
 * - Consumer quota buckets (`5h` / `weekly` groups recognized by
 *   `normalizeAntigravityUsageStatus`) indicate a consumer plan (`consumer_oauth`).
 * - Explicit API-billing / Vertex AI / pay-as-you-go fields classify as
 *   `api_billing` ONLY when no consumer quota buckets or consumer signals are
 *   present anywhere across the payload.
 * - Anything unrecognized or ambiguous returns `undefined` (`unknown`).
 */
export function classifyAntigravityCliUsagePayload(
  payload: unknown,
): AntigravityBillingClassification | undefined {
  const root = asRecord(payload);
  if (!root || root.status !== "SUCCESS") return undefined;
  const command = asRecord(root.command);
  const data = asRecord(command?.data);

  const usage = normalizeAntigravityUsageStatus(payload);
  if (usage?.rateLimits && usage.rateLimits.length > 0) {
    return {
      billingMode: "consumer_oauth",
      detail: "Antigravity CLI reported consumer plan quota windows.",
    };
  }

  return mergeFailClosedClassifications([
    classifyBillingRecord(data, "Antigravity CLI"),
    classifyBillingRecord(command, "Antigravity CLI"),
    classifyBillingRecord(root, "Antigravity CLI"),
  ]);
}

function mergeFailClosedClassifications(
  classifications: readonly (AntigravityBillingClassification | undefined)[],
): AntigravityBillingClassification | undefined {
  let apiMatch: AntigravityBillingClassification | undefined;
  for (const classified of classifications) {
    if (!classified) continue;
    if (classified.billingMode === "consumer_oauth") {
      return classified;
    }
    apiMatch ??= classified;
  }
  return apiMatch;
}

export type AntigravityBillingProbeFn = (
  launch: AcpLaunchDescriptor,
  signal: AbortSignal,
  options?: AntigravityHeadlessUsageProcessOptions,
) => Promise<unknown | undefined>;

export type AntigravityBillingCooldownFn = <T>(
  read: (markStarted: () => void) => Promise<T>,
  root?: string,
  now?: () => number,
  admit?: () => boolean,
) => Promise<T | undefined>;

export type AntigravityBillingDetectorOptions = {
  now?: () => number;
  probeCli?: AntigravityBillingProbeFn;
  readEnv?: () => NodeJS.ProcessEnv;
  usageCooldownRoot?: string;
  runWithCooldown?: AntigravityBillingCooldownFn;
  assertOwnerAdmission?: () => void;
};

type CachedBillingEntry = {
  sessionRevision: number;
  commandIdentity?: string;
  envSignature: string;
  status: AntigravityBillingDetectionStatus;
};

/**
 * Session-cached, harness-boundary-compliant Antigravity billing/auth detector.
 *
 * - Never reads OAuth tokens, OS keyring secrets, or credential files.
 * - Never calls internal Google endpoints.
 * - Never runs background polling: CLI probes execute ONLY on explicit operator
 *   refresh (Settings) or passive observation of a user-initiated `/usage` read,
 *   and always enforce the PwrAgent root's 15-minute cooldown and single-flight
 *   reservation (`withAntigravityUsageCooldown`).
 * - Fails closed (`unknown`) whenever API-rate billing is not conclusively
 *   confirmed by `agy`.
 */
export class AntigravityBillingDetector {
  private readonly now: () => number;
  private readonly probeCli: AntigravityBillingProbeFn;
  private readonly readEnv: () => NodeJS.ProcessEnv;
  private readonly usageCooldownRoot: string | undefined;
  private readonly runWithCooldown: AntigravityBillingCooldownFn;
  private readonly assertOwnerAdmission: (() => void) | undefined;
  private sessionRevision = 0;
  private signInSessionRevision: number | undefined;
  private latestProbeGeneration = 0;
  private committedGeneration = 0;
  private cached: CachedBillingEntry | undefined;
  private inFlight:
    | {
        sessionRevision: number;
        generation: number;
        commandIdentity?: string;
        envSignature: string;
        promise: Promise<AntigravityBillingDetectionStatus>;
      }
    | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(options: AntigravityBillingDetectorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.probeCli = options.probeCli ?? readAntigravityHeadlessUsageJson;
    this.readEnv = options.readEnv ?? (() => process.env);
    this.usageCooldownRoot = options.usageCooldownRoot;
    this.runWithCooldown = options.runWithCooldown ?? withAntigravityUsageCooldown;
    this.assertOwnerAdmission = options.assertOwnerAdmission;
  }

  getSessionRevision(): number {
    return this.sessionRevision;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Synchronous read of the current session-cached billing status.
   * Never spawns a child process.
   */
  getStatus(context?: {
    env?: NodeJS.ProcessEnv;
    capabilities?: BackendAcpRuntimeCapabilities;
    commandIdentity?: string;
    canRefresh?: boolean;
  }): AntigravityBillingDetectionStatus {
    const hasExplicitEnv = context?.env !== undefined;
    const commandIdentity = context?.commandIdentity;

    if (this.cached && this.cacheMatches(this.cached, commandIdentity, context?.env)) {
      return {
        ...this.cached.status,
        ...(context?.canRefresh !== undefined ? { canRefresh: context.canRefresh } : {}),
      };
    }

    const env = hasExplicitEnv ? context.env! : this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);

    const fromAcp = classifyAntigravityAcpMetadata(context?.capabilities);
    if (fromAcp) {
      return {
        billingMode: fromAcp.billingMode,
        source: "acp_metadata",
        detail: fromAcp.detail,
        ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
        ...(context?.canRefresh !== undefined ? { canRefresh: context.canRefresh } : {}),
      };
    }

    if (detectedEnvVars.length > 0) {
      return {
        billingMode: "unknown",
        source: "env_only_unconfirmed",
        detectedEnvVars,
        detail: `Alternate credential environment ${detectedEnvVars.length === 1 ? "variable" : "variables"} (${detectedEnvVars.join(", ")}) detected, but Antigravity has not confirmed API-rate billing.`,
        ...(context?.canRefresh !== undefined ? { canRefresh: context.canRefresh } : {}),
      };
    }

    return {
      billingMode: "unknown",
      source: "none",
      detail: "Antigravity billing mode has not been verified as API-rate billing. Automated invocations stay restricted by default.",
      ...(context?.canRefresh !== undefined ? { canRefresh: context.canRefresh } : {}),
    };
  }

  /**
   * Record completion of in-app Google OAuth sign-in (`AntigravitySignIn`).
   * Immediately invalidates any cached API-billing probe and marks the login
   * session as `consumer_oauth`.
   */
  recordOAuthSignIn(context?: {
    commandIdentity?: string;
    env?: NodeJS.ProcessEnv;
  }): AntigravityBillingDetectionStatus {
    this.sessionRevision += 1;
    this.signInSessionRevision = this.sessionRevision;
    this.latestProbeGeneration += 1;
    this.committedGeneration = this.latestProbeGeneration;
    this.inFlight = undefined;
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const status: AntigravityBillingDetectionStatus = {
      billingMode: "consumer_oauth",
      source: "sign_in",
      detectedAt: this.now(),
      detail: "Signed in with Google OAuth in PwrAgent. Automated invocations require direct operator dispatch.",
      ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
      canRefresh: true,
    };
    this.cached = {
      sessionRevision: this.sessionRevision,
      commandIdentity: context?.commandIdentity,
      envSignature: detectedEnvVars.join(","),
      status,
    };
    this.emitChange();
    return status;
  }

  /**
   * Passively fold a payload already returned by a user-initiated
   * `agy --print /usage` read without spawning an additional process.
   */
  observeUsagePayload(
    payload: unknown,
    context?: {
      commandIdentity?: string;
      env?: NodeJS.ProcessEnv;
      expectedSessionRevision?: number;
    },
  ): AntigravityBillingDetectionStatus | undefined {
    if (
      context?.expectedSessionRevision !== undefined
      && context.expectedSessionRevision !== this.sessionRevision
    ) {
      return undefined;
    }
    const classified = classifyAntigravityCliUsagePayload(payload);
    if (!classified) return undefined;
    if (this.signInSessionRevision === this.sessionRevision) {
      if (classified.billingMode === "api_billing") {
        return undefined;
      }
      if (
        this.cached?.status.source === "sign_in"
        && this.cached.status.billingMode === "consumer_oauth"
      ) {
        return this.cached.status;
      }
    }
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const nextStatus: AntigravityBillingDetectionStatus = {
      billingMode: classified.billingMode,
      source: "cli_probe",
      detectedAt: this.now(),
      detail: classified.detail,
      ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
      canRefresh: true,
    };
    const changed = !sameSemanticBillingStatus(this.cached?.status, nextStatus);
    this.cached = {
      sessionRevision: this.sessionRevision,
      commandIdentity: context?.commandIdentity,
      envSignature: detectedEnvVars.join(","),
      status: nextStatus,
    };
    if (changed) {
      this.emitChange();
    }
    return nextStatus;
  }

  /**
   * Passively fold official ACP `initialize` capabilities observed during an
   * Antigravity runtime discovery probe without spawning an extra process.
   */
  observeAcpCapabilities(
    capabilities: BackendAcpRuntimeCapabilities | undefined,
    context?: {
      commandIdentity?: string;
      env?: NodeJS.ProcessEnv;
      expectedSessionRevision?: number;
    },
  ): AntigravityBillingDetectionStatus | undefined {
    if (
      context?.expectedSessionRevision !== undefined
      && context.expectedSessionRevision !== this.sessionRevision
    ) {
      return undefined;
    }
    const classified = classifyAntigravityAcpMetadata(capabilities);
    if (!classified) return undefined;
    if (this.signInSessionRevision === this.sessionRevision) {
      if (classified.billingMode === "api_billing") {
        return undefined;
      }
      if (
        this.cached?.status.source === "sign_in"
        && this.cached.status.billingMode === "consumer_oauth"
      ) {
        return this.cached.status;
      }
    }
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const nextStatus: AntigravityBillingDetectionStatus = {
      billingMode: classified.billingMode,
      source: "acp_metadata",
      detectedAt: this.now(),
      detail: classified.detail,
      ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
      canRefresh: true,
    };
    const changed = !sameSemanticBillingStatus(this.cached?.status, nextStatus);
    this.cached = {
      sessionRevision: this.sessionRevision,
      commandIdentity: context?.commandIdentity,
      envSignature: detectedEnvVars.join(","),
      status: nextStatus,
    };
    if (changed) {
      this.emitChange();
    }
    return nextStatus;
  }

  /**
   * Clear any cached billing status (for example when the operator switches
   * the configured Antigravity CLI executable).
   */
  invalidate(): void {
    const hadCache = this.cached !== undefined || this.inFlight !== undefined;
    this.sessionRevision += 1;
    this.signInSessionRevision = undefined;
    this.latestProbeGeneration += 1;
    this.committedGeneration = this.latestProbeGeneration;
    this.cached = undefined;
    this.inFlight = undefined;
    if (hadCache) {
      this.emitChange();
    }
  }

  /**
   * Explicitly probe Antigravity billing mode via ACP metadata and/or a
   * cooldown-gated, browser-suppressed `agy --print /usage` CLI command.
   *
   * Cached for the current login session unless `force: true` is passed (for
   * example from the Settings "Refresh billing mode" button). Forced CLI
   * probes still respect the PwrAgent root's 15-minute cooldown and single-
   * flight lock (`withAntigravityUsageCooldown`).
   */
  async refresh(params: {
    launch?: AcpLaunchDescriptor;
    capabilities?: BackendAcpRuntimeCapabilities;
    env?: NodeJS.ProcessEnv;
    commandIdentity?: string;
    signal?: AbortSignal;
    force?: boolean;
    assertOwnerAdmission?: () => void;
  }): Promise<AntigravityBillingDetectionStatus> {
    const mergedEnv = params.env
      ? { ...params.env, ...(params.launch?.env ?? {}) }
      : { ...this.readEnv(), ...(params.launch?.env ?? {}) };
    const probeLaunch: AcpLaunchDescriptor | undefined = params.launch
      ? { ...params.launch, env: toStringRecord(mergedEnv) }
      : undefined;
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(mergedEnv);
    const envSignature = detectedEnvVars.join(",");
    const commandIdentity = params.commandIdentity ?? params.launch?.command;
    const canRefresh = Boolean(probeLaunch);

    if (
      !params.force
      && this.cached
      && this.cacheMatches(this.cached, commandIdentity, mergedEnv)
    ) {
      return { ...this.cached.status, canRefresh };
    }

    if (
      this.inFlight
      && this.inFlight.sessionRevision === this.sessionRevision
      && this.inFlight.commandIdentity === commandIdentity
      && this.inFlight.envSignature === envSignature
    ) {
      return await this.inFlight.promise;
    }

    const startRevision = this.sessionRevision;
    const generation = ++this.latestProbeGeneration;
    const run = (async (): Promise<AntigravityBillingDetectionStatus> => {
      const fromAcp =
        params.force && probeLaunch
          ? undefined
          : classifyAntigravityAcpMetadata(params.capabilities);
      if (fromAcp) {
        return this.commitProbeResult(startRevision, generation, commandIdentity, envSignature, {
          billingMode: fromAcp.billingMode,
          source: "acp_metadata",
          detectedAt: this.now(),
          detail: fromAcp.detail,
          ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
          canRefresh,
        });
      }

      if (probeLaunch) {
        const controller = new AbortController();
        const onAbort = () => controller.abort(params.signal?.reason);
        params.signal?.addEventListener("abort", onAbort, { once: true });
        if (params.signal?.aborted) controller.abort(params.signal.reason);
        let attempted = false;
        let payload: unknown;
        try {
          payload = await this.runWithCooldown(
            async (markStarted) => {
              attempted = true;
              return await this.probeCli(probeLaunch, controller.signal, {
                onStarted: markStarted,
              });
            },
            this.usageCooldownRoot,
            this.now,
            () => {
              if (controller.signal.aborted) return false;
              try {
                params.assertOwnerAdmission?.();
                this.assertOwnerAdmission?.();
              } catch {
                return false;
              }
              return !controller.signal.aborted;
            },
          );
        } catch {
          // Fail closed below.
        } finally {
          params.signal?.removeEventListener("abort", onAbort);
        }
        if (!attempted) {
          return this.getStatus({
            commandIdentity,
            env: mergedEnv,
            canRefresh,
          });
        }
        const fromCli = classifyAntigravityCliUsagePayload(payload);
        if (fromCli) {
          return this.commitProbeResult(startRevision, generation, commandIdentity, envSignature, {
            billingMode: fromCli.billingMode,
            source: "cli_probe",
            detectedAt: this.now(),
            detail: fromCli.detail,
            ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
            canRefresh,
          });
        }
      }

      const fallbackStatus: AntigravityBillingDetectionStatus =
        detectedEnvVars.length > 0
          ? {
              billingMode: "unknown",
              source: "env_only_unconfirmed",
              detectedAt: this.now(),
              detectedEnvVars,
              detail: `Alternate credential environment ${detectedEnvVars.length === 1 ? "variable" : "variables"} (${detectedEnvVars.join(", ")}) detected, but Antigravity could not confirm API-rate billing.`,
              canRefresh,
            }
          : {
              billingMode: "unknown",
              source: probeLaunch ? "cli_probe" : "none",
              detectedAt: this.now(),
              detail: probeLaunch
                ? "Antigravity did not report an API-rate billing plan. Automated invocations stay restricted by default."
                : "Antigravity is not installed or active. Automated invocations stay restricted by default.",
              canRefresh,
            };
      return this.commitProbeResult(
        startRevision,
        generation,
        commandIdentity,
        envSignature,
        fallbackStatus,
      );
    })();

    const tracked = {
      sessionRevision: startRevision,
      generation,
      commandIdentity,
      envSignature,
      promise: run,
    };
    this.inFlight = tracked;
    try {
      return await run;
    } finally {
      if (this.inFlight === tracked) {
        this.inFlight = undefined;
      }
    }
  }

  private commitProbeResult(
    startRevision: number,
    generation: number,
    commandIdentity: string | undefined,
    envSignature: string,
    status: AntigravityBillingDetectionStatus,
  ): AntigravityBillingDetectionStatus {
    // Discard stale probe results if login session changed (e.g. OAuth sign-in
    // or invalidation) OR a newer forced probe already committed.
    if (
      this.sessionRevision !== startRevision
      || generation <= this.committedGeneration
    ) {
      return this.getStatus({ commandIdentity, canRefresh: status.canRefresh });
    }
    this.committedGeneration = generation;
    this.signInSessionRevision = undefined;
    const changed = !sameSemanticBillingStatus(this.cached?.status, status);
    this.cached = {
      sessionRevision: startRevision,
      commandIdentity,
      envSignature,
      status,
    };
    if (changed) {
      this.emitChange();
    }
    return status;
  }

  private cacheMatches(
    entry: CachedBillingEntry,
    commandIdentity: string | undefined,
    explicitEnv: NodeJS.ProcessEnv | undefined,
  ): boolean {
    if (entry.sessionRevision !== this.sessionRevision) return false;
    // In-app Google OAuth sign-in stays authoritative for the login session
    // regardless of symlink/realpath command aliases (e.g. Homebrew or managed
    // active symlinks) or alternate env vars in the terminal shell. Switching
    // the configured Antigravity CLI path already calls `invalidate()`.
    if (
      entry.status.source === "sign_in"
      || entry.sessionRevision === this.signInSessionRevision
    ) {
      return true;
    }
    if (
      commandIdentity !== undefined
      && entry.commandIdentity !== undefined
      && entry.commandIdentity !== commandIdentity
    ) {
      return false;
    }
    // Callers that omit `env` (such as the policy hook and settings snapshot)
    // read the session-cached result directly rather than evicting a shell-env
    // probe when GUI `process.env` differs from the login shell.
    if (explicitEnv === undefined) return true;
    const envSignature = detectAntigravityAlternateCredentialEnvVars(explicitEnv).join(",");
    return entry.envSignature === envSignature;
  }
}

function toStringRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      record[key] = value;
    }
  }
  return record;
}

function sameSemanticBillingStatus(
  left: AntigravityBillingDetectionStatus | undefined,
  right: AntigravityBillingDetectionStatus | undefined,
): boolean {
  if (!left || !right) return false;
  if (
    left.billingMode !== right.billingMode
    || left.source !== right.source
    || left.detail !== right.detail
  ) {
    return false;
  }
  const leftVars = left.detectedEnvVars ?? [];
  const rightVars = right.detectedEnvVars ?? [];
  if (leftVars.length !== rightVars.length) return false;
  for (let index = 0; index < leftVars.length; index += 1) {
    if (leftVars[index] !== rightVars[index]) return false;
  }
  return true;
}

function classifyBillingRecord(
  record: Record<string, unknown> | undefined,
  sourceLabel: string,
): AntigravityBillingClassification | undefined {
  if (!record) return undefined;
  const candidateFields = [
    readString(record, "billingMode"),
    readString(record, "billing_mode"),
    readString(record, "authMode"),
    readString(record, "auth_mode"),
    readString(record, "authType"),
    readString(record, "auth_type"),
    readString(record, "activeAuthMethod"),
    readString(record, "active_auth_method"),
    readString(record, "planType"),
    readString(record, "plan_type"),
    readString(record, "plan"),
    readString(record, "tier"),
    readString(asRecord(record.account), "planType"),
    readString(asRecord(record.account), "plan_type"),
    readString(asRecord(record.account), "billingMode"),
    readString(asRecord(record.account), "billing_mode"),
    readString(asRecord(record.account), "authMode"),
    readString(asRecord(record.account), "auth_mode"),
  ].filter((value): value is string => Boolean(value));

  let sawApiSignal: string | undefined;
  for (const field of candidateFields) {
    const classified = classifyBillingText(field, sourceLabel);
    if (!classified) continue;
    // Fail closed: any consumer signal beats an API signal in the same payload.
    if (classified.billingMode === "consumer_oauth") {
      return classified;
    }
    sawApiSignal ??= field;
  }
  if (sawApiSignal) {
    return {
      billingMode: "api_billing",
      detail: `${sourceLabel} confirmed API-rate billing (${sawApiSignal}).`,
    };
  }
  return undefined;
}

function classifyBillingText(
  text: string,
  sourceLabel: string,
): AntigravityBillingClassification | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (CONSUMER_SIGNAL_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return {
      billingMode: "consumer_oauth",
      detail: `${sourceLabel} reported a consumer Google OAuth plan (${trimmed}).`,
    };
  }
  if (API_BILLING_SIGNAL_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return {
      billingMode: "api_billing",
      detail: `${sourceLabel} confirmed API-rate billing (${trimmed}).`,
    };
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
