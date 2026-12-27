import type { ConnectClient } from "./client";
import type { Device, Join, Session } from "./contract";
import { ConnectError } from "./errors";
import { phoneCapability } from "./phone";
import type { ConnectPresence } from "./presence";

/** The only capability name PwrAgent uses. Real rights come from Federation. */
export const capability = "federation";

type Api = Pick<ConnectClient, "accept" | "decline" | "devices" | "end" | "identityOf" | "join" | "localTime">;

/** The part of `RelayLink` this needs. */
export interface RendezvousLink {
  ended: Promise<unknown>;
  close(): void;
}

/**
 * Finds the one directory entry that a pinned identity vouches for. The newest
 * wins when an install signed in again with another device key.
 */
export function findPeer(api: Pick<Api, "identityOf">, devices: readonly Device[], identity: string) {
  return devices
    .filter(device => !device.self && device.roles.includes("host") && api.identityOf(device) === identity)
    .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt)[0];
}

/** Ends a link when its session may no longer exist, and tells the service when the link ends. */
function attach(api: Api, id: string, expiresAt: number, link: RendezvousLink, done: () => void) {
  const timer = setTimeout(() => link.close(), Math.max(0, api.localTime(expiresAt) - Date.now()));
  void link.ended.finally(() => {
    clearTimeout(timer);
    done();
    // Closing the socket leaves the session open for two minutes, and open sessions are limited.
    api.end(id).catch(() => undefined);
  });
}

/** The approved iPhones this computer answers. They are not Federation peers. */
export interface PhoneAdmission<Link> {
  /** The approved key that vouches for the device behind this offer. */
  admit: (session: Session) => string | undefined;
  /** Opens the answering side for that one key. */
  answer: (key: string, join: Join, signal: AbortSignal) => Promise<Link>;
}

/**
 * Turns directory entries and offers into links between Federation peers.
 * Signing in grants nothing: both directions need an identity that this
 * computer already pinned, and the PWF3 handshake checks it once more.
 */
export class ConnectRendezvous<Link extends RendezvousLink = RendezvousLink> {
  private readonly links = new Map<string, Link>();
  private readonly answering = new Map<string, AbortController>();

  constructor(private readonly options: {
    api: Api;
    presence: Pick<ConnectPresence, "offer">;
    /** Whether an active Federation peer uses this identity key. */
    trusted: (identity: string) => boolean;
    /** Opens the answering side of a session. */
    answer: (join: Join, signal: AbortSignal) => Promise<Link>;
    phones?: PhoneAdmission<Link>;
    failed?: (code: string) => void;
  }) {}

  /** What to grant and how to answer, or nothing for a stranger. */
  private admit(session: Session) {
    const { api, trusted, answer, phones } = this.options;
    // One offer takes one route. A paired computer cannot ask for the phone's, nor a phone for Federation.
    if (session.requested.includes(phoneCapability)) {
      const phone = phones?.admit(session);
      return phone === undefined ? undefined
        : { granted: phoneCapability, open: (join: Join, signal: AbortSignal) => phones!.answer(phone, join, signal) };
    }
    const identity = api.identityOf(session.peer);
    return identity && trusted(identity) && session.requested.includes(capability) ? { granted: capability, open: answer } : undefined;
  }

  /** Reaches the peer that owns `identity`. `open` starts the calling side. */
  async dial(identity: string, open: (join: Join, signal: AbortSignal) => Promise<Link>, signal: AbortSignal) {
    const { api, presence } = this.options;
    const peer = findPeer(api, await api.devices(), identity);
    signal.throwIfAborted();
    if (!peer?.online) throw new ConnectError(peer ? "peer_offline" : "peer_unknown");
    const session = await presence.offer(peer.deviceId, [capability], signal);
    return this.open(session.id, open, signal);
  }

  /** Answers one offer. The service may repeat an offer it already sent. */
  async offered(session: Session) {
    const { api, failed } = this.options;
    const { id } = session;
    if (session.role !== "host" || this.answering.has(id) || this.links.has(id)) return;
    const stopping = new AbortController();
    this.answering.set(id, stopping);
    try {
      const admitted = this.admit(session);
      if (!admitted) return await api.decline(id);
      await api.accept(id, [admitted.granted]);
      await this.open(id, admitted.open, stopping.signal);
    } catch (error) {
      failed?.(error instanceof ConnectError ? error.code : "link");
    } finally {
      this.answering.delete(id);
    }
  }

  private async open(id: string, open: (join: Join, signal: AbortSignal) => Promise<Link>, signal: AbortSignal) {
    const { api } = this.options;
    // `signal` ends the attempt. A link that opened outlives it.
    const opening = new AbortController();
    const stop = () => opening.abort();
    signal.addEventListener("abort", stop, { once: true });
    let link: Link;
    let join: Join;
    try {
      signal.throwIfAborted();
      join = await api.join(id);
      link = await open(join, opening.signal);
    } catch (error) {
      api.end(id).catch(() => undefined);
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
    this.links.set(id, link);
    attach(api, id, join.expiresAt, link, () => {
      if (this.links.get(id) === link) this.links.delete(id);
    });
    if (signal.aborted) {
      link.close();
      signal.throwIfAborted();
    }
    return link;
  }

  /** The service ended a session. Stop on every path, including a direct one. */
  ended(id: string) {
    this.answering.get(id)?.abort();
    this.links.get(id)?.close();
  }

  close() {
    for (const stopping of [...this.answering.values()]) stopping.abort();
    for (const link of [...this.links.values()]) link.close();
  }
}
