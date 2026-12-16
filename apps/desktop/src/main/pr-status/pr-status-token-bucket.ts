import { forgeHostBucketKey } from "@pwragent/shared/forge-hosts";
import type { ForgeKind } from "@pwragent/shared/forge-product";

export const PR_STATUS_TOKEN_BUCKET_CAPACITY = 120;
export const PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE = 40;

// One minute of millisecond ticks per token keeps repeated partial refills exact.
const UNITS_PER_TOKEN = 60_000;

export interface PrStatusTokenBucketOptions {
  capacity?: number;
  refillPerMinute?: number;
}

/**
 * Per-host PR request budget: scheduled lookups, by-URL fetches and agent
 * PR reads each spend one token from their target forge host's bucket, and
 * tokens refill continuously up to the capacity.
 */
export class PrStatusTokenBucket {
  private readonly capacity: number;
  private readonly refillPerMinute: number;
  private units: number;
  private updatedAt = Date.now();

  constructor(options?: PrStatusTokenBucketOptions) {
    this.capacity = options?.capacity ?? PR_STATUS_TOKEN_BUCKET_CAPACITY;
    this.refillPerMinute = options?.refillPerMinute ?? PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE;
    this.units = this.capacity * UNITS_PER_TOKEN;
  }

  get availableTokens(): number { return Math.floor(this.units / UNITS_PER_TOKEN); }

  /** The balance a take at `now` would see, without spending or refilling. */
  peek(now = Date.now()): number {
    return Math.floor(this.refilled(now) / UNITS_PER_TOKEN);
  }

  tryTake(now = Date.now(), minimumRemaining = 0): boolean {
    this.update(now);
    if (this.units < (1 + minimumRemaining) * UNITS_PER_TOKEN) return false;
    this.units -= UNITS_PER_TOKEN;
    return true;
  }

  refund(now = Date.now()): void {
    this.update(now);
    this.units = Math.min(this.capacity * UNITS_PER_TOKEN, this.units + UNITS_PER_TOKEN);
  }

  private update(now: number): void {
    this.units = this.refilled(now);
    // Never rewind the high-water mark on a backward clock step, or returning to
    // the prior time would mint refill tokens for elapsed time that never passed.
    this.updatedAt = Math.max(this.updatedAt, now);
  }

  private refilled(now: number): number {
    const elapsedMs = Math.max(0, now - this.updatedAt);
    return Math.min(
      this.capacity * UNITS_PER_TOKEN,
      this.units + elapsedMs * this.refillPerMinute,
    );
  }
}

/**
 * Independent token buckets keyed by `(kind, host)` so rate limits and request
 * budgets on github.com, each private GHE server, each *.ghe.com tenancy, and
 * each GitLab host are tracked independently and never starve one another.
 */
export class ForgeHostTokenBuckets {
  private readonly buckets = new Map<string, PrStatusTokenBucket>();
  private readonly options?: PrStatusTokenBucketOptions;

  constructor(options?: PrStatusTokenBucketOptions) {
    this.options = options;
  }

  forKey(key: string): PrStatusTokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new PrStatusTokenBucket(this.options);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  forHost(kind: ForgeKind, host: string): PrStatusTokenBucket {
    return this.forKey(forgeHostBucketKey(kind, host));
  }

  tryTake(key: string, now = Date.now(), minimumRemaining = 0): boolean {
    return this.forKey(key).tryTake(now, minimumRemaining);
  }

  availableTokens(key: string): number {
    return this.forKey(key).availableTokens;
  }

  /** Lowest remaining balance across active buckets (or full capacity if none). */
  peekMinimum(now = Date.now()): number {
    const defaultCapacity = this.options?.capacity ?? PR_STATUS_TOKEN_BUCKET_CAPACITY;
    if (this.buckets.size === 0) return defaultCapacity;
    let min = defaultCapacity;
    for (const bucket of this.buckets.values()) {
      min = Math.min(min, bucket.peek(now));
    }
    return min;
  }
}
