/** Pending cleanups routed at once; past this the oldest route is dropped. */
export const ARCHIVE_BATCH_ROUTE_LIMIT = 1024;

/** How long a bulk archive whose archiving has finished waits without hearing
 * about any of its cleanups before it gives up on the rest. */
export const ARCHIVE_BATCH_IDLE_TIMEOUT_MS = 10 * 60_000;

type Abandonable = {
  /** The cleanup's result will not reach this reporter. */
  cleanupAbandoned?: (key: string) => void;
};

type Timer = ReturnType<typeof setTimeout>;

/**
 * Which bulk archive's reporter hears each pending cleanup's completion, by
 * the cleanup context key. A completion that never arrives (an owner
 * restart) must neither keep its route forever nor hold its action open
 * forever, so a route is given up on in two ways, and its reporter is told
 * each time:
 *
 * - past `limit` routes, the oldest is dropped;
 * - once `watch` says a batch has finished archiving, a batch that hears
 *   nothing about its cleanups for `idleTimeoutMs` gives up on the rest.
 */
export class ArchiveBatchRoutes<Reporter extends Abandonable> {
  private readonly routes = new Map<string, Reporter>();
  private readonly idle = new Map<Reporter, Timer>();
  private readonly limit: number;
  private readonly idleTimeoutMs: number;

  constructor(options: { limit?: number; idleTimeoutMs?: number } = {}) {
    this.limit = options.limit ?? ARCHIVE_BATCH_ROUTE_LIMIT;
    this.idleTimeoutMs = options.idleTimeoutMs ?? ARCHIVE_BATCH_IDLE_TIMEOUT_MS;
  }

  /** Route the cleanup at `key` to `reporter`. */
  bind(key: string, reporter: Reporter): void {
    this.routes.set(key, reporter);
    if (this.routes.size > this.limit) this.abandon(this.routes.keys().next().value!);
  }

  /** The reporter for a completion, now unrouted. Hearing from a batch
   * postpones its idle timeout. */
  take(key: string): Reporter | undefined {
    const reporter = this.routes.get(key);
    if (!reporter) return undefined;
    this.routes.delete(key);
    if (this.idle.has(reporter)) this.arm(reporter);
    return reporter;
  }

  /** No completion will come for `key`: its archive never started. */
  release(key: string): void {
    this.routes.delete(key);
  }

  /** An owner is still working through its cleanup queue. Every archive
   * shares that queue, so a batch's cleanups can wait behind another's:
   * each watched batch waits on. */
  touchAll(): void {
    for (const reporter of [...this.idle.keys()]) this.arm(reporter);
  }

  /** `reporter`'s batch has finished archiving. From now on, its cleanups
   * that go unheard for the idle timeout are given up on. */
  watch(reporter: Reporter): void {
    let routed = false;
    for (const value of this.routes.values()) {
      if (value === reporter) { routed = true; break; }
    }
    // Nothing left to hear about: hold no timer, and no reporter, for it.
    if (routed) this.arm(reporter);
  }

  /** Stop every idle timeout; the routes' reporters hear nothing more. */
  dispose(): void {
    for (const timer of this.idle.values()) clearTimeout(timer);
    this.idle.clear();
  }

  private arm(reporter: Reporter): void {
    clearTimeout(this.idle.get(reporter));
    this.idle.set(reporter, setTimeout(() => {
      this.idle.delete(reporter);
      for (const [key, routed] of this.routes) {
        if (routed === reporter) this.abandon(key);
      }
    }, this.idleTimeoutMs));
  }

  private abandon(key: string): void {
    const reporter = this.routes.get(key);
    this.routes.delete(key);
    reporter?.cleanupAbandoned?.(key);
  }
}
