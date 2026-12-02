/** Owns command probes, including obsolete cache entries still in flight. */
export class CommandDiscoveryLifetime {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  constructor(private readonly isCleanupFailure?: (error: unknown) => error is Error) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  run<T>(operation: () => Promise<T>, afterClose: T): Promise<T> {
    if (this.signal.aborted) return Promise.resolve(afterClose);
    const pending = operation();
    this.pending.add(pending);
    const settled = () => { this.pending.delete(pending); };
    void pending.then(settled, settled);
    return pending;
  }

  close(): Promise<void> {
    // Cancel admission before taking the snapshot. The probe promises must
    // include stdio close, whether they finish naturally or honor cancellation.
    this.controller.abort();
    return this.closing ??= Promise.allSettled([...this.pending]).then(results => {
      const failures = results.flatMap(result => {
        if (result.status !== "rejected") return [];
        const error: unknown = result.reason;
        return this.isCleanupFailure?.(error) ? [error] : [];
      });
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, failures.map(error => error.message).join(" "));
    });
  }
}
