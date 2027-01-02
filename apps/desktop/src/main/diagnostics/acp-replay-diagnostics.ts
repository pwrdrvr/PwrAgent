import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

/**
 * Bounded, content-free correlation diagnostics for ACP replay and passive tail
 * reads. Never retains transcript text, prompts, file paths, peer IDs, or raw
 * session/thread IDs. No timers, filesystem reads, or SQLite writes.
 */
export type AcpReplayReadCaller =
  | "renderer"
  | "pwf3-window"
  | "pwf3-history"
  | "connect-window"
  | "connect-history"
  | "connect-inbox"
  | "federation-peer"
  | "federation-reply"
  | "federation-handoff"
  | "internal-search"
  | "internal-dreaming"
  | "internal-dependency"
  | "internal-completion-replay"
  | "internal-review-coverage"
  | "internal-agent-tool"
  | "internal-export"
  | "internal-analysis"
  | "internal-managed-review"
  | "internal-messaging"
  | "internal-factory"
  | "internal-automation"
  | "internal-archive"
  | "internal-rewind"
  | "internal-subagent"
  | "internal-outpost"
  | "internal-direct";

export type AcpReplayReadResource =
  | "transcript"
  | "activity"
  | "reasoning"
  | "pricing"
  | "tools"
  | "incident"
  | "subagents"
  | "subagent"
  | "accounting"
  | "native-usage"
  | "window"
  | "history"
  | "data"
  | "replay";

export type AcpReplayReadReason = "thread-view" | "star-map-card";

export type AcpReplayWakeDisposition =
  | "warm-memory"
  | "metadata-only"
  | "archive-snapshot"
  | "brain-transcript"
  | "passive-no-wake-rollout"
  | "passive-loading-rollout"
  | "passive-rollout-refused"
  | "provider-load"
  | "provider-load-waited"
  | "load-unsupported-rollout"
  | "load-failed-rollout"
  | "empty-no-session";

export type AcpReplayProjectionMode =
  | "none"
  | "cache-hit"
  | "passive-tail-fast"
  | "full-infer"
  | "overlay-merge"
  | "archive-merge"
  | "brain-transcript"
  | "rollout";

export type AcpReplayPassiveOutcome =
  | "page"
  | "unavailable-unsupported"
  | "unavailable-denied"
  | "unavailable-changed";

export type AcpReplayReadScope = {
  caller: AcpReplayReadCaller;
  resource?: AcpReplayReadResource;
  readReason?: AcpReplayReadReason;
  hasLimit?: boolean;
  limit?: number;
  hasBefore?: boolean;
  hasAt?: boolean;
  windowItems?: number;
  windowBytes?: number;
  includeTurns?: boolean;
  viewOnly?: boolean;
  includeAccounting?: boolean;
  connectMessages?: boolean;
};

export type AcpReplayDiagnosticEvent = {
  id: number;
  at: number;
  backend: AcpBackendId;
  /** Salted per-process 16-hex HMAC of backend + sessionId. Never raw ID. */
  sessionTag: string;
  caller: AcpReplayReadCaller;
  resource: AcpReplayReadResource;
  readReason?: AcpReplayReadReason;
  route: "passive-tail" | "full-read";
  hasLimit: boolean;
  limit?: number;
  hasBefore: boolean;
  hasAt: boolean;
  windowItems?: number;
  windowBytes?: number;
  includeTurns: boolean;
  viewOnly: boolean;
  includeAccounting: boolean;
  connectMessages: boolean;
  allowProviderWake: boolean;
  wakeDisposition: AcpReplayWakeDisposition;
  source: string;
  ownerId?: number;
  sessionGeneration?: number;
  normalizerRevision?: number;
  cancelDelivered?: boolean;
  overlayCut: string;
  overlayCount: number;
  projectionMode: AcpReplayProjectionMode;
  projectionReused: boolean;
  projectionElapsedMs: number;
  projectionVisits: number;
  entries: number;
  messages: number;
  passiveOutcome?: AcpReplayPassiveOutcome;
};

export type AcpReplayDiagnosticInput = Omit<
  AcpReplayDiagnosticEvent,
  "id" | "at" | "sessionTag" | "caller" | "resource" | "readReason"
  | "hasLimit" | "limit" | "hasBefore" | "hasAt" | "windowItems" | "windowBytes"
  | "includeTurns" | "viewOnly" | "includeAccounting" | "connectMessages"
> & {
  sessionId: string;
  scope?: Partial<AcpReplayReadScope>;
};

const CAPACITY = 512;
const RETENTION_MS = 120_000;
const MAX_OVERLAY_CUT_LENGTH = 128;

const readScopeStorage = new AsyncLocalStorage<AcpReplayReadScope>();

/**
 * Runs `fn` under an ACP replay correlation scope. Inner scopes enrich request
 * contract flags (resource, cursor/window flags) while preserving an outer
 * caller identity unless `overrideCaller` is set.
 */
export function withAcpReplayReadScope<T>(
  scope: Partial<AcpReplayReadScope>,
  fn: () => T,
  options?: { overrideCaller?: boolean },
): T {
  const outer = readScopeStorage.getStore();
  const caller = options?.overrideCaller
    ? (scope.caller ?? outer?.caller ?? "internal-direct")
    : (outer?.caller ?? scope.caller ?? "internal-direct");
  const definedScope: Partial<AcpReplayReadScope> = {};
  for (const [key, value] of Object.entries(scope) as Array<
    [keyof AcpReplayReadScope, AcpReplayReadScope[keyof AcpReplayReadScope]]
  >) {
    if (value !== undefined) {
      (definedScope as Record<string, unknown>)[key] = value;
    }
  }
  const merged: AcpReplayReadScope = {
    ...outer,
    ...definedScope,
    caller,
    // Keep a display resource already established by an outer read (e.g.
    // Connect/PWF3 history or activity/reasoning detail lookups).
    resource: scope.resource ?? outer?.resource,
  };
  return readScopeStorage.run(merged, fn);
}

export function currentAcpReplayReadScope(): AcpReplayReadScope | undefined {
  return readScopeStorage.getStore();
}

function clampNonNegativeInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function clampNonNegativeMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1_000) / 1_000;
}

function sanitizeOverlayCut(value: string): string {
  return value.length <= MAX_OVERLAY_CUT_LENGTH
    ? value
    : value.slice(0, MAX_OVERLAY_CUT_LENGTH);
}

export class AcpReplayDiagnostics {
  private readonly salt = randomBytes(32);
  private readonly ring: Array<{ event: AcpReplayDiagnosticEvent; monotonicMs: number } | undefined> =
    new Array(CAPACITY);
  private next = 0;
  private recorded = 0;
  private sequence = 0;
  private readonly byCaller: Partial<Record<AcpReplayReadCaller, number>> = {};
  private readonly byRoute: Record<"passive-tail" | "full-read", number> = {
    "passive-tail": 0,
    "full-read": 0,
  };
  private readonly byWakeDisposition: Partial<Record<AcpReplayWakeDisposition, number>> = {};
  private readonly byProjectionMode: Partial<Record<AcpReplayProjectionMode, number>> = {};
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly monotonicNow: () => number = () => performance.now(),
  ) {}

  sessionTag(backend: AcpBackendId, sessionId: string): string {
    return createHmac("sha256", this.salt)
      .update(backend)
      .update("\0")
      .update(sessionId)
      .digest("hex")
      .slice(0, 16);
  }

  shortHash(value: string): string {
    return createHmac("sha256", this.salt)
      .update(value)
      .digest("hex")
      .slice(0, 8);
  }

  record(input: AcpReplayDiagnosticInput): AcpReplayDiagnosticEvent {
    const outer = readScopeStorage.getStore();
    const scope = input.scope;
    const caller: AcpReplayReadCaller = outer?.caller ?? scope?.caller ?? "internal-direct";
    const resource: AcpReplayReadResource =
      scope?.resource ?? outer?.resource ?? (input.route === "passive-tail" ? "window" : "replay");
    const readReason = scope?.readReason ?? outer?.readReason;
    const hasLimit = Boolean(scope?.hasLimit ?? outer?.hasLimit);
    const limit = clampNonNegativeInt(scope?.limit ?? outer?.limit);
    const hasBefore = Boolean(scope?.hasBefore ?? outer?.hasBefore);
    const hasAt = Boolean(scope?.hasAt ?? outer?.hasAt);
    const windowItems = clampNonNegativeInt(scope?.windowItems ?? outer?.windowItems);
    const windowBytes = clampNonNegativeInt(scope?.windowBytes ?? outer?.windowBytes);
    const includeTurns = scope?.includeTurns ?? outer?.includeTurns ?? true;
    const viewOnly = Boolean(scope?.viewOnly ?? outer?.viewOnly);
    const includeAccounting = scope?.includeAccounting ?? outer?.includeAccounting ?? false;
    const connectMessages = Boolean(scope?.connectMessages ?? outer?.connectMessages);

    const event: AcpReplayDiagnosticEvent = {
      id: ++this.sequence,
      at: this.now(),
      backend: input.backend,
      sessionTag: this.sessionTag(input.backend, input.sessionId),
      caller,
      resource,
      ...(readReason ? { readReason } : {}),
      route: input.route,
      hasLimit,
      ...(limit !== undefined ? { limit } : {}),
      hasBefore,
      hasAt,
      ...(windowItems !== undefined ? { windowItems } : {}),
      ...(windowBytes !== undefined ? { windowBytes } : {}),
      includeTurns,
      viewOnly,
      includeAccounting,
      connectMessages,
      allowProviderWake: input.allowProviderWake,
      wakeDisposition: input.wakeDisposition,
      source: input.source,
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
      ...(input.sessionGeneration !== undefined ? { sessionGeneration: input.sessionGeneration } : {}),
      ...(input.normalizerRevision !== undefined ? { normalizerRevision: input.normalizerRevision } : {}),
      ...(input.cancelDelivered !== undefined ? { cancelDelivered: input.cancelDelivered } : {}),
      overlayCut: sanitizeOverlayCut(input.overlayCut),
      overlayCount: clampNonNegativeInt(input.overlayCount) ?? 0,
      projectionMode: input.projectionMode,
      projectionReused: input.projectionReused,
      projectionElapsedMs: clampNonNegativeMs(input.projectionElapsedMs),
      projectionVisits: clampNonNegativeInt(input.projectionVisits) ?? 0,
      entries: clampNonNegativeInt(input.entries) ?? 0,
      messages: clampNonNegativeInt(input.messages) ?? 0,
      ...(input.passiveOutcome ? { passiveOutcome: input.passiveOutcome } : {}),
    };

    this.ring[this.next] = { event, monotonicMs: this.monotonicNow() };
    this.next = (this.next + 1) % CAPACITY;
    this.recorded += 1;
    this.byCaller[caller] = (this.byCaller[caller] ?? 0) + 1;
    this.byRoute[input.route] += 1;
    this.byWakeDisposition[input.wakeDisposition] = (this.byWakeDisposition[input.wakeDisposition] ?? 0) + 1;
    this.byProjectionMode[input.projectionMode] = (this.byProjectionMode[input.projectionMode] ?? 0) + 1;
    if (input.projectionReused) {
      this.cacheHits += 1;
    } else if (input.projectionMode === "full-infer" || input.projectionMode === "overlay-merge") {
      this.cacheMisses += 1;
    }
    return event;
  }

  reset(): void {
    this.ring.fill(undefined);
    this.next = 0;
    this.recorded = 0;
    this.sequence = 0;
    for (const key of Object.keys(this.byCaller) as AcpReplayReadCaller[]) delete this.byCaller[key];
    this.byRoute["passive-tail"] = 0;
    this.byRoute["full-read"] = 0;
    for (const key of Object.keys(this.byWakeDisposition) as AcpReplayWakeDisposition[]) {
      delete this.byWakeDisposition[key];
    }
    for (const key of Object.keys(this.byProjectionMode) as AcpReplayProjectionMode[]) {
      delete this.byProjectionMode[key];
    }
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  snapshot() {
    const capturedAtMs = this.now();
    const capturedMonotonicMs = this.monotonicNow();
    const events: AcpReplayDiagnosticEvent[] = [];
    const size = Math.min(this.recorded, CAPACITY);
    for (let index = 0; index < size; index += 1) {
      const slot = this.ring[(this.next - size + index + CAPACITY) % CAPACITY];
      if (
        slot
        && slot.monotonicMs >= capturedMonotonicMs - RETENTION_MS
        && slot.monotonicMs <= capturedMonotonicMs
      ) {
        events.push({ ...slot.event });
      }
    }
    return {
      schemaVersion: 1,
      processId: process.pid,
      capturedAtMs,
      capacity: CAPACITY,
      retentionMs: RETENTION_MS,
      recorded: this.recorded,
      overwritten: Math.max(0, this.recorded - CAPACITY),
      totals: {
        byCaller: { ...this.byCaller },
        byRoute: { ...this.byRoute },
        byWakeDisposition: { ...this.byWakeDisposition },
        byProjectionMode: { ...this.byProjectionMode },
        cacheHits: this.cacheHits,
        cacheMisses: this.cacheMisses,
      },
      events,
    };
  }
}

export const acpReplayDiagnostics = new AcpReplayDiagnostics();
