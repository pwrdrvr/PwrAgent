import { Pwf3CoreFeature, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import type { FederationConnectionPath } from "@pwragent/shared/contracts/federation";
import type { Session } from "@pwragent/federation/pwf3-transport/session";

const CORE_FEATURE_NAMES: ReadonlyArray<readonly [bigint, string]> = [
  [Pwf3CoreFeature.CORE_ZSTD, "zstd"],
  [Pwf3CoreFeature.CORE_ID_TABLE, "id_table"],
  [Pwf3CoreFeature.CORE_COLLECTION_DELTA, "collection_delta"],
  [Pwf3CoreFeature.CORE_PEER_DIR_DELTA, "peer_dir_delta"],
  [Pwf3CoreFeature.CORE_PQ_MLKEM768, "pq_mlkem768"],
  [Pwf3CoreFeature.CORE_RPC_CANCEL, "rpc_cancel"],
  [Pwf3CoreFeature.CORE_BULK_RESUME, "bulk_resume"],
  [Pwf3CoreFeature.CORE_STREAM_RELAY, "stream_relay"],
  [Pwf3CoreFeature.CORE_NATIVE, "native"],
  [Pwf3CoreFeature.CORE_CARRIER_UPGRADE, "carrier_upgrade"],
  [Pwf3CoreFeature.CORE_BULK_WINDOW, "bulk_window"],
];

const PROFILE_NAMES = new Map<number, string>(
  Object.entries(Pwf3ProfileId).map(([name, id]) => [id, name.toLowerCase()]),
);

export function formatPwf3CoreFeatures(mask: bigint | undefined): string[] {
  if (!mask) return [];
  const names: string[] = [];
  for (const [bit, label] of CORE_FEATURE_NAMES) {
    if ((mask & bit) !== 0n) names.push(label);
  }
  return names;
}

export function formatPwf3Profiles(
  profiles?: ReadonlyMap<number, number>,
): Record<string, number> {
  if (!profiles) return {};
  const result: Record<string, number> = {};
  for (const [id, version] of profiles) {
    const name = PROFILE_NAMES.get(id);
    if (name && Number.isInteger(version) && version > 0) {
      result[name] = version;
    }
  }
  return result;
}

function formatSessionId(session: Session): string {
  return session.sessionBindingId
    ? `federation-session:${Buffer.from(session.sessionBindingId).toString("hex")}`
    : "federation-session:pwf3";
}

export type Pwf3ActiveSessionInfo = {
  peerId: string;
  direction: "incoming" | "outgoing";
  sessionId: string;
  connectedAt: number;
  features: string[];
  profiles: Record<string, number>;
  zstdEnabled: boolean;
  carrier: Session["carrier"];
};

type TrackedSession = Pwf3ActiveSessionInfo & {
  signal: AbortSignal;
  readonly path: Session["carrierPath"];
  relayed: boolean;
  ingress: Session["ingress"];
  replaced: boolean;
  detachedByStop: boolean;
};

/** The path to show for a session, or nothing when only its addresses can tell. */
export function sessionPath({ path, relayed }: Pick<TrackedSession, "path" | "relayed">): FederationConnectionPath | undefined {
  if (path) return { kind: path.kind, ...(path.vpn ? { vpn: true } : {}), rttMs: path.rttMs };
  return relayed ? { kind: "connect-relay" } : undefined;
}

/** Authenticated transports only. Directory advertisements never create links.
 * Keep exact peer keys, independent of diagnostic cardinality and label limits. */
export class Pwf3LiveSessions {
  private readonly links = new Map<string, TrackedSession>();

  get active(): ReadonlyMap<string, TrackedSession> {
    return this.links;
  }

  open(session: Session, direction: "incoming" | "outgoing", connectedAt = Date.now()) {
    const { peer: peerId, signal } = session;
    if (!peerId || signal.aborted) return;
    const previous = this.links.get(peerId);
    if (previous?.signal === signal) return;
    if (previous) previous.replaced = true;
    const features = formatPwf3CoreFeatures(session.features);
    const current: TrackedSession = {
      signal, peerId, direction, connectedAt, sessionId: formatSessionId(session),
      features, profiles: formatPwf3Profiles(session.profiles), zstdEnabled: features.includes("zstd"),
      carrier: session.carrier ?? "websocket", get path() { return session.carrierPath; },
      relayed: session.relayed, ingress: session.ingress,
      replaced: false, detachedByStop: false,
    };
    this.links.set(peerId, current);
    signal.addEventListener("abort", () => {
      if (this.links.get(peerId) === current) this.links.delete(peerId);
    }, { once: true });
    return { current, previous };
  }

  clear() {
    for (const link of this.links.values()) link.detachedByStop = true;
    this.links.clear();
  }
}
