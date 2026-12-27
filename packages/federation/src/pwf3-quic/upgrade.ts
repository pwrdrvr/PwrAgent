import { PWF3_CORE_FEATURE_MASK, Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import type { Pin } from "../pwf3-crypto/index";
import type { Options, Session } from "../pwf3-transport/session";
import { bindLanes } from "./carrier";
import { openLink, type IceServer, type Link, type LinkRole, type PathPolicy, type SignalChannel, type VpnPreference } from "./link-process";

// Move an authenticated PWF3 session from its first carrier to native QUIC.
// Setup messages travel inside that session, so addresses and ICE credentials
// stay end-to-end encrypted. The switch waits until neither side has work in
// flight, and the new session never repeats a request from the old one.

export interface QuicOptions {
  command: readonly [string, ...string[]];
  iceServers?: readonly IceServer[];
  pathPolicy?: PathPolicy;
  vpnPreference?: VpnPreference;
  loopback?: boolean;
  /** Work the transport cannot see, such as an open terminal. */
  busy?(session: Session): boolean;
  /** How long a connected link may wait for the session to become idle. */
  idleMs?: number;
}

const defaultIdleMs = 5 * 60 * 1000;
const admitMs = 5000;
// How long the gateway may take to close the first session after the switch.
const retireMs = 5000;
const pollMs = 50;
const upgradeBit = Pwf3CoreFeature.CORE_CARRIER_UPGRADE;

export function offersUpgrade(features: bigint, quic: QuicOptions | undefined) {
  return quic ? features | upgradeBit : features & PWF3_CORE_FEATURE_MASK & ~upgradeBit;
}

/**
 * The link does not report its key exchange, and it is X25519 today. A session
 * that negotiated post-quantum keys must not lose them by moving.
 */
export function supportsUpgrade(session: Pick<Session, "features">) {
  return !!(session.features & upgradeBit) && !(session.features & Pwf3CoreFeature.CORE_PQ_MLKEM768);
}

/** Setup messages for one attempt. ICE restarts continue on the new session. */
export class SessionSignals implements SignalChannel {
  private readonly lost = new AbortController();
  private readonly stop = new AbortController();
  private receive?: (payload: Uint8Array) => void;
  private readonly early: Uint8Array[] = [];
  readonly signal = this.lost.signal;
  /** The peer gave up. Losing the first session alone does not end an attempt. */
  readonly cancelled = this.stop.signal;

  constructor(private session: Session, readonly attempt: number) {
    this.follow(session);
  }

  private follow(session: Session) {
    const ended = () => { if (this.session === session) this.lost.abort(); };
    if (session.signal.aborted) ended();
    else session.signal.addEventListener("abort", ended, { once: true });
  }

  moveTo(session: Session) {
    this.session = session;
    this.follow(session);
    session.onCarrierSignal((attempt, payload) => this.deliver(attempt, payload));
  }

  send(payload: Uint8Array) {
    this.session.sendCarrierSignal(this.attempt, payload);
  }

  listen(receive: (payload: Uint8Array) => void) {
    this.receive = receive;
    for (const payload of this.early.splice(0)) receive(payload);
  }

  deliver(attempt: number, payload: Uint8Array) {
    if (attempt !== this.attempt || this.lost.signal.aborted) return;
    if (!payload.length) {
      this.stop.abort();
      return this.lost.abort();
    }
    if (this.receive) this.receive(payload);
    else if (this.early.length < 64) this.early.push(payload);
    else this.lost.abort();
  }
}

/**
 * True once the session is idle or gone. A closed session has no work to protect.
 * `idle` runs in the same turn as the check, before any other work can start.
 */
function settled(session: Session, quic: QuicOptions, signal: AbortSignal, waitMs: number, idle?: () => void) {
  return new Promise<boolean>(resolve => {
    const deadline = performance.now() + waitMs;
    const check = () => {
      if (signal.aborted) return finish(false);
      if (session.signal.aborted || (session.idle && !quic.busy?.(session))) {
        idle?.();
        return finish(true);
      }
      if (performance.now() >= deadline) finish(false);
    };
    const timer = setInterval(check, pollMs);
    const finish = (result: boolean) => {
      clearInterval(timer);
      resolve(result);
    };
    check();
  });
}

function start(role: LinkRole, channel: SignalChannel, { command, iceServers, pathPolicy, vpnPreference, loopback }: QuicOptions, signal: AbortSignal) {
  return openLink({ command, role, channel, iceServers, pathPolicy, vpnPreference, loopback }, signal);
}

export interface Upgraded {
  session: Session;
  link: Link;
  /** Deliver frames received since the switch. Call it once handlers are installed. */
  release(): void;
}

let attempts = 0;

/**
 * Dial the peer of `session` over QUIC. Resolves once both ends have switched.
 * On any failure the first session is untouched.
 */
export async function dialUpgrade(session: Session, pin: Pin, options: Options, quic: QuicOptions, signal: AbortSignal): Promise<Upgraded> {
  if (!supportsUpgrade(session) || session.peer !== pin.id) throw new Error("Peer does not support a QUIC upgrade");
  const channel = new SessionSignals(session, ++attempts);
  session.onCarrierSignal((attempt, payload) => channel.deliver(attempt, payload));
  const active = AbortSignal.any([signal, channel.cancelled]);
  let link: Link | undefined;
  try {
    link = await start("dial", channel, quic, signal);
    // The first proof makes the gateway switch. Do not send it mid-request.
    if (!await settled(session, quic, AbortSignal.any([active, linkSignal(link)]), quic.idleMs ?? defaultIdleMs)) {
      throw new Error("PWF3 session stayed busy");
    }
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let ready!: () => void;
    const role = new Promise<void>(resolve => { ready = resolve; });
    const next = await bindLanes(link, {
      ...options, features: options.features | upgradeBit,
      ready(upgraded) {
        channel.moveTo(upgraded);
        options.ready?.(upgraded);
        ready();
      },
    }, { pin, signal: active, hold });
    const lost = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error("PWF3 QUIC session closed during setup"));
      if (next.signal.aborted) fail();
      else next.signal.addEventListener("abort", fail, { once: true });
    });
    lost.catch(() => {});
    await Promise.race([role, lost]);
    // The gateway closes the first session. Everything it still sent there,
    // such as the reply to a call made during the switch, arrives before that.
    await Promise.race([ended(session, retireMs), lost]);
    return { session: next, link, release };
  } catch (error) {
    link?.close();
    // Free the gateway's process now, not after its own timeout.
    if (!session.signal.aborted) session.sendCarrierSignal(channel.attempt, new Uint8Array());
    throw error;
  }
}

function ended(session: Session, waitMs: number) {
  return new Promise<void>(resolve => {
    if (session.signal.aborted) return resolve();
    const timer = setTimeout(resolve, waitMs);
    session.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function linkSignal(link: Link) {
  const ended = new AbortController();
  void link.closed.then(() => ended.abort());
  return ended.signal;
}

/**
 * Answer upgrade attempts from one authenticated dialer, one process at a time.
 * A new session reaches the application through `options.ready`, exactly as a
 * new WebSocket session does, and replaces the old one there.
 */
export function acceptUpgrades(session: Session, options: Options, quic: QuicOptions, signal: AbortSignal,
  observe?: (outcome: Upgraded["session"] | Error, link?: Link) => void) {
  if (!supportsUpgrade(session)) return;
  const { peer } = session;
  let current: SessionSignals | undefined;
  let last = 0;
  const run = async (channel: SessionSignals) => {
    const active = AbortSignal.any([signal, channel.cancelled]);
    let link: Link | undefined;
    try {
      link = await start("listen", channel, quic, signal);
      // The dialer's idle wait starts before this one and must end first.
      const next = await bindLanes(link, {
        ...options, features: options.features | upgradeBit,
        // Only the peer that asked can complete this link.
        pins: () => options.pins().filter(pin => pin.id === peer),
        ready(upgraded) {
          channel.moveTo(upgraded);
          options.ready?.(upgraded);
          // An application that keeps both sessions can go on using this one.
          session.thaw();
        },
      }, {
        signal: active, waitMs: (quic.idleMs ?? defaultIdleMs) + 10000,
        // The dialer can still issue calls on the first session. Do not run one
        // now: closing that session would lose its reply.
        admit: () => settled(session, quic, active, admitMs, () => session.freeze()),
      });
      // The link can fail before the dialer's first frame completes the switch.
      if (next.signal.aborted) session.thaw();
      else next.signal.addEventListener("abort", () => session.thaw(), { once: true });
      observe?.(next, link);
    } catch (error) {
      link?.close();
      session.thaw();
      if (!session.signal.aborted) session.sendCarrierSignal(channel.attempt, new Uint8Array());
      observe?.(error instanceof Error ? error : new Error("PWF3 QUIC upgrade failed"), link);
    }
    await link?.closed;
    if (current === channel) current = undefined;
  };
  session.onCarrierSignal((attempt, payload) => {
    if (attempt === current?.attempt) return current.deliver(attempt, payload);
    if (attempt <= last || !payload.length) return;
    last = attempt;
    if (current) return session.sendCarrierSignal(attempt, new Uint8Array());
    current = new SessionSignals(session, attempt);
    current.deliver(attempt, payload);
    void run(current);
  });
}
