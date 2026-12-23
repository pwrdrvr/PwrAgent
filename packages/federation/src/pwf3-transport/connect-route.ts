import { Pwf3CollectionId as Id, Pwf3PeerRole, Pwf3ProfileId as Profile, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { NativeRoute } from "./native-rpc";
import type { Session } from "./session";

// §11.3.2 carries a phone's typed calls to another owner behind its gateway.
// CONNECT v5 added threads. v6 changed only the phone's dashboard. v7 adds
// to-dos, launch targets, new threads and live review checks.
export const connectActionsVersion = 7;
// v8 adds connect.link between the phone and its own gateway. No owner leg
// changes, so desktop links stay on v7.
export const connectLinkVersion = 8;
// The phone projections these reads use. A desktop link negotiates an older
// NAVIGATION profile for its own reads, so CONNECT v7 implies this contract.
export const connectNavigationVersion = 5;
const manage = 8n, operate = 7n;
/** A phone identity from Connect pairing. Any other route follows §11.3. */
export const connectDevice = /^device-[A-Za-z0-9_-]{43}$/;

const actions = new Set<DetCbor | undefined>([
  "thread.create", "todo.action", "todo.resolve", "todo.check", "todo.deploy",
]);

/** The CONNECT version that lets a phone send this call to another owner. */
export function connectCallVersion(method: unknown, params: DetCbor | undefined) {
  if (method === "thread.history") return 5;
  if (!(params instanceof Map)) return;
  const tag = params.get(1);
  if (method === "command.dispatch" || method === "command.receipt") {
    return tag === "turn.start" ? 5 : actions.has(tag) ? connectActionsVersion : undefined;
  }
  const scope = params.get(2);
  if (method !== "collection.read" || !(scope instanceof Map)) return;
  const kind = scope.get(1);
  return (tag === Id.PROJECT_DIRS && kind === "roots")
    || (tag === Id.THREAD_TODOS && (kind === "thread" || (kind === "feed" && scope.get(2) === "connect")))
    || (tag === Id.THREAD_LIST && kind === "exact" && scope.get(2) === "summary" && scope.has(4))
    ? connectActionsVersion : undefined;
}

function gateway(role: Pwf3PeerRole | undefined) {
  return role === Pwf3PeerRole.gateway || role === Pwf3PeerRole.dual;
}

function owner(role: Pwf3PeerRole | undefined) {
  return role === Pwf3PeerRole.owner || role === Pwf3PeerRole.dual;
}

/**
 * Add the phone's own manage right to a computer's access. Pairing grants it.
 * Two computers already start threads and act on to-dos with turn control, so
 * their link supplies operate and never needs a manage grant of its own.
 */
export function connectGrants(link: bigint) {
  const shared = link & operate;
  return shared === operate ? operate | manage : shared;
}

/** The link scopes that a phone's call depends on, for admission and revocation. */
export function connectLinkScopes(required: bigint) {
  return required & manage ? operate : required;
}

/**
 * Resolve one leg of a phone's routed v7 call. Returns nothing for any other
 * route, which then follows the ordinary §11.3 rules.
 */
export function connectLeg(session: Session, incoming: boolean, method: string, params: DetCbor, route: NativeRoute) {
  const { profiles, role, peerRole, peer, localId } = session;
  const [device, sender] = route.path;
  if (connectCallVersion(method, params) !== connectActionsVersion
    || (profiles?.get(Profile.CONNECT) ?? 0) < connectActionsVersion || !device || !connectDevice.test(device)) return;
  if (route.path.length === 1) {
    // The phone names itself on its own verified socket, and nobody else.
    if (!incoming || !session.authenticatedConnectIngress || device !== peer || peerRole !== Pwf3PeerRole.client
      || route.delegatedCaller !== undefined || (profiles!.get(Profile.NAVIGATION) ?? 0) < connectNavigationVersion) return;
    return { kind: "phone" as const, grants: session.receiveScopes & route.effectiveScopeMask };
  }
  const [from, to] = incoming ? [peer, localId] : [localId, peer];
  const [caller, responder] = incoming ? [peerRole, role] : [role, peerRole];
  if (route.path.length !== 2 || sender !== from || route.destination !== to || !gateway(caller) || !owner(responder)
    || route.delegatedCaller !== "phone:" + device) return;
  return { kind: "owner" as const,
    grants: connectGrants(session.receiveScopes & session.peerReceiveScopes) & route.effectiveScopeMask };
}
