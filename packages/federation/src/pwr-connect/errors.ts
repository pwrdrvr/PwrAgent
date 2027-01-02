const longestWaitMs = 600_000;

/**
 * A failed Connect call. `code` is the service's own code when it refused, or
 * one of: network, timeout, protocol, signed_out, denied, expired, identity,
 * offline, closed. The code is safe to log and carries no token or address.
 */
export class ConnectError extends Error {
  readonly retryAfterMs?: number;

  constructor(
    readonly code: string,
    readonly detail: {
      status?: number; retryAfterMs?: number; serverTime?: number; closeCode?: number;
      /** A page of the service that a 402 names. */
      upgradeUrl?: string;
    } = {},
  ) {
    super("PwrDrvr Connect: " + code + (detail.closeCode === undefined ? "" : " " + detail.closeCode));
    this.name = "ConnectError";
    this.retryAfterMs = detail.retryAfterMs === undefined ? undefined : Math.min(detail.retryAfterMs, longestWaitMs);
  }

  /** The same request may work later without the person's help. */
  get temporary() {
    const { status, closeCode } = this.detail;
    if (this.code === "network" || this.code === "timeout" || this.code === "offline") return true;
    // 4400 is this client's fault and 4409 is a newer socket of this device.
    if (this.code === "closed") return closeCode !== 4400 && closeCode !== 4409;
    return status !== undefined && (status >= 500 || status === 429);
  }
}
