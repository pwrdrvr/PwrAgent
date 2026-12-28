// A successful handshake alone says nothing about a flapping route. Count
// stability from the first applied snapshot and never reset it on updates.
class RetrySchedule {
  private failures = 0;
  private liveSince?: number;

  applied() {
    this.liveSince ??= Date.now();
  }

  /** The network is another one now, so earlier failures say nothing about it. */
  forget() { this.failures = 0; }

  failed() {
    if (this.liveSince !== undefined && Date.now() - this.liveSince >= 10000) this.failures = 0;
    this.liveSince = undefined;
    const ceiling = Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5));
    this.failures++;
    return Math.floor(ceiling * (1 + Math.random()) / 2);
  }
}

type State<V> = { kind: "ready"; viewer: V } | { kind: "offline" | "connecting" | "signin" | "removed" | "legacy" };

/** One authenticated gateway, one retry budget. Detail screens borrow a
 * connection. Only its owner dials it or decides whether it is still live. */
export class ViewerRoute<V> {
  readonly schedule = new RetrySchedule();
  // An older gateway can run just one subscription per connection. Preserve
  // its separate detail dial during an outage until a newer session confirms
  // multiplexing. A revoked pairing never falls back to another dial.
  private legacy = false;
  shared() { return this.legacy ? undefined : this; }

  private current: State<V> = { kind: "connecting" };
  private readonly observers = new Set<(state: State<V>) => void>();

  state() { return this.current; }

  publish(next: State<V>) {
    if (this.current.kind === next.kind
      && (next.kind !== "ready" || this.current.kind === "ready" && next.viewer === this.current.viewer)) return;
    if (next.kind === "legacy") this.legacy = true;
    else if (next.kind === "ready" || next.kind === "removed") this.legacy = false;
    this.current = next;
    for (const observer of this.observers) {
      if (this.current !== next) break;
      observer(next);
    }
  }

  observe(signal: AbortSignal, observer: (state: State<V>) => void) {
    if (signal.aborted) return;
    this.observers.add(observer);
    signal.addEventListener("abort", () => this.observers.delete(observer), { once: true });
    observer(this.current);
  }
}
