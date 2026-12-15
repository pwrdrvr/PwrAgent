// Renderer-local signal: the operator chose Mark Read for these threads.
//
// The transcript's "New" line holds for a whole visit, through the read a
// reply writes and reads from other windows or peers. Only an explicit Mark
// Read takes it down, and the thread's summary cannot tell that apart from
// the other paths: all of them move the same seen watermark. The sidebar's
// Mark Read action announces here.
//
// Nothing is stored or sent. Per-window by construction: each renderer
// window is its own module instance.

type Listener = (threadKeys: ReadonlySet<string>) => void;

const listeners = new Set<Listener>();

export function announceExplicitMarkRead(threadKeys: Iterable<string>): void {
  const keys = new Set(threadKeys);
  if (keys.size === 0) return;
  for (const listener of listeners) {
    listener(keys);
  }
}

/** Subscribe to explicit Mark Read actions. Returns an unsubscribe fn. */
export function subscribeExplicitMarkRead(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
