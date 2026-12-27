import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
import { LinkError } from "@pwragent/federation/pwf3-quic/link-process";
import { dialUpgrade, supportsUpgrade, type QuicOptions, type Upgraded } from "@pwragent/federation/pwf3-quic/upgrade";
import type { PipeOutcome } from "@pwragent/federation/pwf3-quic/record-pipe";
import type { GatewayOptions } from "@pwragent/federation/pwf3-transport/gateway";
import type { Options, Session } from "@pwragent/federation/pwf3-transport/session";
import { getMainLogger } from "../log";

const log = getMainLogger("pwragent:federation-quic");
const maxRetryMs = 30 * 60 * 1000;
// A link that ends sooner than this counts as a failed attempt.
const stableMs = 10 * 60 * 1000;
const adoptMs = 15000;

export interface UpgradeRequest {
  session: Session;
  pin: Pin;
  options: Options;
  quic: QuicOptions;
  /** Set for a session that has its own way to signal, such as a relayed one. */
  dial?: (signal: AbortSignal) => Promise<Upgraded>;
  /** Reconnect now. The next dial takes the prepared session. */
  adopt: () => void;
}

const reasonOf = (error: unknown) => error instanceof LinkError ? error.reason : "handshake or busy session";

/** Log the gateway's side. Never log error text: it can come from the peer. */
export const observeQuicUpgrade: NonNullable<GatewayOptions["observeQuic"]> = (outcome, link) => {
  if (outcome instanceof Error) log.info("federation peer stays on WebSocket. QUIC was not available.", { reason: reasonOf(outcome) });
  else log.info("federation peer moved to QUIC", { path: link?.path.kind });
};

/** Never given an address. */
export const observePhonePipe = (outcome: PipeOutcome) => {
  if ("path" in outcome) log.info("phone moved to a direct connection", { path: outcome.path.kind });
  else if ("failed" in outcome) log.info("phone stays on the relay. A direct connection was not available.", { reason: reasonOf(outcome.failed) });
  else log.info("a phone's direct connection ended", { reason: outcome.closed });
};

/**
 * Prepares a QUIC session beside the gateway's WebSocket session. The runtime
 * adopts it as an ordinary reconnect, so replay, receipts and subscriptions
 * recover exactly as they do after any lost connection.
 */
export class Pwf3QuicUpgrader {
  private owner?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private attempt?: Promise<void>;
  private prepared?: Upgraded & { peer: string };
  private failures = 0;
  private stops = 0;

  constructor(private readonly delays = { firstMs: 1000, retryMs: 60 * 1000 }, private readonly dial = dialUpgrade) {}

  /** Try now, then again with backoff for as long as this session lives. */
  start(request: UpgradeRequest) {
    this.reset();
    if (!supportsUpgrade(request.session)) return;
    const owner = new AbortController();
    this.owner = owner;
    this.schedule(request, owner);
  }

  private schedule(request: UpgradeRequest, owner: AbortController) {
    if (owner.signal.aborted || request.session.signal.aborted) return;
    const delay = this.failures ? Math.min(maxRetryMs, this.delays.retryMs * 2 ** (this.failures - 1)) : this.delays.firstMs;
    this.timer = setTimeout(() => {
      this.attempt = this.run(request, owner).finally(() => { this.attempt = undefined; });
    }, delay);
    this.timer.unref();
  }

  private async run(request: UpgradeRequest, owner: AbortController) {
    const { session, pin, options, quic, adopt } = request;
    if (session.signal.aborted) return;
    try {
      const upgraded = await (request.dial?.(owner.signal) ?? this.dial(session, pin, options, quic, owner.signal));
      // A stop can land in the same turn as the last handshake step.
      if (owner.signal.aborted) return upgraded.session.close();
      const { stops } = this;
      const since = performance.now();
      void upgraded.link.closed.then(reason => {
        // A stopped runtime closes its own link. That says nothing about the path.
        if (stops === this.stops) this.failures = performance.now() - since < stableMs ? this.failures + 1 : 0;
        log.info("federation QUIC link closed", { reason });
      });
      this.prepared = { ...upgraded, peer: pin.id };
      const { kind, rttMs } = upgraded.link.path;
      log.info("federation QUIC link ready", { path: kind, rttMs: Math.round(rttMs) });
      // An unclaimed link means the runtime stopped or chose another gateway.
      setTimeout(() => {
        if (this.prepared?.session === upgraded.session) this.discard();
      }, adoptMs).unref();
      adopt();
    } catch (error) {
      if (owner.signal.aborted) return;
      this.failures++;
      log.info("federation stays on WebSocket. QUIC was not available.", {
        reason: reasonOf(error),
      });
      this.schedule(request, owner);
    }
  }

  /** Claim the prepared session, waiting for a switch that is already under way. */
  async take(peer: string) {
    clearTimeout(this.timer);
    // Losing the first session ends the idle wait, so this settles within the
    // link and handshake limits.
    await this.attempt;
    const { prepared } = this;
    if (!prepared || prepared.peer !== peer || prepared.session.signal.aborted) return;
    this.prepared = undefined;
    const closed = prepared.link.closed.then(() => {});
    return { ...prepared, closed };
  }

  private discard() {
    this.prepared?.session.close();
    this.prepared = undefined;
  }

  private reset() {
    clearTimeout(this.timer);
    this.owner?.abort();
    this.owner = undefined;
  }

  stop() {
    this.reset();
    this.discard();
    this.stops++;
    this.failures = 0;
  }
}
