import { ForgeReadError } from "./forge-tool-contract";

/** A download that sends nothing for this long has stalled. */
export const FORGE_TRANSFER_IDLE_MS = 30_000;
/** The most any one download may take, however steadily it arrives. */
export const FORGE_TRANSFER_TOTAL_MS = 5 * 60_000;

/**
 * Limits for a download whose length depends on the link. A total limit alone
 * fails a slow transfer that is still arriving, so the short limit measures
 * silence and each chunk restarts it.
 */
export class ForgeTransferDeadline {
  private readonly controller = new AbortController();
  private readonly total: ReturnType<typeof setTimeout>;
  private idle: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal;

  constructor(server: string, signal?: AbortSignal) {
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.stalled = () => this.controller.abort(new ForgeReadError("provider_error",
      `${server} sent no data for ${FORGE_TRANSFER_IDLE_MS / 1000} seconds.`));
    this.total = setTimeout(() => this.controller.abort(new ForgeReadError("provider_error",
      `The download from ${server} did not finish within ${FORGE_TRANSFER_TOTAL_MS / 60_000} minutes.`)), FORGE_TRANSFER_TOTAL_MS);
    this.idle = setTimeout(this.stalled, FORGE_TRANSFER_IDLE_MS);
  }

  private readonly stalled: () => void;

  /** Why this deadline ended the transfer, if it did. */
  get expired(): ForgeReadError | undefined {
    return this.controller.signal.aborted ? this.controller.signal.reason as ForgeReadError : undefined;
  }

  readonly progress = (): void => {
    clearTimeout(this.idle);
    if (!this.signal.aborted) this.idle = setTimeout(this.stalled, FORGE_TRANSFER_IDLE_MS);
  };

  dispose(): void {
    clearTimeout(this.idle);
    clearTimeout(this.total);
  }
}
