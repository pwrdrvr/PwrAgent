// A successful handshake alone says nothing about a flapping route. Count
// stability from the first applied snapshot and never reset it on updates.
export class RetrySchedule {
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

type Route = {
  state: string;
  issue?: string;
  viewer?: { dashboard: boolean; checkLiveness(): void };
  reconnect?: () => void;
  /** Dial again after a refusal. Only coming back to the app asks for that. */
  retry?: () => void;
  /** Give up the connection, and dial again only when told to. */
  drop?: () => void;
  load?: () => Promise<void>;
};

/** How long a hidden app keeps its connections. Its content stays either way. */
export const hiddenGrace = 5000;

// One outstanding recheck per dashboard. A read returning a head is not
// enough: the owner settles after the associated range and feed are ready.
export class DashboardRecheck {
  private readonly waiting = new Set<Route>();
  private readonly observers = new Set<(pending: boolean) => void>();
  private request?: ReturnType<typeof Promise.withResolvers<void>>;

  constructor(private readonly signal: AbortSignal, private readonly routes: Route[]) {
    signal.addEventListener("abort", () => {
      this.finish();
      this.observers.clear();
    }, { once: true });
  }

  get pending() { return !!this.request; }

  subscribe(observer: (pending: boolean) => void) {
    if (!this.signal.aborted) this.observers.add(observer);
    observer(this.pending);
    return () => { this.observers.delete(observer); };
  }

  run = () => {
    if (this.request) return this.request.promise;
    if (this.signal.aborted || document.hidden) return Promise.resolve();
    const request = this.request = Promise.withResolvers<void>();
    for (const route of this.routes) {
      if (route.load || route.reconnect || route.state === "Connecting") this.waiting.add(route);
    }
    for (const observer of this.observers) observer(true);
    for (const route of this.waiting) {
      if (route.reconnect) route.reconnect();
      // A failed private page can leave an issue while still catching up.
      // Otherwise a connecting route already has a read under way.
      else if (route.state === "Live" || route.issue) void route.load?.();
    }
    if (!this.waiting.size) this.finish();
    return request.promise;
  };

  settle(route: Route) {
    if (this.waiting.delete(route) && !this.waiting.size) this.finish();
  }

  private finish() {
    if (!this.request) return;
    this.waiting.clear();
    this.request.resolve();
    this.request = undefined;
    for (const observer of this.observers) observer(false);
  }
}

// All dial sources share the same admission budget. An offline device can
// queue at most once because reconnect consumes its callback before enqueue.
export class DashboardSupervisor {
  private pending: Array<() => Promise<void>> = [];
  private running = 0;
  readonly recheck: DashboardRecheck;
  private readonly probes = new WeakMap<Route, number>();
  private lastWake = -Infinity;
  private trailingProbe?: ReturnType<typeof setTimeout>;
  private suspend?: ReturnType<typeof setTimeout>;
  hiddenAt?: number;

  constructor(private readonly signal: AbortSignal, private readonly routes: Route[]) {
    this.recheck = new DashboardRecheck(signal, routes);
    window.addEventListener("online", this.wake);
    window.addEventListener("pwragent-network-change", this.wake);
    signal.addEventListener("abort", () => {
      clearTimeout(this.suspend);
      clearTimeout(this.trailingProbe);
      this.pending.length = 0;
      window.removeEventListener("online", this.wake);
      window.removeEventListener("pwragent-network-change", this.wake);
    }, { once: true });
  }

  enqueue(dial: () => Promise<void>) {
    if (this.signal.aborted) return;
    this.pending.push(dial);
    this.drain();
  }

  private drain() {
    while (this.pending.length && this.running < 4 && !this.signal.aborted && !document.hidden) {
      const dial = this.pending.shift()!;
      this.running++;
      void dial().finally(() => {
        this.running--;
        this.drain();
      });
    }
  }

  private wake = () => {
    if (this.signal.aborted || document.hidden || this.hiddenAt !== undefined) return;
    const now = Date.now();
    const elapsed = now - this.lastWake;
    if (elapsed >= 0 && elapsed < 500) {
      // The first PONG may predate the final path change. Check once
      // more at the end of the window without repeating offline retries.
      if (this.trailingProbe === undefined && this.routes.some(route => route.state === "Live")) {
        this.trailingProbe = setTimeout(() => {
          this.trailingProbe = undefined;
          if (!document.hidden && this.hiddenAt === undefined) this.probeLive(Date.now());
        }, 500 - elapsed);
      }
      return;
    }
    clearTimeout(this.trailingProbe);
    this.trailingProbe = undefined;
    this.lastWake = now;
    this.probeLive(now);
    for (const route of this.routes) if (route.state === "Offline") route.reconnect?.();
    this.drain();
  };

  private probeLive(now: number) {
    for (const route of this.routes) {
      if (route.state === "Live" && route.viewer) {
        this.probes.set(route, now);
        route.viewer.checkLiveness();
      }
    }
  }

  // A path change may arrive before a dead socket is detected. Allow
  // exactly one prompt redial in the probe window, preserving backoff.
  consumeWake(route: Route) {
    const start = this.probes.get(route);
    this.probes.delete(route);
    if (start === undefined) return false;
    const elapsed = Date.now() - start;
    return elapsed >= 0 && elapsed <= 4000;
  }

  /** Keep every connection for a short absence. Then drop them and wait. */
  hide() {
    if (this.hiddenAt !== undefined) return;
    this.hiddenAt = Date.now();
    this.suspend = setTimeout(this.drop, hiddenGrace);
  }

  private drop = () => { for (const route of this.routes) route.drop?.(); };

  // Recheck elapsed time on return because WebKit may suspend JS timers. A
  // socket from before a longer absence can look open and be dead.
  resume() {
    if (this.hiddenAt !== undefined) {
      const elapsed = Date.now() - this.hiddenAt;
      clearTimeout(this.suspend);
      if (elapsed < 0 || elapsed >= hiddenGrace) this.drop();
      this.hiddenAt = undefined;
      this.lastWake = -Infinity;
      this.wake();
      for (const route of this.routes) route.retry?.();
    }
    // Interactive sign-in hides the page without arming hide(). Retry timers
    // can still have enqueued work while WebKit was hidden.
    this.drain();
  }
}
