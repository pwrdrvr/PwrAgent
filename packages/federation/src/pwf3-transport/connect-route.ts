import {
  PWF3_CONNECT_NAVIGATION_VERSION, Pwf3CollectionId as Id, Pwf3ConnectVersion, Pwf3PeerRole, Pwf3ProfileId as Profile, type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import { connectCallVersion, historyKeys, route as routeSchema, turnKeys } from "@pwragent/shared/contracts/pwf3-registry";
import { phoneExtras, phoneOperations } from "@pwragent/shared/contracts/pwf3-phone";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { Session } from "./session";

export {
  activityField, createdSetupFailureField, lastPlainLaunchField, launchFields, lookupStagesField, receiptStagesField,
  stepsField, todoReopenField, workingField,
} from "@pwragent/shared/contracts/pwf3-registry";
export { connectCallVersion };
export const {
  actions: connectActionsVersion, link: connectLinkVersion, images: connectImageVersion,
  launch: connectLaunchVersion, inbox: connectInboxVersion, steer: connectSteerVersion,
  pictures: connectPictureVersion, activity: connectActivityVersion, voice: connectVoiceVersion, reopen: connectReopenVersion,
  starts: connectStartsVersion,
} = Pwf3ConnectVersion;
export const connectNavigationVersion = PWF3_CONNECT_NAVIGATION_VERSION;
export const { joinRunning: turnSteerField, connectImages: turnImagesField } = turnKeys;
export const {
  working: historyWorkingField, images: historyImagesField, pictures: historyPicturesField,
  activity: historyActivityField, steps: historyStepsField,
} = historyKeys;
const manage = 8n, operate = 7n;
/** A phone identity from Connect pairing. Any other route follows §11.3. */
export const connectDevice = /^device-[A-Za-z0-9_-]{43}$/;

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
  return shared === operate ? operate | manage | (link & phoneExtras) : shared;
}

/** The link scopes that a phone's call depends on, for admission and revocation. */
export function connectLinkScopes(required: bigint) {
  return required & manage ? operate | (required & ~manage) : required;
}

/**
 * Resolve one leg of a phone's routed call from v7 on. Returns nothing for any other
 * route, which then follows the ordinary §11.3 rules.
 */
export function connectLeg(session: Session, incoming: boolean, method: string, params: DetCbor, wireRoute: DetCbor) {
  const { profiles, role, peerRole, peer, localId } = session;
  const scope = method === "collection.read" && params instanceof Map && params.get(1) === Id.THREAD_LIST ? params.get(2) : undefined;
  const inventory = scope instanceof Map && scope.get(1) === "connect-owner" ? scope : undefined;
  const version = inventory ? Pwf3ConnectVersion.phoneRelay : connectCallVersion(method, params) ?? 0;
  const basicHistory = method === "thread.history" && version === Pwf3ConnectVersion.threads;
  if ((!basicHistory && version < connectActionsVersion) || (profiles?.get(Profile.CONNECT) ?? 0) < version) return;
  const route = decodeValue(routeSchema, wireRoute);
  const [device, sender] = route.path;
  if (!device || !connectDevice.test(device)) return;
  if (route.path.length === 1) {
    if (basicHistory || inventory || method === "connect.phoneGrant") return;
    // The phone names itself on its own verified socket, and nobody else.
    if (!incoming || !session.authenticatedConnectIngress || device !== peer || peerRole !== Pwf3PeerRole.client
      || route.delegatedCaller !== undefined || (profiles!.get(Profile.NAVIGATION) ?? 0) < connectNavigationVersion) return;
    const grants = session.receiveScopes & route.effectiveScopeMask;
    return { kind: "phone" as const, version,
      grants: (grants & 15n) | phoneOperations(grants, session.features, profiles) };
  }
  const [from, to] = incoming ? [peer, localId] : [localId, peer];
  const [caller, responder] = incoming ? [peerRole, role] : [role, peerRole];
  if (!gateway(caller) || route.delegatedCaller !== "phone:" + device) return;
  const sibling = route.path.length === 3 || route.destination !== to;
  if (sibling) {
    if ((profiles?.get(Profile.CONNECT) ?? 0) < Pwf3ConnectVersion.phoneRelay || !from || !to
      || route.path.at(-1) !== from || new Set(route.path).size !== route.path.length
      || route.path.includes(to) || route.path.includes(route.destination)
      || (route.destination === to ? route.path.length !== 3 || !owner(responder)
        : route.path.length !== 2 || !gateway(responder))) return;
    if (inventory && (inventory.get(3) !== route.destination || !(inventory.get(4) instanceof Uint8Array)
      || "device-" + Buffer.from(inventory.get(4) as Uint8Array).toString("base64url") !== device)) return;
    if (method === "collection.read" && !inventory && !(params instanceof Map
      && (params.get(1) === Id.PROJECT_DIRS || params.get(1) === Id.THREAD_TODOS))) return;
    if (method === "command.dispatch" && params instanceof Map && params.get(1) === "todo.action") {
      const input = params.get(7);
      if (!(input instanceof Map) || !(input.get(3) === "send_message"
        || (input.get(3) === "start_thread" && input.get(5) instanceof Map))) return;
    }
    // No terminal, Git, review, file transfer or operator decision delegation.
    if (method !== "connect.phoneGrant" && method !== "connect.checkStart" && method !== "connect.placement" && method !== "collection.read"
      && method !== "thread.history" && method !== "thread.window"
      && !(method === "connect.inbox" && params instanceof Map && ["list", "item"].includes(String(params.get(1))))
      && !((method === "command.dispatch" || method === "command.receipt") && params instanceof Map
        && params.get(2) === route.destination && ["thread.create", "turn.start", "todo.action", "todo.resolve"].includes(String(params.get(1))))) return;
    const grants = connectGrants(session.receiveScopes & session.peerReceiveScopes) & route.effectiveScopeMask & 15n;
    return { kind: "owner" as const, version: Math.max(version, Pwf3ConnectVersion.phoneRelay), grants };
  }
  if (basicHistory || inventory || method === "connect.phoneGrant" || route.path.length !== 2 || sender !== from || !owner(responder)) return;
  const grants = connectGrants(session.receiveScopes & session.peerReceiveScopes) & route.effectiveScopeMask;
  return { kind: "owner" as const, version,
    grants: (grants & 15n) | phoneOperations(grants, session.features, profiles) };
}
