type RetainedSession = {
  interacted: boolean;
  lastTouchedAt: number;
  /**
   * Read ahead of selection (a sidebar hover) and not opened since. These sit
   * in their own pool so reading ahead never evicts a thread the operator
   * actually opened.
   */
  prefetched?: boolean;
  /** The transcript read from the thread's owner, once one has landed. */
  response?: unknown;
  /** A read of the transcript is in flight. */
  loading?: boolean;
  thinkingSinceAt?: number;
  backendReportedActive?: boolean;
  pendingMcpInteraction?: unknown;
  pendingRequest?: unknown;
  pendingUserInput?: unknown;
  staleThinkingRecheckAt?: number;
};

type SessionIndicators = {
  thinkingThreadKeys: Record<string, boolean>;
  approvalRequestThreadKeys: Record<string, boolean>;
  inputRequestThreadKeys: Record<string, boolean>;
  staleThinkingRechecks: Record<string, number>;
};

export const MAX_VIEW_ONLY_THREADS = 10;
/**
 * Read-ahead transcripts kept beyond the viewed ones, newest first. A memory
 * guard, not a product rule: it matches the viewed pool, so reading ahead can
 * at most double the transcripts a window holds. A smaller pool thrashed: one
 * pass of the pointer up and down 8 rows re-read every transcript on every
 * rest (32 reads for 4 passes), because each new read-ahead evicted the one
 * the pointer would come back to.
 */
export const MAX_PREFETCHED_THREADS = MAX_VIEW_ONLY_THREADS;

function isProtected(key: string, session: RetainedSession, selected?: string) {
  return key === selected || session.interacted || session.thinkingSinceAt !== undefined;
}

/**
 * Live events create sessions for threads this window never opened, such as a
 * background thread's compaction or turn recovery. Such a session holds only
 * state the next read restores, so it must never cost an opened thread its
 * transcript: reopening that thread would then read it again.
 */
function holdsTranscript(session: RetainedSession) {
  return session.response !== undefined || session.loading === true;
}

export function hasPendingInteraction(session: RetainedSession): boolean {
  return Boolean(session.pendingMcpInteraction || session.pendingRequest || session.pendingUserInput);
}

export function backgroundThinkingRecheckAt(session: RetainedSession | undefined): number | undefined {
  // Keep the original deadline on the session while a request or active backend
  // blocks cleanup. Becoming eligible again must republish even an expired deadline.
  return session && !session.backendReportedActive && !hasPendingInteraction(session)
    ? session.staleThinkingRecheckAt
    : undefined;
}

function setKey<T extends boolean | number>(
  record: Record<string, T>,
  key: string,
  value: T | undefined,
): Record<string, T> {
  if (record[key] === value) return record;
  if (value !== undefined) return { ...record, [key]: value };
  const next = { ...record };
  delete next[key];
  return next;
}

/** Window-local transcripts with immutable snapshots for the selected thread and sidebar. */
export class ThreadSessionCache<T extends RetainedSession> {
  private sessions = new Map<string, T>();
  private retentionSelection?: string;
  private readonly listeners = new Set<() => void>();
  private summary: SessionIndicators = {
    thinkingThreadKeys: {},
    approvalRequestThreadKeys: {},
    inputRequestThreadKeys: {},
    staleThinkingRechecks: {},
  };

  constructor(private readonly onEvict?: (key: string) => void) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly getSummary = () => this.summary;

  private retainedListener?: (key: string, session?: T) => void;

  /** One window-local metrics collector. Only enumerate on activation. */
  watchRetained(listener: (key: string, session?: T) => void) {
    this.retainedListener = listener;
    this.sessions.forEach((session, key) => listener(key, session));
    return () => {
      if (this.retainedListener === listener) this.retainedListener = undefined;
    };
  }

  get(key: string | undefined) {
    return key === undefined ? undefined : this.sessions.get(key);
  }

  set(key: string, session: T, selected: string | undefined, thinking: boolean) {
    const previous = this.sessions.get(key);
    this.sessions.set(key, session);
    this.updateIndicators(key, session, thinking);
    // A protected thread's timestamp never changes its place in the cache.
    const protectedNow = isProtected(key, session, selected);
    if (!previous || this.retentionSelection !== selected
      || protectedNow !== isProtected(key, previous, selected)
      || Boolean(session.prefetched) !== Boolean(previous.prefetched)
      || holdsTranscript(session) !== holdsTranscript(previous)
      || (!protectedNow && session.lastTouchedAt !== previous.lastTouchedAt)) {
      this.retain(selected);
    }
    this.retainedListener?.(key, this.sessions.get(key));
    for (const listener of this.listeners) listener();
  }

  remove(keys: readonly string[], selected?: string) {
    for (const key of keys) {
      if (key === selected) continue;
      this.sessions.delete(key);
      this.retainedListener?.(key);
      this.updateIndicators(key, undefined, false);
      this.onEvict?.(key);
    }
    for (const listener of this.listeners) listener();
  }

  private updateIndicators(key: string, session: T | undefined, thinking: boolean) {
    const previous = this.summary;
    const thinkingThreadKeys = setKey(previous.thinkingThreadKeys, key, thinking || undefined);
    const approvalRequestThreadKeys = setKey(previous.approvalRequestThreadKeys, key, session?.pendingRequest ? true : undefined);
    const inputRequestThreadKeys = setKey(previous.inputRequestThreadKeys, key, session?.pendingUserInput ? true : undefined);
    const staleThinkingRechecks = setKey(previous.staleThinkingRechecks, key, backgroundThinkingRecheckAt(session));
    if (previous.thinkingThreadKeys !== thinkingThreadKeys || previous.approvalRequestThreadKeys !== approvalRequestThreadKeys
      || previous.inputRequestThreadKeys !== inputRequestThreadKeys || previous.staleThinkingRechecks !== staleThinkingRechecks) {
      this.summary = { ...previous, thinkingThreadKeys, approvalRequestThreadKeys, inputRequestThreadKeys, staleThinkingRechecks };
    }
  }

  private retain(selected: string | undefined) {
    // Preserve the previous stable order on ties, including a formerly selected
    // session moving from the protected prefix into the ten view-only slots.
    const retained = new Map<string, T>();
    const viewOnly: Array<[string, T]> = [];
    const prefetched: Array<[string, T]> = [];
    for (const [key, session] of this.sessions) {
      if (isProtected(key, session, selected)) retained.set(key, session);
      else if (session.prefetched) prefetched.push([key, session]);
      else viewOnly.push([key, session]);
    }
    const keep = (pool: Array<[string, T]>, limit: number, rankByTranscript: boolean) => {
      pool.sort((left, right) => (rankByTranscript
        ? Number(holdsTranscript(right[1])) - Number(holdsTranscript(left[1]))
        : 0) || right[1].lastTouchedAt - left[1].lastTouchedAt);
      for (const [index, [key, session]] of pool.entries()) {
        if (index < limit) retained.set(key, session);
        else {
          this.updateIndicators(key, undefined, false);
          this.retainedListener?.(key);
          this.onEvict?.(key);
        }
      }
    };
    keep(viewOnly, MAX_VIEW_ONLY_THREADS, true);
    // A read-ahead starts its read only after it takes a slot, so ranking this
    // pool by transcript would evict every new read-ahead once the pool is full.
    keep(prefetched, MAX_PREFETCHED_THREADS, false);
    this.sessions = retained;
    this.retentionSelection = selected;
  }
}
