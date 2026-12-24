import type { RawData, WebSocket } from "ws";
import { RelaySilence } from "../pwf3-transport/shared-relay";
import type { ConnectClient } from "./client";
import { CONTRACT, DEVICE_PROTOCOL, type DeviceEvent, type EndReason, type Session } from "./contract";
import { ConnectError } from "./errors";

const socketPath = "/v1/device/socket";
const pingMs = 30_000;
const helloMs = 15_000;
const firstRetryMs = 1000;
const lastRetryMs = 60_000;
// A burst of devices coming online is one change to the reader.
const directoryMs = 1500;
const earlyLimit = 64;
// A peer that is there answers at once. The service would hold the offer for two
// minutes, and the caller has other routes to try.
const answerMs = 30_000;

export type PresenceState =
  | "stopped" | "connecting" | "online" | "waiting"
  /** The login is gone. A person has to sign in again. */
  | "signed_out"
  /** This device was removed. Its key can never be used again. */
  | "device_revoked"
  /** A newer socket of this device took over. */
  | "replaced"
  /** The service refused, and retrying would not help. */
  | "failed";

export interface PresenceOptions {
  client: Pick<ConnectClient, "openSocket" | "key" | "token" | "offer" | "session" | "end">;
  /** A device asks for a session. It may be delivered more than once. */
  offered: (session: Session) => void;
  /** Stop now, on every path. */
  ended: (sessionId: string) => void;
  /** The directory may have changed. Called once for a burst of changes. */
  directory: () => void;
  state?: (state: PresenceState) => void;
  random?: () => number;
}

type Outcome = "accepted" | ConnectError;

const reasons: readonly string[] = ["closed", "declined", "expired", "revoked", "idle", "limit"] satisfies EndReason[];
const endedBy = (reason: unknown) =>
  new ConnectError(typeof reason === "string" && reasons.includes(reason) ? reason : "closed");

/**
 * The service itself refused, and asking again would get the same answer. A
 * 402 is not final: it ends when the account's plan changes, without this device.
 */
function final(error: ConnectError) {
  const { status = 0, closeCode } = error.detail;
  return closeCode === 4400
    || (status >= 400 && status < 500 && ![401, 402, 408, 429].includes(status) && error.code !== "http_error");
}

interface Waiting {
  settle: (outcome: Outcome) => void;
}

/**
 * Keeps this device online and carries its offers. Events are hints: after each
 * reconnect, everything still awaited is read again.
 */
export class ConnectPresence {
  private current: PresenceState = "stopped";
  private stopping?: AbortController;
  private readonly waiting = new Map<string, Waiting>();
  /** Answers that overtook the response which names their session. */
  private readonly early = new Map<string, Outcome>();
  private offering = 0;
  /** Counts connections, to notice one that began while an offer was on its way. */
  private greetings = 0;
  private directoryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: PresenceOptions) {}

  get state() {
    return this.current;
  }

  start() {
    if (this.stopping) return;
    const stopping = new AbortController();
    this.stopping = stopping;
    void this.run(stopping.signal);
  }

  stop() {
    this.stopping?.abort();
    this.stopping = undefined;
    clearTimeout(this.directoryTimer);
    this.directoryTimer = undefined;
    for (const { settle } of [...this.waiting.values()]) settle(new ConnectError("cancelled"));
    this.early.clear();
    this.become("stopped");
  }

  private become(state: PresenceState) {
    if (this.current === state) return;
    this.current = state;
    this.options.state?.(state);
  }

  /** Asks a device for a session and waits for its answer. */
  async offer(targetDeviceId: string, capabilities: string[], signal: AbortSignal): Promise<Session> {
    signal.throwIfAborted();
    const { client } = this.options;
    // The answer arrives on the socket, so an offer without one is wasted.
    if (this.current !== "online") throw new ConnectError("offline");
    const { greetings } = this;
    let session: Session;
    this.offering++;
    try {
      session = await client.offer(targetDeviceId, capabilities);
    } finally {
      this.offering--;
    }
    const { id } = session;
    const overtaken = this.early.get(id);
    if (!this.offering) this.early.clear();
    else this.early.delete(id);
    let outcome: Outcome;
    if (signal.aborted) outcome = new ConnectError("cancelled");
    else if (overtaken) outcome = overtaken;
    else if (session.state === "accepted") outcome = "accepted";
    else if (session.state === "ended") outcome = endedBy(session.endedReason);
    else {
      const answer = this.wait(id, signal);
      // The answer may have been sent while no socket was there to hear it.
      if (this.greetings !== greetings) void this.reread(id);
      outcome = await answer;
    }
    if (outcome === "accepted") return session;
    // Nobody will use it, and open sessions are limited.
    if (outcome.code !== "declined") void client.end(id).catch(() => undefined);
    throw outcome;
  }

  private wait(id: string, signal: AbortSignal) {
    return new Promise<Outcome>(resolve => {
      const settle = (outcome: Outcome) => {
        if (this.waiting.get(id) !== entry) return;
        this.waiting.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(outcome);
      };
      const entry: Waiting = { settle };
      const cancel = () => settle(new ConnectError("cancelled"));
      const timer = setTimeout(() => settle(new ConnectError("expired")), answerMs);
      this.waiting.set(id, entry);
      signal.addEventListener("abort", cancel, { once: true });
      if (!this.stopping) settle(new ConnectError("cancelled"));
    });
  }

  private answered(id: string, outcome: Outcome) {
    const waiting = this.waiting.get(id);
    if (waiting) return waiting.settle(outcome);
    if (!this.offering) return;
    this.early.set(id, outcome);
    if (this.early.size > earlyLimit) this.early.delete(this.early.keys().next().value!);
  }

  private async run(signal: AbortSignal) {
    let failures = 0;
    while (!signal.aborted) {
      this.become("connecting");
      let error: unknown;
      try {
        await this.attend(signal, () => { failures = 0; });
      } catch (cause) {
        error = cause;
      }
      if (signal.aborted) return;
      const known = error instanceof ConnectError ? error : new ConnectError("protocol");
      if (known.code === "signed_out" || known.code === "device_revoked") return this.become(known.code);
      if (known.detail.closeCode === 4409) return this.become("replaced");
      if (final(known)) return this.become("failed");
      const step = Math.min(lastRetryMs, firstRetryMs * 2 ** Math.min(failures++, 10));
      // Spread out, so that everyone does not return at once after an outage.
      const pause = Math.max(known.retryAfterMs ?? 0, step * (0.5 + (this.options.random ?? Math.random)() / 2));
      this.become("waiting");
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, pause);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  /** Runs one socket until it ends, which is always an error. */
  private async attend(signal: AbortSignal, healthy: () => void): Promise<never> {
    const { client } = this.options;
    const socket: WebSocket = await client.openSocket(socketPath, DEVICE_PROTOCOL, signal);
    const silence = new RelaySilence();
    let greeted = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    let greeting: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      return await new Promise<never>((_resolve, reject) => {
        const fail = (closeCode: number) => reject(new ConnectError("closed", { closeCode }));
        stop = () => fail(1000);
        signal.addEventListener("abort", stop, { once: true });
        greeting = setTimeout(() => reject(new ConnectError("timeout")), helloMs);
        socket.on("close", code => {
          // A lapse and a revocation look alike here. The next refresh tells.
          if (code === 4401) reject(new ConnectError("invalid_token"));
          else fail(code);
        });
        socket.on("error", () => fail(1006));
        socket.on("message", (data: RawData, binary: boolean) => {
          silence.hear();
          if (binary || !Buffer.isBuffer(data) || signal.aborted) return;
          const text = data.toString();
          if (text === "pong") return healthy();
          let event: DeviceEvent;
          try {
            event = JSON.parse(text) as DeviceEvent;
          } catch {
            return reject(new ConnectError("protocol"));
          }
          if (!event || typeof event !== "object") return reject(new ConnectError("protocol"));
          if (greeted) return this.heard(event);
          if (event.type !== "hello" || event.deviceId !== client.key.id || event.contract !== CONTRACT) {
            return reject(new ConnectError("protocol"));
          }
          greeted = true;
          this.greetings++;
          clearTimeout(greeting);
          this.become("online");
          this.directoryChanged();
          for (const id of [...this.waiting.keys()]) void this.reread(id);
        });
        ping = setInterval(() => {
          if (silence.check(false)) return reject(new ConnectError("timeout"));
          // The service closes the socket when the access token lapses.
          client.token().catch((error: unknown) => {
            if (error instanceof ConnectError && error.code === "signed_out") reject(error);
          });
          socket.send("ping", error => {
            if (error) fail(1006);
          });
        }, pingMs);
        socket.resume();
      });
    } finally {
      clearInterval(ping);
      clearTimeout(greeting);
      if (stop) signal.removeEventListener("abort", stop);
      socket.close(1000);
      // A silent peer never answers the close.
      setTimeout(() => socket.terminate(), 2000).unref();
    }
  }

  private heard(event: DeviceEvent) {
    switch (event.type) {
      case "offer":
        if (event.session?.id && event.session.peer) this.options.offered(event.session);
        break;
      case "accepted":
        if (event.session?.id) this.answered(event.session.id, "accepted");
        break;
      case "declined":
        this.answered(event.sessionId, new ConnectError("declined"));
        break;
      case "ended":
        this.answered(event.sessionId, endedBy(event.reason));
        this.options.ended(event.sessionId);
        break;
      case "devices":
        this.directoryChanged();
        break;
      default:
        // Newer services may add events.
        break;
    }
  }

  private directoryChanged() {
    this.directoryTimer ??= setTimeout(() => {
      this.directoryTimer = undefined;
      this.options.directory();
    }, directoryMs);
  }

  private async reread(id: string) {
    try {
      const session = await this.options.client.session(id);
      if (session.state === "accepted") this.answered(id, "accepted");
      else if (session.state === "ended") this.answered(id, endedBy(session.endedReason));
    } catch (error) {
      if (error instanceof ConnectError && error.code === "not_found") this.answered(id, new ConnectError("closed"));
    }
  }
}
