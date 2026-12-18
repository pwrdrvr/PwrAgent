// A lookup immediately after the CNAME write can cache NXDOMAIN for much
// longer than propagation itself. Share the saved deadline across processes.
export const DNS_PUBLICATION_DELAY_MS = 120_000;

export function pendingDnsCheck(state: { dnsId?: string; dnsCheckAfter?: number } | undefined): number | undefined {
  return state?.dnsId && state.dnsCheckAfter && state.dnsCheckAfter > Date.now() ? state.dnsCheckAfter : undefined;
}

/**
 * Whether a request failed because its host name did not resolve on this
 * computer. Node's `https` reports the code on the error itself; `fetch` wraps
 * it in `cause`.
 */
export function isUnresolvedHost(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * A new endpoint name that does not resolve yet, said as such.
 *
 * An OS can retain a negative answer after its upstream resolver has a
 * positive result. The zone's negative TTL alone cannot predict recovery.
 */
export function unresolvedHostMessage(host: string): string {
  return `${host} does not resolve on this computer yet. An earlier “not found” response can stay cached `
    + "on this computer even after public DNS updates. Wait a few minutes and check again.";
}
