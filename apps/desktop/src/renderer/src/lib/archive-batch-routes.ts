/** How long a bulk archive whose archiving has finished waits without hearing
 * about its cleanups, or about any work in the owner's queue, before it gives
 * up on the rest. */
export const ARCHIVE_BATCH_IDLE_TIMEOUT_MS = 10 * 60_000;

type Abandonable = {
  /** The cleanup's result will not reach this reporter. */
  cleanupAbandoned?: (key: string) => void;
};

type Timer = ReturnType<typeof setTimeout>;

/**
 * Which bulk archives' reporters hear each pending cleanup's completion, by
 * the cleanup context key. A route lives until its completion arrives, its
 * archive turns out not to need one, or its batch gives up on it.
 *
 * Several batches can wait on one cleanup: archiving a thread whose cleanup
 * is still queued answers pending, and the owner sends that cleanup's one
 * completion for every request. Each waiting batch hears it.
 *
 * A completion that never arrives (an owner restart) must not hold its batch
 * open forever. Once `watch` says a batch has finished archiving, a batch
 * that hears nothing for the idle timeout gives up on the rest, and its
 * reporter is told for each one. That timeout, not a count, is what bounds
 * the routes: a large archive keeps every route until its result arrives.
 */
export class ArchiveBatchRoutes<Reporter extends Abandonable> {
  private readonly routes = new Map<string, Set<Reporter>>();
  /** Each reporter's routed keys, so a batch finds its own cleanups without
   * visiting every other batch's. */
  private readonly keys = new Map<Reporter, Set<string>>();
  private readonly idle = new Map<Reporter, Timer>();
  private readonly idleTimeoutMs: number;

  constructor(options: { idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? ARCHIVE_BATCH_IDLE_TIMEOUT_MS;
  }

  /** Route the cleanup at `key` to `reporter` as well. */
  bind(key: string, reporter: Reporter): void {
    let reporters = this.routes.get(key);
    if (!reporters) this.routes.set(key, reporters = new Set());
    reporters.add(reporter);
    let keys = this.keys.get(reporter);
    if (!keys) this.keys.set(reporter, keys = new Set());
    keys.add(key);
  }

  /** Every reporter waiting on a completion, now unrouted. Hearing from a
   * batch postpones its idle timeout; a batch with nothing left to hear
   * about holds no timer. */
  take(key: string): readonly Reporter[] {
    const reporters = this.routes.get(key);
    if (!reporters) return [];
    this.routes.delete(key);
    for (const reporter of reporters) {
      this.forget(key, reporter);
      if (!this.idle.has(reporter)) continue;
      if (this.keys.has(reporter)) this.arm(reporter);
      else {
        clearTimeout(this.idle.get(reporter));
        this.idle.delete(reporter);
      }
    }
    return [...reporters];
  }

  /** `reporter` will hear no completion for `key`: its archive did not start
   * a cleanup. Other batches waiting on the key keep their routes. */
  release(key: string, reporter: Reporter): void {
    const reporters = this.routes.get(key);
    if (!reporters?.delete(reporter)) return;
    if (reporters.size === 0) this.routes.delete(key);
    this.forget(key, reporter);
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
    // Nothing left to hear about: hold no timer, and no reporter, for it.
    if (this.keys.has(reporter)) this.arm(reporter);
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
      for (const key of [...this.keys.get(reporter) ?? []]) {
        this.release(key, reporter);
        reporter.cleanupAbandoned?.(key);
      }
    }, this.idleTimeoutMs));
  }

  /** Drop `key` from `reporter`'s own keys, and the reporter once it has none. */
  private forget(key: string, reporter: Reporter): void {
    const keys = this.keys.get(reporter);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) this.keys.delete(reporter);
  }
}
