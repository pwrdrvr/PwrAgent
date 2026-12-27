export const BOUNDARY_TRIPWIRE_RING_CAPACITY = 64;
const MAX_THROTTLE_KEYS = 256;
const DEFAULT_WARN_THROTTLE_MS = 1_000;
const SAFE_DETAIL_CODE_PATTERN = /^[a-z0-9:._-]{1,48}$/i;

export const BOUNDARY_TRIPWIRE_KINDS = [
  "markdown-image-literal-fallback",
  "image-protocol-fetch-escape",
  "federated-image-parts-dropped",
  "federated-agent-event-key-drift",
  "stale-read-overwrite",
  "federated-reply-field-drift",
] as const;

export type BoundaryTripwireKind = typeof BOUNDARY_TRIPWIRE_KINDS[number];

export const BOUNDARY_TRIPWIRE_SURFACES = [
  "main",
  "renderer",
] as const;

export type BoundaryTripwireSurface = typeof BOUNDARY_TRIPWIRE_SURFACES[number];

export const BOUNDARY_TRIPWIRE_REASONS = [
  "protocol-url-unmatched",
  "materialized-path-unmatched",
  "missing-ipc-bridge",
  "malformed-protocol-url",
  "sanitized-entries-dropped",
  "missing-renderer-image-parts",
  "unclassified-event-key",
  "federated-key-lost",
  "stale-page-regression",
  "cache-restore-rollback",
  "unregistered-reply-field",
  "unencodable-reply",
] as const;

export type BoundaryTripwireReason = typeof BOUNDARY_TRIPWIRE_REASONS[number];

export type BoundaryTripwireRecordInput = {
  kind: BoundaryTripwireKind;
  surface: BoundaryTripwireSurface;
  reason: BoundaryTripwireReason;
  count?: number;
  /** Static code token only (e.g. scheme kind or field name); sanitized before storage. */
  detailCode?: string;
};

export type BoundaryTripwireEvent = {
  atMs: number;
  kind: BoundaryTripwireKind;
  surface: BoundaryTripwireSurface;
  reason: BoundaryTripwireReason;
  count?: number;
  detailCode?: string;
};

export type BoundaryTripwireSnapshot = {
  version: 1;
  capacity: number;
  capturedAtMs: number;
  total: number;
  countsByKind: Record<BoundaryTripwireKind, number>;
  events: BoundaryTripwireEvent[];
};

export class BoundaryTripwireError extends Error {
  readonly event: BoundaryTripwireEvent;

  constructor(event: BoundaryTripwireEvent) {
    super(formatBoundaryTripwireEvent(event));
    this.name = "BoundaryTripwireError";
    this.event = event;
  }
}

function emptyCountsByKind(): Record<BoundaryTripwireKind, number> {
  return {
    "markdown-image-literal-fallback": 0,
    "image-protocol-fetch-escape": 0,
    "federated-image-parts-dropped": 0,
    "federated-agent-event-key-drift": 0,
    "stale-read-overwrite": 0,
    "federated-reply-field-drift": 0,
  };
}

/**
 * Accepts only short static identifier tokens. Paths, URLs, thread IDs with
 * slashes/spaces, or arbitrary text are discarded so no user content enters
 * diagnostic snapshots or logs.
 */
export function sanitizeBoundaryDetailCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return SAFE_DETAIL_CODE_PATTERN.test(raw) ? raw : "redacted";
}

export function formatBoundaryTripwireEvent(event: BoundaryTripwireEvent): string {
  const parts = [
    `kind=${event.kind}`,
    `surface=${event.surface}`,
    `reason=${event.reason}`,
    ...(event.count !== undefined ? [`count=${event.count}`] : []),
    ...(event.detailCode ? [`detail=${event.detailCode}`] : []),
  ];
  return `[pwragent:boundary-tripwire] ${parts.join(" ")}`;
}

export type BoundaryTripwireRegistryOptions = {
  now?: () => number;
  capacity?: number;
  warnThrottleMs?: number;
  strict?: boolean;
  onEvent?: (event: BoundaryTripwireEvent) => void;
  onWarn?: (formatted: string, event: BoundaryTripwireEvent) => void;
};

/**
 * Bounded, content-free, zero-timer runtime invariant tripwire recorder.
 *
 * Normal operation performs no timers, IPC, or SQLite writes: events enter a
 * fixed-capacity ring buffer with optional throttled single-line dev warnings.
 * Tests can enable strict mode (`withStrict`) so silent boundary regressions
 * fail loudly with a `BoundaryTripwireError`.
 */
export class BoundaryTripwireRegistry {
  private readonly now: () => number;
  private readonly capacity: number;
  private readonly warnThrottleMs: number;
  private readonly onEvent?: (event: BoundaryTripwireEvent) => void;
  private readonly onWarn?: (formatted: string, event: BoundaryTripwireEvent) => void;
  private readonly ring: Array<BoundaryTripwireEvent | undefined>;
  private readonly lastWarnAt = new Map<string, number>();
  private countsByKind: Record<BoundaryTripwireKind, number> = emptyCountsByKind();
  private strict: boolean;
  private strictDepth = 0;
  private nextSlot = 0;
  private ringSize = 0;
  private total = 0;

  constructor(options: BoundaryTripwireRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.capacity = Math.max(1, options.capacity ?? BOUNDARY_TRIPWIRE_RING_CAPACITY);
    this.warnThrottleMs = Math.max(0, options.warnThrottleMs ?? DEFAULT_WARN_THROTTLE_MS);
    this.strict = options.strict ?? false;
    this.onEvent = options.onEvent;
    this.onWarn = options.onWarn;
    this.ring = new Array<BoundaryTripwireEvent | undefined>(this.capacity);
  }

  record(input: BoundaryTripwireRecordInput): BoundaryTripwireEvent {
    const nowMs = Math.round(this.now());
    const normalizedCount =
      typeof input.count === "number" && Number.isFinite(input.count) && input.count >= 0
        ? Math.round(input.count)
        : undefined;
    const detailCode = sanitizeBoundaryDetailCode(input.detailCode);
    const event: BoundaryTripwireEvent = {
      atMs: nowMs,
      kind: input.kind,
      surface: input.surface,
      reason: input.reason,
      ...(normalizedCount !== undefined ? { count: normalizedCount } : {}),
      ...(detailCode ? { detailCode } : {}),
    };
    this.ring[this.nextSlot] = event;
    this.nextSlot = (this.nextSlot + 1) % this.capacity;
    this.ringSize = Math.min(this.ringSize + 1, this.capacity);
    this.total += 1;
    this.countsByKind[event.kind] += 1;
    this.onEvent?.(event);
    this.maybeWarn(event);
    if (this.isStrict()) {
      throw new BoundaryTripwireError(event);
    }
    return event;
  }

  private maybeWarn(event: BoundaryTripwireEvent): void {
    if (!this.onWarn) return;
    const key = `${event.kind}:${event.surface}:${event.reason}:${event.detailCode ?? ""}`;
    const previous = this.lastWarnAt.get(key);
    if (previous !== undefined && event.atMs >= previous && event.atMs - previous < this.warnThrottleMs) {
      return;
    }
    this.lastWarnAt.delete(key);
    if (this.lastWarnAt.size >= MAX_THROTTLE_KEYS) {
      const oldest = this.lastWarnAt.keys().next().value;
      if (oldest !== undefined) {
        this.lastWarnAt.delete(oldest);
      }
    }
    this.lastWarnAt.set(key, event.atMs);
    this.onWarn(formatBoundaryTripwireEvent(event), event);
  }

  setStrict(enabled: boolean): void {
    this.strict = enabled;
  }

  isStrict(): boolean {
    return this.strict || this.strictDepth > 0;
  }

  async withStrict<T>(fn: () => Promise<T> | T): Promise<T> {
    this.strictDepth += 1;
    try {
      return await fn();
    } finally {
      this.strictDepth -= 1;
    }
  }

  snapshot(): BoundaryTripwireSnapshot {
    const events: BoundaryTripwireEvent[] = [];
    for (let offset = 0; offset < this.ringSize; offset += 1) {
      const slot = (this.nextSlot + this.capacity - this.ringSize + offset) % this.capacity;
      const entry = this.ring[slot];
      if (entry) {
        events.push({ ...entry });
      }
    }
    return {
      version: 1,
      capacity: this.capacity,
      capturedAtMs: Math.round(this.now()),
      total: this.total,
      countsByKind: { ...this.countsByKind },
      events,
    };
  }

  clear(): void {
    this.ring.fill(undefined);
    this.lastWarnAt.clear();
    this.countsByKind = emptyCountsByKind();
    this.nextSlot = 0;
    this.ringSize = 0;
    this.total = 0;
  }
}

export const mainBoundaryTripwire = new BoundaryTripwireRegistry();
