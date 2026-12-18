/**
 * Runs Federation restart passes one at a time.
 *
 * A pass reads config before its asynchronous host, key and lease work, so a
 * request that arrives during a pass may carry a change the pass has not seen.
 * Such a request schedules exactly one more pass, however many arrive, and
 * every caller's promise settles after the last pass.
 */
export class FederationRestartCoalescer {
  private drain: Promise<void> | undefined;
  private requested = false;

  constructor(private readonly runPass: () => Promise<void>) {}

  request(): Promise<void> {
    this.requested = true;
    this.drain ??= this.drainPasses();
    return this.drain;
  }

  /**
   * The passes in flight, if any, rejecting as `request()` would. A caller
   * that knows its change already requested a pass awaits this rather than
   * requesting another, which would tear every peer session down twice.
   */
  pending(): Promise<void> | undefined {
    return this.drain;
  }

  private async drainPasses(): Promise<void> {
    try {
      do {
        this.requested = false;
        await this.runPass();
      } while (this.requested);
    } finally {
      this.drain = undefined;
    }
  }
}
