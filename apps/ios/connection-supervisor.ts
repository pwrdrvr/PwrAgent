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
  wakeRead?: (manual?: boolean) => boolean;
};

/** One delayed read. A new network can shorten our wait, never the owner's. */
export class ReadRetry {
  private timer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private due = 0;
  private earliest = 0;
  private read?: () => void;

  get pending() { return this.read !== undefined; }
  get waitingForOwner() { return this.pending && performance.now() < this.earliest; }

  clear() {
    clearTimeout(this.timer);
    this.read = undefined;
  }

  reset() {
    this.clear();
    this.failures = 0;
  }

  private arm(delay: number) {
    clearTimeout(this.timer);
    this.due = performance.now() + delay;
    this.timer = setTimeout(() => {
      const read = this.read;
      this.read = undefined;
      read?.();
    }, Math.min(0x7fffffff, delay));
  }

  schedule(read: () => void, hint = 0, initial = 2000) {
    // An expired continuation can also request a head retry. Coalescing
    // the work must preserve the owner's wait on the first request.
    const now = performance.now();
    this.earliest = Math.max(this.pending ? this.earliest : 0, now + hint);
    this.read = read;
    this.arm(Math.max(this.earliest - now, Math.min(30000, initial * 2 ** Math.min(5, this.failures++))));
  }

  wake = (manual = false) => {
    if (!this.read) return false;
    this.failures = 0;
    const now = performance.now();
    const delay = Math.max(this.earliest - now, manual ? 0 : 1000);
    if (manual && !delay) {
      const read = this.read;
      this.clear();
      read();
    } else if (now + delay < this.due) this.arm(delay);
    return true;
  };
}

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
      else if (route.wakeRead?.(true)) continue;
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
      if (this.trailingProbe === undefined && this.routes.some(route => route.viewer)) {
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
    for (const route of this.routes) {
      if (route.state === "Offline") route.reconnect?.();
      else route.wakeRead?.();
    }
    this.drain();
  };

  private probeLive(now: number) {
    for (const route of this.routes) {
      // A link can die while its first list is still loading.
      if (route.viewer) {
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
