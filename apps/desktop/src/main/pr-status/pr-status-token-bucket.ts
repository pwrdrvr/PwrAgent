import { forgeHostBucketKey } from "@pwragent/shared/forge-hosts";
import type { ForgeKind } from "@pwragent/shared/forge-product";

export const PR_STATUS_TOKEN_BUCKET_CAPACITY = 20;
export const PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE = 20;

/**
 * Per-host PR request budget: scheduled lookups, by-URL fetches and agent
 * PR reads each spend one token from their target forge host's bucket, and
 * tokens refill continuously up to the capacity.
 */
export class PrStatusTokenBucket {
  private tokens = PR_STATUS_TOKEN_BUCKET_CAPACITY;
  private updatedAt = Date.now();

  get availableTokens(): number { return Math.floor(this.tokens); }

  /** The balance a take at `now` would see, without spending or refilling. */
  peek(now = Date.now()): number {
    return Math.floor(this.refilled(now));
  }

  tryTake(now = Date.now(), minimumRemaining = 0): boolean {
    this.tokens = this.refilled(now);
    this.updatedAt = now;

    if (this.tokens < 1 + minimumRemaining) {
      return false;
    }

    this.tokens -= 1;
    return true;
  }

  private refilled(now: number): number {
    const elapsedMs = Math.max(0, now - this.updatedAt);
    return Math.min(
      PR_STATUS_TOKEN_BUCKET_CAPACITY,
      this.tokens +
        (elapsedMs * PR_STATUS_TOKEN_BUCKET_REFILL_PER_MINUTE) / 60_000,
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

  forKey(key: string): PrStatusTokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new PrStatusTokenBucket();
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
    if (this.buckets.size === 0) return PR_STATUS_TOKEN_BUCKET_CAPACITY;
    let min = PR_STATUS_TOKEN_BUCKET_CAPACITY;
    for (const bucket of this.buckets.values()) {
      min = Math.min(min, bucket.peek(now));
    }
    return min;
  }
}
