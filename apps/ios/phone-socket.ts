import type { ViewerSocket } from "../../packages/federation/relay/viewer";
import { openCarrier, Refusals, type Carrier } from "./carriers";
import type { Computer } from "./dashboard";

export const from64 = (data: string) => Uint8Array.from(atob(data), character => character.charCodeAt(0));
export const to64 = (bytes: Uint8Array) => {
  // A photograph has more bytes than one call can take as arguments.
  let text = "";
  for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
  return btoa(text);
};

export const refusals = new Refusals();

// Only Swift can open a protected WebSocket. PWF3 records cross this
// bridge in order, with one outstanding receive and a bounded send queue.
export class PhoneSocket extends EventTarget implements ViewerSocket {
  readonly protocol = "pwragent-fed.v3";
  /** The way that opened. */
  carrier: Carrier = "cloudflare";
  private readonly id = crypto.randomUUID();
  private sending = Promise.resolve();
  private closed = false;
  private sent = 0;
  bufferedAmount = 0;
  /** The computer proved who it is and then closed because it removed this iPhone. */
  removed = false;

  constructor(private readonly host: Computer, private readonly signal: AbortSignal) {
    super();
    signal.addEventListener("abort", this.close, { once: true });
  }

  private call(action: string, extra: Record<string, string> = {}) {
    return window.webkit.messageHandlers.phone.postMessage({
      slot: this.host.id, id: this.id, action, ...(this.carrier === "connect" && { connect: "relay" }), ...extra });
  }

  /** False when only a sign-in to Cloudflare Access can help. */
  async open(interactive: boolean, pairing = false) {
    const { id, key, hostname, team } = this.host;
    const opened = await openCarrier(async carrier => {
      this.carrier = carrier;
      const state = await this.call("open", carrier === "connect" ? { key }
        : { host: hostname, team, interactive: interactive ? "yes" : "no" });
      // Swift may have opened it before it heard that nobody waits any more.
      if (this.closed) void this.call("close").catch(() => {});
      return state;
    }, { interactive, computer: id, refusals, pairing, stopped: () => this.closed });
    return opened !== undefined && !this.closed;
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.close);
    void this.call("close").catch(() => {});
    this.dispatchEvent(new Event("close"));
  };

  send(bytes: Uint8Array) {
    if (this.closed || bytes.length > 65559 || this.bufferedAmount + bytes.length > 262144) return this.close();
    this.sent++;
    this.bufferedAmount += bytes.length;
    this.sending = this.sending.then(async () => {
      if (!this.closed) await this.call("send", { data: to64(bytes) });
      this.bufferedAmount -= bytes.length;
    }).catch(this.close);
    if (!this.reading) void this.receive();
  }

  private reading = false;
  private async receive() {
    this.reading = true;
    try {
      while (!this.closed) {
        const data = from64(await this.call("next")).buffer;
        if (!this.closed) this.dispatchEvent(new MessageEvent("message", { data }));
      }
    } catch (error) {
      // The second message goes out only once the computer's pinned key has
      // signed this handshake. Before that, anyone could be answering.
      this.removed = this.sent > 1 && String(error instanceof Error ? error.message : error).includes("access-removed");
      this.close();
    }
  }
}
