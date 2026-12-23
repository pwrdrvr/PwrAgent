const CONCURRENCY = 4;

/** Runs a few items at a time. A batch starts when the one before it has finished. */
export async function mapLimited<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += CONCURRENCY) {
    results.push(...await Promise.all(items.slice(offset, offset + CONCURRENCY).map(run)));
  }
  return results;
}
