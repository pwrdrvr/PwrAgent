import { phoneOptions, type ConnectHostOptions } from "./connect-host";
import type { PipeOutcome } from "../pwf3-quic/record-pipe";
import type { QuicOptions } from "../pwf3-quic/upgrade";
import { openRelay, type RelayJoin, type RelayLink } from "./shared-relay";

/** As many as the Access route holds. */
const relayedPhones = 16;
/** A phone uses three at most. After a lost network its old ones take a while to be noticed. */
const relayedPerPhone = 6;

type PhoneHostOptions = ConnectHostOptions & {
  local: NonNullable<ConnectHostOptions["local"]> & {
    /** Whether this key was approved here once. Such a phone gets nothing, but learns that it was removed. */
    removed?: (key: string) => boolean;
  };
  observePipe?: (outcome: PipeOutcome) => void;
};

/**
 * The phone route of a gateway without Cloudflare in front of it. The caller
 * has checked that an approved phone key vouches for the Connect device. That
 * takes the place of the Access check, and only for that one key: here the
 * handshake can prove no other phone, and this route never pairs one. Grants,
 * dashboard and routing are those of the Access route.
 */
export class PhoneRelay {
  private readonly links = new Set<{ key: string; stopping: AbortController }>();

  constructor(private readonly options: PhoneHostOptions) {}

  get size() { return this.links.size; }

  /** `quic`: how a phone that asks for it can move this session to a direct link. */
  async answer(key: string, join: RelayJoin, signal: AbortSignal, quic?: QuicOptions): Promise<RelayLink> {
    const { options } = this;
    const id = "device-" + key;
    const { local } = options;
    const pins = () => local.pins().filter(pin => pin.id === id);
    // Without a pin the handshake can only end, with the reason.
    if (!pins().length && !local.removed?.(key)) throw new Error("Unknown phone");
    // Its oldest is the likeliest dead one. The others' places are not its to take.
    const own = [...this.links].filter(link => link.key === key);
    if (own.length >= relayedPerPhone) {
      own[0].stopping.abort();
      this.links.delete(own[0]);
    }
    if (this.links.size >= relayedPhones) throw new Error("Too many phones");
    const slot = { key, stopping: new AbortController() };
    this.links.add(slot);
    const release = () => { this.links.delete(slot); };
    const session = phoneOptions(options, pins, true);
    try {
      const link = await openRelay(join, {
        ...session, observePairing: undefined, pipe: quic, observePipe: options.observePipe,
        subscribePins: refresh => local.subscribe(refresh),
        closed: options.closed,
        // The gateway's own end closes an open link too, for as long as it lives.
      }, AbortSignal.any([signal, options.signal, slot.stopping.signal]));
      void link.ended.finally(release);
      return link;
    } catch (error) {
      release();
      throw error;
    }
  }
}
