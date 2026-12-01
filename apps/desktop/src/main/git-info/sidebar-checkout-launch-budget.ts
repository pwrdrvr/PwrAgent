import type { AppServerBackendScope } from "@pwragent/shared/contracts/normalized-app-server";
import { getMainLogger } from "../log";

export type StackCheckoutOperation = "discovery" | "verification" | "roster-config" | "roster-list" | "roster-recheck";

export type SidebarCheckoutObservation = { id: number; backend?: AppServerBackendScope };

type Waiter = {
  observation?: SidebarCheckoutObservation;
  operation: StackCheckoutOperation;
  admit: () => void;
};

/** Reservations include jobs waiting for a process slot or resolving the executable.
 * A reservation becomes a timestamp only at spawn. Neither a delayed resolver nor
 * a fresh owner observation can reset the rolling process-wide allowance. */
export class SidebarCheckoutLaunchBudget {
  private readonly starts: { at: number; operation: StackCheckoutOperation; observation?: SidebarCheckoutObservation }[] = [];
  private readonly waiting = new Set<Waiter>();
  private reserved = 0;
  private timer?: NodeJS.Timeout;
  private lastWarning = -Infinity;

  constructor(
    private readonly capacity = 32,
    private readonly windowMs = 2_000,
    private readonly now = () => Number(process.hrtime.bigint()) / 1_000_000,
    private readonly warn = (details: object) =>
      getMainLogger("pwragent:git-info").warn("Sidebar checkout launch circuit open", details),
  ) {}

  async run<T>(
    operation: StackCheckoutOperation, signal: AbortSignal | undefined, launch: (started: () => void) => Promise<T>,
    observation?: SidebarCheckoutObservation, checkoutWaitChanged?: (waiting: boolean) => void,
  ): Promise<T> {
    signal?.throwIfAborted();
    const ready = Promise.withResolvers<void>();
    const waiter = { operation, observation, admit: ready.resolve };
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

    let reserved = true;
    try {
      signal?.throwIfAborted();
      return await launch(() => {
        this.starts.push({ at: this.now(), operation, observation });
        this.reserved--;
        reserved = false;
        this.drain();
      });
    } finally {
      if (reserved) {
        this.reserved--;
        this.drain();
      }
    }
  }

  private drain(): void {
    const now = this.now();
    while (this.starts.length && this.starts[0]!.at + this.windowMs <= now) this.starts.shift();
    for (const waiter of this.waiting) {
      if (this.starts.length + this.reserved >= this.capacity) break;
      this.waiting.delete(waiter);
      this.reserved++;
      waiter.admit();
    }
    if (!this.waiting.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (!this.starts.length || this.timer) return;
    if (now - this.lastWarning >= 30_000) {
      this.lastWarning = now;
      const startedByOperation: Partial<Record<StackCheckoutOperation, number>> = {};
      for (const { operation } of this.starts) startedByOperation[operation] = (startedByOperation[operation] ?? 0) + 1;
      const next = this.waiting.values().next().value!;
      const observations = new Set(this.starts.flatMap(start => start.observation ? [start.observation.id] : []));
      this.warn({
        source: "sidebar", purpose: "stack-checkout", capacity: this.capacity, windowMs: this.windowMs,
        startedByOperation, observations: observations.size, reserved: this.reserved,
        waitingFor: next.operation, observation: next.observation?.id, backend: next.observation?.backend,
      });
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.drain();
    }, Math.max(1, Math.ceil(this.starts[0]!.at + this.windowMs - now)));
  }
}

export const sidebarCheckoutLaunchBudget = new SidebarCheckoutLaunchBudget();
