import { getMainLogger } from "../log";

export type GitReadRequest = {
  /** Folder registration has just verified this path on disk. */
  validatedDirectory?: boolean;
  userAction?: boolean;
  selected?: boolean;
  caller?: string;
};

/** One allowance for the process, not one per directory, window, or client. */
export class GitUserRefreshBudget {
  private tokens = 10;
  private updatedAt: number;
  private lastErrorAt = -Infinity;
  private denied = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly report: (details: object) => void = (details) =>
      getMainLogger("pwragent:git-info").error("Git user refresh budget exhausted", details),
  ) {
    this.updatedAt = now();
  }

  tryTake(key: string, caller?: string): boolean {
    const now = Math.max(this.updatedAt, this.now());
    this.tokens = Math.min(10, this.tokens + (now - this.updatedAt) / 1_000);
    this.updatedAt = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    this.denied += 1;
    // A bad caller must not turn its read storm into a logging storm.
    if (now - this.lastErrorAt >= 10_000) {
      this.report({ directory: key, caller, denied: this.denied, capacity: 10, refillPerSecond: 1 });
      this.lastErrorAt = now;
      this.denied = 0;
    }
    return false;
  }
}

const userRefreshBudget = new GitUserRefreshBudget();

type Entry<T> = { expiresAt: number } & (
  | { failed: false; value: T }
  | { failed: true; error: unknown }
);

/** No I/O before this cache's decision. Undefined is a cacheable result too. */
export class GitReadCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly pending = new Map<string, Promise<T>>();
  private readonly now: () => number;
  private readonly keysByGroup = new Map<string, Set<string>>();

  constructor(private readonly options: {
    ttlMs: number;
    ttlFor?: (value: T, key: string) => number;
    now?: () => number;
    budget?: GitUserRefreshBudget;
    maxEntries?: number;
    groupBy?: (key: string) => string;
  }) {
    this.now = options.now ?? (() => performance.now());
  }

  private readCompleted(key: string): Promise<T> | undefined {
    const cached = this.entries.get(key);
    if (!cached || cached.expiresAt <= this.now()) return undefined;
    return cached.failed ? Promise.reject(cached.error) : Promise.resolve(cached.value);
  }

  /** Join an existing read without admitting a new load. */
  readExisting(key: string): Promise<T> | undefined {
    return this.pending.get(key) ?? this.readCompleted(key);
  }

  /** Discard just the contradicted observation, leaving any newer load intact. */
  discardValue(key: string, value: T): void {
    const entry = this.entries.get(key);
    if (!entry || entry.failed || entry.value !== value) return;
    this.entries.delete(key);
    if (!this.pending.has(key)) this.unindex(key);
  }

  /** Serve the last observation immediately and coalesce any refresh in the background. */
  readInBackground(key: string, load: () => Promise<T>): T | undefined {
    const cached = this.entries.get(key);
    if (!cached || cached.expiresAt <= this.now()) {
      void this.read(key, load).catch(() => {});
    }
    return cached?.failed === false ? cached.value : undefined;
  }

  /** Publish a prepared observation with its original lifetime. */
  prime(key: string, value: T, observedAt: number): void {
    const now = this.now();
    const expiresAt = observedAt + (this.options.ttlFor?.(value, key) ?? this.options.ttlMs);
    if (expiresAt <= now || this.pending.has(key) || (this.entries.get(key)?.expiresAt ?? -Infinity) > now) return;
    this.index(key);
    this.remember(key, { failed: false, value, expiresAt });
  }

  read(
    key: string,
    // Nested caches receive the admitted decision, never the caller's claim.
    load: (admission: { userRefresh: boolean }) => Promise<T>,
    request: GitReadRequest = {},
    reused?: (reason: "cache-hit" | "pending-reuse") => void,
  ): Promise<T> {
    const pending = this.pending.get(key);
    if (pending) {
      reused?.("pending-reuse");
      return pending;
    }
    const bypass = request.userAction === true
      && (this.options.budget ?? userRefreshBudget).tryTake(key, request.caller);
    const cached = !bypass ? this.readCompleted(key) : undefined;
    if (cached) {
      reused?.("cache-hit");
      return cached;
    }
    // Defer the loader until pending is installed, including synchronous failures.
    const result = Promise.resolve().then(() => load({ userRefresh: bypass })).then((value) => {
      // A mutation during the read must not publish pre-mutation facts.
      if (this.pending.get(key) === result) {
        this.remember(key, {
          failed: false, value,
          expiresAt: this.now() + (this.options.ttlFor?.(value, key) ?? this.options.ttlMs),
        });
      }
      return value;
    }, (error: unknown) => {
      if (this.pending.get(key) === result) {
        this.remember(key, { failed: true, error, expiresAt: this.now() + this.options.ttlMs });
      }
      throw error;
    }).finally(() => {
      if (this.pending.get(key) === result) {
        this.pending.delete(key);
        if (!this.entries.has(key)) this.unindex(key);
      }
    });
    this.index(key);
    this.pending.set(key, result);
    return result;
  }

  private index(key: string): void {
    if (!this.options.groupBy) return;
    const group = this.options.groupBy(key);
    const keys = this.keysByGroup.get(group) ?? new Set<string>();
    keys.add(key);
    this.keysByGroup.set(group, keys);
  }

  private unindex(key: string): void {
    if (!this.options.groupBy) return;
    const group = this.options.groupBy(key);
    const keys = this.keysByGroup.get(group);
    if (keys?.delete(key) && !keys.size) this.keysByGroup.delete(group);
  }

  private remember(key: string, entry: Entry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > (this.options.maxEntries ?? 4_096)) {
      const oldest = this.entries.keys().next().value!;
      this.entries.delete(oldest);
      // A refresh can still be pending when its previous value ages out.
      if (!this.pending.has(oldest)) this.unindex(oldest);
    }
  }

  /** Only completed application mutations invalidate; user intent is a read hint. */
  invalidate(key: string): void {
    this.entries.delete(key);
    this.pending.delete(key);
    this.unindex(key);
  }

  invalidateGroup(group: string): void {
    const keys = this.keysByGroup.get(group);
    if (!keys) return;
    for (const key of keys) this.invalidate(key);
  }
}
