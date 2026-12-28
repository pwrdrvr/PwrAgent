import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";

export const ADAPTER_START_RETRY_INITIAL_DELAY_MS = 5_000;
/** Also bounds how long a platform stays down after the network returns. */
export const ADAPTER_START_RETRY_MAX_DELAY_MS = 60_000;

/** One wait and the start that follows it. The object is its identity. */
export type AdapterStartRetry = {
  /** Failed starts in a row, counting the one this retry follows. */
  readonly attempt: number;
  readonly nextAttemptAt: number;
  /** When the first of the failed starts was reported. */
  readonly failingSince: number;
};

type Entry = {
  retry: AdapterStartRetry;
  /** Set while waiting; cleared once the start has been handed over. */
  timer?: ReturnType<typeof setTimeout>;
  /** The provider named the wait, so a returning network does not end it. */
  heldByProvider?: boolean;
};

/**
 * When to start each platform again after a transient failure. Memory only:
 * a failed attempt writes nothing to disk. It decides time alone; `onDue`
 * hands the start to the runtime's lifecycle queue, which owns connections.
 */
export class AdapterStartRetries {
  private readonly entries = new Map<MessagingChannelKind, Entry>();
  private ended = false;

  constructor(
    private readonly onDue: (channel: MessagingChannelKind, retry: AdapterStartRetry) => void,
  ) {}

  /** Set once the app is quitting: nothing may connect by itself any more. */
  get closed(): boolean {
    return this.ended;
  }

  /** Plan the next start after a failure. Nothing once closed. */
  schedule(channel: MessagingChannelKind, retryAfterMs = 0): AdapterStartRetry | undefined {
    if (this.closed) return undefined;
    const now = Date.now();
    const previous = this.entries.get(channel)?.retry;
    const attempt = (previous?.attempt ?? 0) + 1;
    this.cancel(channel);
    const delayMs = Math.max(adapterStartRetryDelayMs(attempt), retryAfterMs);
    const entry: Entry = {
      retry: {
        attempt,
        nextAttemptAt: now + delayMs,
        failingSince: previous?.failingSince ?? now,
      },
      heldByProvider: retryAfterMs > 0,
    };
    this.entries.set(channel, entry);
    entry.timer = setTimeout(() => this.fire(channel, entry), delayMs);
    entry.timer.unref?.();
    return entry.retry;
  }

  /** Whether a start handed over by `onDue` is still wanted. */
  isCurrent(channel: MessagingChannelKind, retry: AdapterStartRetry): boolean {
    return this.entries.get(channel)?.retry === retry;
  }

  cancel(channel: MessagingChannelKind): void {
    clearTimeout(this.entries.get(channel)?.timer);
    this.entries.delete(channel);
  }

  cancelAll(): void {
    for (const channel of [...this.entries.keys()]) this.cancel(channel);
  }

  /** Start waiting platforms now, with their backoff starting over. */
  retryNow(): void {
    for (const [channel, waiting] of [...this.entries]) {
      if (!waiting.timer || waiting.heldByProvider) continue;
      clearTimeout(waiting.timer);
      const entry: Entry = {
        retry: { attempt: 0, nextAttemptAt: Date.now(), failingSince: waiting.retry.failingSince },
      };
      this.entries.set(channel, entry);
      this.fire(channel, entry);
    }
  }

  close(): void {
    this.ended = true;
    this.cancelAll();
  }

  private fire(channel: MessagingChannelKind, entry: Entry): void {
    entry.timer = undefined;
    this.onDue(channel, entry.retry);
  }
}

export function adapterStartRetryDelayMs(attempt: number): number {
  return Math.min(
    ADAPTER_START_RETRY_INITIAL_DELAY_MS * 2 ** (attempt - 1),
    ADAPTER_START_RETRY_MAX_DELAY_MS,
  );
}
