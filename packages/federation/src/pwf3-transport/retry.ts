export class RetrySupervisor {
  private peers = new Map<string, AbortController>();

  constructor(private readonly random = Math.random) {}

  start(peer: string, connectUntilClosed: (signal: AbortSignal, ready: () => void) => Promise<void>) {
    if (this.peers.has(peer)) return;
    const owner = new AbortController();
    this.peers.set(peer, owner);
    const signal = owner.signal;
    let delay = 500;
    const attempt = async () => {
      try {
        await connectUntilClosed(signal, () => { delay = 500; });
      } catch {
        // Dial failures and established disconnects share one timer.
      }
      if (signal.aborted) return;
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        void attempt();
      }, Math.floor(delay * (0.5 + this.random() / 2)));
      const cancel = () => clearTimeout(timer);
      signal.addEventListener("abort", cancel, { once: true });
      delay = Math.min(30000, delay * 2);
    };
    void attempt();
  }

  stop(peer: string) {
    this.peers.get(peer)?.abort();
    this.peers.delete(peer);
  }
}
