/**
 * Runs one listing at a time and folds every request made meanwhile into a
 * single follow-up.
 *
 * Cancelling the running listing on each request instead would starve the
 * reader: a thread that updates faster than its listing completes would never
 * publish one. Every listing that completes is published, in order, and the
 * last one started after the last request.
 *
 * `list` reports its own failures in its result and must not reject.
 */
export function createLatestListLoader<T>(params: {
  list: () => Promise<T>;
  onListed: (result: T) => void;
}): { request: () => void; dispose: () => void } {
  let running = false;
  let requestedAgain = false;
  let disposed = false;

  const run = async () => {
    running = true;
    do {
      requestedAgain = false;
      const result = await params.list();
      if (disposed) {
        return;
      }
      params.onListed(result);
    } while (requestedAgain);
    running = false;
  };

  return {
    request: () => {
      if (disposed) {
        return;
      }
      if (running) {
        requestedAgain = true;
        return;
      }
      void run();
    },
    dispose: () => {
      disposed = true;
    },
  };
}
