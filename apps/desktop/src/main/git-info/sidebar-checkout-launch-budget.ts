import type { AppServerBackendScope } from "@pwragent/shared/contracts/normalized-app-server";
import { getMainLogger } from "../log";

export type StackCheckoutOperation = "discovery" | "verification" | "roster-config" | "roster-list" | "roster-recheck";

export type SidebarCheckoutObservation = { id: number; backend?: AppServerBackendScope };

export type CheckoutPathClass = "root" | "subdirectory" | "unclassified";
type LaunchSite = { cwd: string; pathClass: CheckoutPathClass };
type Launch = {
  site?: LaunchSite;
  observation?: SidebarCheckoutObservation;
  operation: StackCheckoutOperation;
};
type Waiter = Launch & { queuedAt: number; admit: () => void };

const WARNING_INTERVAL_MS = 30_000;

function busiestLaunchGroup(starts: Launch[], reservations: Iterable<Launch>) {
  type Group = {
    observation?: number; backend?: AppServerBackendScope; operation: StackCheckoutOperation;
    pathClass: CheckoutPathClass; starts: number; reserved: number; cwds: Set<string>;
  };
  const groups = new Map<string, Group>();
  let busiest: Group | undefined;
  const count = ({ observation, operation, site }: Launch, phase: "starts" | "reserved") => {
    const pathClass = site?.pathClass ?? "unclassified";
    const key = JSON.stringify([observation?.id, operation, pathClass]);
    let group = groups.get(key);
    if (!group) {
      group = {
        observation: observation?.id, backend: observation?.backend, operation, pathClass,
        starts: 0, reserved: 0, cwds: new Set(),
      };
      groups.set(key, group);
    }
    group[phase]++;
    if (site) group.cwds.add(site.cwd);
    if (!busiest || group.starts + group.reserved > busiest.starts + busiest.reserved) busiest = group;
  };
  for (const start of starts) count(start, "starts");
  for (const reservation of reservations) count(reservation, "reserved");
  if (!busiest) return undefined;
  const { cwds, ...fields } = busiest;
  return { ...fields, distinctCwds: cwds.size };
}

/** Reservations include jobs waiting for a process slot or resolving the executable.
 * A reservation becomes a timestamp only at spawn. Neither a delayed resolver nor
 * a fresh owner observation can reset the rolling process-wide allowance. */
export class SidebarCheckoutLaunchBudget {
  private readonly starts: (Launch & { at: number })[] = [];
  private readonly waiting = new Set<Waiter>();
  private readonly reserved = new Set<Waiter>();
  private readonly volume = new WeakMap<SidebarCheckoutObservation, {
    since: number; starts: number; byOperation: Partial<Record<StackCheckoutOperation, number>>;
    byPathClass: Partial<Record<CheckoutPathClass, number>>; cwds: Set<string>;
  }>();
  private lastVolumeWarning = -Infinity;
  private wakeAt?: number;
  private timer?: NodeJS.Timeout;
  private lastWarning = -Infinity;

  constructor(
    private readonly capacity = 32,
    private readonly windowMs = 2_000,
    private readonly now = () => Number(process.hrtime.bigint()) / 1_000_000,
    private readonly warn = (details: Record<string, unknown>) => getMainLogger("pwragent:git-info").warn(
      details.reason === "observation-volume" ? "High sidebar checkout launch count" : "Sidebar checkout launch circuit open", details,
    ),
  ) {}

  async run<T>(
    operation: StackCheckoutOperation, signal: AbortSignal | undefined, launch: (started: () => void) => Promise<T>,
    observation?: SidebarCheckoutObservation, checkoutWaitChanged?: (waiting: boolean) => void, site?: LaunchSite,
  ): Promise<T> {
    signal?.throwIfAborted();
    const ready = Promise.withResolvers<void>();
    const waiter = { operation, observation, site, queuedAt: this.now(), admit: ready.resolve };
    const abort = () => {
      if (this.waiting.delete(waiter)) {
        ready.reject(signal?.reason);
        this.drain();
      }
    };
    this.waiting.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    this.drain();
    const waiting = this.waiting.has(waiter);
    if (waiting) checkoutWaitChanged?.(true);
    try {
      await ready.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (waiting) checkoutWaitChanged?.(false);
    }

    try {
      signal?.throwIfAborted();
      return await launch(() => {
        if (!this.reserved.delete(waiter)) return;
        const at = this.now();
        this.starts.push({ at, operation, observation, site });
        if (observation) this.recordVolume(observation, operation, site, at);
        this.drain();
      });
    } finally {
      if (this.reserved.delete(waiter)) this.drain();
    }
  }

  private recordVolume(observation: SidebarCheckoutObservation, operation: StackCheckoutOperation, site: LaunchSite | undefined, now: number): void {
    const pathClass = site?.pathClass ?? "unclassified";
    let counts = this.volume.get(observation);
    if (!counts) {
      counts = { since: now, starts: 0, byOperation: {}, byPathClass: {}, cwds: new Set() };
      this.volume.set(observation, counts);
    }
    counts.starts++;
    // Keep an exact count for a small inventory and a lower bound beyond it.
    if (site && counts.cwds.size <= this.capacity) counts.cwds.add(site.cwd);
    counts.byOperation[operation] = (counts.byOperation[operation] ?? 0) + 1;
    counts.byPathClass[pathClass] = (counts.byPathClass[pathClass] ?? 0) + 1;
    if (counts.starts <= this.capacity || now - this.lastVolumeWarning < WARNING_INTERVAL_MS) return;
    this.lastVolumeWarning = now;
    this.warn({
      reason: "observation-volume", source: "sidebar", purpose: "stack-checkout", observation: observation.id, backend: observation.backend,
      observationStarts: counts.starts, sinceFirstStartMs: Math.round(now - counts.since), distinctCwdsAtLeast: counts.cwds.size,
      byOperation: { ...counts.byOperation }, byPathClass: { ...counts.byPathClass },
    });
  }

  private drain(): void {
    const now = this.now();
    while (this.starts.length && this.starts[0]!.at + this.windowMs <= now) this.starts.shift();
    for (const waiter of this.waiting) {
      if (this.starts.length + this.reserved.size >= this.capacity) break;
      this.waiting.delete(waiter);
      this.reserved.add(waiter);
      waiter.admit();
    }
    if (!this.waiting.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.wakeAt = undefined;
      return;
    }
    if (now - this.lastWarning >= WARNING_INTERVAL_MS) {
      this.lastWarning = now;
      const startedByOperation: Partial<Record<StackCheckoutOperation, number>> = {};
      for (const { operation } of this.starts) startedByOperation[operation] = (startedByOperation[operation] ?? 0) + 1;
      const next = this.waiting.values().next().value!;
      const observations = new Set(this.starts.flatMap(start => start.observation ? [start.observation.id] : []));
      this.warn({
        source: "sidebar", purpose: "stack-checkout", capacity: this.capacity, windowMs: this.windowMs,
        startedByOperation, startedObservations: observations.size, reserved: this.reserved.size, windowStarts: this.starts.length,
        waiting: this.waiting.size, oldestWaitMs: Math.round(now - next.queuedAt), busiest: busiestLaunchGroup(this.starts, this.reserved),
        waitingFor: next.operation, waitingObservation: next.observation?.id, waitingBackend: next.observation?.backend,
      });
    }
    const nextExpiry = this.starts.length ? this.starts[0]!.at + this.windowMs : Infinity;
    const wakeAt = Math.min(nextExpiry, this.lastWarning + WARNING_INTERVAL_MS);
    if (this.wakeAt === wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = wakeAt;
    this.timer = setTimeout(() => {
      this.wakeAt = undefined;
      this.timer = undefined;
      this.drain();
    }, Math.max(1, Math.ceil(wakeAt - now)));
  }
}

export const sidebarCheckoutLaunchBudget = new SidebarCheckoutLaunchBudget();
