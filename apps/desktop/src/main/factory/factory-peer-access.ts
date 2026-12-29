import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";

/** A transport refusal says nothing about Factory enrollment or spend. */
export function factoryPeerDenialGuidance(code: unknown): string | undefined {
  switch (code) {
    case "capability_denied":
    case "forbidden":
    case WireErrorCode.ERR_SCOPE_DENIED:
      return "Ask the peer operator to check Peer access for this instance in Settings → Federation before retrying. If already Full, update both machines and reconnect.";
    case WireErrorCode.ERR_LINK_ORIGIN_FENCED:
      return "The peer does not accept this request through the current route.";
    case WireErrorCode.ERR_PEER_REVOKED:
      return "The pairing was revoked. Pair again in Settings → Federation only if both operators intend to restore access.";
    case WireErrorCode.ERR_AUTH_FAILED:
      return "The pairing could not be verified. Check it in Settings → Federation.";
    default:
      return undefined;
  }
}
