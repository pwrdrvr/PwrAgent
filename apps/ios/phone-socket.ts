import type { ViewerSocket } from "../../packages/federation/relay/viewer";
import { openCarrier, Ways, type Carrier, type Way } from "./carriers";
import type { Computer } from "./dashboard";

export const from64 = (data: string) => Uint8Array.from(atob(data), character => character.charCodeAt(0));
export const to64 = (bytes: Uint8Array) => {
  // A photograph has more bytes than one call can take as arguments.
  let text = "";
  for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
  return btoa(text);
};

export const isTailnetTeam = (team: string) => team === "tailscale" || team === "tailscale-direct";

export const ways = new Ways();
/** The shortest time that a try gets before a change of network starts it again. */
const restartMs = 1000;

// Only Swift can open a protected WebSocket. PWF3 records cross this
// bridge in order, with one outstanding receive and a bounded send queue.
export class PhoneSocket extends EventTarget implements ViewerSocket {
  readonly protocol = "pwragent-fed.v3";
  /** The way that opened. */
  carrier: Carrier = "cloudflare";
  private id = crypto.randomUUID();
  private readonly opening = new Set<Carrier>();
  private sending = Promise.resolve();
  private closed = false;
  private sent = 0;
  bufferedAmount = 0;
  /** The path that carries the records now, where it is a direct one. */
  private path?: "direct-lan" | "direct-wan";
  direct?: ViewerSocket["direct"];
  private signal?: (attempt: number, payload: Uint8Array) => void;
  private heard = false;
  private established = false;
  private handshake?: ReturnType<typeof setTimeout>;
  private unfollow?: () => void;
  /** The computer proved who it is and then closed because it removed this iPhone. */
  removed = false;

  constructor(private readonly host: Computer, private readonly life: AbortSignal) {
    super();
    life.addEventListener("abort", this.close, { once: true });
  }

  /** What carries the session now. An event of this name says that it changed. */
  get way(): Way {
    if (this.host.team === "tailscale-direct") return "tailscale-direct";
    if (this.host.team === "tailscale") return "tailscale";
    return this.carrier === "cloudflare" ? "cloudflare" : this.path ?? "relay";
  }

  private call(action: string, extra: Record<string, string> = {}, carrier = this.carrier, id = this.id) {
    return window.webkit.messageHandlers.phone.postMessage({
      slot: this.host.id, id, action, ...(carrier === "connect" && { connect: "relay" }), ...extra });
  }

  /** False when only a sign-in to Cloudflare Access can help. */
  async open(interactive: boolean, pairing = false) {
    let again: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined, started = 0;
    // A try that began on the network before this one can wait 20 seconds for
    // nothing. iOS often reports one change as several.
    if (!interactive) this.unfollow = ways.onChange(() => {
      if (!again) return this.moved();
      timer ??= setTimeout(() => {
        timer = undefined;
        again?.();
      }, Math.max(0, started + restartMs - Date.now()));
    });
    try {
      for (;;) {
        const next = new Promise<"again">(resolve => { again = () => resolve("again"); });
        started = Date.now();
        const opened = await Promise.race([this.race(interactive, pairing), next]);
        if (opened !== "again") {
          if (!opened || this.closed) return false;
          this.carrier = opened;
          return true;
        }
        if (this.closed) return false;
        this.giveUp();
        this.id = crypto.randomUUID();
      }
    } finally {
      clearTimeout(timer);
      again = undefined;
    }
  }

  /** One race of both ways, for as long as this ID is the socket's. */
  private async race(interactive: boolean, pairing: boolean) {
    const { id: computer, key, hostname, team, port } = this.host, { id } = this;
    const stopped = () => this.closed || id !== this.id;
    let direct = false;
    const opened = await openCarrier(async carrier => {
      this.opening.add(carrier);
      const state = await this.call("open", carrier === "connect" ? { key }
        : { host: hostname, team, ...(port !== undefined && { port: String(port) }), interactive: interactive ? "yes" : "no" }, carrier)
        .finally(() => { if (id === this.id) this.opening.delete(carrier); });
      if (carrier === "connect") direct = state === "ready:direct";
      return state === "ready:direct" ? "ready" : state;
    }, carrier => { void this.call("close", {}, carrier, id).catch(() => {}); }, { interactive: interactive || isTailnetTeam(team), computer, ways, pairing, stopped });
    // Swift looks for the link. Its setup messages go through the session.
    if (opened === "connect" && direct && !stopped()) this.direct = {
      ready: send => {
        this.signal = send;
        void this.call("direct").catch(this.close);
      },
      receive: (attempt, payload) => { void this.call("signal", { attempt: String(attempt), data: to64(payload) }).catch(() => {}); },
    };
    return opened;
  }

  /** Both can still be opening. */
  private giveUp() {
    for (const carrier of this.opening) void this.call("close", {}, carrier).catch(() => {});
    this.opening.clear();
  }

  /** The session has begun. From here on the viewer finds out by itself whether the link lives. */
  ready() {
    this.established = true;
    clearTimeout(this.handshake);
  }

  /** The network changed under a handshake. */
  private moved() {
    if (!this.established) this.handshake ??= setTimeout(() => {
      // That says nothing about this way on the new network.
      this.sent = 0;
      this.close();
    }, 3000);
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.life.removeEventListener("abort", this.close);
    // It opened, and nobody answered there. The next try starts with the other way.
    if (this.sent && !this.heard && !this.life.aborted) ways.failed(this.host.id, this.carrier, new Error("access:connect-no-answer"));
    this.unfollow?.();
    clearTimeout(this.handshake);
    this.opening.add(this.carrier);
    this.giveUp();
    this.dispatchEvent(new Event("close"));
  };

  send(bytes: Uint8Array) {
    // It ended before the viewer listened, which would wait 15 seconds for an answer.
    if (this.closed) return void this.dispatchEvent(new Event("close"));
    if (bytes.length > 65559 || this.bufferedAmount + bytes.length > 262144) return this.close();
    this.sent++;
    this.bufferedAmount += bytes.length;
    this.sending = this.sending.then(async () => {
      if (!this.closed) await this.call("send", { data: to64(bytes) });
      this.bufferedAmount -= bytes.length;
    }).catch(this.failed);
    if (!this.reading) void this.receive();
  }

  private reading = false;
  private async receive() {
    this.reading = true;
    try {
      while (!this.closed) {
        const next = await this.call("next"), [kind, first, second] = next.split(":");
        if (this.closed) return;
        if (kind === "direct") {
          this.path = first === "direct-lan" ? first : "direct-wan";
          this.dispatchEvent(new Event("way"));
        }
        // Without a session to carry it, the link gives up by itself.
        else if (kind === "signal") try { this.signal?.(Number(first), from64(second)); } catch { /* It tries again. */ }
        else {
          this.heard = true;
          clearTimeout(this.handshake);
          this.handshake = undefined;
          this.dispatchEvent(new MessageEvent("message", { data: from64(next).buffer }));
        }
      }
    } catch (error) { this.failed(error); }
  }

  /** A send can hear why the link ended before the read that waits does. */
  private failed = (error: unknown) => {
    if (this.closed) return;
    // The second message goes out only once the computer's pinned key has
    // signed this handshake. Before that, anyone could be answering.
    this.removed = this.sent > 1 && String(error instanceof Error ? error.message : error).includes("access-removed");
    this.close();
  };
}
