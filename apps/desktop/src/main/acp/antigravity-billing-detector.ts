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

const ALTERNATE_ENV_SET = new Set<string>(ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS);

const CONSUMER_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bconsumer\b/i,
  /\boauth\b/i,
  /\bgoogle[_ -]?oauth\b/i,
  /\bsubscription\b/i,
  /\bgoogle[_ -]?one\b/i,
  /\bai[_ -]?pro\b/i,
  /\bai[_ -]?ultra\b/i,
  /\bpersonal\b/i,
  /\bindividual\b/i,
  /\bfree(?:[_ -]?tier)?\b/i,
];

const API_BILLING_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bapi[_ -]?key\b/i,
  /\bapi[_ -]?billing\b/i,
  /\bapi[_ -]?rates?\b/i,
  /\bpay[_ -]?as[_ -]?you[_ -]?go\b/i,
  /\bvertex(?:[_ -]?ai)?\b/i,
  /\bgemini[_ -]?api\b/i,
  /\bservice[_ -]?account\b/i,
  /\badc\b/i,
];

export type AntigravityBillingClassification = {
  billingMode: Exclude<AntigravityBillingMode, "unknown">;
  detail: string;
};

/**
 * Inspect explicit environment variables known to configure alternate
 * Antigravity credentials. Records variable names only (never secret values)
 * and never assumes env presence alone proves API-rate billing.
 */
export function detectAntigravityAlternateCredentialEnvVars(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const detected = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    const normalizedKey = key.toUpperCase();
    if (!ALTERNATE_ENV_SET.has(normalizedKey)) continue;
    if (typeof value === "string" && value.trim().length > 0) {
      detected.add(normalizedKey);
    }
  }
  return [...detected].sort();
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
  for (const candidate of metaCandidates) {
    const classified = classifyBillingRecord(candidate, "Antigravity ACP metadata");
    if (classified) return classified;
  }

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
      const classified = classifyBillingText(
        [readString(record, "id"), readString(record, "name"), readString(record, "type")]
          .filter(Boolean)
          .join(" "),
        "Antigravity ACP active auth method",
      );
      if (classified) return classified;
    }
  }
  return undefined;
}

/**
 * Classify the parsed JSON payload from `agy --print /usage --output-format json`.
 *
 * Fail-closed rules:
 * - Consumer quota buckets (`5h` / `weekly` groups recognized by
 *   `normalizeAntigravityUsageStatus`) indicate a consumer plan (`consumer_oauth`).
 * - Explicit API-billing / Vertex AI / pay-as-you-go fields classify as
 *   `api_billing` ONLY when no consumer quota buckets are present.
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

  const fromData = classifyBillingRecord(data, "Antigravity CLI");
  if (fromData) return fromData;
  const fromCommand = classifyBillingRecord(command, "Antigravity CLI");
  if (fromCommand) return fromCommand;
  return classifyBillingRecord(root, "Antigravity CLI");
}

export type AntigravityBillingProbeFn = (
  launch: AcpLaunchDescriptor,
  signal: AbortSignal,
  options?: AntigravityHeadlessUsageProcessOptions,
) => Promise<unknown | undefined>;

export type AntigravityBillingDetectorOptions = {
  now?: () => number;
  probeCli?: AntigravityBillingProbeFn;
  readEnv?: () => NodeJS.ProcessEnv;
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
 *   refresh (Settings) or passive observation of a user-initiated `/usage` read.
 * - Fails closed (`unknown`) whenever API-rate billing is not conclusively
 *   confirmed by `agy`.
 */
export class AntigravityBillingDetector {
  private readonly now: () => number;
  private readonly probeCli: AntigravityBillingProbeFn;
  private readonly readEnv: () => NodeJS.ProcessEnv;
  private sessionRevision = 0;
  private cached: CachedBillingEntry | undefined;
  private inFlight:
    | {
        sessionRevision: number;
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
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const envSignature = detectedEnvVars.join(",");
    const commandIdentity = context?.commandIdentity;

    if (this.cached && this.cacheMatches(this.cached, commandIdentity, envSignature)) {
      return {
        ...this.cached.status,
        ...(context?.canRefresh !== undefined ? { canRefresh: context.canRefresh } : {}),
      };
    }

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
    context?: { commandIdentity?: string; env?: NodeJS.ProcessEnv },
  ): AntigravityBillingDetectionStatus | undefined {
    const classified = classifyAntigravityCliUsagePayload(payload);
    if (!classified) return undefined;
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const status: AntigravityBillingDetectionStatus = {
      billingMode: classified.billingMode,
      source: "cli_probe",
      detectedAt: this.now(),
      detail: classified.detail,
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
   * Passively fold official ACP `initialize` capabilities observed during an
   * Antigravity runtime discovery probe without spawning an extra process.
   */
  observeAcpCapabilities(
    capabilities: BackendAcpRuntimeCapabilities | undefined,
    context?: { commandIdentity?: string; env?: NodeJS.ProcessEnv },
  ): AntigravityBillingDetectionStatus | undefined {
    const classified = classifyAntigravityAcpMetadata(capabilities);
    if (!classified) return undefined;
    const env = context?.env ?? this.readEnv();
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(env);
    const status: AntigravityBillingDetectionStatus = {
      billingMode: classified.billingMode,
      source: "acp_metadata",
      detectedAt: this.now(),
      detail: classified.detail,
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
   * Clear any cached billing status (for example when the operator switches
   * the configured Antigravity CLI executable).
   */
  invalidate(): void {
    const hadCache = this.cached !== undefined || this.inFlight !== undefined;
    this.sessionRevision += 1;
    this.cached = undefined;
    this.inFlight = undefined;
    if (hadCache) {
      this.emitChange();
    }
  }

  /**
   * Explicitly probe Antigravity billing mode via ACP metadata and/or a
   * one-time, browser-suppressed `agy --print /usage` CLI command.
   *
   * Cached for the current login session unless `force: true` is passed (for
   * example from the Settings "Refresh billing mode" button).
   */
  async refresh(params: {
    launch?: AcpLaunchDescriptor;
    capabilities?: BackendAcpRuntimeCapabilities;
    env?: NodeJS.ProcessEnv;
    commandIdentity?: string;
    signal?: AbortSignal;
    force?: boolean;
  }): Promise<AntigravityBillingDetectionStatus> {
    const mergedEnv = params.env
      ? { ...params.env, ...(params.launch?.env ?? {}) }
      : { ...this.readEnv(), ...(params.launch?.env ?? {}) };
    const detectedEnvVars = detectAntigravityAlternateCredentialEnvVars(mergedEnv);
    const envSignature = detectedEnvVars.join(",");
    const commandIdentity = params.commandIdentity ?? params.launch?.command;
    const canRefresh = Boolean(params.launch);

    if (
      !params.force
      && this.cached
      && this.cacheMatches(this.cached, commandIdentity, envSignature)
    ) {
      return { ...this.cached.status, canRefresh };
    }

    if (
      !params.force
      && this.inFlight
      && this.inFlight.sessionRevision === this.sessionRevision
      && this.inFlight.commandIdentity === commandIdentity
      && this.inFlight.envSignature === envSignature
    ) {
      return await this.inFlight.promise;
    }

    const startRevision = this.sessionRevision;
    const run = (async (): Promise<AntigravityBillingDetectionStatus> => {
      const fromAcp = classifyAntigravityAcpMetadata(params.capabilities);
      if (fromAcp) {
        return this.commitProbeResult(startRevision, commandIdentity, envSignature, {
          billingMode: fromAcp.billingMode,
          source: "acp_metadata",
          detectedAt: this.now(),
          detail: fromAcp.detail,
          ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
          canRefresh,
        });
      }

      if (params.launch) {
        const controller = new AbortController();
        const onAbort = () => controller.abort(params.signal?.reason);
        params.signal?.addEventListener("abort", onAbort, { once: true });
        if (params.signal?.aborted) controller.abort(params.signal.reason);
        try {
          const payload = await this.probeCli(params.launch, controller.signal);
          const fromCli = classifyAntigravityCliUsagePayload(payload);
          if (fromCli) {
            return this.commitProbeResult(startRevision, commandIdentity, envSignature, {
              billingMode: fromCli.billingMode,
              source: "cli_probe",
              detectedAt: this.now(),
              detail: fromCli.detail,
              ...(detectedEnvVars.length > 0 ? { detectedEnvVars } : {}),
              canRefresh,
            });
          }
        } catch {
          // Fail closed below.
        } finally {
          params.signal?.removeEventListener("abort", onAbort);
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
              source: params.launch ? "cli_probe" : "none",
              detectedAt: this.now(),
              detail: params.launch
                ? "Antigravity did not report an API-rate billing plan. Automated invocations stay restricted by default."
                : "Antigravity is not installed or active. Automated invocations stay restricted by default.",
              canRefresh,
            };
      return this.commitProbeResult(
        startRevision,
        commandIdentity,
        envSignature,
        fallbackStatus,
      );
    })();

    const tracked = {
      sessionRevision: startRevision,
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
    commandIdentity: string | undefined,
    envSignature: string,
    status: AntigravityBillingDetectionStatus,
  ): AntigravityBillingDetectionStatus {
    // Discard stale probe results if login session changed (e.g. OAuth sign-in
    // completed while the CLI probe was in flight).
    if (this.sessionRevision !== startRevision) {
      return this.getStatus({ commandIdentity, canRefresh: status.canRefresh });
    }
    this.cached = {
      sessionRevision: startRevision,
      commandIdentity,
      envSignature,
      status,
    };
    this.emitChange();
    return status;
  }

  private cacheMatches(
    entry: CachedBillingEntry,
    commandIdentity: string | undefined,
    envSignature: string,
  ): boolean {
    if (entry.sessionRevision !== this.sessionRevision) return false;
    if (entry.envSignature !== envSignature) return false;
    if (
      commandIdentity !== undefined
      && entry.commandIdentity !== undefined
      && entry.commandIdentity !== commandIdentity
    ) {
      return false;
    }
    return true;
  }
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
