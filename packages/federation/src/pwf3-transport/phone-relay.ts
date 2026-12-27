import { phoneOptions, type ConnectHostOptions } from "./connect-host";
import type { PipeOutcome } from "../pwf3-quic/record-pipe";
import type { QuicOptions } from "../pwf3-quic/upgrade";
import type { Session } from "./session";
import { openRelay, type RelayJoin, type RelayLink } from "./shared-relay";

/** As many as the Access route holds. */
const relayedPhones = 16;

type PhoneHostOptions = ConnectHostOptions & {
  local: NonNullable<ConnectHostOptions["local"]>;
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
  private readonly links = new Set<object>();

  constructor(private readonly options: PhoneHostOptions) {}

  get size() { return this.links.size; }

  /** `quic`: how a phone that asks for it can move this session to a direct link. */
  async answer(key: string, join: RelayJoin, signal: AbortSignal, quic?: QuicOptions): Promise<RelayLink> {
    const { options } = this;
    if (this.links.size >= relayedPhones) throw new Error("Too many phones");
    const id = "device-" + key;
    const { local } = options;
    const pins = () => local.pins().filter(pin => pin.id === id);
    if (!pins().length) throw new Error("Unknown phone");
    const slot = {};
    this.links.add(slot);
    const release = () => { this.links.delete(slot); };
    const session = phoneOptions(options, pins, true);
    try {
      const link = await openRelay(join, {
        ...session, observePairing: undefined, pipe: quic, observePipe: options.observePipe,
        subscribePins: refresh => local.subscribe(refresh),
        ready: (active: Session) => {
          active.signal.addEventListener("abort", () => options.closed?.(active), { once: true });
          session.ready?.(active);
        },
        // The gateway's own end closes an open link too, for as long as it lives.
      }, AbortSignal.any([signal, options.signal]));
      void link.ended.finally(release);
      return link;
    } catch (error) {
      release();
      throw error;
    }
  }
}
