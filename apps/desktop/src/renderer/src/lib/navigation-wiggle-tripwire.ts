import { NAVIGATION_BROWSE_MODES } from "@pwragent/shared/contracts/navigation";
import type { NavigationLoadedRows, NavigationPresentedThread } from "./navigation-loaded-rows";
import { safeNavigationDiagnosticTrigger } from "../../../shared/navigation-diagnostic-cause";

export const NAVIGATION_WIGGLE_WINDOW_MS = 2_000;
export const NAVIGATION_WIGGLE_RING_CAPACITY = 64;
export const NAVIGATION_WIGGLE_MAX_PENDING = 256;
const MAX_SUBJECT_TAGS = 4_096;
const DEV_WARN_THROTTLE_MS = 1_000;

export const NAVIGATION_WIGGLE_KINDS = [
  "subagents",
  "row",
  "children",
  "pin",
  "parent",
  "title",
  "prs",
  "directory",
] as const;

export type NavigationWiggleKind = typeof NAVIGATION_WIGGLE_KINDS[number];

export type NavigationWiggleEvent = {
  atMs: number;
  elapsedMs: number;
  kind: NavigationWiggleKind;
  subjectTag: number;
  backend?: string;
  scope?: string;
  previousValue: number;
  droppedValue: number;
  restoredValue: number;
  dropTrigger?: string;
  restoreTrigger?: string;
};

export type NavigationWiggleSnapshot = {
  version: 1;
  windowMs: number;
  capacity: number;
  capturedAtMs: number;
  total: number;
  countsByKind: Record<NavigationWiggleKind, number>;
  events: NavigationWiggleEvent[];
};

type PendingDrop = {
  atMs: number;
  kind: NavigationWiggleKind;
  subjectTag: number;
  backend?: string;
  scope?: string;
  previousValue: number;
  droppedValue: number;
  /** Ephemeral internal match key for non-numeric flips (title/parent); never exported. */
  matchToken?: string;
  dropTrigger?: string;
};

const SAFE_SCOPES = new Set<string>([...NAVIGATION_BROWSE_MODES, "snoozed", "settled"]);

function safeScopeLabel(scope: string | undefined): string | undefined {
  return scope && SAFE_SCOPES.has(scope) ? scope : undefined;
}

function ownerKey(rows: NavigationLoadedRows | undefined): string {
  const target = rows?.federationTarget;
  return target?.scope === "remote" ? `remote:${target.instanceId}` : "local";
}

function effectiveSubAgentCount(row: NavigationPresentedThread): number {
  const count = row.nativeSubAgentCount ?? row.codexNativeSubAgents?.length ?? 0;
  if (count > 0) return count;
  return row.nativeSubAgentGroupPresent ? 1 : 0;
}

function effectiveChildCount(row: NavigationPresentedThread): number {
  return row.ordinaryChildCount ?? 0;
}

function effectivePrCount(row: NavigationPresentedThread): number {
  return row.prCount ?? row.prs?.length ?? 0;
}

function emptyCountsByKind(): Record<NavigationWiggleKind, number> {
  return {
    subagents: 0,
    row: 0,
    children: 0,
    pin: 0,
    parent: 0,
    title: 0,
    prs: 0,
    directory: 0,
  };
}

function safeBackendLabel(backend: string | undefined): string | undefined {
  if (!backend) return undefined;
  if (backend === "codex" || backend === "claude") return backend;
  if (backend.startsWith("acp:") && /^[a-z0-9:_-]{4,40}$/i.test(backend)) return backend;
  return "other";
}

function isDevConsoleLoggingEnabled(): boolean {
  try {
    const env = (import.meta as unknown as { env?: { DEV?: boolean; MODE?: string } }).env;
    return Boolean(env?.DEV && env.MODE !== "test");
  } catch {
    return false;
  }
}

export type NavigationWiggleTripwireOptions = {
  now?: () => number;
  windowMs?: number;
  capacity?: number;
  maxPending?: number;
  onWiggle?: (event: NavigationWiggleEvent) => void;
};

/**
 * Bounded, content-free, zero-timer detector for sidebar "wiggle":
 * a row, directory, disclosure, pin, parent link, title, child count, or PR
 * count disappearing/dropping and reappearing/restoring within `windowMs`.
 *
 * No thread IDs, titles, paths, or prompts ever enter the recorded events.
 */
export class NavigationWiggleTripwire {
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly capacity: number;
  private readonly maxPending: number;
  private readonly onWiggle?: (event: NavigationWiggleEvent) => void;
  private readonly ring: Array<NavigationWiggleEvent | undefined>;
  private readonly pending = new Map<string, PendingDrop>();
  private readonly subjectTags = new Map<string, number>();
  private readonly lastWarnAt = new Map<string, number>();
  private countsByKind: Record<NavigationWiggleKind, number> = emptyCountsByKind();
  private nextSubjectTag = 0;
  private nextSlot = 0;
  private ringSize = 0;
  private total = 0;
  private hasObserved = false;
  private lastOwnerKey: string | undefined;
  private lastScope: string | undefined;

  constructor(options: NavigationWiggleTripwireOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.windowMs = options.windowMs ?? NAVIGATION_WIGGLE_WINDOW_MS;
    this.capacity = options.capacity ?? NAVIGATION_WIGGLE_RING_CAPACITY;
    this.maxPending = options.maxPending ?? NAVIGATION_WIGGLE_MAX_PENDING;
    this.onWiggle = options.onWiggle;
    this.ring = new Array<NavigationWiggleEvent | undefined>(this.capacity);
  }

  private subjectTagFor(key: string): number {
    const existing = this.subjectTags.get(key);
    if (existing !== undefined) return existing;
    if (this.subjectTags.size >= MAX_SUBJECT_TAGS) {
      const oldest = this.subjectTags.keys().next().value;
      if (oldest !== undefined) this.subjectTags.delete(oldest);
    }
    const tag = ++this.nextSubjectTag;
    this.subjectTags.set(key, tag);
    return tag;
  }

  private pruneExpired(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, entry] of this.pending) {
      if (entry.atMs < cutoff || entry.atMs > nowMs) {
        this.pending.delete(key);
      }
    }
    while (this.pending.size > this.maxPending) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  private recordDrop(
    pendingKey: string,
    kind: NavigationWiggleKind,
    subjectKey: string,
    backend: string | undefined,
    scope: string | undefined,
    previousValue: number,
    droppedValue: number,
    nowMs: number,
    trigger: string | undefined,
    matchToken?: string,
  ): void {
    const entry: PendingDrop = {
      atMs: nowMs,
      kind,
      subjectTag: this.subjectTagFor(subjectKey),
      backend: safeBackendLabel(backend),
      ...(scope ? { scope } : {}),
      previousValue,
      droppedValue,
      ...(matchToken !== undefined ? { matchToken } : {}),
      ...(trigger ? { dropTrigger: trigger } : {}),
    };
    this.pending.delete(pendingKey);
    this.pending.set(pendingKey, entry);
    if (this.pending.size > this.maxPending) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
  }

  private emitWiggle(entry: PendingDrop, restoredValue: number, nowMs: number, restoreTrigger: string | undefined): void {
    const elapsedMs = Math.max(0, Math.round(nowMs - entry.atMs));
    const event: NavigationWiggleEvent = {
      atMs: Math.round(nowMs),
      elapsedMs,
      kind: entry.kind,
      subjectTag: entry.subjectTag,
      ...(entry.backend ? { backend: entry.backend } : {}),
      ...(entry.scope ? { scope: entry.scope } : {}),
      previousValue: entry.previousValue,
      droppedValue: entry.droppedValue,
      restoredValue,
      ...(entry.dropTrigger ? { dropTrigger: entry.dropTrigger } : {}),
      ...(restoreTrigger ? { restoreTrigger } : {}),
    };
    this.ring[this.nextSlot] = event;
    this.nextSlot = (this.nextSlot + 1) % this.capacity;
    this.ringSize = Math.min(this.ringSize + 1, this.capacity);
    this.total += 1;
    this.countsByKind[event.kind] += 1;
    this.onWiggle?.(event);
  }

  private checkNumericTransition(
    kind: NavigationWiggleKind,
    subjectKey: string,
    backend: string | undefined,
    scope: string | undefined,
    previousValue: number,
    nextValue: number,
    nowMs: number,
    trigger: string | undefined,
  ): void {
    if (previousValue === nextValue) return;
    const pendingKey = `${kind}:${subjectKey}`;
    if (nextValue < previousValue) {
      this.recordDrop(pendingKey, kind, subjectKey, backend, scope, previousValue, nextValue, nowMs, trigger);
      return;
    }
    const prior = this.pending.get(pendingKey);
    if (prior && nowMs >= prior.atMs && nowMs - prior.atMs <= this.windowMs && nextValue > prior.droppedValue) {
      this.pending.delete(pendingKey);
      this.emitWiggle(prior, nextValue, nowMs, trigger);
    }
  }

  private checkTokenFlip(
    kind: "parent" | "title",
    subjectKey: string,
    backend: string | undefined,
    scope: string | undefined,
    previousToken: string | undefined,
    nextToken: string | undefined,
    nowMs: number,
    trigger: string | undefined,
  ): void {
    if (previousToken === nextToken) return;
    const pendingKey = `${kind}:${subjectKey}`;
    const prior = this.pending.get(pendingKey);
    if (prior && nowMs >= prior.atMs && nowMs - prior.atMs <= this.windowMs && nextToken === prior.matchToken) {
      this.pending.delete(pendingKey);
      this.emitWiggle(prior, 1, nowMs, trigger);
      return;
    }
    if (previousToken !== undefined) {
      this.recordDrop(
        pendingKey,
        kind,
        subjectKey,
        backend,
        scope,
        1,
        nextToken === undefined ? 0 : 1,
        nowMs,
        trigger,
        previousToken,
      );
    }
  }

  observeLoadedRows(
    previous: NavigationLoadedRows | undefined,
    next: NavigationLoadedRows,
    rawTrigger?: string,
    rawScope?: string,
  ): void {
    const nextOwner = ownerKey(next);
    const scope = safeScopeLabel(rawScope);
    if (
      !previous
      || ownerKey(previous) !== nextOwner
      || (this.hasObserved && (this.lastOwnerKey !== nextOwner || this.lastScope !== scope))
    ) {
      this.pending.clear();
      this.hasObserved = true;
      this.lastOwnerKey = nextOwner;
      this.lastScope = scope;
      return;
    }
    this.hasObserved = true;
    this.lastOwnerKey = nextOwner;
    this.lastScope = scope;
    if (previous === next) return;

    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const trigger = safeNavigationDiagnosticTrigger(rawTrigger);

    // 1. Thread rows: disappearance, reappearance, and field drops/restores.
    for (const [key, prevRow] of previous.threadRows) {
      const nextRow = next.threadRows.get(key);
      if (!nextRow) {
        this.recordDrop(`row:${key}`, "row", key, prevRow.source, scope, 1, 0, nowMs, trigger);
        continue;
      }
      if (prevRow === nextRow) continue;
      this.checkNumericTransition("subagents", key, nextRow.source, scope, effectiveSubAgentCount(prevRow), effectiveSubAgentCount(nextRow), nowMs, trigger);
      this.checkNumericTransition("children", key, nextRow.source, scope, effectiveChildCount(prevRow), effectiveChildCount(nextRow), nowMs, trigger);
      this.checkNumericTransition("pin", key, nextRow.source, scope, prevRow.pinnedRank ? 1 : 0, nextRow.pinnedRank ? 1 : 0, nowMs, trigger);
      this.checkNumericTransition("prs", key, nextRow.source, scope, effectivePrCount(prevRow), effectivePrCount(nextRow), nowMs, trigger);
      this.checkTokenFlip("parent", key, nextRow.source, scope, prevRow.parentThreadId, nextRow.parentThreadId, nowMs, trigger);
      this.checkTokenFlip(
        "title",
        key,
        nextRow.source,
        scope,
        `${prevRow.titleSource}:${prevRow.title}`,
        `${nextRow.titleSource}:${nextRow.title}`,
        nowMs,
        trigger,
      );
    }
    for (const [key, nextRow] of next.threadRows) {
      if (previous.threadRows.has(key)) continue;
      const prior = this.pending.get(`row:${key}`);
      if (prior && nowMs >= prior.atMs && nowMs - prior.atMs <= this.windowMs) {
        this.pending.delete(`row:${key}`);
        this.emitWiggle(prior, 1, nowMs, trigger);
      } else {
        // Also check sub-agents if a row was recreated freshly right after dropping.
        const priorSub = this.pending.get(`subagents:${key}`);
        const count = effectiveSubAgentCount(nextRow);
        if (priorSub && nowMs >= priorSub.atMs && nowMs - priorSub.atMs <= this.windowMs && count > priorSub.droppedValue) {
          this.pending.delete(`subagents:${key}`);
          this.emitWiggle(priorSub, count, nowMs, trigger);
        }
      }
    }

    // 2. Directory rows: disappearance and reappearance.
    for (const [key] of previous.directoryRows) {
      if (!next.directoryRows.has(key)) {
        this.recordDrop(`directory:${key}`, "directory", `dir:${key}`, undefined, scope, 1, 0, nowMs, trigger);
      }
    }
    for (const [key] of next.directoryRows) {
      if (previous.directoryRows.has(key)) continue;
      const prior = this.pending.get(`directory:${key}`);
      if (prior && nowMs >= prior.atMs && nowMs - prior.atMs <= this.windowMs) {
        this.pending.delete(`directory:${key}`);
        this.emitWiggle(prior, 1, nowMs, trigger);
      }
    }
  }

  /** Exposed only for unit tests verifying bounded pending-drop retention. */
  pendingCount(): number {
    return this.pending.size;
  }

  snapshot(): NavigationWiggleSnapshot {
    const events: NavigationWiggleEvent[] = [];
    for (let offset = 0; offset < this.ringSize; offset += 1) {
      const slot = (this.nextSlot + this.capacity - this.ringSize + offset) % this.capacity;
      const entry = this.ring[slot];
      if (entry) events.push({ ...entry });
    }
    return {
      version: 1,
      windowMs: this.windowMs,
      capacity: this.capacity,
      capturedAtMs: Math.round(this.now()),
      total: this.total,
      countsByKind: { ...this.countsByKind },
      events,
    };
  }

  clear(): void {
    this.ring.fill(undefined);
    this.pending.clear();
    this.lastWarnAt.clear();
    this.countsByKind = emptyCountsByKind();
    this.nextSlot = 0;
    this.ringSize = 0;
    this.total = 0;
    this.hasObserved = false;
    this.lastOwnerKey = undefined;
    this.lastScope = undefined;
  }

  warnIfDev(event: NavigationWiggleEvent): void {
    if (!isDevConsoleLoggingEnabled()) return;
    const key = `${event.kind}:${event.subjectTag}`;
    const previous = this.lastWarnAt.get(key);
    if (previous !== undefined && event.atMs - previous < DEV_WARN_THROTTLE_MS) return;
    if (this.lastWarnAt.size >= MAX_SUBJECT_TAGS) {
      const oldest = this.lastWarnAt.keys().next().value;
      if (oldest !== undefined) this.lastWarnAt.delete(oldest);
    }
    this.lastWarnAt.set(key, event.atMs);
    console.warn("[pwragent:navigation-wiggle]", event);
  }
}

export const navigationWiggleTripwire = new NavigationWiggleTripwire({
  onWiggle: (event) => {
    navigationWiggleTripwire.warnIfDev(event);
  },
});

export function observeNavigationLoadedRowWiggles(
  previous: NavigationLoadedRows | undefined,
  next: NavigationLoadedRows,
  trigger?: string,
  scope?: string,
): void {
  navigationWiggleTripwire.observeLoadedRows(previous, next, trigger, scope);
}

const WIGGLE_GLOBAL_KEY = "__pwragentNavigationWiggles";
const wiggleConsoleView = Object.freeze({
  snapshot: () => navigationWiggleTripwire.snapshot(),
  clear: () => { navigationWiggleTripwire.clear(); },
});

// Fixed diagnostic-only surface; exposes only content-free numeric/scalar wiggle telemetry.
if (typeof globalThis !== "undefined") {
  Object.defineProperty(globalThis, WIGGLE_GLOBAL_KEY, {
    value: wiggleConsoleView,
    configurable: true,
    writable: false,
  });
}
