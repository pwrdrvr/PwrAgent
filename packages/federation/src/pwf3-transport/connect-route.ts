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
// v9 carries the images of a message, to any owner, and counts them in a
// thread's history. An owner on an older build says so before anything is sent.
export const connectImageVersion = 9;
// v10 adds what a new thread can run with: each provider's models and settings
// in the launch targets, and the choices in the request. It changes no older
// call, so an owner without it still starts threads on its defaults.
export const connectLaunchVersion = 10;
// v11 adds connect.inbox, one computer's share of the action inbox, and a
// count of it in the dashboard. An older owner still sends its to-dos on v7.
export const connectInboxVersion = 11;
// v12 lets a reply join the running turn, and says in a thread's history that
// one is running. An owner without it queues every reply for its own turn.
export const connectSteerVersion = 12;
/** Where a turn's input asks to join the running turn. */
export const turnSteerField = 25;
/** Where a history read asks for a running turn, and where its page answers. */
export const historyWorkingField = 7, workingField = 5;
// v13 lets a phone see the pictures of a message. It names them in a thread's
// history instead of counting them, and reads each one from its owner.
export const connectPictureVersion = 13;
// v14 shows a phone what a turn did: when each message was written, the steps
// before it, and the text of a running turn as its provider writes it.
export const connectActivityVersion = 14;
/** Where a history read asks for that, or for the steps before one message, and where a page answers. */
export const historyActivityField = 10, historyStepsField = 11, activityField = 6, stepsField = 7;
// v15 adds connect.voice between the phone and its own gateway: a live voice
// call whose audio goes elsewhere. No owner leg changes, so no other owner has
// to know it, and a voice call reaches them through the calls above.
export const connectVoiceVersion = 15;
// v16 lets a phone take back the dismissal of a to-do, on any owner. The
// request names the version of the card that the dismissal made.
export const connectReopenVersion = 16;
/** Where the input of a dismissal asks to take it back. */
export const todoReopenField = 3;
/** The input fields of a new thread that carry a choice. Anything up to the title is older. */
export const launchFields = {
  executionMode: 5, serviceTier: 6, reasoningEffort: 7, fastMode: 8, workMode: 14, environment: 22,
} as const;
/** A thread that started although its environment's setup failed says so here. */
export const createdSetupFailureField = 7;
export const lastPlainLaunchField = 4;
/** Where a turn's input names its images, and a history read asks for them. */
export const turnImagesField = 23, historyImagesField = 6, historyPicturesField = 9;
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
  if (method === "thread.history") {
    return !(params instanceof Map) ? 5 : params.has(historyActivityField) || params.has(historyStepsField) ? connectActivityVersion
      : params.has(historyPicturesField) ? connectPictureVersion
      : params.has(historyWorkingField) ? connectSteerVersion : params.has(historyImagesField) ? connectImageVersion : 5;
  }
  if (method === "connect.image") return params instanceof Map && params.get(1) === "get" ? connectPictureVersion : connectImageVersion;
  if (method === "connect.inbox") return connectInboxVersion;
  if (!(params instanceof Map)) return;
  const tag = params.get(1);
  if (method === "command.dispatch" || method === "command.receipt") {
    const input = params.get(7);
    if (tag === "turn.start") {
      return !(input instanceof Map) ? 5 : input.has(turnSteerField) ? connectSteerVersion
        : input.has(turnImagesField) ? connectImageVersion : 5;
    }
    if (tag === "thread.create" && input instanceof Map
      && [...input.keys()].some(key => Number(key) > lastPlainLaunchField)) return connectLaunchVersion;
    if (tag === "todo.resolve" && input instanceof Map && input.has(todoReopenField)) return connectReopenVersion;
    return actions.has(tag) ? connectActionsVersion : undefined;
  }
  const scope = params.get(2);
  if (method !== "collection.read" || !(scope instanceof Map)) return;
  const kind = scope.get(1);
  if (tag === Id.PROJECT_DIRS && kind === "roots" && scope.has(2)) return connectLaunchVersion;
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
 * Resolve one leg of a phone's routed call from v7 on. Returns nothing for any other
 * route, which then follows the ordinary §11.3 rules.
 */
export function connectLeg(session: Session, incoming: boolean, method: string, params: DetCbor, route: NativeRoute) {
  const { profiles, role, peerRole, peer, localId } = session;
  const [device, sender] = route.path;
  const version = connectCallVersion(method, params) ?? 0;
  if (version < connectActionsVersion || (profiles?.get(Profile.CONNECT) ?? 0) < version
    || !device || !connectDevice.test(device)) return;
  if (route.path.length === 1) {
    // The phone names itself on its own verified socket, and nobody else.
    if (!incoming || !session.authenticatedConnectIngress || device !== peer || peerRole !== Pwf3PeerRole.client
      || route.delegatedCaller !== undefined || (profiles!.get(Profile.NAVIGATION) ?? 0) < connectNavigationVersion) return;
    return { kind: "phone" as const, version, grants: session.receiveScopes & route.effectiveScopeMask };
  }
  const [from, to] = incoming ? [peer, localId] : [localId, peer];
  const [caller, responder] = incoming ? [peerRole, role] : [role, peerRole];
  if (route.path.length !== 2 || sender !== from || route.destination !== to || !gateway(caller) || !owner(responder)
    || route.delegatedCaller !== "phone:" + device) return;
  return { kind: "owner" as const, version,
    grants: connectGrants(session.receiveScopes & session.peerReceiveScopes) & route.effectiveScopeMask };
}
