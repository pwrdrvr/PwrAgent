import WebSocket from "ws";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Pin } from "../pwf3-crypto/index";
import type { IceServer } from "../pwf3-quic/link-process";
import { acceptPipe, RecordPipe, type PipeOutcome } from "../pwf3-quic/record-pipe";
import { acceptUpgrades, dialUpgrade, offersUpgrade, type QuicOptions, type Upgraded } from "../pwf3-quic/upgrade";
import { Session, type Options } from "./session";

// PWF3 over the PwrDrvr Connect session relay, contract version 1. The service
// pairs two signed-in devices and forwards binary frames. It is not trusted:
// the PWF3 handshake authenticates the peer against its local pin and encrypts
// every record, exactly as over a direct WebSocket. Being admitted by the
// service grants no federation rights.

const sessionProtocol = "pwrconnect.session.v1";
const ticketPrefix = "pwrconnect-ticket.";
const recordLimit = 65559;
// Both directions share the service's rate, and going over it ends the session.
// Each side stays below half of the rate and below half of the burst. The burst
// is two seconds' worth and never less than two frames, so the one record that
// a side may always send fits at any rate.
const rateShare = 0.45;
const burstSeconds = 0.75;
const keepaliveMs = 30000;
// The peer can close the first session just before the new one is ready here.
const switchMs = 10000;
// A PWF3 record is never this short. The relay has no way to signal a close.
const closeBytes = 2;

/** The answer to `POST /v1/sessions/{id}/join`. */
export interface RelayJoin {
  url: string;
  ticket: string;
  iceServers: readonly IceServer[];
  relay: { maxFrameBytes: number; bytesPerSecond: number } | null;
}

export type RelayEnd = "closed" | "declined" | "expired" | "revoked" | "idle" | "limit" | "lost";
const ends: readonly string[] = ["closed", "declined", "expired", "revoked", "idle", "limit"];

export class RelayError extends Error {
  constructor(readonly reason: RelayEnd | "unavailable") {
    super("Shared relay ended: " + reason);
  }
}

export interface RelayOptions extends Options {
  /** Set by the side that asked for the session. The other side answers. */
  pin?: Pin;
  /** Native QUIC for this link. The service's ICE servers are added to it. */
  quic?: QuicOptions;
  observeQuic?: Parameters<typeof acceptUpgrades>[4];
  /**
   * Native QUIC for a phone. It moves only the records of the one session, where
   * `quic` replaces the session. Used by the side that answers.
   */
  pipe?: QuicOptions;
  observePipe?: (outcome: PipeOutcome) => void;
  /** The session ended, also one that never became ready. */
  closed?: (session: Session) => void;
  /** Pin changes must reach a live session, whichever carrier it uses. */
  subscribePins: (refresh: () => void) => () => void;
}

export interface RelayLink {
  session: Session;
  /** Settles when the service ends the session, goes silent, or its socket is lost. */
  ended: Promise<RelayEnd>;
  /**
   * Move to native QUIC. Only the side that asked for the session may call it.
   * The socket stays open: revoking a device at the service must still end the
   * connection, although no data crosses the relay any more.
   */
  upgrade(signal: AbortSignal): Promise<Upgraded>;
  /**
   * Start delivering frames. The side that asked calls it once its handlers are
   * installed: the peer's first request can arrive together with its handshake.
   */
  release(): void;
  close(): void;
}

/** How long to wait before a frame of `size` bytes fits this side's share. */
export class RelayPace {
  private tokens: number;
  private at: number;

  constructor(private readonly bytesPerSecond: number, private readonly now = () => performance.now()) {
    this.tokens = this.burst;
    this.at = now();
  }

  private get burst() {
    return Math.max(this.bytesPerSecond * burstSeconds, recordLimit);
  }

  take(size: number) {
    const now = this.now();
    const rate = this.bytesPerSecond * rateShare;
    this.tokens = Math.min(this.burst, this.tokens + (now - this.at) / 1000 * rate) - size;
    this.at = now;
    return this.tokens >= 0 ? 0 : -this.tokens / rate * 1000;
  }
}

/** Notices a service that stopped answering. Checked before each ping. */
export class RelaySilence {
  private heard = true;

  /** Something arrived, or a pause ended and an answer may still be unread. */
  hear() {
    this.heard = true;
  }

  /** `paused`: the session holds the socket back, so an answer cannot be read. */
  check(paused: boolean) {
    const silent = !this.heard && !paused;
    this.heard = false;
    return silent;
  }
}

/** Resolves once both devices are present and the peer is authenticated. */
export function openRelay(join: RelayJoin, options: RelayOptions, signal: AbortSignal, waitMs = 30000): Promise<RelayLink> {
  const { pin, observeQuic, observePipe, closed, subscribePins, ...sessionOptions } = options;
  const served = (own: QuicOptions | undefined) => own && { ...own, iceServers: [...own.iceServers ?? [], ...join.iceServers] };
  const quic = served(options.quic), direct = pin ? undefined : served(options.pipe);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const url = new URL(join.url);
    const local = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "wss:" && !(local && url.protocol === "ws:")) throw new RelayError("unavailable");
    if (!join.relay || join.relay.maxFrameBytes < recordLimit) throw new RelayError("unavailable");
    // Nothing could be sent after the first burst, and no wait for it would end.
    if (!(join.relay.bytesPerSecond > 0)) throw new RelayError("unavailable");
    const pace = new RelayPace(join.relay.bytesPerSecond);
    const socket = new WebSocket(url, [sessionProtocol, ticketPrefix + join.ticket], {
      perMessageDeflate: false, maxPayload: join.relay.maxFrameBytes, followRedirects: false, handshakeTimeout: 10000,
      // The service may leave TCP open after its close frame.
      closeTimeout: 2000,
    } as WebSocket.ClientOptions);
    let session: Session | undefined;
    let pipe: RecordPipe | undefined;
    let reason: RelayEnd | undefined;
    let settle!: (reason: RelayEnd) => void;
    const ended = new Promise<RelayEnd>(done => { settle = done; });
    const moved = new Set<Session>();
    let upgrades = 0;
    const stopping = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    // After a move to QUIC this socket only carries a revocation. If the service
    // went silent, one could not arrive, so the connection must not outlive it.
    const silence = new RelaySilence();
    const keepalive = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (silence.check(socket.isPaused)) return finish("lost");
      socket.send("ping");
    }, keepaliveMs);
    keepalive.unref();

    const unsubscribe = subscribePins(() => {
      session?.refresh();
      for (const next of moved) next.refresh();
    });
    const finish = (cause: RelayEnd) => {
      if (reason) return;
      reason = cause;
      unsubscribe();
      stopping.abort();
      clearTimeout(timer);
      clearInterval(keepalive);
      for (const pending of timers) clearTimeout(pending);
      signal.removeEventListener("abort", stop);
      session?.close();
      if (session) closed?.(session);
      pipe?.close();
      for (const next of moved) next.close();
      reject(new RelayError(cause));
      settle(cause);
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(1000);
    };
    const stop = () => finish("closed");
    const timer = setTimeout(() => finish("lost"), waitMs);
    signal.addEventListener("abort", stop, { once: true });

    const later = (run: () => void, ms: number) => {
      const pending = setTimeout(() => {
        timers.delete(pending);
        run();
      }, ms);
      timers.add(pending);
    };
    // Runs before the application sees the new session and closes the old one.
    const follow: Options = {
      ...sessionOptions,
      ready(next) {
        if (reason) return next.close();
        moved.add(next);
        next.signal.addEventListener("abort", () => {
          moved.delete(next);
          if (!moved.size && session!.signal.aborted) stop();
        }, { once: true });
        options.ready?.(next);
      },
    };
    const link = (active: Session): RelayLink => ({
      session: active, ended, close: stop,
      release: () => active.thaw(),
      upgrade(attempt) {
        if (!pin || !quic) return Promise.reject(new Error("Native QUIC is not enabled for this link"));
        upgrades++;
        return dialUpgrade(active, pin, follow, quic, AbortSignal.any([attempt, stopping.signal])).finally(() => {
          upgrades--;
          if (!upgrades && !moved.size && active.signal.aborted) stop();
        });
      },
    });

    const read = () => {
      silence.hear();
      socket.resume();
    };
    const write = (bytes: Uint8Array, done: () => void) => {
      const send = () => {
        if (reason) return;
        socket.send(bytes, { binary: true }, error => error ? finish("lost") : done());
      };
      const wait = pace.take(bytes.length);
      if (wait) later(send, wait);
      else send();
    };
    const begin = () => {
      pipe = direct && new RecordPipe({
        first: true,
        relay: write, receive: record => session!.receive(record, true),
        broken: () => session!.close(E.ERR_PEER_DISCONNECTED),
      });
      session = new Session({
        relayed: true,
        write: (bytes, done) => pipe ? pipe.write(bytes, done) : write(bytes, done),
        pause() {
          pipe?.pause();
          // Only a close can still arrive there after a move.
          if (!pipe?.arrived) socket.pause();
        },
        resume() {
          read();
          pipe?.resume();
        },
        close(code) {
          if (reason) return;
          // A closed session never resumes, but the service can still revoke.
          read();
          const notice = Buffer.alloc(closeBytes);
          notice.writeUInt16BE(code);
          socket.send(notice, { binary: true });
          // Only a switch that is under way can still bring a new session. The
          // side that answers cannot tell, so it waits for the dialer to leave.
          if (!quic || (pin && !upgrades && !moved.size)) stop();
          else if (!moved.size) later(() => { if (!moved.size) stop(); }, switchMs);
        },
      }, {
        ...sessionOptions, features: offersUpgrade(options.features, quic ?? direct),
        ready(active) {
          clearTimeout(timer);
          if (pin) active.freeze();
          options.ready?.(active);
          if (!pin && quic) acceptUpgrades(active, follow, quic, stopping.signal, observeQuic);
          else if (pipe && direct) acceptPipe(active, pipe, direct, AbortSignal.any([stopping.signal, active.signal]), observePipe);
          resolve(link(active));
        },
      }, pin);
    };

    socket.on("message", (data, binary) => {
      silence.hear();
      if (reason || !Buffer.isBuffer(data)) return;
      if (binary) {
        if (data.length === closeBytes) session?.close();
        else if (pipe) pipe.frame(data);
        else if (session) session.receive(data, true);
        return;
      }
      const text = data.toString();
      if (text === "pong") return;
      let message: { type?: unknown; present?: unknown; reason?: unknown } | null;
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        return finish("lost");
      }
      // `null` and plain values are valid JSON too.
      if (!message || typeof message !== "object") return finish("lost");
      if (message.type === "ended") {
        finish(typeof message.reason === "string" && ends.includes(message.reason) ? message.reason as RelayEnd : "closed");
      } else if (message.type === "peer") {
        // Frames to an absent peer are dropped, so neither side may start early.
        if (message.present === true && !session) begin();
        else if (message.present === false && session) {
          session.close(E.ERR_PEER_DISCONNECTED);
          if (!moved.size) stop();
        }
      }
    });
    socket.on("close", code => finish(code === 4401 ? "revoked" : code === 4408 ? "expired" : code === 4429 ? "limit" : "lost"));
    socket.on("error", () => finish("lost"));
  });
}
