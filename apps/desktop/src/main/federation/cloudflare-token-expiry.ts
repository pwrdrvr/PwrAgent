import type { CloudflareExpiringToken } from "@pwragent/shared/contracts/federation";
import { cloudflareSetupGate, cloudflareTokenDue, type CloudflareSetupState } from "./cloudflare-setup-service";

/** A sleeping computer pauses the timer, so check often rather than sleep until a date. */
const RECHECK_MS = 60 * 60_000;

/** The tokens to warn about, soonest first: this gateway's own, and every admitted client's. */
export function expiringCloudflareTokens(state: CloudflareSetupState | undefined): CloudflareExpiringToken[] {
  if (!state?.dnsId) return [];
  const gate = cloudflareSetupGate(state);
  return [{ ...state.verifier, label: undefined }, ...state.clients]
    .filter(token => cloudflareTokenDue(gate, token))
    .map(({ label, expiresAt }) => ({ ...(label && { label }), expiresAt, expired: Date.parse(expiresAt) <= Date.now() }))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
}

/**
 * Notices that a Cloudflare token is about to lapse while the gateway runs.
 * It reads only the saved dates, so it needs no Cloudflare account and no
 * request. Renewing stays the operator's choice.
 */
export class CloudflareTokenExpiryWatch {
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private tokens: CloudflareExpiringToken[] = [];
  constructor(private readonly deps: {
    load(): Promise<CloudflareSetupState | undefined>;
    enabled(): boolean;
    changed(): void;
  }) {}

  get expiring(): CloudflareExpiringToken[] { return this.tokens; }

  start(): void {
    this.stop();
    this.timer = setInterval(() => void this.refresh(), RECHECK_MS);
    this.timer.unref?.();
    void this.refresh();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.generation++;
    if (!this.tokens.length) return;
    this.tokens = [];
    // A restart with nothing due publishes nothing, so clear open windows now.
    this.deps.changed();
  }

  /** Read the saved dates again. Does nothing while the gateway is stopped. */
  async refresh(): Promise<void> {
    if (!this.timer) return;
    const generation = ++this.generation;
    let next: CloudflareExpiringToken[];
    try {
      next = this.deps.enabled() ? expiringCloudflareTokens(await this.deps.load()) : [];
    } catch {
      // Settings reports a setup that cannot be read. Keep the last warning.
      return;
    }
    if (generation !== this.generation || JSON.stringify(next) === JSON.stringify(this.tokens)) return;
    this.tokens = next;
    this.deps.changed();
  }
}
