/** One gateway and its dashboard owner list. A missing response is unknown. */
export const maxPhoneComputers = 32;
export const phoneReadScope = "Only computers visible to this phone. Other computers may be offline or not shared.";

/** Budget one spoken answer across the fleet. Retain the responsive owners in
 * directory order. A late transport cannot mutate the returned snapshot, even
 * when it ignores cancellation. Do not use for commands or their receipts. */
export async function phoneReads<S, R>(
  sources: readonly S[], life: AbortSignal, read: (source: S, signal: AbortSignal) => Promise<R>, budgetMs = 4_000,
): Promise<(R | undefined)[]> {
  const count = Math.min(sources.length, maxPhoneComputers);
  const results = Array<R | undefined>(count).fill(undefined);
  if (life.aborted || !count) return results;
  const deadline = new AbortController();
  const signal = AbortSignal.any([life, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), budgetMs);
  let next = 0;
  const worker = async () => {
    while (!signal.aborted && next < count) {
      const index = next++;
      try {
        const result = await read(sources[index]!, signal);
        if (!signal.aborted) results[index] = result;
      } catch { /* This owner's answer stays unknown. */ }
    }
  };
  try {
    const stopped = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    await Promise.race([Promise.all(Array.from({ length: Math.min(4, count) }, worker)), stopped]);
    return results;
  } finally {
    clearTimeout(timer);
  }
}
