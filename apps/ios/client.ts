import type { DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { Pwf3ConnectVersion, WireErrorCode, wireRetryable } from "../../packages/shared/src/contracts/pwf3";
import {
  disambiguateMachineLabels,
  FALLBACK_LOCAL_MACHINE_LABEL,
  FALLBACK_NO_PROJECT_LABEL,
  FALLBACK_REMOTE_MACHINE_LABEL,
  FALLBACK_UNKNOWN_MACHINE_LABEL,
  RetainedDisplayNameCache,
  sanitizeMachineDisplayName,
  sanitizeUserVisibleErrorText,
} from "../../packages/shared/src/connect-display-labels";
import {
  ReadError, answerInbox, startViewerThread, imageRefusal, inventory, openViewer, projectTargets, readHistory, readPicture, readReplyFile, readSteps, selectedReview, selectedRow,
  lookupTurn, prepareTurn, sendImage, threadTodos, transcriptItems, tuple, type LiveChange, type PhoneIdentity, type StartProgress,
} from "../../packages/federation/relay/viewer";
import { maxConnectImages } from "../../packages/shared/src/contracts/pwf3-registry";
import { messageDecision } from "../../packages/federation/src/pwf3-client/messages";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import {
  activityField, connectActivityVersion, connectImageVersion, connectInboxVersion, connectLaunchVersion, connectPictureVersion, connectReopenVersion, connectStartsVersion, connectSteerVersion, workingField,
} from "../../packages/federation/src/pwf3-transport/connect-route";
import type { OpenReview, ReviewLink } from "./forge-links";
import { operatorTodoItemKey } from "../../packages/shared/src/contracts/operator-requests";
import { LinkPage, loopbackLink, type LoopbackLink } from "./links";
import { bindThreadLinks } from "./thread-links";
import { VoiceBlocked } from "./voice-call";
import { voiceLine } from "./voice-line";
import { VoiceScreen } from "./voice-screen";
import { parseThreadUrl, type ThreadLinkRef } from "../../packages/shared/src/contracts/thread-link";
import { messageArticle } from "./transcript";
import { Pictures, pictures } from "./pictures";
import { composerCap, grow, pillLabel, receiptLine, SEND_ARC, SEND_ARROW, sendBlocker, type Icon, type Tone } from "./composer";
import { attachmentCount, DraftImages, drawImages, filePicker, icon, imageBytes, imageCount, insertText, pasted, photosButton,
  type ImageStore, type StoredAttachment, type Strip } from "./images";
import { canAttach, confirmFiles, draftFiles } from "./draft-files";
import { reviewAccess, showPendingMerges, showReviewActions } from "./review-actions";
import { phoneScope } from "../../packages/shared/src/contracts/pwf3-phone";
import { threadTools } from "./thread-tools";
import { pullEarlier, restAtTop } from "./pull-earlier";
import { threadSettings } from "./thread-settings";
import type { Asset } from "../../packages/federation/src/pwf3-client/resources";
import { connectKey, hostId } from "../../packages/federation/src/connect";
import { bindBack, bindSheetDismiss, chooseProject, listControls, openModalDialog, reducedMotion } from "./list-controls";
import type { Way } from "./carriers";
import { DashboardSupervisor, ReadRetry, hiddenGrace } from "./connection-supervisor";
import { ViewerRoute } from "../../packages/federation/src/pwf3-client/session";
import { DashboardState, type Tab } from "./dashboard-state";
import { stepCount, stepList, stepRows, stepsBefore, stepSummary } from "./steps";
import { timeMarks } from "./times";
import { turnState } from "./turn-state";
import { windowBounds } from "../../packages/shared/src/contracts/pwf3-history-window";
import { ViewerHistory, type VerifiedWindow } from "../../packages/federation/src/pwf3-client/history";
import { ComputerBrowser, type ChosenComputer } from "./computer-browser";
import { gatewaySession, type GatewayWindow, type RemoteOwner } from "./gateway";
import { age, groups, route, work, type Computer, type Review, type Thread, type Work } from "./dashboard";
import { awayLimit, belongs, combine, linked, pairedWith, serves, through } from "./combined";
import { clock, joined, plannedSteps, Starts, startSteps, type Start as Starting } from "./starting";
import { copyState, savedAt, type CopyState } from "./copy-state";
import { Saved } from "./saved";
import { listContent, listed } from "./saved-list";
import { firstRows, gapPages, moreRows, mostRows, newest, sameMessage, storable, ThreadCopy, type Row } from "./thread-copy";
import { TodoReads } from "./todo-reads";
import { InboxScreen, type InboxReturn } from "./inbox";
import { FactoryScreen } from "./factory";
import { FactoryBoard } from "./factory-board";
import { boardPage, factoryPage } from "./factory-reads";
import { InboxReads, type InboxRoute } from "./inbox-reads";
import { ThreadStrip } from "./thread-strip";
import { hideToast, toast } from "./toast";
import { ReplyFiles } from "./files";
import { mergeState, renderTodoCard, reviewFor } from "./todo-card";
import { forgetOffers, type UndoPort } from "./todo-undo";
import { LaunchControls, launchState, launchValues, modelLabel, Pick, pickModel, pickSetting, type LaunchPicks, type LaunchPlace } from "./launch";
import { ModelPicker } from "./model-picker";
import { recentRows, rememberRecent, storedRecents, type Recent } from "./recents";
import { appFacts, type PhoneApp } from "./build";
import { failure, type ConnectAccount, type ConnectionState, type Problem, type SavedSignIn } from "./connection-facts";
import { applyTextSize, callComputer, LaunchPermission, openingPicks, PreferenceStore, textScale, voiceApprovals } from "./preferences";
import { SettingsScreen, type SettingsPage, type SettingsPort } from "./settings";
import { decodeLaunchTargets, decodeTodos, refusalText, type ConnectLaunchOptions, type ConnectLaunchTargets, type ConnectTodo } from "./todos";
import { from64, isTailnetTeam, PhoneSocket, to64, ways } from "./phone-socket";
import { keychainItemBytes, PendingReplies, PendingRepliesFull, type Pending } from "./pending-replies";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Cursor = string | Uint8Array;

declare global {
  interface Window {
    /** What Swift says before this client runs. */
    phoneApp?: PhoneApp;
    webkit: { messageHandlers: { phone: { postMessage(body: Record<string, string>): Promise<string> } } };
    pairPhone(url: string): Promise<void>;
    storageAvailable(): void;
    /** Swift's side of an open localhost page. */
    localhostPage: {
      receive(id: string, stream: number, data: string, end: boolean): Promise<void>;
      reset(id: string, stream: number): void;
      closed(id: string): void;
    };
  }
}

function vault(action: string, slot: string, data = "", extra: Record<string, string> = {}) {
  return window.webkit.messageHandlers.phone.postMessage({ action, slot, data, ...extra });
}

const preferences = new PreferenceStore(window.phoneApp?.preferences,
  json => window.webkit.messageHandlers.phone.postMessage({ action: "writePreferences", data: json }),
  () => voice.approvalChanged());
const launchPermission = new LaunchPermission(choice => window.webkit.messageHandlers.phone.postMessage({ voiceLaunch: choice }), () => {
  voice.launchChanged();
  activeDashboard?.launchChanged();
});
applyTextSize(preferences.current.text);

// The one page open behind a localhost link. Swift numbers its connections
// and shows it over this client, which carries their bytes.
let localhost: { id: string; page: LinkPage } | undefined;
window.localhostPage = {
  receive: async (id, stream, data, end) => {
    if (localhost?.id === id) await localhost.page.receive(stream, data ? from64(data) : undefined, end);
  },
  reset(id, stream) { if (localhost?.id === id) localhost.page.reset(stream); },
  closed(id) {
    if (localhost?.id !== id) return;
    localhost.page.close();
    localhost = undefined;
  },
};
function localhostPage(page: string, id: string, extra: Record<string, string> = {}) {
  return window.webkit.messageHandlers.phone.postMessage({ page, id, ...extra });
}
function closeLocalhost() {
  if (!localhost) return;
  const { id, page } = localhost;
  localhost = undefined;
  page.close();
  void localhostPage("close", id).catch(() => {});
}

const token = (base64: string) => base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const byId = (id: string) => document.getElementById(id)!;
const base = byId("base");
const content = byId("main");
const status = byId("status") as HTMLButtonElement;
const title = byId("title");
const detailPane = byId("detail");
const detailContent = byId("detail-main");
const detailTodos = byId("detail-todos");
const detailTitle = byId("detail-title");
const detailStatus = byId("detail-status");
const back = byId("back");
const refresh = byId("refresh");
const footer = document.querySelector("footer")!;
const editor = document.querySelector<HTMLTextAreaElement>("#composer textarea")!;
const replyImages: Strip = { list: byId("shots") as HTMLUListElement, note: byId("shots-note"), field: editor,
  photos: byId("photos") as HTMLButtonElement };
const replyFiles = filePicker();
replyImages.photos.after(replyFiles.button, replyFiles.input);
const send = byId("send") as HTMLButtonElement;
const readOnlyLabel = document.querySelector("#read-only span")!;
// The keyboard leaves less room: five lines instead of six. Refit a grown
// draft too, or it keeps a taller inline height with its overflow hidden.
const fitComposer = () => {
  document.documentElement.style.setProperty("--composer-cap", composerCap() + "px");
  if (editor.style.height) grow(editor);
};
window.visualViewport?.addEventListener("resize", fitComposer);
fitComposer();
const receipt = byId("receipt");
const turnLine = byId("turn-state");
const delivery = byId("delivery");
const deliveryNote = byId("delivery-note");
const computersSheet = byId("computers-sheet") as HTMLDialogElement;
const computersList = byId("computers-list");
const newThreadSheet = byId("new-thread-sheet") as HTMLDialogElement;
const newThreadForm = byId("new-thread-form");
const newThreadTitle = byId("new-thread-title");
const SPRING_ANIM: KeyframeAnimationOptions = { duration: 260, easing: "cubic-bezier(.22, 1, .36, 1)" };
const FADE_ANIM: KeyframeAnimationOptions = { duration: 150, easing: "ease" };
let skipNextPopAnim = false;
const cancelBack = bindBack(detailPane, base, back, skip => { skipNextPopAnim = skip; });
let computers: Computer[] = [];
let lifetime = new AbortController();
let detailLifetime = new AbortController();
let signingIn: AbortSignal | undefined;
let dashboardSupervisor: DashboardSupervisor | undefined;
/** What this iPhone shows without a connection. */
const saved = new Saved();
// These verified fragments live only while the paired app is active. The
// protected saved-copy store retains its own smaller per-thread policy.
const historyWindows = new ViewerHistory();
function dropWindows(host: Computer, owner?: string) {
  historyWindows.retire(scope => scope.profile === host.id && (!owner || scope.owner === owner));
}

function compactRows(page: VerifiedWindow): Row[] {
  const rows: Row[] = [];
  for (const item of page.entries) {
    if (item.type !== "message") continue;
    // Live writers address the tail by its real item identity. The older
    // parts of a giant message use distinct display keys.
    rows.push({
      key: item.trailingBytes ? "pwf3:piece:" + item.key : item.id,
      role: item.origin === "thinking" ? "tool" : item.role,
      origin: item.origin, text: item.text, at: item.createdAt,
    });
  }
  return rows;
}
/** What covers the list, as it needs to know that the app went away and came back. */
type OpenView = {
  /** Enough to open it again after iOS ends the app. */
  place?: () => Partial<LastPlace>;
  hide?(): void;
  /** Another view takes its place. */
  leave?(): void;
  /** The app was away too long for this view's connection. */
  suspend?(): void;
  resume?(): void;
};
let openView: OpenView | undefined;
type LastPlace = {
  tab: Exclude<Tab, "Settings">; scope: string; filter: string; project: string; scroll: number;
  thread?: { host: string; thread: Thread; returnTo?: SavedReturn };
  /** A thread that was still being made. */
  starting?: { host: string; id: string };
  review?: SavedReturn;
  /** Builds before the pages had names saved only that Settings was open. */
  settings?: SettingsPage | true;
};
/** Save where the person is. The next start of the app opens there. */
function keepPlace() {
  if (!activeDashboard) return;
  saved.place().keep(() => ({ items: [], meta: { at: Date.now(), ...activeDashboard?.place(), ...openView?.place?.() } }), 300);
}
let detailReturnFocus: HTMLElement | undefined;
let detailReturnKey: string | undefined;
let detailAnimations: Animation[] = [];
let pendingPop: ((restoreFocus: boolean, runAfterPop: boolean) => void) | undefined;
let computersSheetSignature = "";

type ActiveDashboard = {
  signal: AbortSignal;
  catalog: ComputerBrowser;
  receiptsChanged(host: Computer): void;
  detailVisibilityChanged(visible: boolean): void;
  /** The list is current, so ask about the replies that this iPhone still holds. */
  settleReplies(owner: Owner): void;
  purge(host: Computer, threadKey?: string): void;
  reconnect(host: Computer): void;
  route(host: Computer): ViewerRoute<Viewer> | undefined;
  signIn(host: Computer): void;
  /** The live session with a paired computer. */
  viewer(host: Computer): Viewer | undefined;
  /** Its own ID, and how many other computers it carries for this iPhone. */
  gateway(host: Computer): { id: string; carries: number };
  /** Open the sheet, unless no computer can take a new thread just now. */
  newThread(): boolean;
  canStart(): boolean;
  /** Draw the list again, where a thread that is being made has its row. */
  startsChanged(): void;
  reopenReview(target: ReviewReturn): void;
  openSettings(page?: SettingsPage): void;
  voiceHostChanged(): void;
  /** Voice may start Full Access threads for longer, or no longer. */
  launchChanged(): void;
  openInbox(from: InboxReturn): void;
  /** A to-do is open again. Read it wherever it is listed. */
  todoReopened(todo: ConnectTodo): void;
  /** The inbox of one computer, whichever list is on screen. */
  inboxRoute(host: Computer, remote?: string): InboxRoute | undefined;
  /** Start again without a computer that is no longer paired. */
  forgotten(host: Computer): void;
  dismissControls(): void;
  /** Its clock stood still while the app was away. */
  refreshAges(): void;
  /** Dial every computer that waits, also one that asked for a sign-in. */
  retry(): void;
  place(): LastPlace;
  currentTab(): Exclude<Tab, "Settings">;
  /** Current access to an owner behind host, or undefined before its list loads. */
  remote(host: Computer, id: string): RemoteOwner | undefined;
  /** Verified human-friendly display name for a remote owner behind host. */
  machineName(host: Computer, id: string): string;
  /** The listed row for an open thread, with its attached reviews. */
  row(host: Computer, threadKey: string): Work | undefined;
  /** That row, only while its owner keeps it current. */
  currentRow(host: Computer, threadKey: string): Work | undefined;
  /** Where a link in a thread of host, or of remote behind it, leads. */
  linked(host: Computer, remote: string | undefined, ref: ThreadLinkRef): ReturnType<typeof linked>;
};
type SavedReturn = Omit<ReviewReturn, "host"> & { host: string };
const savedReturn = ({ host, ...rest }: ReviewReturn): SavedReturn => ({ ...rest, host: host.id });
let activeDashboard: ActiveDashboard | undefined;
// The open thread follows access changes that the list learns first.
let remoteAccessChanged: ((host: Computer) => void) | undefined;
// It also shows what its own computer's inbox holds for it.
let inboxChanged: (() => void) | undefined;
// It can be open again while a reply that it sent earlier is still on its way.
let replyCarried: ((thread: Thread) => void) | undefined;
// It can be the thread of a to-do that was just put back.
let todoReopened: ((todo: ConnectTodo) => void) | undefined;
// The list also learns first that the open thread started or finished a turn.
let listChanged: (() => void) | undefined;
const drafts = new Map<string, string>();
// Images belong to a draft as its text does, under the same key. Their bytes
// are files on this iPhone until the message is answered for.
const draftImages = new Map<string, DraftImages>();
// What new threads started with, by the paired computer each went through.
const recents = new Map<string, Recent[]>();
const receipts = new WeakMap<Computer, PendingReplies>();
/** Pairings this run forgot. What was still on its way for one must not save it again. */
const forgotten = new WeakSet<Computer>();
/** Keep something in the Keychain for a computer, unless it was forgotten meanwhile. */
const keep = (host: Computer, action: string, data: string, extra?: Record<string, string>) =>
  forgotten.has(host) ? Promise.resolve("") : vault(action, host.id, data, extra);
function replies(host: Computer) {
  let store = receipts.get(host);
  if (!store) receipts.set(host, store = new PendingReplies(host, (action, _slot, data = "") => keep(host, action, data)));
  return store;
}
type NewThreadDraft = {
  text: string; images: DraftImages; owner?: string; project?: string; backend?: string;
  /** The last Start, and what it asked for. Asking for the same again must repeat it exactly. */
  request?: {
    id: string; created: number; asks: string; picks: string;
    owner: string; backend: string; model?: string; choice?: ReturnType<typeof launchValues>;
  };
  /** Explicit settings follow the provider. Project settings stay on their computer. */
  picks?: Map<string, LaunchPicks>;
  /** The picks that a preference filled in. They are nobody's choice, so another computer fills them in again. */
  seed?: LaunchPicks;
  places?: Map<string, LaunchPlace>;
  /** A refused default must be replaced on that computer before starting there. */
  refused?: { owner: string; backend: string; defaults: LaunchPicks };
  /** A Start is on its way, and has not left the sheet yet. */
  starting?: boolean;
  /** The person closed the sheet on it. Nothing opens by itself any more. */
  left?: boolean;
  /** Give this Start a life of its own, and New to another thread. */
  adopt?: () => Start;
  start?: Start;
  /** Why the last Start failed, for a sheet that was closed by then. */
  problem?: string;
  /** Redraws the sheet that shows this draft now, with why a Start failed. */
  show?: (problem?: string, stale?: boolean) => void;
};
/**
 * How the list looks up held replies: rounds after a refresh are this far
 * apart, a lookup without an answer names its reply after this long, and what
 * is unconfirmed is asked about again at least this often. A link takes 8 calls
 * at once, and the list's own reads need most of them. A thread asks about its
 * own in more lanes, which still leaves room for its transcript.
 */
const settleSpacing = 3000, settleLimit = 5000, settleRetry = 60000, settleLanes = 2, threadLanes = 4;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const emptyThread = (): NewThreadDraft => ({ text: "", images: new DraftImages() });
const inUse = (draft: NewThreadDraft) => !!(draft.text.trim() || draft.images.count || draft.starting || draft.problem);
let newThread = emptyThread();
// What a person was writing when a slow Start failed and its draft came back.
const shelved: NewThreadDraft[] = [];
const catalogDrafts = new WeakMap<NewThreadDraft, Computer>();
let resumeNewThread = false;
/** Puts away the sheet that was opened last. Its draft is kept. */
let leaveNewThread = () => {};
function bringBack(draft: NewThreadDraft) {
  if (newThread === draft) return;
  if (inUse(newThread)) shelved.push(newThread);
  newThread = draft;
}

type Start = Starting<NewThreadDraft>;
// Each new thread that a computer is still making, from here until its message is sent.
const starts = new Starts<NewThreadDraft>(() => paintStarts());

/** A wait between two questions. Coming back to the app ends it, as iOS stops a timer in a hidden one. */
const pauseSeen = (ms: number) => new Promise<void>(resolve => {
  const end = () => {
    if (document.hidden) return;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", end);
    resolve();
  };
  const timer = setTimeout(() => {
    document.removeEventListener("visibilitychange", end);
    resolve();
  }, ms);
  document.addEventListener("visibilitychange", end);
});
/** iOS can have ended the list meanwhile. */
async function listReady() {
  while (!activeDashboard || activeDashboard.signal.aborted || document.hidden) await pause(500);
  return activeDashboard;
}
const watched = new Set<string>();
const watchButton = byId("watch") as HTMLButtonElement;
const dirtyLocal = new Map<Computer, ReturnType<typeof setTimeout>>();
const localReady = new WeakSet<Computer>();
// Cache presentation separately from pairing records. A label never selects
// the pin, Access address, local vault slot or command target.
const ownerNames = new WeakMap<Computer, string>();
const displayNames = new WeakMap<Computer, string>();
const retainedRemoteNames = new WeakMap<Computer, RetainedDisplayNameCache>();

function remoteCache(host: Computer) {
  let cache = retainedRemoteNames.get(host);
  if (!cache) {
    cache = new RetainedDisplayNameCache(64);
    retainedRemoteNames.set(host, cache);
  }
  return cache;
}

function safeName(value: unknown, instanceId?: string) {
  return sanitizeMachineDisplayName(value, { instanceId });
}

function pairingName(host: Computer) {
  return sanitizeMachineDisplayName(host.label, { instanceId: host.id, rejectLocalHostname: true })
    ?? FALLBACK_LOCAL_MACHINE_LABEL;
}

function displayName(host: Computer) {
  return displayNames.get(host) ?? pairingName(host);
}

// A gateway names the other computers it may show. Never fall back to raw
// instance IDs or ID suffixes. Disambiguate colliding human names with clean
// ordinals once per list update rather than per row.
let namesVersion = 0;
const remoteNames = new WeakMap<Map<string, RemoteOwner>, { namesVersion: number; cacheRevision: number; labels: Map<string, string> }>();
function remoteName(host: Computer, id: string, owners?: Map<string, RemoteOwner>) {
  const cache = remoteCache(host);
  if (!owners || !owners.has(id)) {
    return cache.resolve(id, undefined, { known: false });
  }
  let resolved = remoteNames.get(owners);
  if (!resolved || resolved.namesVersion !== namesVersion || resolved.cacheRevision !== cache.revision) {
    const entries = [...owners.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([remoteId, owner]) => ({
        item: remoteId,
        name: cache.resolve(remoteId, owner.name, { known: true }),
      }));
    const reserved = ["All computers", ...computers.map(displayName)];
    resolved = {
      namesVersion,
      cacheRevision: cache.revision,
      labels: disambiguateMachineLabels(entries, reserved),
    };
    remoteNames.set(owners, resolved);
  }
  return resolved.labels.get(id) ?? cache.resolve(id, owners.get(id)?.name, { known: true });
}

function resolveRemoteLabels(owners: Owner[], routes: ReturnType<typeof through<Owner>>, extraRemoteId?: string) {
  const entries = [...routes.entries()]
    .filter(([id]) => !pairedWith(owners, id))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, { view, owner }]) => ({
      item: id,
      name: remoteCache(view.host).resolve(id, owner.name, { known: true }),
    }));
  if (extraRemoteId && !routes.has(extraRemoteId) && !pairedWith(owners, extraRemoteId) && !owners.some(o => o.host.id === extraRemoteId)) {
    let retained: string | undefined;
    for (const owner of owners) {
      retained = retainedRemoteNames.get(owner.host)?.get(extraRemoteId);
      if (retained) break;
    }
    entries.push({
      item: extraRemoteId,
      name: retained ?? FALLBACK_UNKNOWN_MACHINE_LABEL,
    });
  }
  const reserved = ["All computers", ...owners.map(owner => displayName(owner.host))];
  return disambiguateMachineLabels(entries, reserved);
}

// At most 32 paired computers. Resolve collisions once per name change,
// independent of the number of threads and reviews on screen.
function refreshNames() {
  const resolved = disambiguateMachineLabels(
    computers.map(host => ({ item: host, name: ownerNames.get(host) ?? pairingName(host) })),
    ["All computers"],
  );
  for (const [host, label] of resolved) displayNames.set(host, label);
  namesVersion++;
}

const localLoads = new WeakMap<Computer, Promise<void>>();
/** Load drafts, watches and names once. A second reader could undo what was typed since. */
function loadLocal(host: Computer) {
  if (localReady.has(host)) return Promise.resolve();
  let load = localLoads.get(host);
  if (!load) {
    localLoads.set(host, load = readLocal(host).finally(() => localLoads.delete(host)));
  }
  return load;
}

async function readLocal(host: Computer) {
  const raw = await vault("readLocal", host.id);
  if (forgotten.has(host)) return;
  const local = raw ? JSON.parse(raw) : undefined;
  if (local?.device === host.device) {
    const name = safeName(local.ownerName, host.id);
    if (name) {
      ownerNames.set(host, name);
      refreshNames();
    }
    recents.set(host.id, storedRecents(local.recents));
    const keys: string[] = local.watched.filter((key: string) => JSON.parse(key)[0] === host.id);
    const entries: [string, string][] = local.drafts.filter(([key]: [string, string]) => JSON.parse(key)[0] === host.id);
    for (const key of keys) watched.add(key);
    for (const [key, text] of entries) drafts.set(key, text);
    const images: [string, StoredAttachment[]][] = local.images ?? [];
    for (const [key, stored] of images) {
      if (JSON.parse(key)[0] === host.id) imagesOf(host, key).reopen(stored);
    }
    // One that cannot be read must not take the drafts with it.
    for (const item of Array.isArray(local.starting) ? local.starting : []) try { restoreStart(host, item); } catch { /* It is still in the computer's list. */ }
  }
  localReady.add(host);
}

function imageStore(host: Computer): ImageStore {
  return {
    write: (image, bytes) => keep(host, "writeImage", to64(bytes), { image }),
    async read(image) {
      const data = await vault("readImage", host.id, "", { image });
      return data ? imageBytes(data) : undefined;
    },
    save: () => void saveLocal(host).then(() => sweepImages(host)).catch(storageFailure),
  };
}

function imagesOf(host: Computer, key: string) {
  let images = draftImages.get(key);
  if (!images) draftImages.set(key, images = new DraftImages(imageStore(host)));
  return images;
}

function pendingTurn(host: Computer, { thread, id }: Pending) {
  return {
    owner: thread.remote ?? host.id, requestId: id,
    target: { threadId: thread.id, backend: thread.backend },
  };
}

const preparedReplies = new WeakMap<Pending, ReturnType<typeof prepareTurn>>();

function prepareReply(host: Computer, item: Pending, assets?: Asset[]) {
  check(item.device === host.device && item.host === host.id);
  let prepared = preparedReplies.get(item);
  if (!prepared) {
    prepared = prepareTurn({
      ...pendingTurn(host, item), created: item.created, text: item.text, steer: item.steer,
      assets,
      images: assets ? undefined : item.images?.map(({ digest, type }) => {
        check(type !== "application/octet-stream");
        return { digest: imageBytes(digest), type };
      }),
    });
    preparedReplies.set(item, prepared);
  }
  return prepared;
}

async function recoverReply(host: Computer, item: Pending) {
  const hash = item.payloadHash === undefined ? (await prepareReply(host, item)).payloadHash : from64(item.payloadHash);
  return lookupTurn(pendingTurn(host, item), hash);
}

/** Replies on their way, by request ID. That their computer has none yet says nothing about them. */
const onWay = new Map<string, number>();
/** A screen and what carries on after it can both be sending one reply. Call the result when each is done. */
function underWay({ id }: Pending) {
  let done = false;
  onWay.set(id, (onWay.get(id) ?? 0) + 1);
  return () => {
    if (done) return;
    done = true;
    const left = onWay.get(id)! - 1;
    if (left) onWay.set(id, left);
    else onWay.delete(id);
  };
}

/**
 * Replies that their computer last said it has in its queue. That stands until
 * it says otherwise: a slow answer, or a computer that is away, takes nothing
 * back. Nor does "no record" to a question from before it was queued.
 */
const accepted = new Set<string>();
async function decide({ id }: Pending, call: Promise<Parameters<typeof messageDecision>[0]>) {
  const known = accepted.has(id);
  try {
    const { kind } = messageDecision(await call);
    if (kind === "queued") accepted.add(id);
    else if (known || kind !== "unknown") accepted.delete(id);
    return kind;
  } catch (error) {
    if (known && error instanceof ReadError && !wireRetryable[error.code as WireErrorCode]) accepted.delete(id);
    throw error;
  }
}

/** Ask about several replies in order, a few at a time. A link refuses more than 8 calls at once. */
async function inLanes<T, R>(items: readonly T[], lanes: number, ask: (item: T) => Promise<R>) {
  const answers: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < items.length) {
      const at = next++;
      answers[at] = await ask(items[at]!);
    }
  }));
  return answers;
}

/**
 * Send a held reply whose screen is gone, on the dashboard's own link. Leaving
 * a thread right after Send must not leave the reply behind. It keeps its ID,
 * so whatever asks about it later finds the same one.
 */
async function carry(host: Computer, item: Pending, said = "Sent", settled = underWay(item)) {
  const { thread } = item, session = activeDashboard?.viewer(host);
  const action = { label: "Open", run: () => connect(host, thread) };
  try {
    check(!!session && (session.scopes & 7) === 7);
    const send = await prepareReply(host, item);
    await confirmFiles(item, session);
    check(activeDashboard?.viewer(host) === session && (session.scopes & 7) === 7);
    const kind = await decide(item, send(session, thread.remote));
    if (kind === "queued") return toast("Queued · " + thread.title, { action });
    check(kind === "sent" || kind === "completed");
    // Its own screen can be back, and have settled it first.
    if (replies(host).has(item)) await replies(host).change(item, "release").catch(() => {});
    if (item.images) void sweepImages(host).catch(() => {});
    toast(said + " · " + thread.title, { action });
  } catch {
    if (replies(host).has(item)) toast("Reply not confirmed · " + thread.title, { action, warn: true });
  } finally {
    settled();
    activeDashboard?.receiptsChanged(host);
    replyCarried?.(thread);
  }
}

/** A new thread's first message waits. By the time of the tap, it can have gone from the thread itself. */
function notSent(host: Computer, thread: Thread, text: string) {
  // Photos alone leave no draft text.
  const waits = () => (drafts.get(route(host, thread)) ?? "") === text;
  toast("Your first message wasn’t sent yet.", { action: { label: "Send", run: () => connect(host, thread, undefined, undefined, waits() ? text : undefined) }, warn: true });
}

/** Bring a left draft's attachments to the thread's computer. Its own screen does the same where it is open. */
async function sendAttachments(host: Computer, thread: Thread, images: DraftImages, session: Viewer) {
  const { remote } = thread, owner = remote ? activeDashboard?.remote(host, remote) : undefined;
  const stop = AbortSignal.timeout(120_000), linked = () => activeDashboard?.viewer(host) === session && (session.scopes & 7) === 7;
  await images.load();
  await images.saved();
  check(!images.waiting);
  if (canAttach(session, remote, owner)) return draftFiles(images, host, thread).stage(session, stop, linked);
  check(!imagesNeedUpdate(host, session, remote, owner, "") && !(await imageRefusal(session, { thread }, remote)));
  for (const { stored, bytes } of images.list) {
    check(stored && stored.type !== "application/octet-stream" && linked());
    await sendImage(session, { digest: imageBytes(stored.digest), type: stored.type, bytes: bytes! }, remote, stop, () => {});
  }
}

/** By thread: what was written after a first message that is still the draft. It is saved with that draft. */
const following = new Map<string, string>();

/**
 * Take a new thread's first message out of its draft and hold it, for a screen
 * that was left. What was written after it becomes the draft. Without a result
 * all of it is still the draft, and nothing was sent. The message is on its way
 * from the moment it is held, so no screen offers it again: give `carry` its `settled`.
 */
async function holdLeft(host: Computer, thread: Thread, text: string, later = "") {
  const key = route(host, thread), images = draftImages.get(key), ids = JSON.stringify(images?.ids);
  const item: Pending = { id: crypto.randomUUID(), created: Date.now(), text, thread, device: host.device, host: host.id };
  // It was edited, or sent by a screen that opened since.
  const waits = () => (following.get(key) ?? "") === later && (drafts.get(key) ?? "") === text && JSON.stringify(images?.ids) === ids;
  if (later) following.set(key, later);
  const settled = underWay(item);
  try {
    const session = activeDashboard?.viewer(host);
    check(!!session && (session.scopes & 7) === 7);
    // From here on this iPhone no longer waits for the start, so it can never send this again.
    await saveLocal(host);
    await readPending(host);
    const assets = images?.count ? await sendAttachments(host, thread, images, session) : undefined;
    if (!waits()) return { taken: true };
    if (images?.count) item.images = images.stored;
    item.payloadHash = to64((await prepareReply(host, item, assets)).payloadHash);
    if (!waits()) return { taken: true };
    await replies(host).change(item, "hold");
    if (assets) draftFiles(images!, host, thread).held(item, assets);
    images?.clear();
    following.delete(key);
    setDraft(key, later);
    await saveLocal(host);
    return { item, settled };
  } catch {
    activeDashboard?.receiptsChanged(host);
    if (replies(host).has(item)) return { item, settled };
    if (later && waits()) {
      following.delete(key);
      setDraft(key, joined(text, later));
      void saveLocal(host).catch(storageFailure);
    }
    return {};
  } finally {
    if (!replies(host).has(item)) settled();
    following.delete(key);
  }
}

/** Send a new thread's first message after its screen was left. */
async function sendLeft(host: Computer, thread: Thread, text: string, later = "", said?: string) {
  const { item, settled, taken } = await holdLeft(host, thread, text, later);
  if (item) await carry(host, item, said, settled);
  else if (!taken) notSent(host, thread, joined(text, later));
}

// Delete files that no draft and no unconfirmed reply names. The bridge runs
// calls in order, so a file written after this one is never in question.
async function sweepImages(host: Computer) {
  const held = receipts.get(host);
  if (!held?.ready || !localReady.has(host)) return;
  const kept = new Set<string>();
  for (const item of held.items.values()) for (const image of item.images ?? []) kept.add(image.id);
  for (const [key, images] of draftImages) if (JSON.parse(key)[0] === host.id) for (const id of images.ids) kept.add(id);
  for (const { images } of [newThread, ...shelved, ...starts.items.map(({ draft }) => draft)]) for (const id of images.ids) kept.add(id);
  await vault("sweepImages", host.id, JSON.stringify([...kept]));
}

/** Take a Paste that holds images. Text pastes stay WebKit's own. */
async function pasteImages(event: ClipboardEvent, field: HTMLTextAreaElement, images: DraftImages, ready: () => boolean) {
  if (!event.clipboardData) return;
  const { files, text, unknown } = pasted(event.clipboardData);
  if (!files.length && !unknown) return;
  event.preventDefault();
  if (!ready()) return;
  if (text) insertText(field, text);
  // WebKit leaves out any image that no web page can read, with or without
  // others beside it. The iPhone has them all, in order. Its answer belongs
  // to this draft, wherever the person goes meanwhile.
  const given = String(files.filter(({ type }) => type.startsWith("image/")).length);
  await images.convert(window.webkit.messageHandlers.phone.postMessage({ action: "pasteImages", given })
    .then(data => (JSON.parse(data || "[]") as string[]).map(item => new Blob([imageBytes(item)], { type: "image/jpeg" })), () => [])
    .then(all => all.length ? all : files));
}

/** Add photos the person chooses in the iPhone's own picker. The app sees no others. */
async function pickPhotos(images: DraftImages, update: string | undefined) {
  if (images.converting) return;
  const room = maxConnectImages - images.count;
  if (update || room <= 0) return images.say(update ?? maxConnectImages + " is the most.");
  await images.convert(window.webkit.messageHandlers.phone.postMessage({ action: "pickPhotos", limit: String(room) })
    // One it could not read arrives empty, and is left out by name.
    .then(data => (JSON.parse(data || "[]") as { type: string; data: string }[]).map(({ type, data }) => new Blob([imageBytes(data)], { type })))
    .then(all => all.length ? all : "", () => "Photos couldn’t be opened. Try again."), "Adding photos…");
}

/** Takes back the dismissal of a to-do on host, or on remote behind it, from whatever screen is open by then. */
function undoPort(host: Computer, remote?: string): UndoPort {
  return {
    link() {
      const viewer = activeDashboard?.viewer(host), owner = remote ? activeDashboard?.remote(host, remote) : undefined;
      if (!viewer?.reopen || (viewer.scopes & 15) !== 15) return;
      return !remote || owner?.access === 7 && (owner.version ?? 0) >= connectReopenVersion ? viewer : undefined;
    },
    changed(todo) {
      activeDashboard?.todoReopened(todo);
      todoReopened?.(todo);
    },
  };
}

async function readPending(host: Computer) {
  const store = replies(host);
  await store.read();
  void sweepImages(host).catch(() => {});
  return store.items;
}

function saveLocal(host: Computer) {
  clearTimeout(dirtyLocal.get(host));
  dirtyLocal.delete(host);
  const belongs = (key: string) => JSON.parse(key)[0] === host.id;
  const images = [...draftImages].flatMap(([key, { stored }]) => stored.length && belongs(key) ? [[key, stored]] : []);
  const starting = starts.items.filter(start => start.host === host).map(storedStart);
  const local = {
    device: host.device,
    watched: [...watched].filter(belongs),
    drafts: [...[...drafts].filter(([key]) => belongs(key) && !following.has(key)),
      ...[...following].filter(([key]) => belongs(key)).map(([key, later]) => [key, joined(drafts.get(key) ?? "", later)])],
    ...(images.length && { images }),
  };
  const ownerName = ownerNames.get(host), recent = recents.get(host.id);
  const fits = (data: string) => new TextEncoder().encode(data).byteLength <= keychainItemBytes;
  const started = { ...local, ...(starting.length && { starting }) };
  let data = JSON.stringify({ ...started, ownerName, ...(recent?.length && { recents: recent }) });
  // Mirror Vault.write's UTF-8 limit. A display cache must never take
  // space needed by watches, draft edits or delivery transitions.
  if ((ownerName || recent?.length) && !fits(data)) data = JSON.stringify(started);
  // Its computer makes the thread all the same.
  if (starting.length && !fits(data)) data = JSON.stringify(local);
  return keep(host, "writeLocal", data);
}
function saveSoon(host: Computer) {
  clearTimeout(dirtyLocal.get(host));
  dirtyLocal.set(host, setTimeout(() => void saveLocal(host).catch(storageFailure), 400));
}

function setDraft(key: string, value: string) {
  if (value) drafts.set(key, value);
  else drafts.delete(key);
}

/** Which computer needs a newer build before images can reach a thread there. */
function imagesNeedUpdate(host: Computer, viewer: Viewer | undefined, remote: string | undefined,
  owner: RemoteOwner | undefined, name: string) {
  if (owner && "images" in owner && owner.images === false) return "Images aren’t available through this connection.";
  const update = (computer: string) => "Update PwrAgent on " + computer + " to send images.";
  if (viewer && !viewer.images) return update(displayName(host));
  // An owner that is not listed yet answers for itself.
  if (remote && owner && (owner.version ?? 0) < connectImageVersion) return update(name);
}

/** Whether something written or pasted for a thread was never sent. */
const drafted = (key: string) => !!drafts.get(key)?.trim() || !!draftImages.get(key)?.count;
function changeDraft(host: Computer, key: string, value: string) {
  const before = drafted(key);
  setDraft(key, value);
  if (before !== drafted(key)) activeDashboard?.receiptsChanged(host);
  saveSoon(host);
}

/**
 * Let Return send this message, if the person prefers that. Shift-Return and
 * an unfinished word never do. WebKit ends a composition before the key that
 * ended it, and only that key's code of 229 still tells.
 */
function returnSends(field: HTMLTextAreaElement, run: () => void) {
  const sends = preferences.current.enter === "send";
  field.enterKeyHint = sends ? "send" : "enter";
  field.onkeydown = !sends ? null : event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    run();
  };
}

function flushDrafts() {
  for (const host of dirtyLocal.keys()) void saveLocal(host).catch(storageFailure);
}

function element<K extends keyof HTMLElementTagNameMap>(name: K, text: string, style = "") {
  const node = document.createElement(name);
  node.textContent = text;
  node.className = style;
  return node;
}

function button(text: string, run: () => void, style = "") {
  const node = element("button", text, style);
  node.onclick = run;
  return node;
}

function stopDetailAnimations() {
  for (const anim of detailAnimations) anim.cancel();
  detailAnimations = [];
}

function flushPendingPop(restoreFocus: boolean, runAfterPop: boolean) {
  const finish = pendingPop;
  if (!finish) return;
  pendingPop = undefined;
  stopDetailAnimations();
  finish(restoreFocus, runAfterPop);
}

function setBaseInert(inert: boolean) {
  (base as HTMLElement & { inert: boolean }).inert = inert;
  if (inert) base.setAttribute("aria-hidden", "true");
  else base.removeAttribute("aria-hidden");
}

function clearDetailControls() {
  watchButton.hidden = latest.hidden = refresh.hidden = footer.hidden = true;
  send.setAttribute("aria-disabled", "true");
  receipt.replaceChildren();
  receipt.className = "";
  turnLine.hidden = true;
  detailTodos.hidden = true;
  detailTodos.replaceChildren();
  editor.value = "";
  editor.readOnly = false;
  editor.onpaste = null;
  drawImages(replyImages, undefined, false);
  editor.style.height = editor.style.overflowY = "";
  footer.classList.remove("read-only");
  detailStatus.textContent = "";
  delete detailStatus.dataset.tone;
  back.textContent = "Back";
  back.hidden = true;
  back.onclick = null;
  refresh.onclick = dashboardSupervisor ? checkAgain : null;
}

type Launched = Awaited<ReturnType<typeof startViewerThread>>;
type Request = NonNullable<NewThreadDraft["request"]>;

/** Ask a computer for a new thread, and stay with it until there is one. A repeat finds the one it began. */
async function launchThread({ host, remote, machine, title, project, request }: {
  host: Computer; remote?: string; machine: string; title?: string; project?: string; request: Request;
}, selected: Viewer, starting: (progress: StartProgress) => void, visit?: ChosenComputer) {
  const { device } = host, { id, created, backend, model, choice } = request;
  const paired = () => !forgotten.has(host) && host.device === device
    && computers.some(item => item.id === host.id && item.device === device);
  const current = () => paired() && (!visit || activeDashboard?.catalog.selected(host, visit.id)?.signal === visit.signal)
    ? activeDashboard?.viewer(host) : undefined;
  const result = await startViewerThread({ selected, remote, current,
    stages: () => !!current()?.starts && (!remote || (activeDashboard?.remote(host, remote)?.version ?? 0) >= connectStartsVersion),
  }, { visible: () => !document.hidden, starting, followLoss: !visit && !!choice, pause: pauseSeen },
  remote ?? host.id, id, created, backend, project, model, title, choice);
  await listReady();
  if (!paired()) throw new Error(machine + " is no longer paired with this iPhone.");
  return result;
}

const startedThread = ({ remote, machine, title }: { remote?: string; machine: string; title: string }, { threadId, backend }: Launched): Thread =>
  ({ id: threadId, backend, title, ...(remote && { remote, machine }) });

function noteRecent(host: Computer, { model, choice }: Request, { backend }: Thread) {
  recents.set(host.id, rememberRecent(recents.get(host.id) ?? [],
    { backend, model: choice && model, effort: choice?.effort, speed: choice?.speed, at: Date.now() }));
}

/** An agent must not begin in a workspace that is not ready. The message waits for the person. */
const setupProblem = (machine: string, { codexEnvironmentStartupFailure: failed }: Launched, message: boolean) => failed
  && "Setup failed on " + machine + ". " + (message ? "Your message wasn’t sent. " : "") + sanitizeUserVisibleErrorText(failed.message);

const startProblem = (error: unknown, name: string) =>
  refusalText(error, name) ?? (error instanceof Error ? error.message : "Couldn’t start thread.");

/**
 * Keep the request ID after any other failure. Access can change after the
 * computer started the thread, so even a refusal proves nothing. It answers a
 * repeated request once and runs one that never ran. Only a request it would
 * not run at all may change, as its model may be gone.
 */
function refusedRequest(draft: NewThreadDraft, error: unknown, owner: string, project: string) {
  if (!(error instanceof ReadError) || error.code !== WireErrorCode.ERR_INVALID_REQUEST) return false;
  const { backend, choice } = draft.request ?? {};
  draft.request = undefined;
  if (backend !== undefined && choice) {
    const { model, effort, speed, access, workspace, environment } = choice, key = JSON.stringify([owner, project]);
    draft.refused = { owner, backend, defaults: { model, effort, speed, access } };
    (draft.places ??= new Map()).set(key, { ...draft.places.get(key), workspace, environment });
  }
  return true;
}

/** There is a thread. Its page becomes it. Anywhere else, it takes nobody away from what they do. */
async function land(start: Start, result: Launched) {
  const { host, machine, text, draft: { images, request } } = start, thread = startedThread(start, result), key = route(host, thread);
  const why = setupProblem(machine, result, !!(text || images.count));
  const next = starts.finish(start, { thread, problem: why });
  if (!next) return;
  if (request) noteRecent(host, request, thread);
  activeDashboard?.reconnect(host);
  // The start is over and its message is this thread's draft, in one write.
  const { later } = start, message = !!(text || images.count);
  if (images.count) draftImages.set(key, images);
  // What was written after a first message, even one of photos alone, waits until that one is held.
  setDraft(key, why || !message ? joined(text, later) : text);
  if (next === "open" && (why || !later || !message)) {
    void saveLocal(host).catch(storageFailure);
    return connect(host, thread, undefined, undefined, !why && message ? text : undefined, why, why || !message ? {} : { first: firstMessage(start) });
  }
  if (why || !message) {
    void saveLocal(host).catch(storageFailure);
    const open = () => { if (why) openStart(start); else connect(host, thread); };
    return toast((why ? "Setup failed · " : "Started · ") + thread.title, { warn: !!why, action: { label: "Open", run: open } });
  }
  if (next === "tell") return sendLeft(host, thread, text, later, "Started");
  // Something was written after the first message. Hold that one first, so the composer can have the other.
  const page = detailLifetime.signal, { item, settled, taken } = await holdLeft(host, thread, text, later);
  if (taken) {
    if (!page.aborted) connect(host, thread);
    return;
  }
  // The page took more words while the first message was on its way.
  const now = (rest: string) => item ? rest : joined(text, rest);
  if (start.later !== later && (drafts.get(key) ?? "") === now(later)) setDraft(key, now(start.later));
  if (!page.aborted) connect(host, thread, undefined, undefined, undefined, item ? undefined : "Your first message wasn’t sent. Your draft is still here.",
    item ? { first: firstMessage(start) } : {});
  else if (!item) return notSent(host, thread, now(start.later));
  if (item) await carry(host, item, "Started", settled);
}

/** There is no thread, or nobody can say. What was written stays with the start until the person takes it. */
function failStart(start: Start, problem: string) {
  const next = starts.finish(start, { problem });
  if (!next) return;
  void saveLocal(start.host).catch(storageFailure);
  if (next === "tell") toast("Couldn’t start · " + start.title, { warn: true, action: { label: "Open", run: () => openStart(start) } });
}

type StoredStart = Omit<Start, "host" | "draft" | "waiting" | "report"> & {
  images?: StoredAttachment[]; owner?: string; key?: string; backend?: string; request?: Request;
};
function storedStart({ id, remote, machine, project, title, text, later, at, names, problem, thread, draft }: Start): StoredStart {
  const { images: { stored }, owner, project: key, backend, request } = draft;
  return { id, remote, machine, project, title, text, later, at, names, problem, thread, owner, key, backend, request, ...(stored.length && !thread && { images: stored }) };
}
/** iOS ended the app meanwhile. The computer went on, so find out how that went. */
function restoreStart(host: Computer, { images: stored, owner, key, backend, request, ...item }: StoredStart) {
  const images = new DraftImages(imageStore(host)), { choice } = request ?? {};
  check(hostId.test(item.id) && typeof item.title === "string" && typeof item.text === "string" && Array.isArray(item.names));
  if (stored) images.reopen(stored);
  void images.load();
  const { model, effort, speed, access, workspace, environment } = choice ?? {};
  const draft: NewThreadDraft = { text: item.text, images, owner, project: key, backend, request,
    ...(choice && backend !== undefined && { picks: new Map([[backend, { model, effort, speed, access }]]),
      places: new Map([[JSON.stringify([owner, key]), { workspace, environment }]]) }) };
  const start: Start = { ...item, host, draft, ...(item.problem === undefined && { waiting: true }) };
  starts.add(start);
  if (start.waiting) void resumeStart(start);
}
async function resumeStart(start: Start) {
  const { host, remote, machine, draft, title } = start, { request, project } = draft;
  const ready = () => {
    const viewer = document.hidden ? undefined : activeDashboard?.viewer(host);
    return viewer && (viewer.scopes & 15) === 15 && (!remote || activeDashboard?.remote(host, remote)?.state === "included") ? viewer : undefined;
  };
  let viewer: Viewer | undefined;
  while (starts.has(start) && !(viewer = ready())) await pauseSeen(1000);
  if (!viewer) return;
  try {
    check(request);
    await land(start, await launchThread({ host, remote, machine, title: start.text ? title : undefined, project, request }, viewer, progress => {
      const waited = start.waiting;
      starts.report(start, progress);
      // Its row says that it waits, until a first answer.
      if (waited) paintStarts();
      else drawStart?.();
    }));
  } catch (error) {
    refusedRequest(draft, error, remote ?? host.id, project ?? "");
    failStart(start, startProblem(error, machine));
  }
}

const startMark = (state: "now" | "done" | "failed" | "later") => icon("0 0 16 16",
  { now: SEND_ARC, done: "m3 8.5 3.2 3.2L13 4.8", failed: "m4 4 8 8M12 4l-8 8", later: "M5 8h6" }[state], { now: "ring", done: "tick", failed: "cross", later: "dash" }[state]);
const startRows = new WeakMap<Start, { node: HTMLButtonElement; when: HTMLElement; drawn?: string }>();
/** Its row in every list. The computer that makes it has nothing to list yet. */
function startRow(start: Start) {
  let row = startRows.get(start);
  if (!row) {
    const node = button("", () => openStart(start), "thread");
    node.type = "button";
    node.dataset.key = "start:" + start.id;
    startRows.set(start, row = { node, when: element("span", "", "row-age") });
  }
  const { title, project, machine, waiting, problem, thread } = start, failed = problem !== undefined;
  const drawn = JSON.stringify([title, project, machine, waiting, failed, !!thread]);
  if (row.drawn !== drawn) {
    row.drawn = drawn;
    const mark = element("b", failed ? "×" : "", failed ? "failed" : "running"), meta = element("small", "", "row-meta");
    mark.setAttribute("aria-hidden", "true");
    if (!failed) mark.append(startMark("now"));
    meta.append(element("strong", thread ? "Setup failed" : failed ? "Couldn’t start" : waiting ? "Waiting" : "Setting up", failed ? "failed" : "running"),
      " · " + (project ? project + " · " : ""), element("span", machine, "row-host"));
    row.node.replaceChildren(mark, element("span", title, "row-title"), row.when, meta);
    if (failed || waiting) row.when.textContent = "";
  }
  tickRow(start);
  return row.node;
}
const running = ({ at }: Start) => clock(Date.now() - at);
function tickRow(start: Start) {
  const when = startRows.get(start)?.when, text = start.problem !== undefined || start.waiting ? "" : running(start);
  if (when && when.textContent !== text) when.textContent = text;
}

// The open starting page, and the one clock that all of them share.
let drawStart: (() => void) | undefined;
let startClock: ReturnType<typeof setInterval> | undefined;
const startingButton = byId("starting") as HTMLButtonElement;
/** The ring over another thread. */
function paintRing() {
  const { working } = starts, others = working.filter(start => start !== starts.shown);
  startingButton.hidden = !others.length || detailPane.hidden;
  if (!startingButton.hidden) {
    const label = others.length === 1 ? "A thread is starting. Show it" : others.length + " threads are starting. Show them";
    if (startingButton.getAttribute("aria-label") !== label) {
      startingButton.setAttribute("aria-label", label);
      startingButton.replaceChildren(startMark("now"), ...others.length > 1 ? [element("i", String(others.length))] : []);
    }
    startingButton.onclick = () => { if (others.length === 1) openStart(others[0]!); else popView(); };
  }
}
/** Everything that says a thread is being made. */
function paintStarts() {
  paintRing();
  if (starts.working.length) startClock ??= setInterval(() => {
    if (document.hidden) return;
    if (detailPane.hidden) for (const start of starts.working) tickRow(start);
    else drawStart?.();
  }, 1000);
  else {
    clearInterval(startClock);
    startClock = undefined;
  }
  drawStart?.();
  activeDashboard?.startsChanged();
}

function openStart(start: Start) {
  if (!starts.has(start)) return;
  if (!start.thread) return showStart(start);
  connect(start.host, start.thread);
}

/** The first message, as the thread will show it. */
function firstMessage({ text, draft: { images } }: Start) {
  return messageArticle("user", undefined, text, false, () => {}, body => {
    const shots = images.list.filter(({ url }) => url).map(({ url }) => {
      const shot = element("img", "", "start-shot");
      shot.src = url!;
      shot.alt = "Image in this message";
      return shot;
    });
    body.append(...shots);
    if (images.count > shots.length) body.append(imageCount(images.count - shots.length, attachmentCount(images.stored.slice(shots.length))));
  });
}

/** A new thread's page while its computer still makes it. The thread takes its place. */
function showStart(start: Start) {
  const { host, machine, draft } = start;
  const back = () => { if (!activeDashboard || activeDashboard.signal.aborted) openDashboard(); else popView(); };
  const signal = pushView(start.title, back, "‹ " + tab);
  const steps = element("ul", "", "startup"), why = element("p", "", "start-problem"), actions = element("div", "", "start-again");
  const said = element("p", "", "start-said");
  steps.setAttribute("aria-label", "Setup steps");
  why.setAttribute("role", "alert");
  said.setAttribute("role", "status");
  actions.append(button("Change and try again", () => {
    if (!starts.has(start)) return;
    if (!activeDashboard?.canStart()) return toast("No computer that can start a thread is connected.", { warn: true });
    draft.text = joined(start.text, start.later);
    draft.problem = start.problem;
    starts.drop(start);
    void saveLocal(host).catch(storageFailure);
    bringBack(draft);
    back();
    activeDashboard?.newThread();
  }, "primary"), button("Discard", () => {
    if (!starts.drop(start)) return;
    void saveLocal(host).then(() => sweepImages(host)).catch(storageFailure);
    back();
  }));
  if (start.text || draft.images.count) detailContent.append(firstMessage(start));
  detailContent.append(steps, why, actions, said);
  drawImages(replyImages, undefined, true);
  replyFiles.draw(false, true);
  editor.value = start.later;
  editor.oninput = () => {
    start.later = editor.value;
    grow(editor);
    saveSoon(host);
  };
  send.onclick = () => receiptLine(receipt, undefined, "clock", "You can send this once the thread has started.");
  returnSends(editor, () => send.click());
  let drawn = "";
  const draw = () => {
    const failed = start.problem !== undefined, list = startSteps(start);
    const label = turnLine.querySelector("strong")!, when = turnLine.querySelector("span")!;
    const state = failed ? "Couldn’t start" : (start.waiting ? "Waiting for " : "Setting up on ") + machine, time = failed || start.waiting ? "" : running(start);
    turnLine.hidden = false;
    turnLine.className = failed ? "failed" : "working";
    if (label.textContent !== state) label.textContent = state;
    if (when.textContent !== time) when.textContent = time;
    if (footer.hidden !== failed) footer.hidden = failed;
    why.hidden = !failed;
    if (why.textContent !== (start.problem ?? "")) why.textContent = start.problem ?? "";
    actions.hidden = !failed && !start.waiting;
    // Only a step that changed is drawn again, and read out once.
    const signature = JSON.stringify(list.map(({ id, state }) => [id, state]));
    if (drawn !== signature) {
      drawn = signature;
      steps.replaceChildren(...list.map(({ label, state }) => {
        const item = element("li", "", state);
        item.append(startMark(state), element("span", label), element("time", ""));
        return item;
      }));
      said.textContent = list.find(({ state }) => state === "now")?.label ?? "";
    }
    steps.hidden = !list.length;
    for (const [i, { ms }] of list.entries()) {
      const node = steps.children[i]!.querySelector("time")!, text = ms === undefined ? "" : clock(ms);
      if (node.textContent !== text) node.textContent = text;
    }
  };
  signal.addEventListener("abort", () => {
    if (starts.shown === start) starts.shown = undefined;
    if (drawStart === draw) drawStart = undefined;
  }, { once: true });
  starts.shown = start;
  drawStart = draw;
  openView = { place: () => ({ starting: { host: host.id, id: start.id } }) };
  keepPlace();
  paintRing();
  draw();
  grow(editor);
}

function pushView(name: string, previous: () => void, backLabel = "Back") {
  cancelBack();
  flushPendingPop(false, false);
  stopDetailAnimations();
  flushDrafts();
  openView?.leave?.();
  detailLifetime.abort();
  detailLifetime = new AbortController();
  openView = undefined;
  const freshPush = detailPane.hidden;
  if (freshPush) {
    activeDashboard?.dismissControls();
    detailReturnFocus = document.activeElement instanceof window.HTMLElement && base.contains(document.activeElement)
      ? document.activeElement : undefined;
    detailReturnKey = detailReturnFocus?.dataset.key;
  }
  detailPane.style.pointerEvents = "";
  detailContent.replaceChildren();
  detailContent.scrollTop = 0;
  clearDetailControls();
  detailTitle.textContent = name;
  back.textContent = backLabel;
  back.hidden = false;
  back.onclick = previous;
  detailPane.hidden = false;
  if (freshPush) activeDashboard?.detailVisibilityChanged(true);
  document.body.classList.add("has-detail");
  setBaseInert(true);
  if (freshPush && typeof detailPane.animate === "function") {
    if (reducedMotion()) {
      detailAnimations = [detailPane.animate([{ opacity: 0 }, { opacity: 1 }], FADE_ANIM)];
    } else {
      detailAnimations = [
        detailPane.animate([{ transform: "translateX(100%)" }, { transform: "translateX(0px)" }], SPRING_ANIM),
        base.animate([{ transform: "translateX(0px)" }, { transform: "translateX(-30%)" }], SPRING_ANIM),
      ];
    }
  }
  paintRing();
  return detailLifetime.signal;
}

function popView(afterPop?: () => void) {
  cancelBack();
  flushPendingPop(false, false);
  stopDetailAnimations();
  flushDrafts();
  openView?.leave?.();
  detailLifetime.abort();
  detailLifetime = new AbortController();
  const skip = skipNextPopAnim;
  skipNextPopAnim = false;
  const focusTarget = detailReturnFocus;
  const focusKey = detailReturnKey;
  detailReturnFocus = detailReturnKey = undefined;
  clearDetailControls();
  openView = undefined;
  keepPlace();
  document.body.classList.remove("has-detail");
  setBaseInert(false);
  const finish = (restoreFocus: boolean, runAfterPop: boolean) => {
    detailPane.hidden = true;
    activeDashboard?.detailVisibilityChanged(false);
    for (const start of starts.working) tickRow(start);
    detailPane.style.pointerEvents = "";
    detailContent.replaceChildren();
    if (restoreFocus) {
      if (focusTarget?.isConnected && base.contains(focusTarget)) focusTarget.focus({ preventScroll: true });
      else if (focusKey) {
        const replacement = [...content.querySelectorAll<HTMLElement>("[data-key]")].find(node => node.dataset.key === focusKey);
        replacement?.focus({ preventScroll: true });
      }
    }
    if (runAfterPop) afterPop?.();
  };
  if (!skip && !detailPane.hidden && typeof detailPane.animate === "function") {
    detailPane.style.pointerEvents = "none";
    pendingPop = finish;
    if (reducedMotion()) {
      const anim = detailPane.animate([{ opacity: 1 }, { opacity: 0 }], FADE_ANIM);
      detailAnimations = [anim];
      void anim.finished.then(() => {
        if (pendingPop !== finish) return;
        pendingPop = undefined;
        detailAnimations = [];
        finish(true, true);
      }, () => {});
    } else {
      const detailAnim = detailPane.animate([{ transform: "translateX(0px)" }, { transform: "translateX(100%)" }], SPRING_ANIM);
      const baseAnim = base.animate([{ transform: "translateX(-30%)" }, { transform: "translateX(0px)" }], SPRING_ANIM);
      detailAnimations = [detailAnim, baseAnim];
      void detailAnim.finished.then(() => {
        if (pendingPop !== finish) return;
        pendingPop = undefined;
        detailAnimations = [];
        finish(true, true);
      }, () => {});
    }
    return;
  }
  finish(true, true);
}

function begin(name: string) {
  cancelBack();
  pendingPop = undefined;
  stopDetailAnimations();
  flushDrafts();
  openView?.leave?.();
  detailLifetime.abort();
  detailLifetime = new AbortController();
  lifetime.abort();
  lifetime = new AbortController();
  activeDashboard = undefined;
  dashboardSupervisor = undefined;
  detailReturnFocus = detailReturnKey = undefined;
  skipNextPopAnim = false;
  openView = undefined;
  detailPane.hidden = true;
  detailPane.style.pointerEvents = "";
  detailContent.replaceChildren();
  document.body.classList.remove("has-detail");
  setBaseInert(false);
  clearDetailControls();
  content.replaceChildren();
  content.scrollTop = 0;
  dock.hidden = filters.hidden = true;
  voice.offer(false);
  document.body.classList.add("dashboard");
  title.textContent = name;
  status.textContent = "";
  status.onclick = null;
  status.classList.remove("has-catalog");
  computersSheetSignature = "";
  byId("page-update").textContent = "";
  return lifetime.signal;
}

async function remember(next: Computer[]) {
  await vault("write", "hosts", JSON.stringify(next));
  computers = next;
  refreshNames();
}

const dashboard = new DashboardState();
type Observation = { review: Review; observed: number; baseline: string; remote?: string };
// Compare only fields shared by inventory and detail. The selected review
// also carries a head, refs and other fields absent from inventory.
function reviewBaseline(pr: Review) {
  return JSON.stringify([pr.title, pr.checks, pr.lifecycle, pr.review, pr.merge, pr.running, pr.queueState]);
}
const reviewKey = (pr: ReviewLink) => JSON.stringify([pr.provider, pr.org, pr.repo, pr.number]);
// Two computers can check one review with different accounts. Keep each result
// with the computer that answered.
const observationKey = (item: Thread, key: string) => item.remote ? item.remote + key : key;

function accessDenied(error: unknown) {
  return error instanceof ReadError && (error.code === WireErrorCode.ERR_SCOPE_DENIED
    || error.code === WireErrorCode.ERR_AUTH_FAILED || error.code === WireErrorCode.ERR_PEER_REVOKED);
}

function lostComputer(error: unknown) {
  return accessDenied(error) || error instanceof ReadError
    && (error.code === WireErrorCode.ERR_PEER_OFFLINE || error.code === WireErrorCode.ERR_PEER_DISCONNECTED);
}

type Owner = {
  route: ViewerRoute<Viewer>;
  window?: GatewayWindow;
  observations: Map<string, Observation>;
  host: Computer;
  state: ConnectionState;
  items: Map<string, Work>;
  todos?: ConnectTodo[];
  loadTodos?: () => Promise<void>;
  todoReads?: TodoReads;
  /** Launch targets by owner, with this computer's own under "". */
  targets?: Map<string, ConnectLaunchTargets>;
  next?: Cursor;
  updated?: number;
  lastSeen?: number;
  pending?: ReadonlyMap<string, Pending>;
  /** The list's own lookups of held replies on this connection. */
  settling?: Settling;
  viewer?: Viewer;
  viewerGen?: number;
  load?: (cursor?: Cursor) => Promise<void>;
  reading?: () => boolean;
  waitingForPage?: () => boolean;
  wakeRead?: (manual?: boolean) => boolean;
  busy?: boolean;
  coverage?: "checking" | "degraded";
  depth: number;
  /** When its connection was lost, and the timer that lets a live gateway take over. */
  lost?: number;
  lapse?: ReturnType<typeof setTimeout>;
  issue?: "activity" | "expired" | "more" | "refresh";
  reconnect?: () => void;
  retry?: () => void;
  drop?: () => void;
  /** End this connection and make a new one now. With the person there, Access may ask them to sign in. */
  redial?: (interactive?: boolean) => void;
  deny?: () => void;
};

type Settling = {
  /** Held replies by request ID whose computer was asked and did not confirm them, with how a turn that ran ended. */
  unconfirmed: Map<string, "failed" | "cancelled" | undefined>;
  /** Each computer behind this link has its own rounds, so one that stalls holds up only its own replies. */
  rounds: Map<string, SettleRound>;
  /** Lookups that are out, and the rounds in line for the next one. */
  out: number; line: (() => void)[];
};
/** One round for a computer is out at a time, with one lookup. What asks meanwhile gets the next round. */
type SettleRound = {
  busy?: boolean; again?: "now" | "soon"; at?: number; misses: number;
  timer?: ReturnType<typeof setTimeout>; due?: number;
};

/**
 * What Settings says of a computer's connection. It is kept for this run of
 * the app, across the list being closed and opened again.
 */
const connections = new WeakMap<Computer, { since?: number; until?: number; problem?: Problem; way?: Way }>();
function connectionOf(host: Computer) {
  let entry = connections.get(host);
  if (!entry) connections.set(host, entry = {});
  return entry;
}

// Added before a view listens, so that its next try already knows.
for (const change of ["online", "pwragent-network-change"]) window.addEventListener(change, () => ways.networkChanged());

/** The person asks for it, so every way gets a try. */
function checkAgain() {
  ways.networkChanged();
  void dashboardSupervisor?.recheck.run();
}

let tab: Exclude<Tab, "Settings"> = preferences.current.opens === "last" ? "Threads" : preferences.current.opens;
let scope = "All";
let filter = "";
const dock = byId("dock");
const filters = byId("filters");
const latest = byId("latest");

type ReviewReturn = {
  tab: Tab;
  host: Computer;
  threadKey: string;
  reviewKey: string;
  label: string;
  scroll: number;
};
/** Where Back goes from a thread that another screen opened. */
type ReturnTo = ReviewReturn | { label: string; returnToFeed(): void } | { label: string; inbox: InboxReturn };

/** Where a transcript opens. Without one it opens at the newest message. */
type Place = {
  /** Go back to the thread whose link opened this one. */
  back?: () => void;
  /** A message, and how far below the top of the view it was. */
  at?: { key: string; offset: number };
  /** A new thread's first message as its starting page showed it, until its computer lists it. */
  first?: HTMLElement;
};

function home() {
  openDashboard();
}

/** A to-do as its own computer's inbox names it, which keeps all of it. */
function wholeTodo(todo: ConnectTodo): InboxReturn["item"] {
  return { key: operatorTodoItemKey(todo.id), kind: "todo", label: "To-do", title: todo.title, openedAtMs: todo.updatedAt,
    threadId: todo.threadId, backend: todo.backend, ...(todo.threadTitle && { threadTitle: todo.threadTitle }) };
}

function problemDetail(owner: Owner) {
  const name = displayName(owner.host);
  if (owner.state === "Access removed") return name + " removed access";
  if (owner.state === "Sign in") return name + " needs sign-in";
  if (owner.state === "Identity changed") return name + " identity changed";
  if (owner.state === "Storage unavailable") return name + " storage unavailable";
  if (owner.state === "Connecting") return name + " connecting";
  if (owner.state === "Catching up") return name + " catching up";
  const since = (owner.lastSeen ?? owner.updated) ? age((owner.lastSeen ?? owner.updated)!) : "";
  return name + " offline" + (since && since !== "Now" ? " " + since : "");
}

function coverageSummary(owners: Owner[]) {
  const live = owners.filter(owner => owner.state === "Live");
  const problems = owners.filter(owner => owner.state !== "Live");
  if (!problems.length) {
    const count = live.length + [...through(live).values()].filter(({ owner }) => owner.state === "included").length;
    return count + (count === 1 ? " computer live" : " computers live");
  }
  const lead = live.length + " of " + owners.length + (owners.length === 1 ? " computer" : " computers");
  if (problems.length === 1) return lead + " · " + problemDetail(problems[0]!) + " ›";
  const counts = new Map<string, number>();
  for (const owner of problems) {
    const bucket = owner.state === "Offline" ? "offline"
      : owner.state === "Connecting" || owner.state === "Catching up" ? "connecting"
        : owner.state === "Sign in" ? "need sign-in"
          : owner.state === "Access removed" ? "removed access" : "unavailable";
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([label, n]) => n + " " + label);
  const summary = parts.length <= 2 ? parts.join(" · ") : problems.length + " unavailable";
  return lead + " · " + summary + " ›";
}

function computerStatusDetail(owner: Owner) {
  if (owner.state === "Live") return "Live";
  if (owner.state === "Access removed") return "Removed access";
  if (owner.state === "Sign in") return "Needs sign-in";
  const seenAt = owner.lastSeen ?? owner.updated;
  return owner.state + (owner.state === "Offline" ? " · retrying" : "")
    + (seenAt ? " · last seen " + age(seenAt) : "");
}

function offersCatalog(owner: Owner) {
  return owner.state === "Live" && owner.viewer?.dashboard
    && owner.viewer.connect >= Pwf3ConnectVersion.computers && (owner.viewer.scopes & 3) === 3;
}

function renderComputersSheet(owners: Owner[], catalog: ComputerBrowser) {
  if (catalog.showing()) return;
  const gateways = owners.filter(offersCatalog);
  const routes = through(owners);
  const remoteLabels = resolveRemoteLabels(owners, routes);
  const entries = owners.flatMap(owner => [{
    name: displayName(owner.host),
    detail: computerStatusDetail(owner),
    live: owner.state === "Live",
  }, ...[...owner.window?.owners ?? []]
    // Two gateways can list one computer, and a paired one has its own entry.
    .filter(([id]) => !pairedWith(owners, id) && routes.get(id)?.view === owner)
    .map(([id, remote]) => ({
      name: remoteLabels.get(id) ?? remoteName(owner.host, id, owner.window!.owners),
      detail: owner.state !== "Live" ? "Through " + displayName(owner.host)
        : remote.state === "not-responding" ? "Not responding" : remote.state === "needs-update" ? "Update PwrAgent"
          : remote.state !== "included" ? "Catching up"
            : remote.access !== 7 ? remote.access ? "Live · Read only" : "Live · Summary only"
              : owner.viewer?.actions && !serves(remote) ? "Live · Update PwrAgent for to-dos and new threads" : "Live",
      live: owner.state === "Live" && remote.state === "included",
    }))]);
  const signature = JSON.stringify([entries, gateways.map(owner => owner.host.id)]);
  if (signature === computersSheetSignature && computersList.childElementCount > 0) return;
  computersSheetSignature = signature;
  const rows = document.createDocumentFragment();
  for (const gateway of gateways) rows.append(catalog.browse(gateway));
  for (const entry of entries) {
    const row = element("div", "", "computer-row");
    const stateNode = element("small", entry.detail, entry.live ? "computer-status live" : "computer-status warn");
    row.append(element("strong", entry.name), stateNode);
    rows.append(row);
  }
  // The gateway never tells a phone about computers it may not see, so this
  // says where to look and implies nothing about whether any exist.
  const gateway = owners.find(owner => owner.window);
  if (gateway) rows.append(element("p", "Missing a computer? On " + displayName(gateway.host)
    + ", open Settings → Federation → PwrAgent Connect to see what each computer needs.", "computers-hint"));
  computersList.replaceChildren(rows);
}

function loadedLabel(updated: number) {
  const relative = age(updated);
  return relative === "Now" ? "Loaded just now" : "Loaded " + relative + " ago";
}

function openDashboard(returnTo?: ReviewReturn) {
  if (!computers.length) {
    begin("PwrAgent Mobile");
    content.append(element("h1", "Pair a computer"), element("p", "See your work across computers. Your agents and repositories stay on each computer."));
    invitation();
    content.append(button("Settings", () => openSettingsAlone(), "notice"));
    return;
  }
  const signal = begin(tab);
  let selection = "";
  let picker: HTMLSelectElement | undefined;
  let autoFillWaves = 0;
  if (filter && !computers.some(host => host.id === filter || dashboard.range(host).window?.owners.has(filter))) filter = "";
  const owners: Owner[] = computers.map(host => {
    const range = dashboard.range(host);
    return { host, route: new ViewerRoute<Viewer>(), state: "Connecting", ...range, observations: new Map(),
      ...(range.depth && { lost: Date.now(), lastSeen: range.updated }) };
  });
  const supervisor = dashboardSupervisor = new DashboardSupervisor(signal, owners);
  signal.addEventListener("abort", () => {
    for (const owner of owners) clearTimeout(owner.lapse);
  }, { once: true });
  for (const owner of owners) if (owner.lost !== undefined) armLapse(owner, render);
  const byHost = new Map(owners.map(owner => [owner.host, owner]));
  const catalog = new ComputerBrowser(computersSheet, computersList, signal, {
    label: displayName,
    ended: () => queueMicrotask(() => render()),
    back: () => {
      computersSheetSignature = "";
      renderComputersSheet(owners, catalog);
      computersList.querySelector("button")?.focus();
    },
    start: target => openNewThreadSheet(undefined, target),
    open: item => connect(item.host, threadOf(item, item.machine)),
  });
  const mounted = new Map<string, HTMLButtonElement>();
  const liveRows = new Map<string, { item: Work; opens: boolean; machine?: string }>();
  const versions = new WeakMap<HTMLElement, string>();
  const inboxReads = new InboxReads(() => { render(); }, signal);
  const inboxFilter = (route: InboxRoute) => belongs(owners, route, filter);
  const inbox: InboxScreen = new InboxScreen({
    reads: inboxReads, only: inboxFilter, query: () => controls.viewFilter("Inbox").query,
    viewer: host => byHost.get(host)?.viewer, undo: undoPort,
    openThread: (host, thread, back, problem) => connect(host, thread, undefined,
      back ? { label: back.item.label, inbox: back } : board.active ? boardReturn()
        : factory.active ? { label: "Dreaming", returnToFeed: () => factory.returned() } : undefined,
      undefined, problem),
    push(name, previous, again, label) {
      const view = pushView(name, previous, "‹ " + label);
      // An answer can hold a secret. It goes when the app does, and the rest
      // opens again with the item.
      let from: InboxReturn | undefined;
      openView = {
        hide() {
          from = again();
          detailLifetime.abort();
          detailContent.replaceChildren();
        },
        resume() { if (from) inbox.open(from); },
      };
      return view;
    },
    pop: () => popView(() => { if (factory.active) render(); }),
    detail: detailContent, status: detailStatus, announce: toast,
    reopen: from => activeDashboard?.openInbox(from),
  });
  const factory = new FactoryScreen(() => { render(); }, from => inbox.open(from), (route, child, title) => {
    connect(route.host, { id: child.threadId, backend: child.backend, remote: route.remote, machine: route.name, title },
      undefined, { label: "Dreaming", returnToFeed: () => factory.returned() });
  });
  const boardReturn = (): ReturnTo => ({ label: "Factory", returnToFeed: () => board.returned() });
  const board: FactoryBoard = new FactoryBoard(() => render(), (from, todoId, link, thread) => inbox.open({
    ...from, board: { todoId, link, thread, run: () => popView(() => board.returned()) },
  }), (route, thread, title) => {
    connect(route.host, { id: thread.threadId, backend: thread.backend, remote: route.remote, machine: route.name, title },
      undefined, boardReturn());
  }, arrange, (source, thread) => activeDashboard?.currentRow(source.host, route(source.host, {
    id: thread.threadId, backend: thread.backend, remote: source.remote, title: "",
  }))?.title, () => openSettings(undefined, true));

  function voiceHostChanged() {
    if (tab !== "Inbox" || !board.active) return;
    const next = voiceComputer(), current = voice.currentHost;
    const chosen = preferences.current.voiceComputer;
    const viewer = typeof next === "string" ? undefined : activeDashboard?.viewer(next);
    const name = typeof next === "string" ? "" : displayName(next);
    const nextLabel = current ? "Next call · " : "";
    const message = typeof next === "string" ? nextLabel + next
      : !viewer ? nextLabel + name + " isn’t connected." + (chosen ? " Calls won’t switch." : "")
      : chosen ? (current ? "Next call starts on " : "Calls start on ") + name + "."
      : (current ? "Next call would start on " : "Calls would start on ") + name + " now.";
    const prefix = current ? "Through " + displayName(current) + ". " : "";
    const via = current ? activeDashboard?.viewer(current) : viewer;
    board.calls(computers.length > 1 || chosen ? prefix + message : "",
      !!via?.voice && via.connect >= Pwf3ConnectVersion.factoryBoard);
  }
  signal.addEventListener("abort", () => {
    factory.follow([], () => undefined);
    board.follow([], () => undefined);
  }, { once: true });
  let inboxes: InboxRoute[] = [];
  let selectionId = 0;
  let reviewView: { reads: AbortController; owner: Owner; viewer?: Viewer; item: Work; key: string; baseline: string; shown: string; back: string; verifying: boolean;
    /** What the review on screen says, and when that was checked. */
    link: Review; observed?: number; services: number } | undefined;
  let routes = through(owners);
  let remoteLabels = resolveRemoteLabels(owners, routes);
  const reviewRows = new Map<string, HTMLButtonElement>();
  const liveReviews = new Map<string, { owner: Owner; item: Work; pr: Review; machine?: string; opens: boolean; live: boolean }>();
  const reviewVersions = new WeakMap<Review, { key: string; signature: string; displayed: Review }>();
  const threadVersions = new WeakMap<Work, string>();
  // Hold DOM reorders while a finger is pressed on a row, and reject clicks
  // that touch adjustment or layout shifts retarget onto a neighboring row.
  let pressedRowKey: string | undefined;
  let lastPressedKey: string | undefined;
  let pressHoldTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseClearTimer: ReturnType<typeof setTimeout> | undefined;
  let deferredRender = false;
  const flushDeferredRender = () => {
    if (deferredRender && !signal.aborted && pressedRowKey === undefined && releaseClearTimer === undefined) {
      deferredRender = false;
      render();
    }
  };
  const clearPressState = (flush = true) => {
    clearTimeout(pressHoldTimer);
    pressHoldTimer = undefined;
    clearTimeout(releaseClearTimer);
    releaseClearTimer = undefined;
    pressedRowKey = undefined;
    lastPressedKey = undefined;
    if (flush) flushDeferredRender();
  };
  const onListPointerDown = (event: Event) => {
    if (!detailPane.hidden && !pendingPop) return;
    const pointer = event as PointerEvent;
    if (pointer.isPrimary === false || (pointer.button !== undefined && pointer.button !== 0)) return;
    const target = (event.target as Element | null)?.closest<HTMLElement>("button.thread[data-key], button.review[data-key]");
    if (!target?.dataset.key) {
      if (pressedRowKey !== undefined || lastPressedKey !== undefined) clearPressState(true);
      return;
    }
    clearTimeout(pressHoldTimer);
    clearTimeout(releaseClearTimer);
    releaseClearTimer = undefined;
    pressedRowKey = target.dataset.key;
    lastPressedKey = target.dataset.key;
    pressHoldTimer = setTimeout(() => {
      pressHoldTimer = undefined;
      pressedRowKey = undefined;
      flushDeferredRender();
    }, 600);
  };
  const onListPointerUp = (event: Event) => {
    const pointer = event as PointerEvent;
    if (pointer.isPrimary === false) return;
    if (pressedRowKey === undefined && lastPressedKey === undefined) return;
    clearTimeout(pressHoldTimer);
    pressHoldTimer = undefined;
    pressedRowKey = undefined;
    clearTimeout(releaseClearTimer);
    releaseClearTimer = setTimeout(() => {
      releaseClearTimer = undefined;
      lastPressedKey = undefined;
      flushDeferredRender();
    }, 80);
  };
  const onListPointerCancel = () => clearPressState(true);
  const consumePressedMatch = (key: string) => {
    const expected = lastPressedKey;
    clearTimeout(pressHoldTimer);
    pressHoldTimer = undefined;
    clearTimeout(releaseClearTimer);
    releaseClearTimer = undefined;
    pressedRowKey = undefined;
    lastPressedKey = undefined;
    return expected === undefined || expected === key;
  };
  const activateThreadRow = (key: string, node: HTMLButtonElement) => {
    if ((!detailPane.hidden && !pendingPop) || signal.aborted) return;
    const matched = consumePressedMatch(key);
    if (!matched) {
      flushDeferredRender();
      return;
    }
    const entry = liveRows.get(key);
    if (!entry || !node.isConnected || node.dataset.key !== key || route(entry.item.host, entry.item) !== key) {
      flushDeferredRender();
      return;
    }
    const { item, opens, machine } = entry;
    flushDeferredRender();
    if (opens) connect(item.host, threadOf(item, machine));
    else explainClosed(item, machine ?? FALLBACK_REMOTE_MACHINE_LABEL);
  };
  const activateReviewRow = (key: string, node: HTMLButtonElement) => {
    if ((!detailPane.hidden && !pendingPop) || signal.aborted) return;
    const matched = consumePressedMatch(key);
    if (!matched) {
      flushDeferredRender();
      return;
    }
    const entry = liveReviews.get(key);
    if (!entry || !node.isConnected || node.dataset.key !== key) {
      flushDeferredRender();
      return;
    }
    const { owner, item, pr, machine, opens, live } = entry;
    flushDeferredRender();
    if (machine && !live) savedReview(item, pr, machine, opens);
    else void checkReview(owner, item, pr);
  };
  content.addEventListener("pointerdown", onListPointerDown);
  content.addEventListener("scroll", onListPointerCancel, { passive: true });
  window.addEventListener("pointerup", onListPointerUp);
  window.addEventListener("pointercancel", onListPointerCancel);
  window.addEventListener("blur", onListPointerCancel);
  signal.addEventListener("abort", () => {
    clearPressState(false);
    content.removeEventListener("pointerdown", onListPointerDown);
    content.removeEventListener("scroll", onListPointerCancel);
    window.removeEventListener("pointerup", onListPointerUp);
    window.removeEventListener("pointercancel", onListPointerCancel);
    window.removeEventListener("blur", onListPointerCancel);
  }, { once: true });
  // Tick only the timestamp text. Keep focus and the current page intact.
  function refreshAges() {
    if (board.active) board.refreshAges();
    for (const stamp of content.querySelectorAll<HTMLElement>("[data-loaded]")) {
      const label = loadedLabel(Number(stamp.dataset.loaded));
      if (stamp.textContent !== label) stamp.textContent = label;
    }
    for (const stamp of content.querySelectorAll<HTMLTimeElement>("time[data-updated]")) {
      const relative = age(Number(stamp.dataset.updated));
      if (stamp.textContent !== relative) stamp.textContent = relative;
    }
    const summary = coverageSummary(owners);
    if (status.textContent !== summary) status.textContent = summary;
    if (computersSheet.open) renderComputersSheet(owners, catalog);
  }
  const clock = setInterval(refreshAges, 60000);
  signal.addEventListener("abort", () => clearInterval(clock), { once: true });
  const all = () => combine(owners);
  const nameOf = (host: Computer, id: string) => {
    const paired = pairedWith(owners, id);
    if (paired) return displayName(paired.host);
    const resolved = remoteLabels.get(id);
    if (resolved) return resolved;
    const direct = byHost.get(host)?.window?.owners;
    if (direct?.has(id)) return remoteName(host, id, direct);
    for (const owner of owners) {
      const retained = retainedRemoteNames.get(owner.host)?.get(id);
      if (retained) return retained;
    }
    return remoteName(host, id, direct);
  };
  // A filter names a pairing, or another computer by its own identity. While
  // that pairing is away, a gateway can still list and load its threads.
  const shows = (owner: Owner) => {
    if (!filter || owner.host.id === filter) return true;
    const paired = owners.find(({ host }) => host.id === filter);
    return paired?.state !== "Live" && !!owner.window?.owners.has(paired ? paired.window?.local ?? "" : filter);
  };
  /** Whether this gateway can check a review with the computer that has it. */
  const canCheck = (owner: Owner, item: Thread) => owner.state === "Live" && (item.remote
    ? !!owner.viewer?.actions && serves(owner.window?.owners.get(item.remote)) : (owner.viewer?.navigation ?? 0) >= 4);
  dock.hidden = false;
  voice.offer(true);
  const recheck = supervisor.recheck;
  refresh.onclick = checkAgain;
  const recheckButton = byId("recheck") as HTMLButtonElement;
  recheckButton.onclick = checkAgain;
  signal.addEventListener("abort", () => { recheckButton.onclick = null; }, { once: true });
  recheck.subscribe(pending => {
    recheckButton.disabled = pending;
    recheckButton.textContent = pending ? "Rechecking…" : "Recheck dashboard";
  });
  status.onclick = () => {
    flushPendingPop(false, false);
    if (!document.body.classList.contains("compact") || !detailPane.hidden) return;
    openModalDialog(computersSheet);
    if (!catalog.reopen()) renderComputersSheet(owners, catalog);
  };
  const sheetListeners = new window.AbortController();
  signal.addEventListener("abort", () => sheetListeners.abort(), { once: true });
  const closeNewThread = bindSheetDismiss(newThreadSheet, { signal: sheetListeners.signal });
  const closeNewThreadBtn = byId("close-new-thread");
  closeNewThreadBtn.addEventListener("click", closeNewThread, { signal: sheetListeners.signal });
  signal.addEventListener("abort", () => {
    // iOS stops timers, so this can be after the person is back. The sheet covers
    // everything else that could end the list.
    resumeNewThread = newThreadSheet.open && !catalogDrafts.has(newThread);
    if (newThreadSheet.open) newThreadSheet.close();
    newThreadForm.replaceChildren();
  }, { once: true });

  // The open sheet follows the link to the computer it starts on.
  let followLaunch: (() => void) | undefined;
  // An iPhone that was locked or put away comes back to the sheet it left.
  // A tap on New before the first computer has connected waits for it too.
  let resumeSheet: { project?: string; draft: NewThreadDraft } | undefined = resumeNewThread ? { draft: newThread } : undefined;
  resumeNewThread = false;
  type LaunchTarget = { owner: Owner; id: string; remote?: string; name: string };
  /** Which computer needs a newer build before a new thread there takes choices. */
  const launchNeedsUpdate = ({ owner, remote, name }: LaunchTarget) => {
    const behind = !owner.viewer?.launch ? displayName(owner.host)
      : remote && (catalog.selected(owner.host, remote)?.version ?? owner.window?.owners.get(remote)?.version ?? 0) < connectLaunchVersion ? name : undefined;
    return behind && "Update PwrAgent on " + behind + " to choose a model and settings here.";
  };
  const manages = (owner: Owner) => owner.state === "Live" && !!owner.viewer && (owner.viewer.scopes & 15) === 15;
  const launchTargets = () => {
    const targets: LaunchTarget[] = [];
    for (const owner of owners) {
      if (manages(owner) && (owner.viewer!.navigation ?? 0) >= 5) {
        targets.push({ owner, id: owner.host.id, name: displayName(owner.host) });
      }
    }
    for (const [remote, { view, owner }] of through(owners)) {
      if (manages(view) && view.viewer!.actions && owner.state === "included" && owner.access === 7 && serves(owner)) {
        targets.push({ owner: view, id: remote, remote, name: nameOf(view.host, remote) });
      }
    }
    return targets;
  };

  /** Why New has nowhere to go. */
  const cannotCreate = () => {
    const waiting = owners.filter(({ state }) => !["Live", "Access removed", "Identity changed"].includes(state));
    if (!waiting.length) return "This iPhone can read here, but not start threads.";
    return (waiting.length === 1 && owners.length === 1 ? displayName(waiting[0]!.host) + " isn’t connected." : "No computer that can start a thread is connected.")
      + " Try again when it reconnects.";
  };
  function openNewThreadSheet(preferredProject?: string, chosen?: ChosenComputer) {
    const gateway = chosen && byHost.get(chosen.host);
    if (chosen && (!gateway || gateway.viewer !== chosen.viewer || chosen.signal.aborted)) return;
    const eligible: LaunchTarget[] = chosen
      ? [{ owner: gateway!, remote: chosen.id, id: chosen.id, name: chosen.name }]
      : launchTargets();
    if (signal.aborted) return;
    resumeSheet = undefined;
    if (!eligible.length) {
      if (!owners.some(({ state }) => state === "Connecting" || state === "Catching up")) return toast(cannotCreate(), { warn: true });
      resumeSheet = { project: preferredProject, draft: newThread };
      return toast("Connecting… New thread opens when a computer is ready.");
    }
    // The browser says a sheet closed only later. It can be opened again first.
    leaveNewThread();
    // Never move another pairing's unsent message or settings here.
    const matches = (draft: NewThreadDraft) => chosen
      ? catalogDrafts.get(draft) === chosen.host && draft.owner === chosen.id && !draft.starting
      : !catalogDrafts.has(draft);
    if (!matches(newThread) || !inUse(newThread)) {
      const prior = shelved.findLastIndex(matches);
      if (prior >= 0) bringBack(shelved.splice(prior, 1)[0]!);
      else if (!matches(newThread)) bringBack(emptyThread());
    }
    if (chosen) catalogDrafts.set(newThread, chosen.host);
    // Closing the sheet keeps what was written and pasted.
    const shownSheet = new window.AbortController();
    const draft = newThread;
    chosen?.signal.addEventListener("abort", () => {
      if (newThreadSheet.open && !signal.aborted) toast(draft.starting
        ? "Thread start not confirmed. Check Other computers again." : "Connection changed. Check Other computers again.", { warn: true });
      if (newThreadSheet.open) newThreadSheet.close();
      if (!shownSheet.signal.aborted) leaveNewThread();
    }, { signal: shownSheet.signal });
    leaveNewThread = () => {
      leaveNewThread = () => {};
      shownSheet.abort();
      // By now a new thread's composer can have the images.
      if (draft.images.changed === redraw) draft.images.changed = () => {};
      draft.show = undefined;
      if (chosen) newThreadTitle.replaceChildren();
      newThreadForm.replaceChildren();
    };
    newThreadSheet.addEventListener("close", () => {
      if (newThreadSheet.open) return;
      leaveNewThread();
      // The person went on. The Start does as well, and shows in the list.
      if (draft.starting && !signal.aborted && !chosen) {
        draft.left = true;
        draft.adopt?.();
      } else if (chosen && !chosen.signal.aborted && draft.starting && !signal.aborted) {
        toast("Thread start not confirmed. Check Other computers again.", { warn: true });
      }
    }, { signal: shownSheet.signal });
    draft.left = undefined;
    const kept = inUse(draft);
    if (!kept) {
      draft.request = draft.picks = draft.places = draft.refused = undefined;
      draft.owner = draft.backend = draft.project = undefined;
    }
    let selected = (kept ? eligible.find(target => target.id === draft.owner) : undefined)
      ?? (filter ? eligible.find(target => target.id === filter) : undefined)
      ?? eligible.find(target => target.id === preferences.current.computer?.id) ?? eligible[0]!;
    const missing = !!draft.owner && selected.id !== draft.owner;
    draft.owner ??= selected.id;
    newThreadForm.replaceChildren();

    const errorNode = element("p", "", "new-thread-error");
    errorNode.setAttribute("role", "alert");
    errorNode.hidden = true;
    // The title says where the thread goes, and is how to change it.
    const project = new Pick("Project"), computer = new Pick("Computer");
    const ownerSelect = computer.select, projectSelect = project.select;
    const computersOffered = eligible.map(({ id, name }) => ({ value: id, label: name }));
    computer.show(computersOffered, selected.id, { lost: missing ? "Choose a computer" : undefined });
    const missingNow = () => ownerSelect.value !== selected.id;
    const confirmedOwner = () => ownerSelect.value === selected.id && draft.owner === selected.id;
    const words = (text: string, pick: Pick) => {
      const node = element("span", text);
      node.append(" ", pick.node);
      return node;
    };
    const where = words(" in", project);
    // A narrow phone leaves out "thread" before it wraps the title.
    where.prepend("New", element("small", " thread"));
    newThreadTitle.replaceChildren(where, ...chosen || eligible.length > 1 || missing ? [" ", words("on", computer)] : []);

    const promptInput = document.createElement("textarea");
    promptInput.rows = 2;
    promptInput.placeholder = "First message (optional)";
    promptInput.setAttribute("aria-label", "First message");
    promptInput.id = "first-message";
    promptInput.value = draft.text;
    const list = document.createElement("ul");
    list.className = "shots";
    list.setAttribute("aria-label", "Attachments in this message");
    const note = document.createElement("p");
    note.setAttribute("role", "status");
    const photos = photosButton();
    photos.hidden = chosen?.images === false;
    const files = filePicker();
    const strip: Strip = { list, note, field: promptInput, photos };
    const setting = (picks: LaunchPicks) => {
      userPickedBackend = true;
      Object.assign(draft, { owner: selected.id, backend });
      choose(pickSetting(provider()!.launch!, "access" in picks ? picksOf() : modelPicks(), picks));
      draw();
    };
    const run = (on: string, picks: (options: ConnectLaunchOptions) => LaunchPicks) => {
      backend = on;
      Object.assign(draft, { owner: selected.id, backend });
      userPickedBackend = true;
      const options = provider()?.launch;
      if (options) choose(picks(options));
      void askImages().catch(() => {});
    };
    const model = new ModelPicker({
      model: (on, id) => {
        // The model on show keeps its level and speed. It only becomes a choice, if it was the computer's default.
        const same = on === backend && settings()?.model?.id === id;
        run(on, options => {
          if (id === undefined) return picksOf();
          if (same) return { ...modelPicks(), model: id };
          const picks = pickModel(options, modelPicks(), id);
          anotherModel();
          return picks;
        });
      },
      // Access is not part of a recent. It stays as it is for the provider.
      recent: (on, picks) => run(on, () => {
        anotherModel();
        return { ...picks, access: picksOf().access };
      }),
      setting,
    }, shownSheet.signal);
    const controls = new LaunchControls({
      pick: setting,
      place: place => { putPlace(place); draw(); },
    });
    const submitBtn = button("", () => {});
    submitBtn.type = "button";
    submitBtn.className = "start";
    const dot = element("span", "", "dot");
    submitBtn.append(dot);
    const tools = element("div", "", "new-with");
    tools.append(photos, files.button, files.input, model.node, submitBtn);
    const box = element("div", "", "compose-box");
    box.append(list, note, promptInput, tools);
    const clear = button("Clear", () => {
      promptInput.value = "";
      typed();
      draft.images.clear();
      promptInput.focus();
    });
    clear.type = "button";
    clear.setAttribute("aria-label", "Clear draft");
    const old = element("p", "", "launch-old");
    const foot = element("div", "", "new-how");
    foot.append(old, controls.access.node, controls.workspace.node, controls.environment.node, clear);
    const reset = button("Reset unavailable settings", () => {
      const state = settings();
      if (!state || draft.starting) return;
      const picks = { ...picksOf() }, defaults = refusedDefaults();
      for (const key of state.gone) {
        if (key === "effort" || key === "speed") {
          delete picks[key];
          if (defaults) delete defaults[key];
        }
      }
      choose(picks);
      draw();
    });
    reset.type = "button";
    reset.className = "reset-settings";
    reset.hidden = true;
    // What stopped the list from loading passes. Asking again must not need another computer to be picked.
    const reload = button("Try again", () => void loadTargets(selected), "new-thread-retry");
    reload.hidden = true;
    const away = element("p", "", "new-thread-away");
    away.setAttribute("role", "status");
    away.hidden = true;
    newThreadForm.append(box, errorNode, reload, away, reset, foot);

    let targetLoadGen = 0;
    let cachedTargets: ConnectLaunchTargets | undefined;
    let userPickedProject = false;
    let userPickedBackend = false;
    let backend = "";
    let refusedImages: string | undefined, asked = 0;

    const typed = () => { draft.text = promptInput.value; draw(); };
    projectSelect.onchange = () => {
      if (!cachedTargets || draft.starting) return;
      userPickedProject = true;
      Object.assign(draft, { owner: selected.id, project: projectSelect.value });
      showProject(cachedTargets);
      draw();
    };
    // Only the destination's launchState can validate the provider's choices.
    const placeKey = () => JSON.stringify([selected.id, projectSelect.value]);
    const placeOf = (): LaunchPlace => draft.places?.get(placeKey()) ?? {};
    const putPlace = (place: LaunchPlace) => { (draft.places ??= new Map()).set(placeKey(), { ...placeOf(), ...place }); };
    // A person's own default opens every provider, until they pick for that one.
    const picksOf = (): LaunchPicks => draft.picks?.get(backend) ?? openingPicks(preferences.current, provider()?.launch?.access);
    const choose = (picks: LaunchPicks) => { (draft.picks ??= new Map()).set(backend, picks); };
    const provider = () => cachedTargets?.backends.find(({ id }) => id === backend);
    const reachable = () => chosen ? catalog.selected(chosen.host, chosen.id)?.signal === chosen.signal : !!selected.owner.viewer
      && (!selected.remote || selected.owner.window?.owners.get(selected.remote)?.state === "included");
    const unavailable = "This computer is unavailable. Check Other computers again.";
    const withdraw = () => {
      if (!chosen || chosen.signal.aborted) return;
      catalog.clear(chosen);
    };
    const refusedDefaults = () => draft.refused?.owner === selected.id && draft.refused.backend === backend
      ? draft.refused.defaults : undefined;
    // After a refusal the sheet keeps showing what was asked for, whatever the
    // computer opens on by now. One choice must not swap the others.
    const shownPicks = (): LaunchPicks => {
      const defaults = refusedDefaults(), picks = picksOf();
      return defaults ? { model: picks.model ?? defaults.model, effort: picks.effort ?? defaults.effort,
        speed: picks.speed ?? defaults.speed, access: picks.access ?? defaults.access } : picks;
    };
    /** Another model leaves only the access of a refused Start on show. */
    const anotherModel = () => {
      const defaults = refusedDefaults();
      if (defaults) draft.refused!.defaults = { access: defaults.access };
    };
    /** The picks that a model, a level or a speed adds to. Access becomes a choice only by itself. */
    const modelPicks = (): LaunchPicks => ({ ...shownPicks(), access: picksOf().access });
    const settings = (retry?: LaunchPicks & LaunchPlace) => {
      const options = provider()?.launch;
      return options && launchState(options, retry ?? shownPicks(),
        cachedTargets!.projects.find(({ key }) => key === projectSelect.value), retry ?? placeOf());
    };
    promptInput.oninput = typed;
    returnSends(promptInput, () => { if (!submitBtn.disabled) submitBtn.click(); });

    const outdated = () => imagesNeedUpdate(selected.owner.host, selected.owner.viewer, selected.remote,
      chosen ?? selected.owner.window?.owners.get(selected.remote ?? ""), selected.name);
    const fileAccess = () => canAttach(selected.owner.viewer, selected.remote,
      chosen ?? selected.owner.window?.owners.get(selected.remote ?? ""));
    const blockedImages = () => !draft.images.count ? undefined
      : draft.images.stored.some(item => item.name) && !fileAccess() ? "This computer doesn’t allow attachments. Remove the files or choose another computer."
      : outdated() ?? (refusedImages && refusedImages + " Remove them or pick another model.");
    // What this Start would ask for.
    const wanted = () => {
      const message = promptInput.value.trim(), state = settings();
      const title = message ? message.split(/\r?\n/, 1)[0]!.slice(0, 80).replace(/[\uD800-\uDBFF]$/, "") : undefined;
      const choice = state && launchValues(state, picksOf());
      const { model, effort, speed, access } = picksOf(), { workspace, environment } = placeOf();
      return { title, choice, asks: JSON.stringify([selected.owner.host.device, selected.id, backend, projectSelect.value, title]),
        picks: JSON.stringify([model, effort, speed, access, workspace, environment]) };
    };
    // An unconfirmed Start is repeated exactly while the person asks for the
    // same. That the computer offers something else by now changes nothing.
    const repeats = () => {
      const { request } = draft, { choice, asks, picks } = wanted();
      return !!request && request.asks === asks && (request.picks === picks || JSON.stringify(request.choice) === JSON.stringify(choice));
    };
    // The keyboard and Start leave a small window. Keep the field in it, and
    // the images above the field where they fit.
    const reveal = () => {
      if (document.activeElement !== promptInput) return;
      box.scrollIntoView?.({ block: "nearest" });
      promptInput.scrollIntoView?.({ block: "nearest" });
    };
    const draw = () => {
      const starting = !!draft.starting;
      drawImages(strip, draft.images, starting, blockedImages());
      files.draw(fileAccess(), starting || !!draft.images.converting);
      clear.hidden = starting || !(draft.images.count || promptInput.value);
      promptInput.readOnly = starting;
      // An unconfirmed Start is shown as it was sent, to be repeated.
      const again = repeats();
      const now = settings(again ? draft.request?.choice : undefined);
      const state = now && again ? { ...now, gone: [] } : now;
      if (cachedTargets) {
        model.show({
          backends: cachedTargets.backends, backend, state, computer: selected.name, recents: [...recents.values()].flat(),
          text: again && !state?.model ? draft.request?.model : undefined,
          lost: backend && (!provider() || state?.gone.includes("model")) ? "Choose a model" : undefined,
        });
      }
      controls.show(state);
      reset.hidden = starting || !state?.gone.some(key => key === "effort" || key === "speed");
      const update = cachedTargets && !state && launchNeedsUpdate(selected);
      old.hidden = !update;
      old.textContent = update || "";
      for (const { select } of [computer, project, ...controls.all]) select.disabled = starting;
      if (starting) model.node.disabled = true;
      submitBtn.setAttribute("aria-label", starting ? "Starting…" : "Start thread");
      submitBtn.setAttribute("aria-busy", String(starting));
      dot.replaceChildren(icon("0 0 16 16", starting ? SEND_ARC : SEND_ARROW));
      const cut = !starting && !missingNow() && !reachable() ? selected.name + " isn’t connected. Your draft is kept, and you can start when it reconnects." : "";
      if (away.textContent !== cut) away.textContent = cut;
      away.hidden = !cut;
      submitBtn.disabled = starting || !!cut || !confirmedOwner() || !provider() || !projectSelect.value || draft.images.waiting || !!blockedImages()
        || !!state?.gone.length;
      grow(promptInput);
      reveal();
    };
    // Ask while pasting, not after writing. No image leaves this iPhone.
    const askImages = async () => {
      const ask = ++asked, viewer = selected.owner.viewer;
      refusedImages = undefined;
      draw();
      if (!viewer || !cachedTargets || !backend || !draft.images.stored.some(item => !item.name) || outdated()) return;
      const state = settings();
      if (state?.gone.includes("model")) return;
      const refusal = await imageRefusal(viewer, { backend, model: state ? state.model?.id : provider()?.defaultModel }, selected.remote);
      if (ask !== asked || signal.aborted) return;
      refusedImages = refusal;
      draw();
    };
    window.visualViewport?.addEventListener("resize", reveal, { signal: shownSheet.signal });
    let shown = draft.images.count;
    const redraw = draft.images.changed = () => {
      const first = !shown && draft.images.count;
      shown = draft.images.count;
      if (first) void askImages().catch(() => {});
      else draw();
    };
    draft.show = (problem?: string, stale?: boolean) => {
      errorNode.hidden = !problem;
      errorNode.textContent = problem ?? "";
      draw();
      // The computer has moved on from the list on show. Say why, and read it again.
      if (stale) void loadTargets(selected, true);
    };
    promptInput.onpaste = chosen?.images === false ? null : event => void pasteImages(event, promptInput, draft.images, () => !draft.starting);
    photos.onclick = () => void pickPhotos(draft.images, outdated());
    files.bind(draft.images, () => !signal.aborted && !draft.starting && fileAccess());

    const showProject = (targets: ConnectLaunchTargets) => {
      const projects = targets.projects.length ? targets.projects : [{ key: "scratch", label: "Scratch" }];
      const mine = kept && draft.owner === selected.id;
      // A project or provider that the person chose has to be chosen again if
      // it is gone. Another one never takes its place.
      const chosen = (userPickedProject && draft.project)
        || (preferredProject ? projects.find(p => p.label === preferredProject)?.key : mine && draft.project) || projects[0]!.key;
      project.show(projects.map(({ key, label }) => ({ value: key, label })), chosen,
        { lost: projects.some(({ key }) => key === chosen) ? undefined : "Choose a project" });
    };
    const populateOptions = (targets: ConnectLaunchTargets) => {
      cachedTargets = targets;
      showProject(targets);
      const mine = kept && draft.owner === selected.id;
      const opens = targets.backends.find(b => b.id === targets.defaultBackend) ?? targets.backends[0];
      const last = draft.request ?? draft.refused;
      const attempted = last?.owner === selected.id && last.backend;
      const asked = (userPickedBackend && backend) || (mine && draft.backend) || attempted;
      backend = !targets.backends.length ? "" : asked || opens!.id;
      // A sheet opens on what this iPhone last started with, if the person prefers that.
      // That is asked again each time, until the person has picked something.
      if (draft.seed && [...draft.picks?.values() ?? []].every(picks => picks === draft.seed)) draft.picks = undefined;
      const recent = !asked && !draft.picks?.size && preferences.current.model === "recent"
        ? recentRows([...recents.values()].flat(), targets.backends)[0] : undefined;
      if (recent) {
        backend = recent.backend.id;
        choose(draft.seed = { ...picksOf(), ...recent.picks });
      }
      void askImages().catch(() => {});
      if (!backend) {
        errorNode.hidden = false;
        errorNode.textContent = "No agent providers are ready on " + selected.name + ".";
      }
    };

    const loadTargets = async (target: LaunchTarget, keepProblem = false) => {
      if (!confirmedOwner()) return;
      const { owner, remote } = target;
      const viewer = owner.viewer;
      const gen = ++targetLoadGen;
      const current = () => !signal.aborted && !shownSheet.signal.aborted && newThreadSheet.open && gen === targetLoadGen;
      if (!keepProblem) errorNode.hidden = true;
      reload.hidden = true;
      const cached = chosen || keepProblem ? undefined : owner.targets?.get(remote ?? "");
      if (cached) {
        populateOptions(cached);
      } else if (!keepProblem) {
        cachedTargets = undefined;
        project.show([{ value: "", label: "…" }], "");
        model.wait("Loading models…");
        draw();
      }
      try {
        // Without a session, the last computer's list must not stay to choose from.
        if (!viewer) throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
        const page = await projectTargets(viewer, remote, !launchNeedsUpdate(target));
        if (!current() || chosen && !reachable()) return;
        const decoded = decodeLaunchTargets(page);
        if (!chosen && owner.viewer === viewer) (owner.targets ??= new Map()).set(remote ?? "", decoded);
        populateOptions(decoded);
      } catch (error) {
        if (!current()) return;
        if (chosen && lostComputer(error)) return withdraw();
        if (keepProblem) return;
        if (!cached) {
          project.show([{ value: "", label: "—" }], "");
          model.wait("—");
        }
        errorNode.hidden = false;
        errorNode.textContent = refusalText(error, target.name) ?? "Couldn’t load projects from " + target.name + ".";
        reload.hidden = !reachable();
        // The line about the link says it already.
        if (!reachable()) errorNode.hidden = true;
      } finally {
        if (gen === targetLoadGen) {
          draw();
        }
      }
    };

    ownerSelect.onchange = () => {
      const match = eligible.find(target => target.id === ownerSelect.value);
      if (!match || draft.starting) return;
      selected = match;
      computer.show(computersOffered, match.id);
      Object.assign(draft, { owner: match.id, project: undefined });
      userPickedProject = false;
      userPickedBackend = !!draft.backend;
      backend = draft.backend ?? "";
      void loadTargets(selected);
    };

    submitBtn.onclick = async () => {
      draw();
      const { owner, remote, name } = selected;
      const viewer = owner.viewer;
      if (submitBtn.disabled || !viewer || (viewer.scopes & 15) !== 15 || chosen && !reachable()) return;
      const projectKey = projectSelect.value;
      const initialPrompt = promptInput.value.trim();
      if (initialPrompt && new TextEncoder().encode(initialPrompt).length > 16384) {
        errorNode.hidden = false;
        errorNode.textContent = "Your message exceeds 16 KiB.";
        return;
      }
      // A repeated ID must carry the same request even if defaults change.
      // Only explicit picks follow the draft to another computer.
      const { title: titleHint, choice, asks, picks } = wanted();
      if (!repeats()) {
        draft.request = { asks, picks, id: crypto.randomUUID(), created: Date.now(), owner: selected.id, backend, choice,
          model: choice ? choice.model : provider()?.defaultModel };
      }
      const request = draft.request!, { id: reqId, created, model } = request;
      const sent = request.choice, asking = backend;
      Object.assign(draft, { owner: selected.id, project: projectSelect.value, starting: true, problem: undefined });
      userPickedProject = userPickedBackend = true;
      draft.show?.();
      if (chosen) {
        errorNode.hidden = false;
        errorNode.textContent = "Starting… Keep this open until your thread is ready.";
      }
      let problem: string | undefined, stale = false;
      const { host } = owner, projectName = cachedTargets?.projects.find(({ key }) => key === projectKey)?.label;
      const shows = settings();
      const names = plannedSteps(sent?.workspace, sent?.environment && (shows?.environments.find(({ id }) => id === sent.environment)?.name ?? sent.environment),
        shows?.model ? modelLabel(shows.model) : provider()?.label ?? asking);
      // From here the Start has a life of its own, and New is free for another.
      const adopt = draft.adopt = () => {
        if (draft.start) return draft.start;
        const start: Start = draft.start = { id: reqId, host, remote, machine: name, project: projectName, title: titleHint || "New thread",
          text: initialPrompt, later: "", at: created, names, draft };
        if (newThread === draft) newThread = emptyThread();
        starts.add(start);
        void draft.images.keep(imageStore(host)).then(() => saveLocal(host)).catch(storageFailure);
        return start;
      };
      try {
        // A thread that cannot take its first message should never start.
        if (draft.images.stored.some(item => !item.name)) {
          refusedImages = await imageRefusal(viewer, { backend: asking, model }, remote);
          // This model never got as far as a thread. Ask with the next default.
          if (refusedImages) draft.request = undefined;
          if (refusedImages && draft.start) throw new Error(refusedImages + " Remove them or pick another model.");
          if (signal.aborted && draft.start) throw new Error("The connection to " + name + " was lost before the thread started.");
          if (signal.aborted || refusedImages) return;
        }
        if (chosen && !reachable()) throw new Error("Check this computer again before starting a thread.");
        const result = await launchThread({ host, remote, machine: name, title: titleHint, project: projectKey, request }, viewer, progress => {
          // An extra computer is only selected for this live visit. Never
          // put its project or a receipt lookup into the saved Starts list.
          if (chosen) return;
          const known = !!draft.start && !!draft.start.report, start = adopt();
          starts.report(start, progress);
          drawStart?.();
          if (known || draft.left) return;
          // The computer has it. Get out of the way, and show the thread it is making.
          if (draft.show) newThreadSheet.close();
          if (detailPane.hidden && !newThreadSheet.open) showStart(start);
        }, chosen);
        if (chosen && (!reachable() || shownSheet.signal.aborted || !newThreadSheet.open)) {
          problem = "The computer started this thread. Reopen it to send your message.";
          return;
        }
        // Nobody waits at this sheet any more, or they are somewhere else.
        if (!draft.start && (draft.left || !detailPane.hidden || newThreadSheet.open && !draft.show)) adopt();
        if (draft.start) return land(draft.start, result);
        // It is over, so closing the sheet here leaves nothing behind.
        draft.starting = false;
        newThreadSheet.close();
        if (newThread === draft) newThread = emptyThread();
        const thread = startedThread({ remote, machine: name, title: titleHint || "New thread" }, result);
        noteRecent(host, request, thread);
        void activeDashboard?.reconnect(host);
        const images = draft.images.count, why = setupProblem(name, result, !!(initialPrompt || images));
        if (initialPrompt) setDraft(route(host, thread), initialPrompt);
        // The new thread's composer owns the message from here. It sends it
        // once, and keeps it if sending fails.
        if (images) {
          draftImages.set(route(host, thread), draft.images);
          void draft.images.keep(imageStore(host)).catch(storageFailure);
        }
        void saveLocal(host).catch(storageFailure);
        connect(host, thread, undefined, undefined, !why && (initialPrompt || images) ? initialPrompt : undefined, why);
      } catch (error) {
        if (chosen && lostComputer(error)) {
          problem = unavailable;
          return withdraw();
        }
        stale = refusedRequest(draft, error, selected.id, projectKey);
        problem = startProblem(error, name);
      } finally {
        draft.starting = false;
        draft.adopt = undefined;
        const { start } = draft;
        draft.start = undefined;
        if (start) {
          if (problem) failStart(start, problem);
        // The sheet can have been closed, or opened again, since Start.
        } else if (draft.show) {
          if (problem) bringBack(draft);
          draft.show(problem, stale);
        } else if (problem) draft.problem = problem;
      }
    };

    let up = reachable();
    followLaunch = () => {
      if (shownSheet.signal.aborted || up === reachable()) return;
      up = !up;
      // A list that failed on the old link is worth another try on this one.
      if (up && !draft.starting && confirmedOwner() && (!cachedTargets || !reload.hidden)) void loadTargets(selected);
      else draw();
    };
    openModalDialog(newThreadSheet);
    const { problem } = draft;
    draft.problem = undefined;
    if (missing) {
      draw();
      errorNode.textContent = "The selected computer is unavailable. Choose where to start this thread.";
      errorNode.hidden = false;
    } else void loadTargets(selected);
    if (problem) draft.show(problem);
  }
  let focus: string | undefined;
  let restoring = true;
  let restoredOffset = 0;
  let inEndZone = false;
  const atEnd = () => content.clientHeight > 0
    && content.scrollTop + content.clientHeight * 1.5 >= content.scrollHeight;
  const focused = (event: FocusEvent) => {
    if (detailPane.hidden) focus = (event.target as HTMLElement).dataset.key;
  };
  content.addEventListener("focusin", focused);
  const controls = listControls(signal, {
    view: () => tab,
    items: all,
    // A control that comes and goes with the link moves every other one.
    canCreate: () => launchTargets().length > 0 || owners.some(({ state }) => !["Live", "Access removed", "Identity changed"].includes(state)),
    createThread: projectLabel => openNewThreadSheet(projectLabel),
    beforeFilterChange: () => {
      rememberView();
    },
    searchChanged: empty => {
      returnTo = undefined;
      autoFillWaves = 0;
      if (empty) {
        restoring = true;
      } else {
        restoring = false;
        focus = undefined;
        content.scrollTop = 0;
      }
      render(true);
    },
    browse: () => {
      autoFillWaves = 0;
      show("Threads", { scope: "All", filter: "" }, true, false);
    },
    reset: () => {
      autoFillWaves = 0;
      show(tab, { scope: "All", filter: "" }, false, false);
    },
    settings: () => openSettings(),
  });
  const rememberView = () => {
    if (restoring) return;
    const vf = controls.viewFilter(tab);
    dashboard.remember(tab, scope, filter, { scroll: content.scrollTop, focus }, vf.project, vf.query);
    keepPlace();
  };
  signal.addEventListener("abort", () => {
    rememberView();
    content.removeEventListener("focusin", focused);
    content.removeEventListener("scroll", nearEnd);
  }, { once: true });

  const settingsScreen = new SettingsScreen({
    ...settingsPort,
    behind: () => tab === "Inbox" && board.active ? "Factory" : tab,
    voiceHostChanged,
    computers: () => owners.map(owner => {
      const { host, viewer } = owner, { since, until, problem, way = host.team === "tailscale-direct" ? "tailscale-direct" : host.team === "tailscale" ? "tailscale" : "cloudflare" } = connectionOf(host);
      return {
        id: host.id, name: displayName(host), hostname: host.hostname, team: host.team,
        ...(host.port !== undefined && { port: host.port }),
        phone: host.device.slice(0, 8), key: host.key.slice(0, 6),
        connection: {
          state: owner.state, until, problem,
          // A viewer is an authenticated session. Nothing else is one.
          session: viewer && since !== undefined
            ? { since, way, scopes: viewer.scopes, connect: viewer.connect ?? 0, navigation: viewer.navigation ?? 0 } : undefined,
        },
      };
    }),
    others(id) {
      const { host, window } = owners.find(owner => owner.host.id === id)!;
      return window && [...window.owners].map(([id, remote]) => ({
        id, owner: remote, paired: !!pairedWith(owners, id), name: nameOf(host, id),
      }));
    },
    push(name, previous, backLabel, page) {
      const view = pushView(name, previous, backLabel);
      openView = { place: () => ({ settings: page }) };
      keepPlace();
      return view;
    },
    leave: () => popView(),
    launchable: () => launchTargets(),
    showThreads(id) {
      show("Threads", { scope: "All", filter: id });
    },
    forget: id => forgetComputer(owners.find(owner => owner.host.id === id)!.host),
    signIn: id => owners.find(owner => owner.host.id === id)?.redial?.(true),
    async signOut(id) {
      const owner = owners.find(item => item.host.id === id);
      // A call would lose its line anyway, and then ask for the sign-in again.
      if (owner) voice.leave(owner.host);
      await vault("signOut", id);
      owner?.redial?.();
    },
    reconnect: id => owners.find(owner => owner.host.id === id)?.redial?.(),
  });

  function openSettings(page?: SettingsPage, focusVoice = false) {
    if (settingsScreen.open) return;
    rememberView();
    if (reviewView) leaveReview(false);
    settingsScreen.show(page, focusVoice);
  }

  function show(next: Exclude<Tab, "Settings">, choice = dashboard.choice(next), top = false, saveCurrent = true) {
    controls.dismiss();
    returnTo = undefined;
    resumeSheet = undefined;
    autoFillWaves = 0;
    if (saveCurrent && !top) rememberView();
    if (reviewView) leaveReview();
    if (settingsScreen.open) popView();
    tab = next;
    scope = choice.scope;
    filter = choice.filter;
    if (top) {
      const vf = controls.viewFilter(tab);
      dashboard.remember(tab, scope, filter, { scroll: 0 }, vf.project, vf.query);
    }
    restoring = true;
    keepPlace();
    // A new to-do changes no row, so look for one when the operator does.
    if (tab === "Attention") for (const owner of owners) owner.todoReads?.refresh();
    render(true);
  }
  function restored() {
    if (!restoring) return;
    const vf = controls.viewFilter(tab);
    const saved = dashboard.position(tab, scope, filter, vf.project, vf.query);
    const desired = saved?.scroll ?? 0;
    content.scrollTop = desired;
    restoredOffset = content.scrollTop;
    inEndZone = atEnd();
    // WebKit clamps the offset until enough replacement rows are mounted.
    // Repeat only while the relevant owner reads can still extend the list.
    if (desired > restoredOffset + 1 && owners.some(owner =>
      shows(owner) && (owner.busy || owner.state === "Connecting"
        || owner.state === "Catching up" || owner.state === "Offline"))) return;
    restoring = false;
    focus = saved?.focus;
    if (focus) {
      const target = mounted.get(focus) ?? reviewRows.get(focus);
      if (target && content.contains(target)) target.focus({ preventScroll: true });
      else focus = undefined;
    }
  }
  for (const node of dock.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    node.onclick = () => {
      const next = node.dataset.tab as Exclude<Tab, "Settings">;
      if (next === "Inbox" && (factory.active || board.active)) {
        board.close();
        factory.close();
        show(next);
      } else if (tab !== next || reviewView || settingsScreen.open) show(next);
    };
  }

  function nextPage(owner: Owner) {
    if (owner.busy || owner.reading?.() || owner.waitingForPage?.() || owner.issue || !owner.next) return;
    return owner.load;
  }

  function loadMore() {
    if (tab === "Inbox") return factory.active || board.active ? undefined : inbox.more();
    let available = 4 - owners.filter(o => o.busy || o.reading?.()).length;
    for (const owner of owners) {
      if (available <= 0) break;
      const load = nextPage(owner);
      if (!load || !shows(owner)) continue;
      available--;
      void load(owner.next);
    }
  }

  // One bounded wave per approach to the end, including when filtered or
  // searching so results never quietly stop at page one.
  function nearEnd() {
    if (signal.aborted || !detailPane.hidden) return;
    autoFillWaves = 0;
    if (restoring) {
      if (content.scrollTop === restoredOffset) return;
      restoring = false;
    }
    if (!atEnd()) {
      inEndZone = false;
      return;
    }
    // Anchor compensation can produce another scroll event after an append.
    // Require a new crossing before admitting another wave.
    if (inEndZone) return;
    inEndZone = true;
    loadMore();
  }
  content.addEventListener("scroll", nearEnd, { passive: true });

  function leaveReview(pop = true) {
    const active = !!reviewView;
    reviewView?.reads.abort();
    reviewView = undefined;
    selectionId++;
    if (pop && active) popView();
  }

  let reviewTodoKey = "";
  const reviewTodo = element("div", "", "review-todo");
  /** A merge that waits for the person is one tap away from the review it is about. */
  function drawReviewTodo() {
    const view = reviewView;
    if (!view) return;
    const todo = openTodos().find(todo => todo.action?.type === "merge_pull_request" && todo.host === view.owner.host
      && todo.remote === view.item.remote && todo.threadId === view.item.id && !!reviewFor(todo, [view.link]));
    const key = todo ? JSON.stringify(todoFacts(todo)) : "";
    if (key !== reviewTodoKey) {
      reviewTodoKey = key;
      reviewTodo.replaceChildren(...todo ? [cardOf(todo, () => reviewView?.key === view.key, false)] : []);
    }
    const facts = detailContent.querySelector(".facts");
    if (facts && reviewTodo.nextSibling !== facts) facts.before(reviewTodo);
  }

  /** A review stays open while its thread lists it. News and a new link check it again. */
  function followReview(view: NonNullable<typeof reviewView>) {
    const { owner, item, key } = view, live = owner.items.get(route(item.host, item));
    const link = live?.reviews.find(review => reviewKey(review) === key);
    if (owner.state === "Access removed" || owner.state === "Identity changed" || live && !link) {
      owner.observations.delete(observationKey(item, key));
      leaveReview();
      return toast(live ? "That review is no longer linked to its thread." : displayName(owner.host) + " removed access.", { warn: true });
    }
    // What an offline computer last said is not kept past its time, here or in the list.
    if (!owner.viewer && !owner.items.size) return leaveReview();
    // A gateway withdraws the whole row of a thread that this iPhone may not read any more.
    const behind = item.remote ? owner.window?.owners.get(item.remote) : undefined;
    const complete = owner.state === "Live" && owner.depth > 0 && !owner.busy && !owner.next && !owner.issue && (!behind || behind.state === "included");
    if (!live && (complete || behind?.state === "included" && !behind.access)) {
      owner.observations.delete(observationKey(item, key));
      leaveReview();
      return toast("That thread is no longer available here.", { warn: true });
    }
    // The link is up, and the list that says whether this review is still there
    // is on its way. One check follows it.
    if (owner.viewer && owner.viewer !== view.viewer && owner.state === "Catching up") return;
    const baseline = link ? reviewBaseline(link) : view.baseline;
    // The link can be back before its owner takes a check.
    const sooner = !view.verifying && canCheck(owner, item);
    const services = owner.viewer ? reviewAccess(owner.viewer, item, behind) : 0;
    if (services === view.services && owner.viewer === view.viewer && !sooner && (baseline === view.baseline || baseline === view.shown)) {
      view.baseline = baseline;
      return;
    }
    if (baseline !== view.baseline) owner.observations.delete(observationKey(item, key));
    void checkReview(owner, live ?? item, link ?? view.link);
  }

  async function checkReview(owner: Owner, item: Work, pr: Review, scroll?: number, back: string = reviewView?.back ?? tab) {
    returnTo = undefined;
    const viewer = owner.viewer;
    const { remote } = item;
    const machine = remote ? nameOf(owner.host, remote) : undefined;
    const key = reviewKey(pr);
    const saved = observationKey(item, key);
    const request = ++selectionId;
    const link = owner.items.get(route(owner.host, item))?.reviews.find(review => reviewKey(review) === key) ?? pr;
    const baseline = reviewBaseline(link);
    rememberView();
    const fresh = !reviewView, last = reviewView?.key === key ? reviewView : undefined;
    const verifying = canCheck(owner, item);
    const services = () => viewer ? reviewAccess(viewer, item, remote ? owner.window?.owners.get(remote) : undefined) : 0;
    reviewView?.reads.abort();
    const reads = new AbortController();
    reviewView = { reads, owner, viewer, item, key, baseline, shown: baseline, back, verifying, link, observed: last?.observed, services: services() };
    const target = (): ReviewReturn => ({ tab, host: owner.host, threadKey: route(owner.host, item), reviewKey: key, label: back, scroll: detailContent.scrollTop });
    if (fresh) {
      // A card that was off screen has missed what happened to its to-do.
      reviewTodoKey = "";
      reviewTodo.replaceChildren();
      const viewSignal = pushView("Review", () => { leaveReview(); }, "‹ " + back);
      openView = { place: () => reviewView ? { review: savedReturn(target()) } : {} };
      keepPlace();
      viewSignal.addEventListener("abort", () => {
        if (reviewView) {
          reviewView.reads.abort();
          reviewView = undefined;
          selectionId++;
        }
      }, { once: true });
    }
    const current = () => request === selectionId && !signal.aborted && viewer === owner.viewer && !!reviewView;
    const previous = owner.observations.get(saved);
    let repaint = !fresh;
    const paint = (selected: Work, review: Review, state: Verification, observed?: number) => {
      const top = detailContent.scrollTop, focused = repaint && detailContent.contains(document.activeElement);
      const threadButton = reviewDetail(selected, review, state, observed,
        viewer && verifying && state !== "checking" ? () => void checkReview(owner, selected, review) : undefined, machine, tab);
      if (reviewView) Object.assign(reviewView, { shown: reviewBaseline(review), link: review, observed });
      drawReviewTodo();
      const facts = detailContent.querySelector<HTMLElement>(".facts");
      if (facts && viewer && (state === "checked" || state === "failed" || state === "unknown")) {
        const panel = element("div", "");
        facts.after(panel);
        showReviewActions(panel, owner.host, selected, review, viewer,
          () => current() && owner.state === "Live" && !forgotten.has(owner.host) ? services() : 0,
          (action, data = "") => keep(owner.host, action, data), state === "checked", reads.signal);
      }
      if (scroll !== undefined && state !== "checking" && state !== "reading") {
        detailContent.scrollTop = scroll;
        threadButton.focus({ preventScroll: true });
      } else if (repaint) {
        // The same review, read again. The reader keeps their place in it.
        detailContent.scrollTop = top;
        if (focused) (detailContent.querySelector("button") ?? threadButton).focus({ preventScroll: true });
      }
      repaint = true;
    };
    if (!viewer) return paint(item, last?.link ?? previous?.review ?? pr, "offline", last?.observed ?? previous?.observed);
    paint(item, previous?.review ?? pr, verifying ? "checking" : "reading", previous?.observed);
    try {
      const result = await selectedReview(viewer, item, pr, remote);
      if (!current()) return;
      // Another computer's refusal can also mean that its access changed. Its
      // gateway withdraws the row itself when this phone may not list it.
      if (!result && remote) return paint(item, previous?.review ?? pr, "failed", previous?.observed);
      const selected = result && { ...work(owner.host, result.row), remote };
      const match = selected?.reviews.find(link => reviewKey(link) === key);
      if (!result || !selected || !match) {
        owner.observations.delete(saved);
        const id = route(owner.host, item);
        const currentItem = owner.items.get(id);
        if (currentItem) owner.items.set(id, {
          ...currentItem, reviews: currentItem.reviews.filter(link => reviewKey(link) !== key),
        });
        leaveReview();
        toast("That review is no longer linked to its thread.", { warn: true });
        void owner.load?.();
        render();
        return;
      }
      if (result.observed && (!previous || result.observed > previous.observed)) {
        // Store a whole observation. Never combine checks with a different head.
        if (owner.observations.size >= 100 && !previous) {
          owner.observations.delete(owner.observations.keys().next().value!);
        }
        owner.observations.set(saved, { review: match, observed: result.observed, baseline, remote });
        paint(selected, match, "checked", result.observed);
        render();
      } else {
        paint(selected, previous?.review ?? match, verifying ? "failed" : "unknown", previous?.observed);
      }
    } catch (error) {
      // Only the paired computer can say that it removed this phone.
      if (!remote && owner.viewer === viewer && accessDenied(error)) return owner.deny?.();
      if (current()) paint(item, previous?.review ?? pr, verifying ? "failed" : "unavailable", previous?.observed);
    }
  }

  // Coalesce receipt writes while detail covers the dashboard. A Keychain
  // write can also finish after Back, when the list is already visible.
  let receiptsDirty = false;
  const flushReceipts = () => {
    if (!detailPane.hidden) return;
    if (receiptsDirty) render();
    for (const owner of owners) settleReplies(owner, true);
  };
  /**
   * Ask about replies that no open thread answers for, and release those that
   * arrived. Never submits. A thread on screen asks about its own.
   */
  function settleReplies(owner: Owner, now = false) {
    const { viewer, pending } = owner;
    if (signal.aborted || !viewer || !pending?.size || (viewer.scopes & 7) !== 7 || !detailPane.hidden) return;
    const link = owner.settling ??= { unconfirmed: new Map(), rounds: new Map(), out: 0, line: [] };
    for (const computer of new Set([...pending.values()].map(({ thread }) => thread.remote ?? ""))) void settleComputer(owner, link, computer, now);
  }
  async function settleComputer(owner: Owner, link: Settling, computer: string, now = false) {
    const { host, viewer, pending } = owner;
    // The connection can end, and another begin, while an answer is out.
    const current = () => !signal.aborted && owner.settling === link;
    if (!current() || !viewer || !pending || !detailPane.hidden) return;
    let round = link.rounds.get(computer);
    if (!round) link.rounds.set(computer, round = { misses: 0 });
    if (round.busy) {
      if (now || !round.again) round.again = now ? "now" : "soon";
      return;
    }
    // A busy list refreshes all the time. The last refresh still gets its check.
    const wait = now || round.at === undefined ? 0 : round.at + settleSpacing - performance.now();
    if (wait > 0) return settleLater(owner, link, computer, round, wait);
    clearTimeout(round.timer);
    round.timer = round.again = undefined;
    round.busy = true;
    round.at = performance.now();
    const store = replies(host);
    const changed = () => {
      receiptsDirty = true;
      if (detailPane.hidden) render();
    };
    const confirm = ({ id }: Pending) => { if (link.unconfirmed.delete(id)) changed(); };
    const name = (item: Pending, ended?: "failed" | "cancelled") => {
      if (!current() || onWay.has(item.id) || !ended && accepted.has(item.id) || !store.has(item)
        || link.unconfirmed.has(item.id) && link.unconfirmed.get(item.id) === ended) return;
      link.unconfirmed.set(item.id, ended);
      changed();
    };
    let missed = false;
    for (const item of [...pending.values()]) {
      if ((item.thread.remote ?? "") !== computer || onWay.has(item.id)) continue;
      if (item.catalog && !catalog.selected(host, computer)) {
        name(item);
        continue;
      }
      // Whoever waited longest gets the next free lookup.
      if (link.out < settleLanes) link.out++;
      else await new Promise<void>(free => { link.line.push(free); });
      let kind: Awaited<ReturnType<typeof decide>> | undefined;
      if (current() && detailPane.hidden) {
        // A slow answer still counts when it comes. Nobody asks again meanwhile.
        const slow = setTimeout(name, settleLimit, item);
        kind = await recoverReply(host, item).then(ask => decide(item, ask(viewer, item.thread.remote))).catch(() => "unknown" as const);
        clearTimeout(slow);
      }
      const next = link.line.shift();
      if (next) next();
      else link.out--;
      if (!current()) return;
      // A thread that opened meanwhile settles its own. Coming back asks again.
      if (!kind || !detailPane.hidden) break;
      if (kind === "queued") confirm(item);
      else if (kind === "sent" || kind === "completed") {
        confirm(item);
        if (!store.has(item)) continue;
        try { await store.change(item, "release"); }
        catch {
          if (!current()) return;
          // It arrived. Only this iPhone's storage is in the way.
          if (store.has(item)) {
            missed = true;
            storageFailure();
          }
          continue;
        }
        if (item.images) void sweepImages(host).catch(() => {});
        replyCarried?.(item.thread);
        changed();
      } else {
        missed ||= kind === "unknown";
        name(item, kind === "unknown" ? undefined : kind);
      }
    }
    if (!current()) return;
    round.busy = false;
    const { again } = round;
    round.again = undefined;
    // A list where nothing changes must not keep a notice that is out of date.
    if (missed) settleLater(owner, link, computer, round, Math.min(settleRetry, settleSpacing * 2 ** Math.min(5, round.misses++)));
    else round.misses = 0;
    if (again) void settleComputer(owner, link, computer, again === "now");
  }
  /** The earlier of two checks that are to come is enough. */
  function settleLater(owner: Owner, link: Settling, computer: string, round: SettleRound, wait: number) {
    const due = performance.now() + wait;
    if (round.timer !== undefined && round.due! <= due) return;
    clearTimeout(round.timer);
    round.due = due;
    round.timer = setTimeout(() => {
      round.timer = undefined;
      void settleComputer(owner, link, computer);
    }, wait);
  }
  activeDashboard = {
    catalog,
    signal,
    receiptsChanged(host) {
      const owner = byHost.get(host);
      if (!owner) return;
      receiptsDirty = true;
      if (!detailPane.hidden) return;
      render();
      // What one computer has says nothing about the replies of the others.
      settleReplies(owner, true);
    },
    detailVisibilityChanged(visible) {
      if (visible) {
        if (board.active) board.pause();
      } else {
        if (board.active && !receiptsDirty) render();
        flushReceipts();
      }
    },
    settleReplies,
    forgotten(host) {
      if (!byHost.has(host)) return;
      const inSettings = settingsScreen.open;
      // A thread opened meanwhile stays open over the list.
      if (!inSettings && !detailPane.hidden) return this.purge(host);
      home();
      if (inSettings) activeDashboard?.openSettings();
    },
    purge(host, threadKey) {
      const owner = byHost.get(host);
      if (!owner) return;
      if (threadKey) {
        owner.items.delete(threadKey);
        render(true);
        return;
      }
      if (owner.deny) owner.deny();
      else {
        clearTimeout(owner.lapse);
        retainedRemoteNames.delete(host);
        owner.items = new Map();
        owner.updated = owner.coverage = undefined;
        owner.depth = 0;
        owner.state = "Access removed";
        render(true);
      }
    },
    reconnect(host) {
      const owner = byHost.get(host);
      if (!owner) return;
      if (owner.viewer) void owner.load?.();
      else owner.reconnect?.();
    },
    openInbox: from => inbox.open(from),
    todoReopened({ host, remote, id }) {
      const owner = byHost.get(host), listed = activeDashboard?.inboxRoute(host, remote);
      if (remote) owner?.todoReads?.refresh(remote);
      else void owner?.loadTodos?.();
      if (!listed) return;
      inboxReads.refresh(listed.id);
      inbox.reopened(listed.id, "todo:" + id);
    },
    inboxRoute: (host, remote) => inboxes.find(entry => remote ? entry.id === remote : entry.host === host && !entry.remote),
    route: host => byHost.get(host)?.route.shared(),
    signIn: host => byHost.get(host)?.redial?.(true),
    viewer: host => byHost.get(host)?.viewer,
    gateway: host => {
      const reach = byHost.get(host)?.window;
      return { id: reach?.local ?? host.id, carries: reach?.owners.size ?? 0 };
    },
    startsChanged: () => render(),
    canStart: () => launchTargets().length > 0,
    newThread: () => {
      if (!launchTargets().length) return false;
      openNewThreadSheet();
      return newThreadSheet.open;
    },
    reopenReview(target) {
      if (tab !== target.tab) return;
      const owner = byHost.get(target.host);
      if (!owner) return;
      const item = owner.items.get(target.threadKey);
      const link = item?.reviews.find(review => reviewKey(review) === target.reviewKey);
      if (item && link) void checkReview(owner, item, link, target.scroll, tab);
    },
    openSettings,
    voiceHostChanged,
    launchChanged: () => settingsScreen.update(),
    dismissControls: () => controls.dismiss(),
    refreshAges,
    retry() { for (const owner of owners) owner.retry?.(); },
    place: () => ({ tab, scope, filter, project: controls.viewFilter(tab).project, scroll: content.scrollTop }),
    currentTab: () => tab,
    remote: (host, id) => catalog.selected(host, id) ?? byHost.get(host)?.window?.owners.get(id),
    machineName: (host, id) => {
      const chosen = catalog.selected(host, id);
      if (chosen) return chosen.name;
      const paired = pairedWith(owners, id);
      if (paired) return displayName(paired.host);
      return resolveRemoteLabels(owners, through(owners)).get(id) ?? nameOf(host, id);
    },
    row: (host, threadKey) => byHost.get(host)?.items.get(threadKey),
    currentRow: (host, threadKey) => {
      const owner = byHost.get(host);
      if (owner?.state !== "Live" || owner.issue) return undefined;
      const item = owner.items.get(threadKey);
      // Below a changed head, a row can be as old as the copy on this iPhone.
      if (owner.window?.behind && !owner.window.head.some(row => row.item === item)) return undefined;
      return !item?.remote || owner.window?.owners.get(item.remote)?.state === "included" ? item : undefined;
    },
    linked: (host, remote, ref) => linked(owners, { host, remote }, ref),
  };

  const pendingMerges = button("Pending merges", () => {
    if (signal.aborted || tab !== "Reviews") return;
    const lifetime = pushView("Pending merges", () => popView(), "‹ Reviews");
    for (const owner of owners) {
      const { host } = owner;
      if (forgotten.has(host)) continue;
      detailContent.append(element("h2", displayName(host)));
      void showPendingMerges(detailContent, host, (action, data = "") => keep(host, action, data), lifetime, remote => {
        const { viewer } = owner;
        if (!viewer || owner.state !== "Live" || signal.aborted || forgotten.has(host)) return;
        const access = reviewAccess(viewer, { remote }, remote ? owner.window?.owners.get(remote) : undefined);
        return access & Number(phoneScope.merge) ? viewer : undefined;
      });
    }
  }, "notice");
  const lookOlder = button("", () => {
    autoFillWaves = 0;
    loadMore();
    render(true);
  }, "notice");
  const labelOf = ({ host, remote }: ConnectTodo) => remote ? nameOf(host, remote) : displayName(host);
  const openTodos = () => owners.flatMap(owner => [...owner.todos ?? [], ...[...owner.todoReads?.cards.values() ?? []].flat()]);
  /** The review that a to-do merges, as its thread lists it and as last checked. */
  const about = (todo: ConnectTodo) => {
    const owner = byHost.get(todo.host);
    const item = owner?.items.get(route(todo.host, { id: todo.threadId, backend: todo.backend, title: "", remote: todo.remote }));
    const link = item && reviewFor(todo, item.reviews);
    return link && { owner: owner!, item, link, pr: owner!.observations.get(observationKey(item, reviewKey(link)))?.review ?? link };
  };
  /** What a card shows beyond its own version. A change of any of it draws the card again. */
  const todoFacts = (todo: ConnectTodo) => {
    const owner = byHost.get(todo.host), review = about(todo)?.pr;
    return [
      todo.host.id, todo.remote, !todo.remote || (owner?.window?.owners.get(todo.remote) ?? { access: -1 }).access, labelOf(todo),
      todo.title, todo.detail, todo.threadTitle, todo.project, todo.action?.label, todo.id, todo.updatedAt, todo.error, todo.running,
      owner?.viewerGen ?? 0, owner?.viewer?.scopes ?? 0, todo.items.map(s => [s.id, s.checked]), review && mergeState(review),
    ];
  };
  function cardOf(todo: ConnectTodo, here: () => boolean, listed = true) {
    const owner = byHost.get(todo.host), found = about(todo);
    const { remote } = todo;
    const name = labelOf(todo), behind = remote ? owner?.window?.owners.get(remote) : undefined;
    return renderTodoCard(todo, {
      hostLabel: name,
      viewer: owner?.viewer,
      writable: !remote || behind?.access === 7,
      reachable: !remote || !!behind,
      undo: undoPort(todo.host, remote),
      showThreadLink: listed,
      review: found?.pr,
      onReview: !found || !listed ? undefined : (() => {
        const now = about(todo);
        if (now) void checkReview(now.owner, now.item, now.link);
      }),
      onWhole: () => {
        const inboxOf = activeDashboard?.inboxRoute(todo.host, remote);
        if (!inboxOf?.read) return toast("Open this to-do on " + name + " to read all of it.", { warn: true });
        inbox.open({ owner: inboxOf.id, answers: new Map(), item: wholeTodo(todo) });
      },
      here: () => !signal.aborted && here(),
      onOpenThread: (targetHost, thread, problem) => connect(targetHost, remote ? { ...thread, machine: name } : thread, undefined, undefined, undefined, problem),
      onRefresh: () => {
        if (remote) owner?.todoReads?.refresh(remote);
        else void owner?.loadTodos?.();
        void owner?.load?.();
      },
    });
  }
  let recovery: HTMLElement | undefined;
  let recoveryKey = "";
  // A card that did not change stays where it is. One that is replaced between
  // a finger's touch and its release never hears the tap.
  const todoSection = element("div", "", "todo-section");
  let todoCards = new Map<string, { facts: string; node: HTMLElement }>();
  let announced = new Set<Owner>();
  const observer = window.ResizeObserver && new window.ResizeObserver(([entry]) => {
    if (entry && recovery && entry.target === recovery) {
      recovery.classList.toggle("unpinned", entry.contentRect.height > window.innerHeight * 0.3);
    }
  });
  signal.addEventListener("abort", () => observer?.disconnect());

  function recoveryPanel(included: Owner[]) {
    // Transient page/refresh errors retry automatically with backoff.
    // Keep the freshness banner only when a paged list has new activity or an expired cursor.
    const affected = included.filter(owner => owner.issue === "activity" || owner.issue === "expired");
    const updated = included.filter(o => announced.has(o) && !o.issue && o.depth && o.state === "Live");
    if (updated.length) {
      byId("page-update").textContent = updated.map(o =>
        displayName(o.host) + " updated, " + o.items.size + (o.items.size === 1 ? " thread" : " threads")).join(". ");
    }
    announced = new Set(affected);
    const key = JSON.stringify(affected.map(o => [o.host.id, displayName(o.host), o.issue, o.busy, o.updated]));
    if (key === recoveryKey) return recovery;
    recoveryKey = key;
    observer?.disconnect();
    recovery = undefined;
    if (!affected.length) return;
    const panel = element("section", "", "recovery");
    const groups = affected.length > 2 ? [affected] : affected.map(owner => [owner]);
    for (const group of groups) {
      const owner = group[0]!;
      const name = displayName(owner.host);
      const busy = group.some(item => item.busy);
      const message = group.length > 1
        ? group.length + (group.every(o => o.issue === "activity") ? " computers have new activity" : " lists need a refresh")
        : owner.issue === "activity" ? name + " has new activity" : name + "’s list changed";
      const action = group.length > 1 ? "Refresh all " + group.length : "Refresh " + name;
      const line = element("div", "", "notice");
      const info = element("div", "");
      info.append(element("h2", message));
      if (group.length === 1 && owner.updated) {
        const stamp = element("small", loadedLabel(owner.updated));
        stamp.dataset.loaded = String(owner.updated);
        info.append(stamp);
      }
      const recover = button(busy ? "Refreshing…" : action, () => {
        for (const target of group) void target.load?.();
      });
      recover.disabled = busy;
      recover.setAttribute("aria-label", action + ". " + message);
      line.append(info, recover);
      panel.append(line);
    }
    const announcement = byId("page-update");
    const summary = [...panel.querySelectorAll("button")].map(b => b.getAttribute("aria-label")).join(". ");
    if (affected.some(o => o.busy)) announcement.textContent = "";
    else if (announcement.textContent !== summary) announcement.textContent = summary;
    observer?.observe(panel);
    recovery = panel;
    return panel;
  }

  /** Every computer that has rows to filter by, paired ones first. */
  function choicesByComputer() {
    const names = new Map(owners.map(({ host }) => [host.id, displayName(host)]));
    for (const [id, { view }] of routes) {
      if (!pairedWith(owners, id)) names.set(id, remoteLabels.get(id) ?? nameOf(view.host, id));
    }
    // Keep a chosen computer that its gateway stopped listing.
    if (filter && !names.has(filter)) names.set(filter, remoteLabels.get(filter) ?? nameOf(owners[0]!.host, filter));
    return [...names];
  }

  function render(force = false) {
    if (signal.aborted) return;
    listChanged?.();
    if (force) {
      clearPressState(false);
    } else if (pressedRowKey !== undefined || releaseClearTimer !== undefined) {
      deferredRender = true;
      return;
    }
    routes = through(owners);
    // A computer that this phone paired with later filters by its own pairing.
    if (filter) filter = pairedWith(owners, filter)?.host.id ?? filter;
    remoteLabels = resolveRemoteLabels(owners, routes, filter || undefined);
    for (const owner of owners) if (owner.window) owner.todoReads?.follow(owner.window);
    inboxes = inboxRoutes(owners, routes, id => remoteLabels.get(id));
    inboxReads.follow(inboxes, tab === "Inbox" && !factory.active && !board.active);
    const visibleInboxes = tab === "Inbox" ? inboxes.filter(inboxFilter) : [];
    factory.follow(visibleInboxes, id => inboxReads.link(id), !!detailPane.hidden);
    board.follow(visibleInboxes, id => inboxReads.link(id), !!detailPane.hidden);
    inboxChanged?.();
    catalog.refresh();
    followLaunch?.();
    // What it was opened for has started meanwhile.
    if (resumeSheet && resumeSheet.draft !== newThread) resumeSheet = undefined;
    if (resumeSheet && detailPane.hidden && launchTargets().length) {
      hideToast();
      openNewThreadSheet(resumeSheet.project);
    }
    const waiting = inboxes.reduce((sum, { state, count }) => sum + (state === "live" ? count ?? 0 : 0), 0);
    const inboxTab = byId("inbox");
    if (waiting) inboxTab.dataset.count = waiting > 99 ? "99+" : String(waiting);
    else delete inboxTab.dataset.count;
    inboxTab.setAttribute("aria-label", waiting ? "Inbox, " + waiting + " waiting" : "Inbox");
    if (reviewView) {
      followReview(reviewView);
      drawReviewTodo();
    }
    settingsScreen.update();
    title.textContent = tab === "Inbox" && board.active ? "Factory" : tab === "Inbox" && factory.active ? "Dreaming" : tab;
    for (const node of dock.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
      if (node.dataset.tab === tab) node.setAttribute("aria-current", "page");
      else node.removeAttribute("aria-current");
    }
    const problems = owners.filter(owner => owner.state !== "Live");
    const message = coverageSummary(owners);
    status.classList.toggle("has-catalog", owners.some(offersCatalog));
    if (status.textContent !== message) status.textContent = message;
    if (computersSheet.open) renderComputersSheet(owners, catalog);
    const items = all();
    receiptsDirty = false;
    const pending = owners.filter(owner => owner.pending && owner.viewer && (owner.viewer.scopes & 7) === 7);
    const signature = JSON.stringify([tab, scope, filter]);
    const chips: HTMLElement[] = [];
    const nodes: HTMLElement[] = [];
    const choices = (options: string[]) => {
      if (selection === signature) return;
      for (const name of options) {
        const pick = button(name, () => { show(tab, { scope: name, filter }); });
        pick.setAttribute("aria-pressed", String(scope === name));
        chips.push(pick);
      }
    };
    dock.hidden = false;
    const computerChoices = owners.length > 1 ? choicesByComputer() : [];
    const filterOwner = filter ? owners.find(owner => owner.host.id === filter) : undefined;
    const filterName = !filter ? "" : computerChoices.find(([id]) => id === filter)?.[1]
      ?? (filterOwner ? displayName(filterOwner.host) : nameOf(routes.get(filter)?.view.host ?? owners[0]!.host, filter));
    const matches = controls.update(items, scope, filterName, {
      allLive: problems.length === 0,
      // A live socket can still be waiting for its first page after cache expiry.
      inventoryComplete: owners.every(owner => owner.state === "Access removed" || owner.state === "Identity changed"
        || (owner.state === "Live" && owner.depth > 0 && !owner.busy && !owner.next && !owner.issue && !owner.coverage)),
    });
    const visible = items.filter(item => belongs(owners, item, filter) && (tab === "Reviews" || matches.thread(item)));
    if (owners.length > 1 && !picker) {
      const select = element("select", "");
      select.setAttribute("aria-label", "Filter by computer");
      select.append(new window.Option("All computers", ""));
      select.onchange = () => show(tab, { scope, filter: select.value });
      picker = select;
    }
    if (picker) {
      // Paired computers keep their places. Change only what differs, so an
      // open picker survives an ordinary update.
      for (const [index, [id, name]] of computerChoices.entries()) {
        const option = picker.options[index + 1];
        if (!option) picker.append(new window.Option(name, id));
        else {
          if (option.value !== id) option.value = id;
          if (option.text !== name) option.text = name;
        }
      }
      while (picker.options.length > computerChoices.length + 1) picker.lastElementChild!.remove();
      if (picker.value !== filter) picker.value = filter;
    }
    const included = owners.filter(shows);
    const panel = tab === "Inbox" ? undefined : recoveryPanel(included);
    if (panel) nodes.push(panel);
    for (const owner of pending) {
      const unconfirmed = owner.settling?.unconfirmed, { full } = replies(owner.host);
      const threads = new Map<string, { thread: Thread; count: number; queued: number; ended?: "failed" | "cancelled"; pick: boolean }>();
      for (const { id, thread, catalog: extra } of owner.pending!.values()) {
        // A full store refuses the next reply, so say what is in it.
        const named = !!unconfirmed?.has(id) && !onWay.has(id) && !accepted.has(id);
        if (!named && !full && !(extra && accepted.has(id) && !onWay.has(id))) continue;
        const key = route(owner.host, thread), known = threads.get(key);
        threads.set(key, { thread, count: (known?.count ?? 0) + Number(named), queued: (known?.queued ?? 0) + Number(!named),
          ended: known?.ended ?? unconfirmed?.get(id), pick: !!known?.pick || !!extra });
      }
      for (const { thread, count, queued, ended, pick } of threads.values()) {
        const machine = thread.remote ? nameOf(owner.host, thread.remote) : displayName(owner.host);
        const choose = () => {
          if (!pick || !thread.remote || catalog.selected(owner.host, thread.remote)) return false;
          // An overflow computer may now occupy a dashboard slot. Only
          // this pairing's live send-capable binding can recover the reply.
          const current = owner.window?.owners.get(thread.remote);
          return owner.state !== "Live" || !owner.viewer || (owner.viewer.scopes & 7) !== 7
            || current?.state !== "included" || current.access !== 7;
        };
        const notice = button("", () => {
          if (!choose()) return connect(owner.host, thread);
          catalog.clear();
          status.click();
          if (thread.remote && offersCatalog(owner)) catalog.begin(owner, {
            id: thread.remote,
            check: target => connect(owner.host, { ...thread, machine: target.name }),
          });
        }, "notice unconfirmed");
        const about = element("span", !count ? queued > 1 ? queued + " replies queued" : "Reply queued"
          : count > 1 ? count + (ended ? " replies need attention" : " replies not confirmed")
          : ended ? "Turn " + ended : "Reply not confirmed");
        about.append(element("small", choose() ? "Through " + displayName(owner.host) : thread.title + " · " + machine));
        notice.append(about, element("span", choose() ? "Find computer ›" : "Open thread ›", "go"));
        nodes.push(notice);
      }
    }
    for (const owner of problems) {
      if (owner.state === "Sign in") nodes.push(button("Sign in · " + displayName(owner.host), () => connect(owner.host), "notice"));
    }
    // The inbox says what each computer leaves out.
    for (const owner of tab === "Inbox" ? [] : included) {
      if (owner.coverage) {
        const warning = owner.window ? "Some results are still catching up."
          : owner.coverage === "checking" ? "Providers are still updating." : "Some providers are unavailable.";
        nodes.push(element("p", displayName(owner.host) + " · " + warning));
      }
    }
    // A thread that is being made comes first, whatever the list shows.
    for (const start of starts.items) nodes.push(startRow(start));
    const ids = new Set<string>(), duplicates = new Set<string>();
    for (const item of items) {
      if (ids.has(item.id)) duplicates.add(item.id);
      ids.add(item.id);
    }
    if (tab === "Reviews") nodes.push(pendingMerges);
    const start = nodes.length;
    const append = (item: Work) => {
      const owner = byHost.get(item.host);
      const offline = owner ? owner.state !== "Live" : false;
      const key = route(item.host, item);
      const machine = item.remote ? nameOf(item.host, item.remote) : undefined;
      const opens = !item.remote || !!owner?.window?.owners.get(item.remote)?.access;
      const label = machine ?? (duplicates.has(item.id) || filter
        ? displayName(item.host) : "");
      liveRows.set(key, { item, opens, machine });
      let version = threadVersions.get(item);
      if (!version) {
        version = JSON.stringify([item.title, item.state, item.project, item.updated, item.summary, item.unread]);
        threadVersions.set(item, version);
      }
      const signature = version + JSON.stringify([label, label || displayName(item.host), watched.has(key), opens, drafted(key)]);
      let node = mounted.get(key);
      if (!node) {
        node = document.createElement("button");
        node.type = "button";
        node.dataset.key = key;
        node.onclick = () => activateThreadRow(key, node!);
        mounted.set(key, node);
      }
      if (versions.get(node) !== signature) {
        updateWorkButton(node, item, label, offline, opens);
        versions.set(node, signature);
      } else {
        node.classList.toggle("offline", offline);
        node.querySelector(".row-host")?.classList.toggle("warn", offline);
        if (!node.isConnected && item.updated) {
          const stamp = node.querySelector<HTMLTimeElement>("time[data-updated]");
          const relative = age(item.updated);
          if (stamp && stamp.textContent !== relative) stamp.textContent = relative;
        }
      }
      nodes.push(node);
    };
    if (tab === "Attention") {
      choices(["All", "Watched", ...groups.slice(0, 3), "Pinned"]);
      const term = controls.viewFilter("Attention").query.toLowerCase();
      const threads = (group: typeof groups[number]) => {
        const rows = visible.filter(item => item.group === group && (scope === "Watched" ? watched.has(route(item.host, item)) : scope === "Pinned"
          ? item.pinned : group !== "Other" ? scope === "All" || scope === group : !item.state && scope === "All"));
        if (!rows.length) return;
        nodes.push(element("h2", (group === "Other" ? "Threads" : group) + " · " + rows.length, "group-label"));
        rows.forEach(append);
      };
      // An agent that stopped for an answer comes before what can wait.
      threads("Needs you");
      const shownTodos = openTodos().filter(todo => belongs(owners, todo, filter) && (!term || [todo.title, todo.detail ?? "", todo.threadTitle ?? "", todo.project ?? "", todo.action?.label ?? ""]
          .some(text => text.toLowerCase().includes(term))));
      if (shownTodos.length && scope === "All") {
        const drawn = new Map<string, { facts: string; node: HTMLElement }>();
        for (const todo of shownTodos) {
          const key = JSON.stringify([todo.host.id, todo.remote, todo.id]), facts = JSON.stringify(todoFacts(todo)), kept = todoCards.get(key);
          drawn.set(key, kept?.facts === facts ? kept
            : { facts, node: cardOf(todo, () => detailPane.hidden && tab === "Attention" && !newThreadSheet.open) });
        }
        todoCards = drawn;
        arrange(todoSection, [...drawn.values()].map(({ node }) => node));
        nodes.push(element("h2", "To-dos · " + shownTodos.length), todoSection);
      } else {
        todoCards.clear();
      }
      for (const group of groups) if (group !== "Needs you") threads(group);
    } else if (tab === "Inbox") {
      todoCards.clear();
      const query = controls.viewFilter("Inbox").query;
      if (board.active) {
        voiceHostChanged();
        nodes.push(...board.render(visibleInboxes, query, !!filter));
      } else {
        const dreaming = factory.render(visibleInboxes, query);
        if (factory.active) nodes.push(...dreaming);
        else nodes.push(board.entries(dreaming[0]!));
      }
      if (factory.active || board.active) inbox.changed();
      else nodes.push(...inbox.render());
    } else if (tab === "Threads") {
      todoCards.clear();
      choices(["All", "Projects", "Drafts", "Unread"]);
      let last: string | undefined;
      for (const item of visible.sort((a, b) => (scope === "Projects" ? a.project.localeCompare(b.project) : 0)
        || b.updated - a.updated)) {
        if (scope === "Drafts" && !drafts.get(route(item.host, item))) continue;
        if (scope === "Unread" && !item.unread) continue;
        if (scope === "Projects" && last !== item.project) {
          last = item.project;
          nodes.push(element("h2", last || FALLBACK_NO_PROJECT_LABEL));
        }
        append(item);
      }
    } else {
      todoCards.clear();
      choices(["All", "Needs action"]);
      const seen = new Set<string>();
      // Show a shared review once. Prefer a row that can check the forge now,
      // then the paired computer's own.
      const preferred = new Map<string, { item: Work; rank: number }>();
      for (const item of visible) {
        const rank = (canCheck(byHost.get(item.host)!, item) ? 2 : 0) + (item.remote ? 0 : 1);
        for (const link of item.reviews) {
          const key = reviewKey(link);
          if (rank > (preferred.get(key)?.rank ?? -1)) preferred.set(key, { item, rank });
        }
      }
      for (const item of visible) {
        const owner = byHost.get(item.host)!;
        const offline = owner.state !== "Live";
        const machine = item.remote ? nameOf(item.host, item.remote) : undefined;
        const opens = !item.remote || !!owner.window?.owners.get(item.remote)?.access;
        const live = canCheck(owner, item);
        for (const link of item.reviews) {
          const observation = owner.observations.get(observationKey(item, reviewKey(link)));
          const pr = observation?.review ?? link;
          if (preferred.get(reviewKey(link))!.item !== item) continue;
          if (!matches.review(pr, item.title)) continue;
          const needsAction = pr.checks === "failing" || pr.merge === "conflicting"
            || pr.queueState === "removed" || pr.queueState === "unmergeable";
          if (scope !== "All" && (!needsAction || pr.lifecycle === "closed" || pr.lifecycle === "merged")) continue;
          // Each projection owns fresh review objects. Cache the comparison
          // across appends, including the head and the linked thread route.
          let version = reviewVersions.get(link);
          if (version?.displayed !== pr) {
            version = {
              displayed: pr,
              key: JSON.stringify([item.host.id, pr.provider, pr.org, pr.repo, pr.number]),
              signature: JSON.stringify([item.remote, item.backend, item.id, item.title, pr, observation?.observed]),
            };
            reviewVersions.set(link, version);
          }
          const { key } = version;
          const signature = version.signature + JSON.stringify([displayName(item.host), machine, opens, live]);
          if (seen.has(key)) continue;
          seen.add(key);
          liveReviews.set(key, { owner, item, pr, machine, opens, live });
          let row = reviewRows.get(key);
          if (!row) {
            row = document.createElement("button");
            row.type = "button";
            row.dataset.key = key;
            row.onclick = () => activateReviewRow(key, row!);
            reviewRows.set(key, row);
          }
          if (versions.get(row) !== signature) {
            row.className = offline ? "review offline" : "review";
            const failed = pr.checks === "failing";
            const mark = element("b", failed ? "×" : "⑂", failed ? "failed" : "");
            mark.setAttribute("aria-hidden", "true");
            const number = (pr.kind === "gitlab" ? "!" : "#") + pr.number;
            const summary = [pr.lifecycle, checks(pr), pr.repo, checkedAt(observation?.observed)];
            const meta = element("small", summary.join(" · "), "row-meta");
            if (offline) {
              const suffix = element("span", " · ", "row-host-wrap");
              suffix.append(element("span", displayName(item.host), "row-host warn"));
              meta.append(suffix);
            }
            row.replaceChildren(mark, element("span", pr.title || item.title, "row-title"),
              element("span", number, "row-age"), meta);
            row.setAttribute("aria-label", [pr.title || item.title, repository(pr), reviewStatus(pr),
              checkedAt(observation?.observed)].join(" · "));
            versions.set(row, signature);
          } else {
            row.classList.toggle("offline", offline);
            const meta = row.querySelector<HTMLElement>(".row-meta");
            const existing = meta?.querySelector(".row-host-wrap");
            if (offline && meta && !existing) {
              const suffix = element("span", " · ", "row-host-wrap");
              suffix.append(element("span", displayName(item.host), "row-host warn"));
              meta.append(suffix);
            } else if (!offline && existing) {
              existing.remove();
            }
          }
          nodes.push(row);
        }
        if (item.omitted > 0 && !matches.searching) {
          nodes.push(element("small", item.title + " · " + item.omitted + " more on " + (machine ?? displayName(item.host))));
        }
      }
      for (const key of reviewRows.keys()) {
        if (!seen.has(key)) {
          reviewRows.delete(key);
          liveReviews.delete(key);
        }
      }
    }
    if (tab !== "Reviews") {
      reviewRows.clear();
      liveReviews.clear();
    }
    // A short list cannot be scrolled for more. Say that it still looks, or how to go on.
    const narrowed = controls.filtered() || scope !== "All" || tab !== "Threads";
    const older = tab !== "Inbox" && narrowed && included.some(owner => !owner.issue && owner.next && owner.load);
    const looking = older && included.some(owner => owner.busy || owner.reading?.() || owner.waitingForPage?.()
      || autoFillWaves < 10 && content.scrollHeight <= content.clientHeight);
    if (nodes.length === start && !included.some(owner => owner.coverage)) {
      const name = included.length === 1 ? displayName(included[0]!.host) : undefined;
      const removed = included.every(owner => owner.state === "Access removed");
      let empty: string;
      if (removed) empty = name ? name + " removed this iPhone’s access." : "Access removed on all computers.";
      else if (included.every(o => o.state === "Offline")) empty = name
        ? name + " is offline. Its threads return when it reconnects." : "Threads return when your computers reconnect.";
      else if (!included.some(o => o.state === "Live")) empty = included.some(o => o.state === "Connecting")
        ? (name ? "Connecting to " + name + "…" : "Connecting…") : "Check the connection in Settings.";
      else if (included.some(o => o.state === "Live" && !o.depth)) empty = panel ? "" : "Loading threads…";
      else if (looking) empty = "";
      else if (included.some(o => o.next || o.issue || o.state !== "Live")) empty = "Nothing here in the loaded threads.";
      else {
        const label = scope === "Needs you" ? "Nothing needs you" : scope === "All"
          ? (tab === "Reviews" ? "No reviews" : "No threads") : "Nothing in " + scope;
        empty = label + (filter && name ? " on " + name : " right now") + ".";
      }
      if (empty) nodes.push(element("p", empty));
      if (removed) nodes.push(button("Open Settings", () => openSettings()));
    }
    if (older) {
      lookOlder.textContent = looking ? "Looking through older threads…" : "Look through older threads";
      lookOlder.disabled = looking;
      nodes.push(lookOlder);
    }
    filters.hidden = false;
    // Keep filters in place while events arrive, including an open picker.
    if (selection !== signature) {
      selection = signature;
      if (picker) chips.push(picker);
      filters.replaceChildren(...chips);
    }
    // Leave unchanged rows attached, including the VoiceOver focus target.
    const restore = restoring ? undefined : preservePosition(content);
    arrange(content, nodes);
    restore?.();
    if (!atEnd()) inEndZone = false;
    restored();
    if (!restoring && tab !== "Inbox" && detailPane.hidden && (controls.filtered() || scope !== "All" || tab !== "Threads")
      && content.clientHeight > 0 && content.scrollHeight <= content.clientHeight && autoFillWaves < 10
      && included.some(nextPage)) {
      autoFillWaves++;
      loadMore();
    }
    // A saved row shows its review at once, and the link then checks it.
    // Consume the intent once.
    if (returnTo) {
      const target = returnTo;
      const owner = byHost.get(target.host);
      const item = owner?.items.get(target.threadKey);
      const link = item?.reviews.find(review => reviewKey(review) === target.reviewKey);
      if (!owner || owner.issue || !["Connecting", "Catching up", "Live"].includes(owner.state)) returnTo = undefined;
      else if (item && link) {
        returnTo = undefined;
        void checkReview(owner, item, link, target.scroll, target.tab === "Attention" ? "Attention" : "Reviews");
      } else if (owner.state === "Live" && !owner.busy && owner.viewer) returnTo = undefined;
    }
    const keys = new Set(items.map(item => route(item.host, item)));
    for (const key of mounted.keys()) if (!keys.has(key)) mounted.delete(key);
    for (const key of liveRows.keys()) if (!keys.has(key)) liveRows.delete(key);
  }

  render();
  // Bound concurrent handshakes. A slow computer cannot serialize the rest.
  for (const owner of owners) watch(owner, signal, render, supervisor, () => routes);
}

/** Show these nodes in this order. What is there already is not moved, so it keeps its focus and its touch. */
function arrange(parent: HTMLElement, nodes: readonly HTMLElement[]) {
  const retained = new Set(nodes);
  for (const node of [...parent.children]) if (!retained.has(node as HTMLElement)) node.remove();
  let current = parent.firstElementChild;
  for (const node of nodes) {
    if (current !== node) parent.insertBefore(node, current);
    else current = current.nextElementSibling;
  }
}

// Measure at commit time so scrolling during a slow refresh wins. Use the
// next surviving row if the first visible thread has left the snapshot.
function preservePosition(list: HTMLElement) {
  const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  if (!list.scrollTop && !focused) return;
  const visibleTop = () => {
    const top = list.getBoundingClientRect().top;
    return Math.max(top, list.querySelector(".recovery")?.getBoundingClientRect().bottom ?? top);
  };
  const visible = visibleTop();
  const old = [...list.querySelectorAll<HTMLElement>("[data-key]")];
  let first = -1;
  let offset = 0;
  if (list.scrollTop && old.length) {
    let lo = 0, hi = old.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (old[mid]!.getBoundingClientRect().top >= visible) hi = mid;
      else lo = mid + 1;
    }
    if (lo < old.length) {
      first = lo;
      offset = old[first]!.getBoundingClientRect().top - visible;
    }
  }
  const scroll = list.scrollTop;
  return () => {
    const current = new Map([...list.querySelectorAll<HTMLElement>("[data-key]")].map(row => [row.dataset.key, row]));
    let anchor: HTMLElement | undefined;
    for (let i = first; i >= 0 && i < old.length && !anchor; i++) anchor = current.get(old[i]!.dataset.key);
    if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - visibleTop() - offset;
    else list.scrollTop = scroll;
    if (focused && document.activeElement !== focused) {
      (current.get(focused.dataset.key) ?? anchor)?.focus({ preventScroll: true });
    }
  };
}

/** Every computer whose inbox belongs in the list, by the best way to reach it. */
function inboxRoutes(owners: Owner[], routes: ReturnType<typeof through<Owner>>, label: (id: string) => string | undefined) {
  const link = ({ state, viewer }: Owner): InboxRoute["state"] => state === "Live" && viewer ? "live"
    : state === "Connecting" || state === "Catching up" ? "connecting"
      : state === "Access removed" || state === "Identity changed" ? "denied" : "offline";
  const found = new Map<string, InboxRoute>();
  const add = (owner: Owner, state: InboxRoute["state"], route: Omit<InboxRoute, "host" | "session" | "state" | "read" | "decide">, version?: number) => {
    const { host, viewer } = owner, { remote } = route;
    found.set(route.id, { host, session: viewer, state,
      ...(viewer && {
        ...(viewer.connect < Pwf3ConnectVersion.factoryBoard || (viewer.navigation ?? 0) < 5 || !viewer.todos
          ? { boardUpdate: displayName(host) }
          : (remote ? version ?? 0 : viewer.connect) < Pwf3ConnectVersion.factoryBoard ? { boardUpdate: route.name }
            : (viewer.scopes & 3) === 3 && route.todos && {
              board: async cancel => boardPage(await viewer.read("collection.read", tuple(11, tuple("feed", "connect-factory-board"), undefined, 200), remote, cancel)),
            }),
        ...(viewer.connect < Pwf3ConnectVersion.factoryFeed && { factoryGateway: displayName(host) }),
        ...(viewer.connect >= Pwf3ConnectVersion.factoryFeed && (version ?? viewer.connect) >= Pwf3ConnectVersion.factoryFeed
          && (viewer.scopes & 3) === 3 && route.todos && {
            factory: async () => factoryPage(await viewer.read("collection.read", tuple(11, tuple("feed", "connect-dreaming"), undefined, 200), remote)),
          }),
        read: params => viewer.read("connect.inbox", params, remote),
        decide: (attempt, item, answer) => answerInbox(viewer, remote, version, attempt, item, answer),
      }), ...route });
  };
  const manages = (owner: Owner) => ((owner.viewer?.scopes ?? 0) & 15) === 15;
  for (const [id, { view, owner }] of routes) {
    const name = label(id) ?? remoteName(view.host, id, view.window?.owners);
    const up = link(view), current = (owner.version ?? 0) >= connectInboxVersion && !!view.viewer?.inbox;
    add(view, up !== "live" ? up : owner.state === "not-responding" ? "offline" : owner.state === "needs-update" ? "update"
      : owner.state !== "included" ? "connecting" : !owner.access ? "denied" : current ? "live" : "update",
    { id, remote: id, name, writable: manages(view) && owner.access === 7, count: owner.inbox?.count, revision: owner.inbox?.revision,
      todos: serves(owner), ...(view.viewer && !view.viewer.inbox && { outdated: displayName(view.host) }) }, owner.version);
  }
  for (const owner of owners) {
    const id = owner.window?.local ?? "pairing:" + owner.host.id, up = link(owner);
    // A gateway can still reach a computer whose own pairing is down.
    if (up !== "live" && found.get(id)?.state === "live") continue;
    add(owner, up === "live" && !owner.viewer?.inbox ? "update" : up, { id, name: displayName(owner.host), writable: manages(owner),
      lastSeen: owner.lastSeen ?? owner.updated, count: owner.window?.inbox?.count, revision: owner.window?.inbox?.revision,
      todos: (owner.viewer?.todos ?? 0) >= 1 });
  }
  return [...found.values()];
}

function threadOf({ id, title, backend, remote }: Work, machine?: string): Thread {
  return remote ? { id, title, backend, remote, machine } : { id, title, backend };
}

// A summary does not authorize a thread, review or command at the gateway.
// Say what would, using only the computer this row already names.
function explainClosed(item: Work, machine: string) {
  pushView(item.title, () => popView(), "‹ " + tab);
  const gateway = displayName(item.host);
  detailStatus.textContent = "Summary only · " + machine;
  detailContent.append(element("h1", "Can’t open this thread here yet"),
    element("p", "Update PwrAgent on " + machine + " and " + gateway + "."));
}

// The owner behind the gateway verifies nothing for this view. Show the
// status in its last summary, with the way into its thread.
function savedReview(item: Work, pr: Review, machine: string, opens: boolean) {
  pushView("Review", () => popView(), "‹ Reviews");
  const thread = reviewDetail(item, pr, "unknown", undefined, undefined, machine);
  if (!opens) thread.onclick = () => explainClosed(item, machine);
}

function updateWorkButton(node: HTMLButtonElement, item: Work, label: string, offline: boolean, opens = true) {
  node.className = offline ? "thread offline" : "thread";
  const icon = item.state === "Turn failed" ? "×" : item.group === "Running" ? "Ⅲ"
    : item.group === "Needs you" ? "◆" : item.group === "To review" ? "✓" : "–";
  const tone = item.state === "Turn failed" ? "failed" : item.group === "Running" ? "running"
    : item.group === "Needs you" ? "action" : item.group === "To review" ? "ready" : "quiet";
  const mark = element("b", icon, tone);
  mark.setAttribute("aria-hidden", "true");
  const when = element("span", "", "row-age");
  if (item.updated) {
    const stamp = element("time", age(item.updated));
    stamp.dataset.updated = String(item.updated);
    when.append(stamp);
  }
  if (watched.has(route(item.host, item))) {
    const star = element("span", "★", "star");
    star.setAttribute("aria-label", "Watched");
    when.append(star);
  }
  if (item.unread) when.append(element("span", "Unread", "unread"));
  const detail = element("small", "", "row-meta");
  if (drafted(route(item.host, item))) detail.append(element("strong", "Draft", "action"), " · ");
  if (item.state && item.state !== "Recent") {
    detail.append(element("strong", item.state, tone), " · ");
  }
  // Keep local and remote subtitles in the same concise format:
  // Status · Project · Computer (plus Summary only when not openable).
  const hostName = label || displayName(item.host);
  const hostNode = element("span", hostName, offline ? "row-host warn" : "row-host");
  if (item.project) {
    detail.append(item.project, " · ", hostNode);
  } else {
    detail.append(hostNode);
  }
  if (!opens) detail.append(" · Summary only");
  node.replaceChildren(mark, element("span", item.title, "row-title"), when, detail);
}

function repository(pr: Review) {
  const prefix = pr.kind === "gitlab" ? " !" : " #";
  return pr.provider + "/" + pr.org + "/" + pr.repo + prefix + pr.number;
}

function checks(pr: Review) {
  const result = pr.checks === "skipped" ? "All checks skipped" : pr.checks || "Unknown";
  return result + (pr.running ? " · Checks still running" : "");
}

function reviewStatus(pr: Review) {
  return [pr.lifecycle, pr.review.replaceAll("_", " "), pr.lifecycle === "open" ? pr.merge : "",
    (pr.kind === "gitlab" ? "Pipeline · " : "Checks · ") + checks(pr), pr.queue]
    .filter(Boolean).join(" · ");
}

function checkedAt(observed?: number) {
  return observed ? "Last checked " + new Date(observed).toLocaleString() : "Last check unknown";
}

type Verification = "offline" | "checking" | "checked" | "failed" | "reading" | "unavailable" | "unknown";

function factList() {
  const summary = element("section", "", "facts");
  const add = (label: string, value: string | undefined, mono = false) => {
    if (!value) return;
    const field = element("div", "");
    field.append(element("small", label), element(mono ? "code" : "span", value));
    summary.append(field);
  };
  return { summary, add };
}

function threadFacts(item: Work, machine: string) {
  const { summary, add } = factList();
  add("State", [item.state, item.unread ? "Unread" : ""].filter(Boolean).join(" · "));
  add("Project", item.project);
  add("Computer", machine);
  add("Updated", item.updated ? new Date(item.updated).toLocaleString() : "");
  add("Summary", item.summary);
  add(item.reviews.length > 1 ? "Reviews" : "Review", item.reviews.map(pr =>
    (pr.kind === "gitlab" ? "!" : "#") + pr.number + " " + pr.title + (pr.lifecycle ? " · " + pr.lifecycle : "")).join("\n"));
  return summary;
}

function reviewFacts(pr: Review) {
  const { summary, add } = factList();
  add("State", [pr.lifecycle, pr.review.replaceAll("_", " ")].filter(Boolean).join(" · "));
  add(pr.kind === "gitlab" ? "Pipeline" : "Checks", checks(pr));
  add("Changes", pr.changes);
  add("Head", [pr.head, pr.sha].filter(Boolean).join(" · "), true);
  add("Base", [pr.base, pr.baseSha].filter(Boolean).join(" · "), true);
  if (pr.lifecycle === "open") add("Mergeability", pr.merge);
  add("Queue", pr.queue);
  if (pr.lifecycle === "open") add("Repository merge methods", pr.methods);
  return summary;
}

function reviewDetail(item: Work, pr: Review, state: Verification, observed: number | undefined,
  retry?: () => void, machine = displayName(item.host), from?: Tab) {
  // Keep the authenticated dashboard session alive and mounted underneath.
  detailContent.replaceChildren();
  detailContent.scrollTop = 0;
  const forge = pr.kind === "gitlab" ? "GitLab" : pr.kind === "github" ? "GitHub" : "forge";
  const messages: Record<Verification, string> = {
    reading: "Reading saved review…",
    offline: "Not connected · Checks again when it reconnects",
    unavailable: "Couldn’t read saved review",
    checking: "Checking with " + forge + "…",
    failed: "Couldn’t verify with " + forge,
    checked: pr.lifecycle + " on " + forge,
    unknown: "",
  };
  detailStatus.textContent = [machine, messages[state]].filter(Boolean).join(" · ");
  const kind = pr.kind === "gitlab" ? "GitLab MR" : pr.kind === "github" ? "GitHub PR" : "Review";
  const summary = reviewFacts(pr);
  detailContent.append(element("h2", kind), element("h1", pr.title || item.title),
    element("p", repository(pr)), element("p", checkedAt(observed)));
  if (retry) detailContent.append(button(state === "failed" ? "Try again" : "Check now", retry));
  const thread = button(item.title + " ›", () => connect(item.host,
    threadOf(item, machine), undefined, !from ? undefined : {
      tab: from, host: item.host, threadKey: route(item.host, item), reviewKey: reviewKey(pr),
      label: "Review " + (pr.kind === "gitlab" ? "!" : "#") + pr.number, scroll: detailContent.scrollTop,
    }), "notice");
  detailContent.append(summary, element("h2", "Thread"), thread);
  return thread;
}

// Replaying the inventory that preceded a check cannot supersede it.
// Only a changed local baseline invalidates the dated result.
function reconcileReviews(owner: Owner, item: Work) {
  if (!owner.observations.size) return;
  for (const link of item.reviews) {
    const key = observationKey(item, reviewKey(link));
    const prior = owner.observations.get(key);
    if (prior && prior.baseline !== reviewBaseline(link)) owner.observations.delete(key);
  }
}

/** Draw again once a live gateway may answer for a computer whose pairing is away. */
function armLapse(owner: Owner, render: () => void) {
  clearTimeout(owner.lapse);
  owner.lost ??= Date.now();
  owner.lapse = setTimeout(render, Math.max(0, owner.lost + awayLimit - Date.now()));
}

/** This computer answered. Its list is current, and worth keeping. */
function listLive(owner: Owner) {
  const { host } = owner;
  owner.updated = owner.lastSeen = Date.now();
  owner.lost = undefined;
  clearTimeout(owner.lapse);
  dashboard.commit(host, owner);
  // A busy fleet changes many times a minute. Leaving the app writes at once.
  const { items, window, updated } = owner;
  saved.list(host).keep(() => listContent({ items, window, updated }, ownerNames.get(host)), 30000);
}

function watch(owner: Owner, signal: AbortSignal, render: () => void, supervisor: DashboardSupervisor,
  routes: () => ReturnType<typeof through<Owner>>) {
  const { host } = owner;
  const { schedule } = owner.route;
  let changes = ways.changes;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let update: ReturnType<typeof setTimeout> | undefined;
  let loadRetry: ReturnType<typeof setTimeout> | undefined;
  let stopPages: (() => void) | undefined;
  const clearLoadRetry = () => {
    if (loadRetry !== undefined) {
      clearTimeout(loadRetry);
      loadRetry = undefined;
    }
  };
  signal.addEventListener("abort", () => { clearTimeout(retry); clearTimeout(update); clearLoadRetry(); stopPages?.(); });
  signal.addEventListener("abort", () => ended(), { once: true });
  const connection = connectionOf(host);
  /** A session ended. Say until when it was there. */
  function ended() {
    if (connection.since === undefined) return;
    connection.since = undefined;
    connection.until = Date.now();
  }
  let stop: (() => void) | undefined;
  owner.redial = interactive => {
    // A connection that is being made has nothing to end, and cannot be made twice.
    if (signal.aborted || owner.state === "Connecting") return;
    stop?.();
    clearTimeout(retry);
    owner.reconnect = owner.retry = undefined;
    owner.state = "Connecting";
    owner.route.publish({ kind: "connecting" });
    render();
    supervisor.enqueue(() => dial(interactive));
  };
  async function dial(interactive = false) {
    if (signal.aborted) return;
    const socket = new PhoneSocket(host, signal);
    socket.addEventListener("way", () => {
      if (stopped || signal.aborted || owner.viewer === undefined) return;
      connection.way = socket.way;
      render();
    });
    let stopped = false, dirty = false;
    let appending = false, refreshRequested = false;
    let loadFailures = 0;
    function purgeProjection() {
      clearTimeout(owner.lapse);
      dashboard.purge(host);
      retainedRemoteNames.delete(host);
      owner.window = owner.next = undefined;
      // A write that waits still has the rows it was asked to save.
      owner.items = new Map();
      owner.observations.clear();
      owner.updated = owner.lastSeen = owner.coverage = undefined;
      owner.depth = 0;
    }
    function offline(state: Owner["state"] = "Offline", reason?: string) {
      if (signal.aborted || stopped) return;
      stopped = true;
      const lived = connection.since !== undefined;
      ended();
      if (reason) connection.problem = { at: Date.now(), reason };
      clearTimeout(update);
      update = undefined;
      clearLoadRetry();
      stopPages?.();
      stopPages = undefined;
      owner.waitingForPage = undefined;
      owner.wakeRead = undefined;
      for (const { timer } of owner.settling?.rounds.values() ?? []) clearTimeout(timer);
      owner.viewer = owner.next = owner.pending = owner.settling = undefined;
      owner.viewerGen = (owner.viewerGen ?? 0) + 1;
      owner.todoReads?.stop();
      owner.todos = owner.loadTodos = owner.todoReads = owner.targets = undefined;
      owner.busy = false;
      owner.issue = owner.load = owner.reading = owner.deny = owner.drop = undefined;
      owner.observations.clear();
      // Only the computer, or a key that is not the paired one, ends this
      // iPhone's right to what it read. A lost link, a locked iPhone or an
      // expired sign-in does not.
      if (state === "Access removed" || state === "Identity changed") {
        purgeProjection();
        dropWindows(host);
        void saved.drop(host);
      } else if (owner.depth) armLapse(owner, render);
      owner.state = state;
      owner.route.publish({ kind: state === "Access removed" || state === "Identity changed" ? "removed"
        : state === "Sign in" ? "signin" : "offline" });
      supervisor.recheck.settle(owner);
      socket.close();
      render();
      const reconnect = () => {
        if (signal.aborted || owner.retry !== reconnect) return;
        clearTimeout(retry);
        owner.reconnect = owner.retry = undefined;
        owner.state = "Connecting";
        owner.route.publish({ kind: "connecting" });
        render();
        supervisor.enqueue(dial);
      };
      owner.retry = reconnect;
      if (state === "Offline" || state === "Storage unavailable") {
        owner.reconnect = reconnect;
        // The first try on a new network can be too early for it. A computer
        // that answers and then drops the session is another matter.
        if (changes !== ways.changes && !lived) schedule.forget();
        changes = ways.changes;
        const delay = schedule.failed();
        const wake = supervisor.consumeWake(owner) && state === "Offline";
        // The sign-in sheet hides WebKit without suspending the dashboard.
        // Keep the retry timer. The supervisor admits dials only when visible.
        if (supervisor.hiddenAt === undefined) {
          retry = setTimeout(reconnect, wake ? 0 : delay);
        }
      } else if (state === "Sign in") {
        // The computer can let this iPhone in through Connect later, such as when it has started.
        const wait = ways.askAgain(host.id);
        if (wait !== undefined && supervisor.hiddenAt === undefined) retry = setTimeout(reconnect, wait);
      }
    }
    function changed() {
      if (signal.aborted || stopped) return;
      if (owner.busy) { dirty = true; return; }
      if (update !== undefined) return;
      update = setTimeout(() => {
        update = undefined;
        if (signal.aborted || stopped) return;
        if (owner.busy) { dirty = true; return; }
        if (owner.depth > 1 || owner.issue) {
          if (!owner.issue || owner.issue === "more") {
            owner.issue = "activity";
            render();
          }
        } else void load();
      }, 650);
    }

    stop = () => offline();
    async function load(cursor?: Cursor) {
      const viewer = owner.viewer;
      if (signal.aborted || stopped || !viewer) return;
      if (owner.busy) {
        if (!cursor && appending) refreshRequested = true;
        return;
      }
      if (cursor && (cursor !== owner.next || (owner.issue && owner.issue !== "more"))) return;
      // A fresh page one covers earlier invalidations. An append does not.
      clearLoadRetry();
      if (!cursor) {
        clearTimeout(update);
        update = undefined;
      }
      owner.busy = true;
      appending = !!cursor;
      const recovering = !!owner.issue;
      const target = cursor ? 1 : Math.max(1, owner.depth);
      if (!owner.depth || recovering) render();
      try {
        // Follow only cursors from this revision. Keep the last committed
        // range visible until every requested page has arrived.
        const incoming: Work[] = [];
        let next = cursor, depth = 0;
        let metadata;
        do {
          const page = await viewer.read("collection.read", inventory(next));
          if (signal.aborted || stopped) return;
          const rows = page.get(6);
          check(Array.isArray(rows));
          for (const row of rows) incoming.push(work(host, row));
          if (!depth) metadata = page.get(10);
          next = page.get(7) as Cursor | undefined;
          depth++;
        } while (next && depth < target);
        const name = metadata instanceof Map && (viewer.navigation ?? 0) >= 3 ? safeName(metadata.get(2), host.id) : undefined;
        if (name !== ownerNames.get(host)) {
          if (name) ownerNames.set(host, name);
          else ownerNames.delete(host);
          refreshNames();
          void saveLocal(host).catch(storageFailure);
        }
        const coverage = metadata instanceof Map ? metadata.get(1) : undefined;
        owner.coverage = coverage === "checking" || coverage === "degraded" ? coverage : undefined;
        if (!cursor) owner.items.clear();
        owner.depth = cursor ? owner.depth + 1 : depth;
        owner.issue = undefined;
        for (const item of incoming) {
          reconcileReviews(owner, item);
          owner.items.set(route(host, item), item);
        }
        owner.next = next;
        owner.state = "Live";
        listLive(owner);
        activeDashboard?.settleReplies(owner);
        schedule.applied();
        loadFailures = 0;
        if (!cursor) void owner.loadTodos?.();
      } catch (error) {
        if (signal.aborted || stopped) return;
        if (accessDenied(error)) return offline("Access removed", failure(error));
        const expired = !!cursor && error instanceof ReadError && error.code === WireErrorCode.ERR_CURSOR_EXPIRED;
        owner.issue = !cursor ? "refresh" : expired ? "expired" : "more";
        if (owner.issue === "more" || owner.issue === "refresh") {
          const retryCursor = owner.issue === "more" ? cursor : undefined;
          const delay = Math.min(30000, 1000 * 2 ** Math.min(5, loadFailures++));
          loadRetry = setTimeout(() => {
            loadRetry = undefined;
            if (!signal.aborted && !stopped && owner.viewer === viewer
              && (owner.issue === "more" || owner.issue === "refresh")) {
              void load(retryCursor);
            }
          }, delay);
        }
      } finally {
        if (!signal.aborted && !stopped) {
          owner.busy = appending = false;
          if (!refreshRequested) supervisor.recheck.settle(owner);
          if (refreshRequested) {
            // The append has now committed or failed. Reload the resulting
            // depth once, including any invalidations received while busy.
            refreshRequested = dirty = false;
            void load();
          } else if (dirty) {
            dirty = false;
            if (cursor || target > 1 || recovering) {
              if (!owner.issue || owner.issue === "more") owner.issue = "activity";
            } else if (!owner.issue) changed();
          }
          render();
        }
      }
    }
    let key: string;
    owner.drop = () => offline();
    try {
      key = await vault("public", host.id);
      if (signal.aborted || stopped) return;
      if (token(key) !== host.device) return offline("Identity changed", "identity");
      // Keep an unreadable vault inside this owner's retry boundary. Never
      // allow edits until its existing drafts and watches are loaded.
      await loadLocal(host);
    } catch { return offline("Storage unavailable", "storage"); }
    try {
      if (signal.aborted || stopped) return;
      // The system's sign-in sheet hides this page. Keep the list running under it.
      if (interactive) signingIn = signal;
      let ready: boolean;
      const tailnet = isTailnetTeam(host.team);
      try { ready = await socket.open(interactive); }
      catch (error) {
        const reason = failure(error);
        // The person closed the sign-in. After one that worked, the computer can still be out of reach.
        return offline(!tailnet && interactive && (reason === "cancelled" || reason === "sign-in") ? "Sign in" : "Offline", reason);
      } finally { if (interactive && signingIn === signal) signingIn = undefined; }
      if (!ready) return offline(tailnet ? "Offline" : "Sign in", tailnet ? "failed" : "sign-in");
      const viewer = await openViewer(host, {
        socket, key: from64(key), sign: async data => from64(await vault("sign", host.id, to64(data))),
      }, signal, changed, reason => {
        if (socket.removed) offline("Access removed", "wire-ERR_PEER_REVOKED");
        else offline(accessDenied(reason) ? "Access removed" : "Offline", failure(reason));
      }, scopes => {
        if ((scopes & 3) !== 3) offline("Access removed", "wire-ERR_SCOPE_DENIED");
        else if (!stopped && !signal.aborted) render();
      });
      socket.ready();
      if (signal.aborted || stopped) return;
      if ((viewer.scopes & 3) !== 3) return offline("Access removed", "wire-ERR_SCOPE_DENIED");
      let pending: ReadonlyMap<string, Pending>;
      try { pending = await readPending(host); }
      catch { return offline("Storage unavailable", "storage"); }
      if (signal.aborted || stopped) return;
      if ((viewer.scopes & 7) === 7) owner.pending = pending;
      owner.viewer = viewer;
      connection.since = Date.now();
      connection.way = socket.way;
      owner.viewerGen = (owner.viewerGen ?? 0) + 1;
      owner.load = load;
      // The list can fail to load. What it holds still has to be said.
      activeDashboard?.settleReplies(owner);
      if ((viewer.navigation ?? 0) >= 5 && viewer.todos >= 1) {
        let readingTodos = false;
        let todoRefreshQueued = false;
        owner.loadTodos = async () => {
          if (signal.aborted || stopped || owner.viewer !== viewer) return;
          if (readingTodos) {
            todoRefreshQueued = true;
            return;
          }
          readingTodos = true;
          try {
            do {
              todoRefreshQueued = false;
              const page = await threadTodos(viewer);
              if (signal.aborted || stopped || owner.viewer !== viewer) return;
              owner.todos = decodeTodos(host, page);
              render();
            } while (todoRefreshQueued && !signal.aborted && !stopped && owner.viewer === viewer);
          } catch {
            // Keep existing to-do list across transient refresh failures.
          } finally {
            readingTodos = false;
            // What asked again during a read that failed still wants an answer.
            if (todoRefreshQueued) {
              todoRefreshQueued = false;
              void owner.loadTodos?.();
            }
          }
        };
      }
      const own = (viewer.navigation ?? 0) >= 5 && viewer.todos >= 1;
      if (viewer.dashboard && (own || viewer.actions)) {
        owner.todoReads = new TodoReads({
          wanted: id => {
            if (id === owner.window?.local) return !stopped && own;
            if (!viewer.actions) return false;
            const best = routes().get(id);
            return !stopped && best?.view === owner && best.owner.state === "included" && serves(best.owner);
          },
          async read(id) {
            const remote = id === owner.window?.local ? undefined : id;
            return decodeTodos(host, await threadTodos(viewer, undefined, remote), remote);
          },
          changed: render,
        }, signal);
      }
      owner.deny = () => offline("Access removed", "wire-ERR_SCOPE_DENIED");
      owner.state = owner.depth ? "Catching up" : "Live";
      if (owner.depth) render();
      if (viewer.dashboard) {
        owner.state = "Catching up";
        const session = gatewaySession(host, viewer, {
          active: () => !stopped && !signal.aborted && owner.viewer === viewer,
          retained: () => {
            const range = dashboard.range(host);
            return range.saved ? undefined : range.window;
          },
          saved: () => {
            const range = dashboard.range(host);
            return range.saved && range.window && range;
          },
          invalidate() {
            owner.route.publish({ kind: "connecting" });
            purgeProjection();
            owner.state = "Catching up";
            render();
          },
          fail: error => offline(accessDenied(error) ? "Access removed" : "Offline", failure(error)),
          retrying(head) {
            if (head) owner.state = "Catching up";
            supervisor.recheck.settle(owner);
            render();
          },
          publish(view, refreshing) {
            const name = safeName(view.name, view.local);
            if (name && ownerNames.get(host) !== name) {
              ownerNames.set(host, name);
              refreshNames();
              void saveLocal(host).catch(storageFailure);
            }
            const cache = remoteCache(host);
            for (const [id, remote] of view.owners) {
              cache.record(id, remote.name);
              // It is still there, and no longer lets this iPhone read it.
              const previous = owner.window?.owners.get(id);
              if (previous?.access && remote.access !== previous.access) dropWindows(host, id);
              if (remote.state === "included" && !remote.access && previous?.access) void saved.drop(host, id);
            }
            // A computer that left takes its live results along with its rows.
            for (const [key, { remote }] of owner.observations) {
              if (remote && !view.owners.has(remote)) owner.observations.delete(key);
            }
            if (owner.observations.size) {
              for (const item of view.items.values()) reconcileReviews(owner, item);
            }
            owner.window = view;
            remoteAccessChanged?.(host);
            owner.route.publish({ kind: "ready", viewer });
            owner.items = view.items;
            owner.depth = view.depth;
            owner.coverage = view.partial ? "degraded" : undefined;
            owner.next = view.next;
            owner.state = "Live";
            listLive(owner);
            activeDashboard?.settleReplies(owner);
            schedule.applied();
            if (!refreshing) supervisor.recheck.settle(owner);
            render();
          },
        });
        // The dashboard says which computer changed. Read only that one.
        owner.loadTodos = async () => { if (owner.window) owner.todoReads?.refresh(owner.window.local); };
        owner.load = session.load;
        stopPages = session.stop;
        owner.wakeRead = session.wake;
        owner.reading = session.reading;
        owner.waitingForPage = session.waiting;
        await session.start();
      } else {
        owner.route.publish({ kind: "legacy" });
        if (owner.window) {
          dashboard.purge(host);
          owner.window = undefined;
          owner.depth = 0;
          owner.items = new Map();
          render();
        }
        await load();
      }
    } catch (error) {
      if (socket.removed) offline("Access removed", "wire-ERR_PEER_REVOKED");
      else offline("Offline", failure(error));
    }
  }
  supervisor.enqueue(() => dial());
}

/** Delete everything this iPhone keeps for a computer. The computer still lists the phone. */
async function forgetComputer(host: Computer) {
  await remember(computers.filter(item => item.id !== host.id));
  // Only explicit Forget resets this choice. A missing pairing must still block calls.
  if (preferences.current.voiceComputer?.id === host.id) void preferences.set({ voiceComputer: undefined }).catch(storageFailure);
  forgotten.add(host);
  clearTimeout(dirtyLocal.get(host));
  dirtyLocal.delete(host);
  dashboard.forget(host);
  voice.leave(host);
  forgetOffers(host.id);
  retainedRemoteNames.delete(host);
  for (const key of watched) if (JSON.parse(key)[0] === host.id) watched.delete(key);
  for (const map of [drafts, following]) for (const key of map.keys()) if (JSON.parse(key)[0] === host.id) map.delete(key);
  for (const key of draftImages.keys()) if (JSON.parse(key)[0] === host.id) draftImages.delete(key);
  starts.forget(host);
  if (catalogDrafts.get(newThread) === host) newThread = emptyThread();
  for (let i = shelved.length - 1; i >= 0; i--) if (catalogDrafts.get(shelved[i]!) === host) shelved.splice(i, 1);
  recents.delete(host.id);
  filter = "";
  // Ask for this first, so that a page that opens now counts what is left.
  dropWindows(host);
  const deleted = saved.forget(host);
  // First end its connection. A retry after the deletion would make a new key for it.
  activeDashboard?.forgotten(host);
  await deleted;
  await vault("forget", host.id);
  if (preferences.current.computer?.id === host.id) await preferences.set({ computer: undefined });
}

/** What Settings needs from this client, whichever computers there are. */
const settingsPort = {
  behind: () => computers.length ? tab : "Pair",
  target: detailContent,
  preferences,
  app: appFacts(window.phoneApp),
  voice: true,
  voiceLaunch: () => ({ scope: launchPermission.always ? "always" : voice.launchForCall ? "call" : "ask", unsaved: launchPermission.unsaved }),
  askLaunch() {
    voice.askLaunch();
    return launchPermission.ask();
  },
  invitation,
  kept(id: string) {
    const mine = (key: string) => JSON.parse(key)[0] === id;
    const host = computers.find(item => item.id === id);
    const written = new Set([...drafts.keys(), ...[...draftImages].flatMap(([key, { count }]) => count ? [key] : [])].filter(mine));
    return { drafts: written.size, watched: [...watched].filter(mine).length, replies: host ? receipts.get(host)?.items.size ?? 0 : 0 };
  },
  async readSignIn(id: string) {
    const host = computers.find(item => item.id === id)!;
    return JSON.parse(await vault("accessStatus", id, "", { host: host.hostname, team: host.team })) as SavedSignIn;
  },
  savedSize: () => saved.size(),
  clearSaved: () => { historyWindows.clear(); return saved.clear(); },
  copy(text: string) {
    const snapshot = voice.diagnostics();
    return window.webkit.messageHandlers.phone.postMessage({ action: "copy", data: snapshot ? text + "\n\n" + snapshot : text,
      ...(snapshot ? { voiceRoute: "include" } : {}) });
  },
  storageFailed: storageFailure,
  async account(action: "status" | "signIn" | "signOut") {
    // The system's sign-in sheet hides this page, as it does for Cloudflare Access.
    const sheet = new AbortController();
    if (action === "signIn") signingIn = sheet.signal;
    try {
      const account = JSON.parse(await window.webkit.messageHandlers.phone.postMessage({ connect: action })) as ConnectAccount;
      if (action === "signIn") {
        ways.clear();
        activeDashboard?.retry();
      }
      return account;
    } finally { sheet.abort(); }
  },
} satisfies Partial<SettingsPort>;

/** Settings before any computer is paired. */
function openSettingsAlone() {
  const nothing = async () => {};
  new SettingsScreen({
    ...settingsPort, computers: () => [], others: () => undefined, launchable: () => [], leave: () => popView(),
    push: pushView,
    showThreads() {}, signIn() {}, reconnect() {}, forget: nothing, signOut: nothing,
  }).show();
}

function invitation(target: HTMLElement = content) {
  target.append(element("p", "On your computer, open Settings → Federation → PwrAgent Connect → Pair iPhone. Scan the QR code with your iPhone Camera."));
  const url = element("input", "");
  url.id = "pairing";
  url.placeholder = "Or paste a pairing link";
  url.setAttribute("aria-label", "Pairing link");
  url.autocapitalize = "none";
  url.autocomplete = "off";
  target.append(url, button("Review link", () => void window.pairPhone(url.value.trim())));
}

function storageFailure() {
  if (!detailPane.hidden) {
    detailStatus.textContent = "Couldn’t access device storage. Try again.";
  } else {
    status.classList.remove("live");
    status.textContent = "Couldn’t access device storage. Try again.";
  }
}

const accessTeam = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const tailnetHost = (name: string) => name.length <= 253 && /^[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net$/.test(name);
const tailnetCgnatIpv4 = (name: string) => {
  const parts = name.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map(part => (/^(?:0|[1-9]\d{0,2})$/.test(part) ? Number(part) : -1));
  return octets.every(v => v >= 0 && v <= 255) && octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
};
const accessHost = (name: string) => name.length <= 253 && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(name);
const canonicalPort = (value: string): number | undefined => {
  if (!/^[1-9]\d{0,4}$/.test(value)) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
};

function savedComputers(value: string): Computer[] {
  if (value === "") return []; // The bridge found no hosts item.
  check(typeof value === "string");
  const hosts = JSON.parse(value);
  check(Array.isArray(hosts) && hosts.length <= 32);
  const ids = new Set<string>();
  for (const host of hosts) {
    check(host && typeof host.id === "string" && hostId.test(host.id) && !ids.has(host.id)
      && typeof host.key === "string" && connectKey.test(host.key)
      && typeof host.device === "string" && connectKey.test(host.device)
      && host.protocol === 3 && host.provisioned === true && typeof host.label === "string"
      && typeof host.hostname === "string" && typeof host.team === "string");
    ids.add(host.id);
    if (host.hostname) {
      if (host.team === "tailscale") {
        check(tailnetHost(host.hostname));
        check(host.port === undefined || (typeof host.port === "number" && Number.isInteger(host.port) && host.port >= 1 && host.port <= 65535));
      } else if (host.team === "tailscale-direct") {
        check(tailnetHost(host.hostname) || tailnetCgnatIpv4(host.hostname));
        check(typeof host.port === "number" && Number.isInteger(host.port) && host.port >= 1 && host.port <= 65535);
      } else {
        check(accessHost(host.hostname) && accessTeam.test(host.team) && host.port === undefined);
      }
    } else check(host.team === "" && host.via);
  }
  // Builds 1.6.32 to 1.6.35 could save a computer reached only through
  // another one. That gateway now lists its threads. Leave the stored drafts
  // and keys alone, so pairing that computer directly finds them again.
  return hosts.filter(host => host.hostname).map(({ via: _via, ...host }) => host);
}

// Do not enter the dashboard or pairing flow until the entire list is
// readable. Retry only the read, never a write or a malformed result.
const startupDelays = [200, 500, 1000];
let startupTimer: ReturnType<typeof setTimeout> | undefined;
let startup: "waiting" | "reading" | "ready" = "waiting";
let wokeDuringRead = false;
let invitationLink: string | undefined;

function startupFailure(heading: string, detail: string) {
  startup = "waiting";
  status.textContent = "";
  const message = element("h1", heading);
  message.tabIndex = -1;
  content.replaceChildren(message, element("p", detail), button("Retry", () => void start(), "primary"));
  message.focus();
}

async function start(attempt = 0) {
  if (startup !== "waiting" || document.hidden) return;
  clearTimeout(startupTimer);
  startup = "reading";
  wokeDuringRead = false;
  if (!attempt) {
    content.replaceChildren();
    status.textContent = "Opening your computers…";
  }
  let value: string;
  try {
    value = await vault("read", "hosts");
  } catch (error) {
    startup = "waiting";
    if (document.hidden) return;
    if (wokeDuringRead) return void start();
    if (attempt < startupDelays.length) {
      startupTimer = setTimeout(() => void start(attempt + 1), startupDelays[attempt]);
      return;
    }
    const reason = error instanceof Error ? error.message : error;
    if (reason === "protected-data-unavailable") {
      startupFailure("Waiting for device storage", "PwrAgent will try again when iOS makes storage available.");
    } else {
      startupFailure("Couldn’t load your computers", "PwrAgent couldn’t read device storage. No changes were made.");
    }
    return;
  }
  if (document.hidden) {
    startup = "waiting";
    return;
  }
  try {
    computers = savedComputers(value);
  } catch {
    startupFailure("Couldn’t load your computers", "The saved list has an unexpected format. No changes were made.");
    return;
  }
  void launchPermission.load();
  const last = await showSaved();
  startup = "ready";
  refreshNames();
  const link = invitationLink;
  invitationLink = undefined;
  if (link) reviewLink(link, true);
  // A chosen lens is for a start of the app. A page that iOS ended comes back as it was.
  else if (!last || preferences.current.opens !== "last" && !window.phoneApp?.reloaded) home();
  // A place that cannot be opened must not keep the app from starting.
  else try { returnTo(last); } catch { home(); }
}

/** Bring back every list, and say where the person was. Never fails a start. */
async function showSaved() {
  if (!computers.length) return;
  const { place, lists } = await saved.start(computers);
  for (const [host, found] of lists) {
    if (!found) continue;
    try {
      const { name, range } = listed(host, found);
      const shown = safeName(name, host.id);
      if (shown) ownerNames.set(host, shown);
      for (const [id, remote] of range.window?.owners ?? []) remoteCache(host).record(id, remote.name);
      dashboard.restore(host, range);
    } catch { /* An unreadable list is only a list to read again. */ }
  }
  return place as (LastPlace & { at: number }) | undefined;
}

/** Open the app where it was left. */
function returnTo(last: LastPlace) {
  const at = (id: string) => computers.find(host => host.id === id);
  const review = (from?: SavedReturn): ReviewReturn | undefined => {
    const host = from && at(from.host);
    return host && { ...from, host };
  };
  if (["Threads", "Attention", "Inbox", "Reviews"].includes(last.tab)) {
    ({ tab, scope, filter } = last);
    if (tab === "Threads") chooseProject(last.project);
    dashboard.remember(tab, scope, filter, { scroll: last.scroll }, tab === "Threads" ? last.project : "");
  }
  openDashboard(review(last.review));
  const host = last.thread && at(last.thread.host);
  const made = last.starting && at(last.starting.host);
  // It can be a thread by now. Then it is said in the list, and nothing opens.
  if (made) void loadLocal(made).then(() => {
    const start = starts.items.find(({ id }) => id === last.starting!.id);
    if (start && detailPane.hidden && !newThreadSheet.open) openStart(start);
  }, () => {});
  else if (host) connect(host, last.thread!.thread, undefined, review(last.thread!.returnTo));
  else if (last.settings) activeDashboard?.openSettings(last.settings === true ? undefined : last.settings);
}

window.storageAvailable = () => {
  if (startup === "reading") wokeDuringRead = true;
  else if (startup === "waiting") void start();
};

window.pairPhone = async link => {
  if (startup !== "ready") {
    invitationLink = link;
    return;
  }
  reviewLink(link);
};

function reviewLink(link: string, initial = false) {
  const close = () => { if (activeDashboard) popView(); else home(); };
  try {
    const url = new URL(link);
    check(link.length <= 2048 && url.protocol === "pwragent-mobile:" && url.host === "pair");
    const get = (name: string) => {
      const all = url.searchParams.getAll(name);
      check(all.length <= 1);
      return all[0] ?? "";
    };
    const id = get("id"), key = get("key"), nonce = get("nonce"), hostname = get("host");
    const expires = Number(get("expires"));
    const access = get("access");
    const rawPort = get("port");
    check(hostId.test(id) && connectKey.test(key) && /^[\w-]{32}$/.test(nonce));
    const direct = access === "tailscale-direct";
    const serve = access === "tailscale";
    const tailscale = direct || serve;
    const team = direct ? "tailscale-direct" : serve ? "tailscale" : get("team");
    let port: number | undefined;
    if (direct) {
      check(!url.searchParams.has("team") && (tailnetHost(hostname) || tailnetCgnatIpv4(hostname)));
      const parsed = canonicalPort(rawPort);
      check(parsed !== undefined);
      port = parsed;
    } else if (serve) {
      check(!url.searchParams.has("team") && tailnetHost(hostname));
      if (url.searchParams.has("port")) {
        const parsed = canonicalPort(rawPort);
        check(parsed !== undefined);
        if (parsed !== 443) port = parsed;
      }
    } else {
      check(access === "oauth" && !url.searchParams.has("port") && accessTeam.test(team) && accessHost(hostname));
    }
    check(expires > Date.now() && expires <= Date.now() + 600000);
    const previous = computers.find(item => item.id === id);
    if (previous && (previous.key !== key || (previous.hostname && (
      previous.hostname !== hostname || previous.team !== team || (previous.port ?? undefined) !== port
    )))) {
      pushView("Identity changed", close);
      detailContent.append(element("h1", displayName(previous)), element("p", "The saved key or address differs. Verify this change on the computer before forgetting it and pairing again."));
      return;
    }
    check(!!previous || computers.length < 32);
    const label = sanitizeMachineDisplayName(get("name"), { instanceId: id, rejectLocalHostname: true })
      ?? FALLBACK_LOCAL_MACHINE_LABEL;
    const signal = pushView("Pair computer", close);
    const pair = async () => {
      const device = token(await vault("public", id));
      if (previous && device !== previous.device) {
        if (!signal.aborted) detailStatus.textContent = "Phone identity changed. Verify this computer and forget the old pairing first.";
        return;
      }
      const digest = await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode("PwrAgent pairing v3/" + nonce + "/" + device));
      const code = Array.from(new Uint8Array(digest).slice(0, 4), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (signal.aborted) return;
      const host: Computer = { id, key, hostname, team, ...(port !== undefined && { port }), device, label, protocol: 3, provisioned: true };
      connect(host, undefined, { expires, nonce, code });
    };
    const shownHost = port !== undefined ? `${hostname}:${port}` : hostname;
    detailContent.append(element("h1", shownHost), element("p", "Pairing with " + label),
      element("p", tailscale ? "Turn on Tailscale on this iPhone, then compare the code on both screens."
        : "Sign in through Cloudflare Access, then compare the code on both screens."),
      button(direct ? "Pair directly over tailnet" : serve ? "Pair over Tailscale Serve" : "Sign in and pair",
        () => void pair().catch(storageFailure), "primary"));
  } catch {
    const error = "Invalid, expired or changed link. Scan a new code on your computer.";
    if (initial) {
      // The dashboard owns the status line once it starts connecting.
      // Keep a rejected launch link visible until the user leaves pairing.
      pushView("Pair computer", home);
      invitation(detailContent);
      detailStatus.textContent = error;
    } else if (!detailPane.hidden) {
      detailStatus.textContent = error;
    } else {
      status.classList.remove("live");
      status.textContent = error;
    }
  }
}

function connect(host: Computer, selected?: Thread, invite?: { expires: number; nonce: string; code: string },
  returnTo?: ReturnTo, initialPrompt?: string, problem?: string, opens: Place = {}) {
  const onBack = () => {
    if (opens.back) {
      // This replaces the open thread, so a finished back swipe pops nothing.
      skipNextPopAnim = false;
      return opens.back();
    }
    if (returnTo && "returnToFeed" in returnTo && activeDashboard && !activeDashboard.signal.aborted) {
      return popView(returnTo.returnToFeed);
    }
    const review = returnTo && "reviewKey" in returnTo ? returnTo : undefined;
    if (!activeDashboard || activeDashboard.signal.aborted) openDashboard(review);
    else if (!returnTo || review) return popView(review && (() => activeDashboard?.reopenReview(review)));
    if (returnTo && "inbox" in returnTo) activeDashboard?.openInbox(returnTo.inbox);
  };
  const backLabel = opens.back ? "‹ Back" : selected ? "‹ " + (returnTo?.label ?? tab) : "Back";
  const signal = pushView(selected?.title ?? displayName(host), onBack, backLabel);
  if (selected) voice.viewing(host, selected, signal);
  let shared = selected && !invite ? activeDashboard?.route(host) : undefined;
  let viewer: Viewer | undefined;
  let revision = 0, attempts = 0, dials = 0, loading = false, dirty = false, submitting = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let update: ReturnType<typeof setTimeout> | undefined;
  // Every reply this iPhone still answers for in this thread, oldest first.
  const held = () => selected ? replies(host).held(selected) : [];
  // What their owner said of them on this connection. A reply is in queued only
  // while its owner's last answer was a queue entry. Delivery of any other held
  // reply is unknown or needs the operator, so nothing more is sent.
  const queued = new Set<string>(), ended = new Map<string, "failed" | "cancelled" | "unsent">();
  const unsettled = () => held().find(item => !queued.has(item.id));
  // A lost link, an owner that went away and an access change each end what was
  // confirmed. So does an answer to a question asked before one of them.
  let era = 0;
  const forget = () => {
    era++;
    queued.clear();
    askedAt = 0;
    clearTimeout(nextCheck);
    nextCheck = undefined;
  };
  // A reply carries no transcript position. Only stick follows the reader:
  // it says whether new items should scroll into view or raise the pill.
  let resolving: Pending | undefined, denied = false, stick = true;
  // Composer facts beyond the receipt itself. A view shows its composer once
  // it has connected; offline keeps the draft and the last known scope.
  let connected = false, replyScope = false, derived = false;
  // Whether the owner's last page said a turn is running, whether a read of a
  // newer one failed since, and what the operator chose for a reply meanwhile.
  let working = false, unread = false, choice = preferences.current.delivery;
  // New message rows and streamed growth that arrived while scrolled away.
  let arrived = 0, grew = false;
  let sentClear: ReturnType<typeof setTimeout> | undefined;
  // The informational line a blocker's reason covers, restored when it clears.
  let covered: { tone: string; nodes: Node[] } | undefined;
  let pairing = invite;
  const remote = selected?.remote;
  const expectedKey = selected ? route(host, selected) : undefined;
  // Opened before its first message was on its way: the composer has all of it, and sends nothing by itself.
  const after = expectedKey && following.get(expectedKey);
  if (after) {
    following.delete(expectedKey);
    setDraft(expectedKey, joined(drafts.get(expectedKey) ?? "", after));
  }
  // Whichever way it was opened, the person has seen that its setup failed.
  const seen = starts.items.find(start => start.host === host && start.thread && route(host, start.thread) === expectedKey);
  if (seen) {
    problem ??= seen.problem;
    starts.drop(seen);
    void saveLocal(host).catch(storageFailure);
  }
  const fallbackMachine = remote
    ? sanitizeMachineDisplayName(selected.machine, { instanceId: remote }) ?? FALLBACK_REMOTE_MACHINE_LABEL
    : undefined;
  const named = () => remote ? activeDashboard?.machineName(host, remote) ?? fallbackMachine! : displayName(host);
  // A computer's own words for a refusal, without instance IDs.
  const reasonIn = (error: unknown) => error instanceof ReadError && error.detail
    ? sanitizeUserVisibleErrorText(error.detail, id => activeDashboard?.machineName(host, id)) : undefined;
  // The list learns owner access first. Every call is still authorized by
  // the gateway and the owner, so a stale value never permits anything.
  let access = remote ? activeDashboard?.remote(host, remote)?.access : undefined;
  // Whether that owner also takes to-do actions and review checks from here.
  const remoteActions = () => !!remote && !refused && !!viewer?.actions && serves(activeDashboard?.remote(host, remote));
  let refused = false, away = false, titleChanged = true, readingOlder = false;
  const headRetry = new ReadRetry(), olderRetry = new ReadRetry(), titleRetry = new ReadRetry();
  let owedOlder: { cursor: Cursor; compact: boolean } | undefined;
  function clearReadRetries() {
    headRetry.reset();
    olderRetry.reset();
    titleRetry.reset();
    owedOlder = undefined;
    resumeEarlier = undefined;
    queuedRecovered = false;
    queuedContinuation = false;
  }
  // A message on screen, with the row it shows.
  // `partial` was drawn as an answer that the computer may still be writing.
  type MessageEntry = { streaming?: boolean; partial?: boolean; row: Row; answer: boolean; node: HTMLElement;
    worked?: { of: string; node: HTMLElement } };
  let displayed = new Map<string, MessageEntry>();
  let latestAnswer: MessageEntry | undefined;
  const copy = new ThreadCopy();
  // The first message that is drawn, while those above it are still to come.
  let undrawn: string | undefined;
  // When the owner last confirmed what is on screen.
  let confirmed: number | undefined;
  let link: CopyState["link"] = "connecting";
  let retryPage: Cursor | undefined;
  // Pages to read without being asked, to close a gap or check what is in
  // view, and whether the person asked for what is above the first message.
  let closing = gapPages, climbing = false;
  let windowed = false, offerDetails = false, manualPages = false, changedBytes = true;
  let fullDetails = false, queuedEarlier: boolean | undefined, explicitEarlier = false, hadEarlier = false;
  let earlierResult = "", earlierError = false, checkingEarlier = false;
  let resumeEarlier: boolean | undefined, earlierRecovered = false, queuedRecovered = false, recoveryExhausted = false;
  const earlierReadLimit = 10;
  let earlierReads = 0, queuedContinuation = false;
  // An older read failed or its explicit sweep stopped. Wait for the person
  // or a new head, rather than letting background gap reads extend its budget.
  let stalled = false;
  // When the running turn started, and what it did since the newest message.
  // A message that arrives after those steps stands below them.
  let since: number | undefined, recent: { node: HTMLElement; before?: string } | undefined;
  const draftKey = (thread: Thread) => route(host, thread);
  const chosen = remote ? activeDashboard?.catalog.selected(host, remote) : undefined;
  const returnHere = (place?: Place) => {
    if (chosen && activeDashboard?.catalog.selected(host, chosen.id)?.signal !== chosen.signal) {
      if (activeDashboard && !activeDashboard.signal.aborted) return popView();
      return openDashboard();
    }
    connect(host, selected, undefined, returnTo, undefined, undefined, place);
  };
  const store = selected && !chosen ? saved.thread(host, draftKey(selected), remote) : undefined;
  const shots = selected && imagesOf(host, draftKey(selected));
  const files = selected && shots && draftFiles(shots, host, selected);
  let refusedImages: string | undefined, asked = 0;
  const behind = () => remote ? activeDashboard?.remote(host, remote) : undefined;
  const takesSteer = (session = viewer) => !!session?.steer && (!remote || (behind()?.version ?? 0) >= connectSteerVersion);
  const steerable = () => working && !away && replyScope && takesSteer();
  const fileAccess = () => canAttach(viewer, remote, behind());
  const tools = selected && threadTools(selected, named, signal, () => ({
    session: connected && !pairing && !away ? viewer : undefined, owner: behind(), denied: denied || refused,
  }));
  const settings = selected && threadSettings(selected, named, signal, () => ({
    session: connected && !pairing && !away ? viewer : undefined, owner: behind(), denied: denied || refused,
  }));
  const blockedImages = () => !shots?.count ? undefined
    : shots.stored.some(item => item.name) && !fileAccess() ? "This computer doesn’t allow attachments. Your files are still on this iPhone."
    : fileAccess() ? undefined : imagesNeedUpdate(host, viewer, remote, behind(), named())
      ?? (refusedImages && refusedImages + " Remove them to send.");
  // Ask when an image arrives, not after a message is written around it.
  async function askImages() {
    const ask = ++asked, session = viewer;
    refusedImages = undefined;
    updateSend();
    if (!session || !selected || !shots?.count || !replyable() || fileAccess() || blockedImages()) return;
    const refusal = await imageRefusal(session, { thread: selected }, remote);
    if (ask !== asked || signal.aborted || session !== viewer) return;
    refusedImages = refusal;
    updateSend();
  }
  const same = (thread: Thread) => selected && draftKey(thread) === draftKey(selected);
  let openWatch: (() => void) | undefined;
  if (selected && !chosen) {
    const key = draftKey(selected);
    const updateWatch = () => {
      watchButton.textContent = watched.has(key) ? "★" : "☆";
      watchButton.setAttribute("aria-pressed", String(watched.has(key)));
    };
    watchButton.hidden = false;
    // Saving a star before the drafts and other stars are read would lose them.
    watchButton.disabled = true;
    openWatch = () => {
      openWatch = undefined;
      watchButton.disabled = false;
      updateWatch();
    };
    updateWatch();
    if (localReady.has(host)) openWatch();
    watchButton.onclick = async () => {
      if (signal.aborted) return;
      watchButton.disabled = true;
      const previous = watched.has(key);
      if (previous) watched.delete(key);
      else watched.add(key);
      try { await saveLocal(host); }
      catch {
        if (previous) watched.add(key);
        else watched.delete(key);
        storageFailure();
      }
      if (!signal.aborted) { updateWatch(); watchButton.disabled = false; }
    };
  }
  if (invite) detailContent.append(element("h1", "Compare on your computer"), element("code", invite.code),
    element("p", "Approve this iPhone only if the codes match."));
  // One connection of this view. The view and what it shows outlive it.
  let connection = new AbortController();
  signal.addEventListener("abort", () => {
    clearTimeout(retry);
    clearTimeout(update);
    clearReadRetries();
    clearTimeout(placed);
    connection.abort();
  });
  /** Say what this shows, and whether its owner stands behind it now. */
  function paintLink(next = link) {
    if (signal.aborted || denied) return;
    // Only a successful newest page can clear its error. An older page,
    // a new machine name or a grant change cannot vouch for the head.
    if (next === "live" && unread) return paintTurn();
    link = next;
    // The gateway reads what it carries for another owner, so name it too.
    const { tone, text } = copyState({ link, at: selected && confirmed, machine: named(),
      through: remote && displayName(host), readOnly: !!viewer && !replyable() });
    const status = chosen && link === "live"
      ? "Refresh for updates · " + (replyable() ? "" : "Read only · ") + chosen.name + " through " + displayName(host)
      : text;
    if (detailStatus.textContent !== status) detailStatus.textContent = status;
    detailStatus.dataset.tone = tone;
    paintTurn();
  }
  const say = (text: string) => {
    detailStatus.textContent = text;
    detailStatus.dataset.tone = "away";
  };
  const distance = () => detailContent.scrollHeight - detailContent.scrollTop - detailContent.clientHeight;
  const nearBottom = () => distance() < 70;
  // The pill is only a scroll affordance. It never gates or starts a read.
  const updatePill = () => {
    if (stick) {
      arrived = 0;
      grew = false;
    }
    const show = !stick && distance() > 100 && (arrived > 0 || grew);
    if (show) latest.querySelector("span")!.textContent = pillLabel(arrived);
    latest.hidden = !show;
  };
  const toBottom = () => {
    detailContent.scrollTop = detailContent.scrollHeight;
    stick = true;
    updatePill();
  };
  // The first message in view, and how far its top is from the top of the view.
  let place: { key: string; offset: number } | undefined;
  let placed: ReturnType<typeof setTimeout> | undefined;
  // Scrolling asks this all the time, so it measures a few nodes and not each.
  function inView(among: { has(key: string): boolean } = displayed) {
    const { top } = detailContent.getBoundingClientRect(), nodes = detailContent.children;
    let at = 0;
    for (let end = nodes.length; at < end;) {
      const middle = (at + end) >> 1;
      if (nodes[middle]!.getBoundingClientRect().bottom > top) end = middle;
      else at = middle + 1;
    }
    for (; at < nodes.length; at++) {
      const node = nodes[at] as HTMLElement, { key } = node.dataset;
      if (key !== undefined && displayed.get(key)?.node === node && among.has(key)) return { key, offset: node.getBoundingClientRect().top - top };
    }
  }
  const onScroll = () => {
    stick = nearBottom();
    updatePill();
    readInView();
    clearTimeout(placed);
    placed = setTimeout(() => keepCopy(0), 2000);
  };
  /** Save what is on screen, and where the person is in it. */
  function keepCopy(wait: number) {
    if (!store || denied || confirmed === undefined || signal.aborted) return;
    // The view can be gone when this is written, so a view that closes measures
    // now. Streamed text would measure again for every piece.
    const measure = () => { if (!detailPane.hidden && !signal.aborted) place = stick ? undefined : inView(); };
    if (!wait) measure();
    store.keep(() => {
      measure();
      const { rows, more: cut } = newest(copy.lasting());
      return { items: rows.map(row => ({ id: row.key, value: storable(row) })), meta: { at: confirmed!, title: selected!.title,
        earlier: copy.earlier || cut, historyControls: hadEarlier, replies: replyScope, ...(place && { place }) } };
    }, wait);
  }
  // The keyboard shrinks the transcript without a scroll event, and WebKit
  // reports it on the visual viewport rather than the window. Keep a reader
  // who was at the newest message there.
  const onResize = () => { if (stick && !footer.hidden) detailContent.scrollTop = detailContent.scrollHeight; };
  // Fit the field to its text and keep a reader at the bottom pinned there.
  const fit = () => {
    const pinned = nearBottom();
    grow(editor);
    if (pinned) detailContent.scrollTop = detailContent.scrollHeight;
  };
  detailContent.addEventListener("scroll", onScroll);
  window.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("resize", onResize);
  signal.addEventListener("abort", () => {
    void store?.leave();
    detailContent.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onResize);
    window.visualViewport?.removeEventListener("resize", onResize);
  }, { once: true });

  const replyable = () => !!viewer && (viewer.scopes & 7) === 7
    && (!remote || !refused && (access ?? 7) === 7);
  const blocker = () => sendBlocker({
    open: !signal.aborted && !denied && !!selected && !pairing && connected,
    online: !!viewer && !away, replyable: viewer ? replyable() : replyScope,
    submitting, pending: !!unsettled(), text: editor.value,
    images: shots?.count ?? 0, reading: !!shots?.waiting, imagesRefused: !!blockedImages(),
  });
  // Receipt flows own the line while they run. A blocker line is derived
  // from current facts and replaced or cleared on every update. The node is
  // the page's, so what ends after Back must not write over the next thread.
  function line(tone: Tone, name: Icon, text: string, ...actions: HTMLElement[]) {
    if (signal.aborted) return;
    clearTimeout(sentClear);
    derived = false;
    covered = undefined;
    receiptLine(receipt, tone, name, text, ...actions);
  }
  function clearLine() {
    if (signal.aborted) return;
    clearTimeout(sentClear);
    derived = false;
    covered = undefined;
    receipt.replaceChildren();
    receipt.className = "";
  }
  function deriveLine(tone: Tone, name: Icon, text: string, ...actions: HTMLElement[]) {
    if (!derived && receipt.firstChild) covered = { tone: receipt.className, nodes: [...receipt.childNodes] };
    receiptLine(receipt, tone, name, text, ...actions);
    derived = true;
  }
  function uncover() {
    const previous = covered;
    if (!previous) return submitting ? clearLine() : clearNotice();
    covered = undefined;
    derived = false;
    receipt.className = previous.tone;
    receipt.replaceChildren(...previous.nodes);
  }
  // Offer the choice only while there is a turn to join.
  function drawDelivery() {
    const hidden = !steerable();
    if (delivery.hidden !== hidden) {
      const pinned = nearBottom();
      delivery.hidden = hidden;
      if (pinned) detailContent.scrollTop = detailContent.scrollHeight;
    }
    for (const input of delivery.querySelectorAll("input")) input.checked = input.value === choice;
    // The owner keeps the order of what it queued, whatever comes next.
    deliveryNote.textContent = queued.size ? "Waits behind your queued reply"
      : choice === "steer" ? "Joins the running turn" : "Waits for this turn to end";
  }
  delivery.onchange = event => {
    choice = (event.target as HTMLInputElement).value === "queue" ? "queue" : "steer";
    drawDelivery();
  };
  // Whatever the line says of a reply that blocks Send, it can be resolved.
  // One that is on its way cannot: it would be sent, and offered again.
  const resolveButton = () => {
    const item = unsettled();
    return item && !onWay.has(item.id) ? [button("Resolve", () => resolvePending(item))] : [];
  };
  // Send availability depends only on real blockers, never on transcript
  // freshness. aria-disabled is presentation; send.onclick re-checks.
  function updateSend() {
    if (signal.aborted) return;
    tools?.update();
    settings?.update();
    if (viewer) replyScope = replyable();
    const open = !denied && !!selected && !pairing && connected;
    footer.hidden = !open;
    footer.classList.toggle("read-only", !replyScope);
    readOnlyLabel.textContent = "Read only · " + named();
    drawImages(replyImages, shots, submitting, blockedImages());
    replyImages.photos.hidden = chosen?.images === false;
    replyFiles.draw(!!shots && replyable() && fileAccess(), submitting || !!shots?.converting);
    drawDelivery();
    editor.readOnly = submitting && !!shots?.count;
    const reason = blocker();
    send.setAttribute("aria-disabled", String(reason !== undefined));
    if (submitting) send.setAttribute("aria-busy", "true");
    else send.removeAttribute("aria-busy");
    send.querySelector("path")!.setAttribute("d", submitting ? SEND_ARC : SEND_ARROW);
    if (reason === "offline") {
      // What the operator is resolving stays in reach without a connection.
      if (!resolving) deriveLine("mute", "offline", "Not connected. Your draft stays on this iPhone.", ...submitting ? [] : resolveButton());
    } else if (reason === "too-long") deriveLine("fail", "alert", "Too long to send · 16 KiB max");
    else if (derived) uncover();
    paintTurn();
  }
  // Say whether the thread is working. Only an owner that answered on this
  // connection knows. A saved copy does not, and nor does a list alone.
  function paintTurn() {
    if (signal.aborted) return;
    const state = selected && viewer && link === "live" && !denied && !away && !pairing
      ? turnState(activeDashboard?.currentRow(host, draftKey(selected)), working && !unread, since) : undefined;
    const label = turnLine.querySelector("strong")!, when = turnLine.querySelector("span")!;
    const was = turnLine.hidden, pinned = was === !!state && nearBottom();
    turnLine.hidden = !state;
    turnLine.className = state?.tone ?? "";
    // Only a new label is announced, never the passing minutes.
    if (label.textContent !== (state?.label ?? "")) label.textContent = state?.label ?? "";
    if (when.textContent !== (state?.when ?? "")) when.textContent = state?.when ?? "";
    // The line takes its height from the transcript.
    if (pinned) detailContent.scrollTop = detailContent.scrollHeight;
  }
  if (selected) {
    // A running turn counts seconds. Anything else ages by the minute.
    let ticks = 0;
    const minutes = setInterval(() => { if (++ticks % 30 === 0 || since !== undefined && !document.hidden) paintTurn(); }, 1000);
    listChanged = paintTurn;
    signal.addEventListener("abort", () => {
      clearInterval(minutes);
      if (listChanged === paintTurn) listChanged = undefined;
    }, { once: true });
  }
  function pulse() {
    receipt.classList.remove("pulse");
    void receipt.offsetWidth;
    receipt.classList.add("pulse");
  }
  receipt.onanimationend = () => receipt.classList.remove("pulse");

  let pendingInitialPrompt = initialPrompt?.trim();
  signal.addEventListener("abort", () => {
    const text = pendingInitialPrompt;
    if (text === undefined || !selected || denied) return;
    if (text || shots?.count) void sendLeft(host, selected, text);
  }, { once: true });
  // The message that started this thread stays in place until its computer lists it, or it comes back.
  const unsaid = () => {
    if (!opens.first) return;
    opens.first = undefined;
    if (!signal.aborted) draw();
  };
  const strip = selected && new ThreadStrip({
    node: detailTodos, thread: selected, name: named, signal,
    route: () => activeDashboard?.inboxRoute(host, remote),
    waiting: () => activeDashboard?.row(host, draftKey(selected))?.group === "Needs you",
    open: (owner, item) => activeDashboard?.openInbox({ owner, item, answers: new Map(),
      back: { label: selected.title, run: () => returnHere() } }),
  });
  const carried = (thread: Thread) => {
    if (!same(thread)) return;
    if (submitting) askAgain = true;
    if (submitting || !viewer) return updateSend();
    // The reply that is being resolved can have arrived.
    if (resolving && !replies(host).has(resolving)) resolving = undefined;
    if (held().length) void checkDelivery();
    else clearLine();
    updateSend();
  };
  replyCarried = carried;
  signal.addEventListener("abort", () => { if (replyCarried === carried) replyCarried = undefined; }, { once: true });
  const reopened = (todo: ConnectTodo) => {
    if (viewer && todo.host === host && todo.remote === remote && todo.threadId === selected?.id && todo.backend === selected.backend) void refreshDetailTodos(viewer);
  };
  todoReopened = reopened;
  signal.addEventListener("abort", () => { if (todoReopened === reopened) todoReopened = undefined; }, { once: true });
  if (strip) {
    const follow = () => strip.changed();
    inboxChanged = follow;
    signal.addEventListener("abort", () => { if (inboxChanged === follow) inboxChanged = undefined; }, { once: true });
  }
  let detailTodosKey: string | undefined;
  let detailCards: ConnectTodo[] = [];
  let loadingDetailTodos = false;
  let detailTodosQueued = false;

  // A card acts on the link that is up now, or says that there is none.
  let cardLink: Viewer | undefined;
  function drawDetailTodos() {
    if (signal.aborted || !selected) return;
    const session = away ? undefined : viewer, cards = detailCards;
    const writable = !remote || replyable();
    const reviews = activeDashboard?.row(host, draftKey(selected))?.reviews;
    const sig = JSON.stringify(cards.map(c => [c.id, c.updatedAt, c.error, c.running, session?.scopes, writable, c.items.map(s => [s.id, s.checked]), reviewFor(c, reviews)]));
    if (sig === detailTodosKey && session === cardLink) return;
    detailTodosKey = sig;
    cardLink = session;
    strip?.showTodos(cards, cards.map(card => {
      const review = reviewFor(card, reviews);
      const node = renderTodoCard(card, {
        hostLabel: named(),
        viewer: session,
        writable,
        undo: undoPort(host, remote),
        showThreadLink: false,
        review,
        onReview: review && (() => openReview(review, card.action!.pullRequest!, node.querySelector<HTMLButtonElement>(".todo-review")!)),
        onWhole: () => {
          const inboxOf = activeDashboard?.inboxRoute(host, remote);
          if (!inboxOf?.read) return toast("Open this to-do on " + named() + " to read all of it.", { warn: true });
          activeDashboard?.openInbox({ owner: inboxOf.id, answers: new Map(), item: wholeTodo(card),
            back: { label: selected.title, run: () => returnHere() } });
        },
        here: () => !signal.aborted,
        onOpenThread: (targetHost, thread, why) => connect(targetHost, remote ? { ...thread, machine: named() } : thread, undefined, undefined, undefined, why),
        onRefresh: () => {
          if (viewer) void refreshDetailTodos(viewer);
          void load();
        },
      });
      return node;
    }));
  }

  async function refreshDetailTodos(session: Viewer) {
    if (signal.aborted || !selected || session !== viewer
      || (remote ? !remoteActions() : (session.navigation ?? 0) < 5 || session.todos < 1)) return;
    drawDetailTodos();
    if (loadingDetailTodos) {
      detailTodosQueued = true;
      return;
    }
    loadingDetailTodos = true;
    try {
      do {
        detailTodosQueued = false;
        const page = await threadTodos(session, selected, remote);
        if (signal.aborted || session !== viewer || !selected) return;
        detailCards = decodeTodos(host, page, remote);
        drawDetailTodos();
      } while (detailTodosQueued && !signal.aborted && session === viewer && Boolean(selected));
    } catch {
      // Keep current thread to-do strip if a background refresh fails.
    } finally {
      loadingDetailTodos = false;
      // The link can have changed under this read. The next one asked meanwhile.
      if (detailTodosQueued && viewer) {
        detailTodosQueued = false;
        void refreshDetailTodos(viewer);
      }
    }
  }

  function showPending(item: Pending) {
    resolving = undefined;
    // An earlier screen of this thread is still sending it, and says when it is done.
    if (onWay.has(item.id)) {
      line(undefined, "clock", "Sending…");
      return updateSend();
    }
    const outcome = ended.get(item.id);
    const actions = denied || !replyable() ? [] : [checkButton()];
    line(outcome ? "fail" : "warn", "alert", outcome === "unsent" ? "Not sent · Resolve before sending more"
      : outcome ? "Turn " + outcome + " · Resolve before resending" : "Reply not confirmed",
      ...actions, button("Resolve", () => resolvePending(item)));
    updateSend();
  }
  const checkButton = () => button("Check delivery", () => void checkDelivery(true));
  // The line that says what is queued. Any other line has news of its own.
  let queuedLine: Node | null = null;
  /** Say where the held replies stand. One that blocks Send comes first. */
  function showHeld() {
    const blocking = unsettled(), items = held(), first = items[0];
    if (blocking) return showPending(blocking);
    if (!first) return clearLine();
    const text = first.text.trim().replace(/\s+/g, " ");
    const preview = text.length > 48 ? text.slice(0, 47) + "…" : text;
    line(undefined, "clock", [(items.length > 1 ? items.length + " replies queued on " : "Queued on ") + named(), preview,
      first.images && attachmentCount(first.images)].filter(Boolean).join(" · "), checkButton());
    queuedLine = receipt.firstChild;
  }
  /** Drop a passing notice. A held reply keeps its own line. */
  function clearNotice() {
    clearLine();
    if (viewer && replyable() && held().length) showHeld();
  }
  /** Show a notice, unless a held reply still needs the operator. */
  function conclude(show: () => void) {
    if (unsettled()) showHeld();
    else show();
    updateSend();
  }

  function resolvePending(item: Pending) {
    if (submitting || !replies(host).has(item)) return;
    const outcome = ended.get(item.id), waits = accepted.has(item.id);
    resolving = item;
    const original = element("textarea", "");
    original.readOnly = true;
    original.value = item.text;
    original.setAttribute("aria-label", "Original reply");
    const key = draftKey(item.thread);
    const hasDraft = () => drafts.get(key) || draftImages.get(key)?.used || (same(item.thread) && editor.value);
    const resolve = async (restore: boolean) => {
      if (signal.aborted || submitting || !replies(host).has(item)) return;
      if (restore) {
        // A newer draft belongs to the operator. Keep both texts available.
        if (hasDraft()) return resolvePending(item);
        setDraft(key, item.text);
        if (item.images) imagesOf(host, key).restore(item.images);
        if (same(item.thread)) {
          editor.value = item.text;
          fit();
        }
      }
      submitting = true;
      updateSend();
      try {
        // An earlier restore can have failed while the receipt survived.
        // Flush the visible draft even when the operator now chooses Clear.
        await saveLocal(host);
        if (await finish(item)) conclude(() => line(undefined, restore ? "alert" : "check",
          restore ? "Draft restored. Check the thread before sending again." : "Receipt cleared"));
      } catch { storageFailure(); }
      finally {
        submitting = false;
        updateSend();
        recheck();
      }
    };
    const warning = outcome === "unsent" ? "This reply was not sent."
      : outcome ? "Turn " + outcome + "." : waits ? "This reply was queued on " + named() + " and can still run." : "This reply may have arrived.";
    line("warn", "alert", warning + " Check the thread before resending.", button("Back", () => {
      resolving = undefined;
      showHeld();
      recheck();
    }));
    if (item.text) receipt.append(original);
    if (item.images) receipt.append(imageCount(item.images.length, attachmentCount(item.images)));
    // Its computer has it, so sending it again would run it twice.
    if (!waits && !hasDraft()) receipt.append(button("Restore draft", () => void resolve(true)));
    else if (!waits) receipt.append(element("span", item.images ? "Send or clear your newer draft to restore this one."
      : "Copy the original above to keep your newer draft."));
    receipt.append(button("Clear local receipt", () => void resolve(false)));
  }

  /** Release this reply's receipt and no other. It is answered for, also when its screen closed meanwhile. */
  async function finish(item: Pending) {
    if (!replies(host).has(item)) return false;
    await replies(host).change(item, "release");
    activeDashboard?.receiptsChanged(host);
    if (item.images) void sweepImages(host).catch(() => {});
    queued.delete(item.id);
    ended.delete(item.id);
    if (signal.aborted) {
      // This thread can be open again, and still call it unconfirmed.
      replyCarried?.(item.thread);
      return false;
    }
    resolving = undefined;
    return true;
  }
  // Put an unsent message back in its composer. A newer draft is never lost.
  async function returned(item: Pending) {
    const key = draftKey(item.thread);
    if (drafts.get(key) || draftImages.get(key)?.used) return false;
    setDraft(key, item.text);
    if (item.images) imagesOf(host, key).restore(item.images);
    if (same(item.thread) && !editor.value) {
      editor.value = item.text;
      fit();
    }
    await saveLocal(host);
    unsaid();
    return finish(item);
  }
  function sent() {
    line(undefined, "check", "Sent");
    const shown = receipt.firstChild;
    sentClear = setTimeout(() => {
      if (receipt.firstChild === shown) clearNotice();
      // A reason covering it must not bring a stale "Sent" back.
      else if (covered?.nodes[0] === shown) covered = undefined;
    }, 4000);
  }

  type Answer = "queued" | "sent" | "failed" | "cancelled" | "unknown" | "unsent";
  /** Send one reply, or look up its receipt. Undefined: this view stopped asking. */
  async function ask(session: Viewer, item: Pending, submit: boolean): Promise<Answer | undefined> {
    const stale = () => signal.aborted || viewer !== session || (session.scopes & 7) !== 7;
    try {
      const call = submit ? await prepareReply(host, item) : await recoverReply(host, item);
      if (signal.aborted) {
        if (submit && !chosen) void carry(host, item);
        return;
      }
      // Saving the receipt takes time. What let this reply go can have ended.
      if (submit && (stale() || !replyable() || held().some(({ id }) => id !== item.id && !queued.has(id)))) return "unsent";
      if (stale()) return;
      const asked = era;
      const kind = await decide(item, call(session, item.thread.remote));
      if (stale()) return;
      if (kind !== "queued") return kind === "completed" ? "sent" : kind;
      if (asked === era) return "queued";
      askAgain = true;
      return "unknown";
    } catch (error) {
      // The other owner no longer accepts replies. Keep the receipt: a
      // refusal can also arrive after that owner accepted the turn.
      if (chosen && lostComputer(error)) activeDashboard?.catalog.clear(chosen);
      if (remote && accessDenied(error)) refused = true;
      if (submit) throw error;
      return stale() ? undefined : "unknown";
    }
  }

  /** Apply an owner's answer to the one reply it names. Returns what to say. */
  async function applyAnswer(item: Pending, answer: Answer) {
    // An owner without a record does not change what this iPhone knows.
    if (answer !== "unknown" || ended.get(item.id) !== "unsent") ended.delete(item.id);
    if (answer === "queued") {
      queued.add(item.id);
      // The list can still call it unconfirmed.
      activeDashboard?.receiptsChanged(host);
      return;
    }
    queued.delete(item.id);
    if (answer === "sent") return await finish(item) ? sent : undefined;
    if (answer === "unknown") return;
    ended.set(item.id, answer);
    if (await returned(item)) return () => line("fail", "alert", answer === "unsent"
      ? "The connection changed. Nothing was sent. Your draft is still here."
      : "Turn " + answer + ". Draft restored. Check the thread before resending.", ...(answer === "unsent" ? [] : [button("Dismiss", clearNotice)]));
  }

  // The session whose receipts are being looked up. A change that lands
  // meanwhile asks once more: its answer can predate that change.
  let asking: Viewer | undefined, askAgain = false, tell = false;
  function recheck() {
    if (!askAgain || submitting || resolving) return;
    askAgain = false;
    void checkDelivery();
  }
  function showChecking() {
    const item = unsettled();
    line(undefined, "clock", item && onWay.has(item.id) ? "Sending…" : "Checking delivery…", ...resolveButton());
  }
  /**
   * Ask the owner about each held reply by its own ID. Never submits. A reply
   * known to be queued is looked up quietly, and the composer stays open.
   */
  async function checkDelivery(tapped = false) {
    const session = viewer;
    if (signal.aborted || !session || !replyable()) return;
    if (submitting || resolving || asking === session) {
      askAgain = true;
      if (tapped && !submitting && !resolving) {
        tell = true;
        showChecking();
      }
      return;
    }
    const items = held();
    if (!items.length) return;
    askAgain = false;
    tell = tapped || !!unsettled();
    if (tell) showChecking();
    updateSend();
    const checkEra = era;
    asking = session;
    askedAt = Date.now();
    clearTimeout(nextCheck);
    nextCheck = undefined;
    // What arrived must not be offered as a draft again, so an answer closes
    // the panel of its reply at once.
    let known: (() => void) | undefined;
    let withdrawn = false;
    const answers = await inLanes(items, threadLanes, async item => {
      const answer = await ask(session, item, false);
      // A quiet lookup can finish while the next reply is being saved.
      // Revoke permission to send past this receipt immediately, even if
      // applying the answer must wait for that save or another lookup.
      if (answer && answer !== "queued" && queued.delete(item.id)) {
        if (!withdrawn && !submitting) updateSend();
        withdrawn = true;
      }
      if (resolving?.id !== item.id || submitting || answer !== "sent" && answer !== "queued") return answer;
      submitting = true;
      try {
        known = await applyAnswer(item, answer) ?? showHeld;
        resolving = undefined;
        if (!signal.aborted) known();
      } catch { storageFailure(); }
      finally {
        submitting = false;
        updateSend();
      }
      return answer;
    });
    if (asking === session) asking = undefined;
    if (signal.aborted || viewer !== session) return;
    // A reply being sent or resolved owns the line and the receipts.
    if (submitting || resolving) {
      askAgain = true;
      return;
    }
    if (tell || answers.some((answer, i) => answer !== "queued" || !queued.has(items[i]!.id))) {
      submitting = true;
      updateSend();
      let notice = known;
      for (const [i, item] of items.entries()) {
        const answer = answers[i];
        // Clearing an earlier receipt can outlast the connection that
        // confirmed this one. Never restore a queue entry after forget().
        if (answer === "queued" && checkEra !== era) continue;
        // A receipt that could not be saved or cleared stays, and blocks Send.
        if (answer && replies(host).has(item)) notice = await applyAnswer(item, answer).catch(() => undefined) ?? notice;
        if (signal.aborted) return;
      }
      submitting = false;
      // "Sent" for an earlier reply must not replace what a later one was told.
      const shown = derived ? covered?.nodes[0] : receipt.firstChild;
      const other = !tell && notice === sent && !!shown && shown !== queuedLine && !unsettled();
      if (!other && viewer === session && (session.scopes & 7) === 7) conclude(notice ?? showHeld);
      updateSend();
    }
    recheck();
  }

  // A busy thread refreshes with each change, and each check asks about every
  // held reply. Space the checks by that number, so the lookups follow the
  // refreshes. The last refresh still gets its check.
  let askedAt = 0, nextCheck: ReturnType<typeof setTimeout> | undefined;
  function checkRefreshed() {
    const spacing = 400 * (held().length - 1);
    // A clock set back must not push the next check out with it.
    const wait = Math.min(spacing, askedAt + spacing - Date.now());
    if (wait <= 0) void checkDelivery();
    else nextCheck ??= setTimeout(() => {
      nextCheck = undefined;
      void checkDelivery();
    }, wait);
  }
  signal.addEventListener("abort", () => clearTimeout(nextCheck), { once: true });

  /** Send a new reply once its receipt is durable. */
  async function dispatch(item: Pending, assets?: Asset[]) {
    if (!same(item.thread) || submitting || resolving || !viewer || !replyable() || signal.aborted) return;
    submitting = true;
    line(undefined, "clock", "Sending…");
    updateSend();
    const settled = underWay(item);
    try {
      check(item.device === host.device && item.host === host.id);
      try {
        item.payloadHash = to64((await prepareReply(host, item, assets)).payloadHash);
        await replies(host).change(item, "hold", queued);
        if (assets) files!.held(item, assets);
      } catch (error) {
        if (!signal.aborted) {
          if (unsettled()) showHeld();
          else if (error instanceof PendingRepliesFull) line("fail", "alert",
            "This iPhone can’t hold more unfinished replies (128 KiB). Nothing was sent. Go back to see which threads have them, and try again when one has started or is resolved.");
          else line("fail", "alert", "Couldn’t save the reply on this iPhone. Nothing was sent. Your draft is still here.");
        }
        return;
      }
      activeDashboard?.receiptsChanged(host);
      const key = draftKey(item.thread);
      if (item.images) draftImages.get(key)?.clear();
      if (drafts.get(key) === item.text) setDraft(key, "");
      if (!signal.aborted && same(item.thread) && editor.value === item.text) {
        editor.value = "";
        fit();
      }
      updateSend();
      // The pending receipt is already durable. Commit the draft transition
      // before dispatch so even a lost reply cannot revive a sent draft.
      await saveLocal(host);
      if (signal.aborted) {
        if (!chosen) void carry(host, item);
        return;
      }
      const answer = viewer ? await ask(viewer, item, true) : "unsent";
      settled();
      if (answer) conclude(await applyAnswer(item, answer) ?? showHeld);
      if (chosen && !signal.aborted && !chosen.signal.aborted && (answer === "queued" || answer === "sent")) void load();
    } catch (error) {
      settled();
      // A reason for the images means the computer never took the turn.
      const reason = reasonIn(error);
      if (item.images && reason && !signal.aborted
        && await returned(item).catch(() => { storageFailure(); return false; })) {
        return conclude(() => line("fail", "alert", reason + " Nothing was sent."));
      }
      if (!signal.aborted && viewer && (viewer.scopes & 7) === 7) showHeld();
    } finally {
      settled();
      // The list, or this thread open again, did not count it while it was out.
      activeDashboard?.receiptsChanged(host);
      if (signal.aborted) replyCarried?.(item.thread);
      submitting = false;
      updateSend();
      recheck();
    }
  }

  /** Send what the composer holds: first its images, then the one turn. */
  async function submitReply(text: string) {
    const session = viewer;
    if (!session || !selected) return;
    pendingInitialPrompt = undefined;
    const { id, backend, title, machine } = selected;
    const thread: Thread = { id, backend, title, ...(remote && { remote, machine }) };
    // The choice on screen at the tap. The turn may end while images upload.
    // The owner then starts a turn with the reply.
    const steer = steerable() && choice === "steer";
    let images: StoredAttachment[] | undefined, assets: Asset[] | undefined;
    if (shots?.count) {
      const stop = new AbortController();
      const abort = () => stop.abort();
      signal.addEventListener("abort", abort, { once: true });
      submitting = true;
      const going = shots.list.map(() => 0);
      const native = fileAccess();
      const kind = native ? "attachments" : "images";
      let why = "The " + kind + " didn’t reach " + named() + ".";
      line(undefined, "clock", "Sending " + attachmentCount(shots.stored) + "…", button("Stop", abort));
      updateSend();
      try {
        // The model can change on the computer after the image was pasted.
        refusedImages = native ? undefined : await imageRefusal(session, { thread }, remote);
        stop.signal.throwIfAborted();
        if (refusedImages) {
          unsaid();
          return clearNotice();
        }
        // A new thread's images can still be on their way to this iPhone's
        // storage. A refused message comes back from there.
        await shots.saved().catch(error => {
          why = "The " + kind + " couldn’t be saved on this iPhone.";
          throw error;
        });
        stop.signal.throwIfAborted();
        if (native) {
          assets = await files!.stage(session, stop.signal, () => session === viewer && replyable() && fileAccess());
        } else for (const [i, { stored, bytes }] of shots.list.entries()) {
          check(stored && stored.type !== "application/octet-stream");
          await sendImage(session, { digest: imageBytes(stored.digest), type: stored.type, bytes: bytes! }, remote, stop.signal, sent => {
            going[i] = sent / stored.size;
            shots.progress(going);
          });
        }
        stop.signal.throwIfAborted();
        check(session === viewer && replyable() && (!native || fileAccess()));
        images = shots.stored;
      } catch (error) {
        if (signal.aborted) return;
        unsaid();
        if (stop.signal.aborted) line(undefined, "alert", "Stopped. Nothing was sent.");
        else line("fail", "alert", (reasonIn(error) || why)
          + " Nothing was sent, and your draft is still here.");
        return;
      } finally {
        signal.removeEventListener("abort", abort);
        submitting = false;
        shots.progress();
        updateSend();
        if (!images) recheck();
      }
    }
    void dispatch({ id: crypto.randomUUID(), created: Date.now(), text, ...(images && { images }), ...(steer && { steer }),
      ...(chosen ? { catalog: true, thread: { id, backend, title: "Thread", remote } } : { thread }),
      device: host.device, host: host.id }, assets);
  }

  function clearUpdate() {
    clearTimeout(update);
    update = undefined;
  }

  // Authored GitHub and GitLab paths can differ in case from the attachment.
  // Use the owner's spelling for the exact selector, never the link's.
  function attached(row: Awaited<ReturnType<typeof selectedRow>>, link: ReviewLink) {
    return attachedTo(work(host, row), link);
  }
  function attachedTo(row: Work, link: ReviewLink) {
    return row.reviews.find(pr => pr.provider === link.provider && pr.number === link.number
      && pr.org.toLowerCase() === link.org.toLowerCase() && pr.repo.toLowerCase() === link.repo.toLowerCase());
  }
  type Summary = Awaited<ReturnType<typeof selectedRow>>;
  let reviewSheet: { reads: AbortController; services: number; dialog: HTMLDialogElement; check: () => void; reconcile: (row: Summary) => void } | undefined;
  let opening: { session: Viewer; result: Promise<Summary> } | undefined;
  let inFlight: { session: Viewer; key: string; result: ReturnType<typeof selectedReview> } | undefined;
  function dismissReview() {
    const sheet = reviewSheet?.dialog;
    reviewSheet?.reads.abort();
    reviewSheet = undefined;
    sheet?.close();
    sheet?.remove();
  }
  signal.addEventListener("abort", dismissReview, { once: true });

  // Why this iPhone cannot open a localhost link right now, starting with
  // what no change of settings would fix.
  function linkBlocked(link: LoopbackLink) {
    if (link.port < 1024) return "Port " + link.port + " cannot open here. Ports start at 1024.";
    if (!viewer) return displayName(host) + " is not connected. Try again when it reconnects.";
    if ((viewer.scopes & 7) !== 7) return "This iPhone is paired as read only. Pair it with " + displayName(host) + " again and allow sending to open pages.";
    if (!viewer.links) return "Update PwrAgent on " + displayName(host) + " to open localhost links on this iPhone.";
    if (remote && (refused || ((access ?? 0) & 7) !== 7)) return named() + " does not let this iPhone send, so its pages cannot open here.";
  }

  let linkSheet: HTMLDialogElement | undefined;
  const dismissLink = () => linkSheet?.close();
  signal.addEventListener("abort", () => {
    detailContent.removeEventListener("click", openLocalhost);
    dismissLink();
    closeLocalhost();
  }, { once: true });
  const openLocalhost = (event: Event) => {
    const trigger = (event.target as Element).closest<HTMLElement>("button[data-localhost]");
    const link = trigger && loopbackLink(trigger.dataset.localhost!);
    if (!link || linkSheet || localhost || !selected || signal.aborted) return;
    const thread = selected;
    const sheet = linkSheet = element("dialog", "", "forge-sheet");
    const current = () => linkSheet === sheet && !signal.aborted;
    sheet.tabIndex = -1;
    sheet.setAttribute("aria-labelledby", "localhost-title");
    const grabber = element("div", "", "sheet-grabber");
    grabber.setAttribute("aria-hidden", "true");
    const heading = element("h2", new URL(link.url).host);
    heading.id = "localhost-title";
    const header = element("div", "", "row");
    header.append(heading, button("Done", dismissLink, "sheet-done"));
    const state = element("p", "");
    state.setAttribute("role", "status");
    const again = button("Try again", () => void open());
    sheet.append(grabber, header, state, again);
    bindSheetDismiss(sheet, { signal });
    sheet.onclose = () => {
      if (linkSheet === sheet) linkSheet = undefined;
      sheet.remove();
      if (!signal.aborted && trigger!.isConnected) trigger!.focus({ preventScroll: true });
    };
    const open = async () => {
      const blocked = linkBlocked(link);
      const session = viewer;
      again.hidden = true;
      if (blocked || !session) {
        state.textContent = blocked!;
        // Only a lost connection can mend while this sheet is open.
        again.hidden = !!session;
        return;
      }
      state.textContent = "Opening from " + named() + "…";
      const call = (params: ReturnType<typeof tuple>) => session.read("connect.link", params);
      try {
        const opened = await call(tuple("open", tuple(thread.id, thread.backend), link.protocol, link.host, link.port, remote));
        const number = opened.get(1) as number;
        if (!current()) return void call(tuple("close", number)).catch(() => {});
        const id = crypto.randomUUID();
        const native = (action: string) => (stream: number) => localhostPage(action, id, { stream: String(stream) });
        const page = new LinkPage(call, number, {
          write: (stream, data) => localhostPage("write", id, { stream: String(stream), data: to64(data) }),
          end: native("end"), reset: native("reset"),
        }, error => {
          // Keep the page's sheet up and say why it stopped. Done closes it.
          const detail = error instanceof ReadError && error.detail
            ? sanitizeUserVisibleErrorText(error.detail, peerId => activeDashboard?.machineName(host, peerId))
            : undefined;
          const message = detail
            || "The connection to " + named() + " ended. Tap the link again to reopen the page.";
          void localhostPage("fail", id, { message }).catch(() => {});
        });
        localhost = { id, page };
        try {
          await localhostPage("open", id, { url: link.url, computer: named() });
        } catch {
          closeLocalhost();
          throw new ReadError(WireErrorCode.ERR_INVALID_REQUEST, "This iPhone could not open the page.");
        }
        dismissLink();
      } catch (error) {
        if (!current()) return;
        const detail = error instanceof ReadError && error.detail
          ? sanitizeUserVisibleErrorText(error.detail, id => activeDashboard?.machineName(host, id))
          : undefined;
        state.textContent = detail || "Couldn’t open this page.";
        again.hidden = false;
      }
    };
    document.body.append(sheet);
    openModalDialog(sheet);
    void open();
  };
  detailContent.addEventListener("click", openLocalhost);

  const openReview: OpenReview = (link, url, trigger) => {
    const session = viewer;
    if (reviewSheet || !session || !selected || signal.aborted || !detailPane.contains(trigger)) return;
    const sheet = element("dialog", "", "forge-sheet");
    const thread = selected;
    const current = () => reviewSheet?.dialog === sheet && session === viewer && !signal.aborted;
    const reconcile = (row: Summary) => {
      if (current() && !attached(row, link)) {
        inFlight = undefined;
        dismissReview();
      }
    };
    let checking = false, again = false;
    // Subscription events include ordinary message activity. Recheck only
    // the attachment, even when the transcript is scrolled away from live.
    const checkAttachment = async () => {
      if (remote) return;
      if (checking) { again = true; return; }
      checking = true;
      try {
        do {
          again = false;
          const row = await selectedRow(session, thread, "summary");
          reconcile(row);
        } while (current() && again);
      } catch (error) {
        if (!current()) return;
        if (accessDenied(error)) return denyRead(error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED);
        dismissReview();
      } finally {
        checking = false;
      }
    };
    const services = () => reviewAccess(session, thread, behind());
    const reads = new AbortController();
    reviewSheet = { reads, services: services(), dialog: sheet, reconcile, check: () => void checkAttachment() };
    sheet.tabIndex = -1;
    sheet.setAttribute("aria-labelledby", "forge-title");
    const grabber = element("div", "", "sheet-grabber");
    grabber.setAttribute("aria-hidden", "true");
    const heading = element("h2", trigger.textContent!);
    heading.id = "forge-title";
    const close = button("Done", dismissReview, "sheet-done");
    const header = element("div", "", "row");
    header.append(heading, close);
    const body = element("section", "");
    const state = element("p", "");
    state.setAttribute("role", "status");
    const external = element("a", "Open on " + link.provider);
    external.href = url;
    external.rel = "noreferrer noopener";
    sheet.append(grabber, header, state, body, external);
    bindSheetDismiss(sheet, { signal });
    sheet.onclose = () => {
      reads.abort();
      if (reviewSheet?.dialog === sheet) reviewSheet = undefined;
      sheet.remove();
      if (!reviewSheet && !signal.aborted && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
    document.body.append(sheet);
    openModalDialog(sheet);
    // Another owner checks one exact attachment. Its listed row has the
    // owner's spelling, and no other row of that owner can be read here.
    const readRemote = async () => {
      const row = activeDashboard?.row(host, draftKey(thread));
      const canonical = row && attachedTo(row, link);
      if (!canonical || !remoteActions()) {
        state.textContent = "Open it on " + link.provider + " for its current status.";
        return;
      }
      state.textContent = "Checking with " + named() + "…";
      try {
        const result = await selectedReview(session, thread, canonical, remote);
        if (!current()) return;
        const pr = result && attached(result.row, link);
        if (!pr) {
          state.textContent = "Review unavailable in this thread.";
          return;
        }
        state.textContent = named() + " · " + checkedAt(result.observed);
        body.append(element("h1", pr.title), reviewFacts(pr));
        showReviewActions(body, host, thread, pr, session,
          () => current() && connected && !denied && !refused && !away && !forgotten.has(host) ? services() : 0,
          (action, data = "") => keep(host, action, data), !!result?.observed, reads.signal);
      } catch {
        // A refusal here covers this check only, never the open transcript.
        if (!current()) return;
        state.textContent = "Couldn’t load this review.";
        body.append(button("Try again", () => void read()));
      }
    };
    const read = async () => {
      if (!current()) return;
      body.replaceChildren();
      if (remote) return readRemote();
      state.textContent = (session.navigation ?? 0) >= 4 ? "Checking with the owner…" : "Reading saved review…";
      // A switch between chips can reuse the thread summary. Only the
      // still-open sheet may start a forge read, using the attached identity.
      const summary = opening?.session === session ? opening
        : { session, result: selectedRow(session, thread, "summary") };
      opening = summary;
      let pending: typeof inFlight;
      try {
        const row = await summary.result.finally(() => {
          if (opening === summary) opening = undefined;
        });
        if (!current()) return;
        const canonical = attached(row, link);
        if (!canonical) {
          state.textContent = "Review unavailable in this thread.";
          return;
        }
        const key = reviewKey(canonical);
        if (inFlight?.session === session && inFlight.key !== key) {
          state.textContent = "Another review is loading.";
          body.append(button("Try again", () => void read()));
          return;
        }
        pending = inFlight?.session === session ? inFlight : {
          session, key, result: (session.navigation ?? 0) >= 4 ? selectedReview(session, thread, canonical)
            : Promise.resolve({ row, observed: undefined }),
        };
        inFlight = pending;
        const result = await pending.result;
        if (!current()) return;
        const pr = result && attached(result.row, link);
        if (!pr) {
          state.textContent = "Review unavailable in this thread.";
          return;
        }
        state.textContent = displayName(host) + " · " + (result.observed
          ? checkedAt(result.observed) : "Saved review · Last check unknown");
        body.append(element("h1", pr.title), reviewFacts(pr));
        showReviewActions(body, host, thread, pr, session,
          () => current() && connected && !denied && !refused && !away && !forgotten.has(host) ? services() : 0,
          (action, data = "") => keep(host, action, data), !!result?.observed, reads.signal);
      } catch (error) {
        if (!current()) return;
        if (accessDenied(error)) return denyRead(error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED);
        state.textContent = "Couldn’t load this review.";
        body.append(button("Try again", () => void read()));
      } finally {
        if (inFlight === pending) inFlight = undefined;
      }
    };
    void read();
  };

  let threadSheet: HTMLDialogElement | undefined;
  const leadsTo = (chip: HTMLElement) => {
    const ref = parseThreadUrl(chip.dataset.thread!);
    return ref && activeDashboard?.linked(host, remote, ref);
  };
  // What keeps this iPhone from opening a linked thread, if anything does.
  function threadBlocked(found: ReturnType<typeof leadsTo>, machine: string) {
    if (!found) return "This iPhone is not connected to the computer that has this thread.";
    if (!found.backend) return "This thread is not in the list from " + machine + ".";
    if (found.remote && !activeDashboard?.remote(found.host, found.remote)?.access) {
      return "Update PwrAgent on " + machine + " and " + displayName(found.host) + " to open this thread here.";
    }
  }
  const machineOf = (found: ReturnType<typeof leadsTo>) => !found ? "" : found.remote
    ? activeDashboard!.machineName(found.host, found.remote) : displayName(found.host);
  const namedBy = (chip: HTMLElement, row: Work | undefined) => row?.title ?? chip.textContent!;

  function openLinked(chip: HTMLElement) {
    if (!selected || signal.aborted) return;
    const found = leadsTo(chip);
    const machine = machineOf(found);
    // The card says why a thread cannot open.
    if (!found?.backend || threadBlocked(found, machine)) return openCard(chip);
    const { threadId: id, messageId } = parseThreadUrl(chip.dataset.thread!)!;
    const thread: Thread = { id, backend: found.backend, title: namedBy(chip, found.row),
      ...(found.remote && { remote: found.remote, machine }) };
    const message = chip.closest<HTMLElement>("article");
    const top = detailContent.getBoundingClientRect().top;
    threadSheet?.close();
    if (route(found.host, thread) === expectedKey) {
      const node = messageId === undefined ? undefined : displayed.get(messageId)?.node;
      if (node) detailContent.scrollTop += node.getBoundingClientRect().top - top;
      return;
    }
    const at = message?.dataset.key === undefined ? undefined
      : { key: message.dataset.key, offset: message.getBoundingClientRect().top - top };
    connect(found.host, thread, undefined, undefined, undefined, undefined, {
      back: () => returnHere({ back: opens.back, at }),
      at: messageId === undefined ? undefined : { key: messageId, offset: 0 },
    });
  }

  function openCard(chip: HTMLElement) {
    if (!selected || threadSheet || signal.aborted) return;
    const found = leadsTo(chip);
    const machine = machineOf(found);
    const blocked = threadBlocked(found, machine);
    const sheet = threadSheet = element("dialog", "", "forge-sheet");
    sheet.tabIndex = -1;
    sheet.setAttribute("aria-labelledby", "thread-card-title");
    const grabber = element("div", "", "sheet-grabber");
    grabber.setAttribute("aria-hidden", "true");
    const header = element("div", "", "row");
    header.append(element("h2", "Thread"), button("Done", () => sheet.close(), "sheet-done"));
    const heading = element("h1", namedBy(chip, found?.row));
    heading.id = "thread-card-title";
    const state = element("p", blocked ?? "");
    state.setAttribute("role", "status");
    const body = element("section", "");
    const show = (row: Work) => {
      heading.textContent = row.title;
      body.replaceChildren(threadFacts(row, machine));
    };
    if (found?.row) show(found.row);
    else if (found) {
      const { summary, add } = factList();
      add("Computer", machine);
      body.append(summary);
    }
    sheet.append(grabber, header, heading, state, body);
    if (!blocked) sheet.append(button("Open thread", () => openLinked(chip), "primary"));
    bindSheetDismiss(sheet, { signal });
    sheet.onclose = () => {
      if (threadSheet === sheet) threadSheet = undefined;
      sheet.remove();
      if (!signal.aborted && chip.isConnected) chip.focus({ preventScroll: true });
    };
    document.body.append(sheet);
    openModalDialog(sheet);
    // Only a paired computer reads one exact row. Another owner's facts are
    // those of its listed row.
    const session = found && !found.remote ? found.host === host ? viewer : activeDashboard?.viewer(found.host) : undefined;
    if (blocked || !found?.backend || found.remote) return;
    if (!session) {
      state.textContent = machine + " is not connected.";
      return;
    }
    const { threadId: id } = parseThreadUrl(chip.dataset.thread!)!;
    state.textContent = "Checking with " + machine + "…";
    selectedRow(session, { id, backend: found.backend }, "summary").then(row => {
      if (threadSheet !== sheet) return;
      state.textContent = "";
      show(work(found.host, row));
    }, () => {
      // The thread may still open. Its own view reports a lasting refusal.
      if (threadSheet === sheet) state.textContent = "Couldn’t check this thread with " + machine + ".";
    });
  }
  bindThreadLinks(detailContent, signal, openCard, openLinked);
  signal.addEventListener("abort", () => threadSheet?.close(), { once: true });

  // An author can paste a link without a title. Use the listed one.
  function article({ key, role, origin, text, images }: Row, answer: boolean, partial = false) {
    const node = messageArticle(role, origin, text, answer, openReview, body => {
      for (const chip of body.querySelectorAll<HTMLElement>("[data-unnamed]")) {
        chip.textContent = namedBy(chip, leadsTo(chip)?.row);
      }
      if (role === "assistant") linkedFiles.dress(body);
      if (typeof images === "object") gallery.place(body, images);
      else if (images && role === "user") body.append(imageCount(images));
    }, !partial);
    node.dataset.key = key;
    return node;
  }
  const gallery = new Pictures(async (picture, size, stop, progress) => {
    if (!viewer || !selected) throw new Error("Disconnected");
    return readPicture(viewer, selected, picture, size, stop, progress);
  }, detailContent, chosen ? AbortSignal.any([signal, chosen.signal]) : signal);
  const linkedFiles = new ReplyFiles({
    blocked: () => !viewer ? displayName(host) + " is not connected. Try again when it reconnects."
      : viewer.connect < Pwf3ConnectVersion.files ? "Update PwrAgent on " + displayName(host) + " to open files on this iPhone."
      // The gateway keeps a computer beyond the dashboard to the older calls.
      : chosen ? "Files open only from the computers on your dashboard. " + named() + " is not one of them."
      : remote && (behind()?.version ?? 0) < Pwf3ConnectVersion.files ? "Update PwrAgent on " + named() + " to open its files on this iPhone."
      : undefined,
    read: async (path, stop, progress) => {
      if (!viewer || !selected) throw new Error("Disconnected");
      return readReplyFile(viewer, selected, path, stop, progress);
    },
    reason: error => error instanceof ReadError && error.detail
      ? sanitizeUserVisibleErrorText(error.detail, id => activeDashboard?.machineName(host, id)) : undefined,
    announce: text => toast(text, { warn: true }),
    hear: text => { document.getElementById("heard")!.textContent = text; },
    swift: (file, id, extra = {}) => window.webkit.messageHandlers.phone.postMessage({ file, id, ...extra }),
    base64: to64,
    textScale: () => textScale[preferences.current.text],
  }, detailContent, chosen ? AbortSignal.any([signal, chosen.signal]) : signal);

  // Times and steps belong to a message but depend on its neighbors, so one
  // pass draws them after the messages themselves are in place.
  function drawMarks() {
    const rows: { key: string; entry: MessageEntry }[] = [];
    for (const node of detailContent.children) {
      const key = (node as HTMLElement).dataset.key, entry = key === undefined ? undefined : displayed.get(key);
      if (entry?.node === node) rows.push({ key: key!, entry });
    }
    const marks = timeMarks(rows.map(({ entry }) => entry.row));
    for (const [i, { key, entry }] of rows.entries()) {
      const { node, row: { steps, at } } = entry, { above, below } = marks[i]!;
      let day = node.querySelector<HTMLElement>(":scope > .day");
      if (above && !day) node.prepend(day = element("p", "", "day"));
      else if (!above) day?.remove();
      if (above && day!.textContent !== above) day!.textContent = above;
      const of = steps && stepSummary(steps);
      if (entry.worked && entry.worked.of !== of) {
        entry.worked.node.remove();
        entry.worked = undefined;
      }
      if (steps && !entry.worked) {
        entry.worked = { of: of!, node: stepsBefore(steps, async () => {
          if (!viewer || !selected) throw new Error("Disconnected");
          return readSteps(viewer, selected, key);
        }) };
      }
      const worked = entry.worked?.node;
      if (worked && worked.parentNode !== node) {
        if (above) day!.after(worked);
        else node.prepend(worked);
      }
      const holder = node.querySelector<HTMLElement>(":scope > .bubble") ?? node;
      let time = holder.querySelector<HTMLElement>(":scope > time");
      if (below && !time) holder.append(time = element("time", ""));
      else if (!below) time?.remove();
      if (below && time!.textContent !== below) {
        time!.textContent = below;
        time!.setAttribute("datetime", new Date(at!).toISOString());
      }
    }
  }
  // Render a live entry exactly as a snapshot would render the same row.
  function render(key: string, entry: MessageEntry, partial = false) {
    const node = article(entry.row, entry.answer, partial);
    entry.node.replaceWith(node);
    entry.node = node;
    entry.streaming = false;
    entry.partial = partial;
  }
  /** `cut` when the connection ended before the answer did, so its last row can still be unfinished. */
  function settle(cut = false) {
    const last = copy.rows.at(-1)?.key;
    for (const [key, entry] of displayed) if (entry.streaming || entry.partial) render(key, entry, cut && entry.answer && key === last);
  }
  // Both snapshots and live appends can supersede an answer that is
  // still visible in a previously loaded page.
  function setLatestAnswer(entry: MessageEntry) {
    if (latestAnswer && latestAnswer !== entry) {
      latestAnswer.answer = false;
      render(latestAnswer.node.dataset.key!, latestAnswer);
    }
    latestAnswer = entry;
  }
  // Apply one pushed change in place. Returning false asks the viewer to
  // stop this binding and recover with a single coalesced snapshot read.
  function applyLive(change: LiveChange) {
    if (change.kind === "item") changedBytes = true;
    const follow = stick;
    if (change.kind === "turn") {
      // Turn boundaries complete every streamed message: render Markdown.
      settle();
      drawMarks();
      // A turn boundary is a reason to ask about the exact queued requests,
      // never proof that the owner took them.
      if (queued.size || submitting) void checkDelivery();
      // Each message is a turn of its own here. The time goes on with the next one.
      if (!change.fresh || !working) since = undefined;
      working = change.fresh;
      confirmed = Date.now();
      paintLink();
      drawDelivery();
      // The end of a turn is worth a write of its own.
      keepCopy(change.fresh ? 5000 : 0);
      return true;
    }
    const { id, role, text } = change;
    const origin = change.origin as string | undefined;
    let entry = displayed.get(id);
    if (change.fresh) {
      if (entry) return false;
      // Match the snapshot rule for the latest answer exactly.
      const row: Row = { key: id, role, origin, text };
      const answer = isAnswer(row);
      detailContent.querySelector(":scope > .empty-transcript")?.remove();
      // Whatever comes next, the thinking before it is over.
      for (const [key, old] of displayed) if (old.row.origin === "thinking") {
        displayed.delete(key);
        old.node.remove();
        if (recent?.before === key) recent.before = undefined;
      }
      // The answer above a new message is over too, as draw() sees it.
      if (latestAnswer?.partial && !latestAnswer.streaming) render(latestAnswer.node.dataset.key!, latestAnswer);
      if (recent) recent.before ??= id;
      copy.append(row);
      const node = article(row, answer, answer);
      // A pushed answer arrives as its first streamed bytes.
      const streaming = role !== "user" && !!node.querySelector(":scope > .message-body");
      node.classList.toggle("streaming", streaming);
      entry = { row, answer, node, streaming, partial: answer };
      displayed.set(id, entry);
      detailContent.append(node);
      if (answer) setLatestAnswer(entry);
    } else {
      if (!entry || entry.row.role !== role || entry.row.origin !== origin) return false;
      if (!text) return true;
      entry.row = copy.grow(id, text)!;
      const body = entry.node.querySelector(":scope > .message-body");
      if (role !== "user" && body) {
        // Append raw text while streaming. settle() renders the Markdown.
        entry.streaming = true;
        entry.node.classList.add("streaming");
        body.append(text);
      } else render(id, entry);
    }
    if (change.fresh || !entry.streaming) drawMarks();
    if (follow) toBottom();
    else {
      if (change.fresh) arrived++;
      else grew = true;
      updatePill();
    }
    confirmed = Date.now();
    // Streamed text is written every few seconds, never for each piece.
    keepCopy(5000);
    return true;
  }

  /** The rows on screen are a saved copy from here on. None of them goes. */
  function detach() {
    queuedEarlier = undefined;
    explicitEarlier = false;
    resumeEarlier = undefined;
    queuedRecovered = recoveryExhausted = false;
    queuedContinuation = false;
    dismissReview();
    // A cursor that blinks in a saved message would say that it is still coming.
    settle(true);
    copy.disconnect();
    // Only the computer knows what a turn does now.
    since = recent = undefined;
    retryPage = undefined;
    // The next connection may close a gap that this one left.
    closing = gapPages;
    climbing = false;
    draw();
  }

  /** This iPhone may not read them any more. */
  function clearPage() {
    dismissReview();
    threadSheet?.close();
    copy.restore([], false);
    confirmed = undrawn = undefined;
    displayed.clear();
    latestAnswer = undefined;
    retryPage = undefined;
    since = recent = undefined;
    detailContent.replaceChildren();
  }

  // Detail mode is a view choice, including after head updates and reconnects.
  const details = button("Load details", () => { if (!loading) { fullDetails = true; void load(undefined, true); } });
  const more = button("Earlier messages", () => askEarlier());
  more.setAttribute("aria-label", "Earlier messages");
  const historyControls = element("div", "", "history-controls");
  const historyNote = element("span", "", "history-note");
  const historyStart = element("span", "Start of thread", "history-start");
  historyStart.hidden = true;
  const historySaid = element("span", "", "visually-hidden");
  historySaid.setAttribute("role", "status");
  historyControls.append(more, historyStart, historyNote, historySaid);
  function paintEarlier(gesture: "idle" | "pulling" | "armed" = "idle") {
    hadEarlier ||= copy.earlier;
    const busy = explicitEarlier || queuedEarlier !== undefined || loading && readingOlder || owedOlder !== undefined;
    const offline = !viewer || away;
    const exhausted = !copy.earlier && hadEarlier;
    more.hidden = exhausted;
    historyStart.hidden = !exhausted;
    historyControls.setAttribute("aria-busy", String(busy));
    more.setAttribute("aria-disabled", String(busy || offline || exhausted));
    more.setAttribute("aria-label", earlierError ? "Try again, earlier messages" : "Earlier messages");
    more.textContent = exhausted ? "Start of thread" : busy ? "Loading…" : gesture === "armed" ? "Release to load"
      : gesture === "pulling" ? "Keep pulling" : earlierError ? "Try again" : "Earlier messages";
    historyNote.textContent = exhausted ? "" : offline ? "Loads when " + named() + " is back"
      : gesture !== "idle" ? "" : owedOlder ? named() + " is slow. Trying again" : busy ? ""
      : earlierResult || (document.activeElement === editor ? "Tap to load" : "Pull down or tap");
  }
  const focusHistory = () => paintEarlier();
  editor.addEventListener("focus", focusHistory);
  editor.addEventListener("blur", focusHistory);
  signal.addEventListener("abort", () => {
    editor.removeEventListener("focus", focusHistory);
    editor.removeEventListener("blur", focusHistory);
  }, { once: true });
  function askEarlier(recovered = false, continuation = false) {
    if (signal.aborted || denied || !viewer || away || explicitEarlier || queuedEarlier !== undefined || !copy.earlier) return;
    if (loading) {
      if (!readingOlder) { queuedEarlier = windowed; queuedRecovered = recovered; }
      paintEarlier();
      return;
    }
    // No cursor must never accidentally mean 'read the newest page'.
    if (copy.next === undefined) { paintEarlier(); return; }
    if (olderRetry.waitingForOwner) { paintEarlier(); return; }
    explicitEarlier = true;
    if (!recovered && !continuation) earlierReads = 0;
    earlierRecovered = recovered;
    recoveryExhausted = false;
    climbing = false;
    earlierError = false;
    earlierResult = "";
    if (!continuation) historySaid.textContent = "Loading earlier messages";
    paintEarlier();
    void load(copy.next);
  }
  pullEarlier(detailContent, signal,
    () => !!viewer && !away && !denied && copy.next !== undefined && (!loading || !readingOlder) && !explicitEarlier && queuedEarlier === undefined,
    paintEarlier, askEarlier);
  const signInNote = element("div", "", "notice sign-in");
  signInNote.append(element("p", "Sign in to Cloudflare to reach " + displayName(host) + " at " + host.hostname + "."),
    button("Sign in", () => {
      signInNote.remove();
      void dial(true);
    }, "primary"));

  /**
   * Show the copy's rows. Every row that did not change keeps its node, so
   * focus, an open detail and a selection survive, and nothing flashes. The
   * message in view stays where it is unless the person is at the bottom.
   */
  function draw(head = false) {
    const focusEarlier = document.activeElement === more;
    const anchor = stick ? undefined : inView(new Set(copy.rows.map(({ key }) => key)));
    const { scrollTop: top, scrollHeight: height } = detailContent;
    // Until all of a saved copy is drawn, this starts at its first drawn message.
    const from = Math.max(0, undrawn === undefined ? 0 : copy.rows.findIndex(({ key }) => key === undrawn));
    const first = displayed.size ? copy.rows[from]?.key : undefined, grown = !!first && !displayed.has(first);
    const last = copy.rows.findLastIndex(isAnswer);
    const nodes: HTMLElement[] = [], next = new Map<string, MessageEntry>();
    if ((copy.earlier || hadEarlier) && !from) nodes.push(historyControls);
    if (offerDetails) nodes.push(details);
    details.disabled = !viewer || away;
    paintEarlier();
    for (const [i, row] of copy.rows.entries()) {
      if (i < from) continue;
      if (row.gap) nodes.push(gapNote());
      const answer = i === last;
      // While the thread works, the computer may still be writing its last row.
      const partial = working && answer && i === copy.rows.length - 1;
      let entry = displayed.get(row.key);
      if (!entry || entry.answer !== answer || (head && (entry.streaming || entry.partial && !partial)) || !sameMessage(entry.row, row)) {
        entry = { row, answer, node: article(row, answer, partial), partial, worked: entry?.worked };
      } else entry.row = row;
      if (recent && recent.before === row.key) nodes.push(recent.node);
      next.set(row.key, entry);
      nodes.push(entry.node);
    }
    if (copy.rows.length || denied) opens.first = undefined;
    if (opens.first) nodes.push(opens.first);
    else if (!copy.rows.length && !copy.earlier && !offerDetails && confirmed !== undefined) nodes.push(element("p", "No messages yet.", "empty-transcript"));
    if (recent && !nodes.includes(recent.node)) nodes.push(recent.node);
    if (signInNote.isConnected) nodes.push(signInNote);
    displayed = next;
    latestAnswer = last < 0 ? undefined : next.get(copy.rows[last]!.key);
    const kept = new Set<Element>(nodes);
    for (const node of [...detailContent.children]) if (!kept.has(node)) node.remove();
    let at = detailContent.firstElementChild;
    for (const node of nodes) {
      if (at === node) at = at.nextElementSibling;
      else detailContent.insertBefore(node, at);
    }
    if (focusEarlier && !copy.earlier) {
      const first = displayed.values().next().value?.node;
      if (first) { first.tabIndex = -1; first.focus({ preventScroll: true }); }
    }
    drawMarks();
    if (stick) return toBottom();
    if (anchor) putAt(anchor);
    else detailContent.scrollTop = top + (grown ? detailContent.scrollHeight - height : 0);
    updatePill();
  }
  const isAnswer = ({ role, origin }: Row) => role === "assistant" && origin !== "automation";
  function putAt({ key, offset }: { key: string; offset: number }) {
    const node = displayed.get(key)?.node;
    if (node) detailContent.scrollTop += node.getBoundingClientRect().top - detailContent.getBoundingClientRect().top - offset;
  }
  /** Between two messages that are not known to follow each other. */
  function gapNote() {
    const note = element("div", "", "gap");
    note.setAttribute("role", "note");
    if (!viewer || away) note.append(element("span", "Messages are missing here. They load when " + named() + " is back."));
    else if (manualPages) note.append(button("Load missing messages", () => void load(copy.next)));
    else if (closing > 0) note.append(element("span", "Loading missing messages…"));
    else note.append(button("Load missing messages", () => {
      closing = gapPages;
      stalled = false;
      draw();
      readInView();
    }));
    return note;
  }

  /**
   * Read on above what the owner confirmed: to close a gap, to check saved
   * messages that are in view, and to reach what the person asked for.
   */
  function readInView() {
    // A head refresh can rotate the compact handle for the same position.
    // Keep the request for earlier messages within its operation family.
    if (owedOlder && !loading) {
      if (copy.next === undefined || owedOlder.compact !== windowed || !windowed && owedOlder.cursor !== copy.next) {
        owedOlder = undefined;
        olderRetry.reset();
        explicitEarlier = false;
        earlierError = false;
        earlierResult = "";
        historySaid.textContent = "";
        paintEarlier();
      } else {
        if (!olderRetry.pending) void load(copy.next);
        return;
      }
    }
    if (queuedEarlier !== undefined && !loading) {
      const compact = queuedEarlier;
      const recovered = queuedRecovered;
      const continuation = queuedContinuation;
      queuedEarlier = undefined;
      queuedRecovered = false;
      queuedContinuation = false;
      if (compact === windowed) askEarlier(recovered, continuation);
      else paintEarlier();
      return;
    }
    if (manualPages || loading || stalled || !viewer || away || copy.next === undefined || signal.aborted) return;
    const gap = closing > 0 && copy.rows.some(row => row.gap);
    const top = copy.fresh > 0 ? inView() : undefined;
    const unchecked = top && copy.rows.findIndex(row => row.key === top.key) < copy.fresh;
    if (!gap && !unchecked && !climbing) return;
    closing--;
    void load(copy.next);
  }

  /** Draw a saved copy from one message down, and then what is above it in steps. */
  function drawFrom(at: number) {
    undrawn = at > 0 ? copy.rows[at]!.key : undefined;
    draw();
    if (undrawn !== undefined) setTimeout(() => {
      if (signal.aborted || undrawn === undefined) return;
      drawFrom(copy.rows.findIndex(({ key }) => key === undrawn) - moreRows);
    }, 0);
  }

  const savedApplied = Promise.withResolvers<void>();

  /** Show what this iPhone saved, before and without any connection. */
  async function restore() {
    try {
      const found = await store?.read();
      if (found && !signal.aborted && !denied && !copy.rows.length && confirmed === undefined) {
        const { meta } = found;
        hadEarlier = meta.historyControls === true;
        copy.restore(found.items as Row[], meta.earlier === true);
        confirmed = meta.at;
        if (!viewer) replyScope = meta.replies === true;
        // A link can name the message to open at, and Back returns to one.
        const at = copy.rows.some(({ key }) => key === opens.at?.key) ? opens.at : undefined;
        place = at ?? (opens.at ? undefined : meta.place as typeof place);
        if (at) opens.at = undefined;
        stick = !place;
        // Its composer waits for this iPhone's own drafts, not for the owner.
        // What the person looks at comes first, however long the thread is.
        const seen = place && copy.rows.findIndex(({ key }) => key === place!.key);
        drawFrom(Math.min(seen === undefined || seen < 0 ? Infinity : seen - 10, copy.rows.length - firstRows));
        if (place) {
          putAt(place);
          updatePill();
        }
        paintLink();
      }
    } finally {
      savedApplied.resolve();
    }
    if (selected && !signal.aborted && !denied) await openDraft();
  }
  /** Open what this iPhone saved for the person. Each connection attempt tries again. */
  async function openDraft() {
    await Promise.all([loadLocal(host).catch(() => {}), savedApplied.promise]);
    // An empty composer over drafts that could not be read would save over them.
    if (signal.aborted || denied || !localReady.has(host)) return;
    openWatch?.();
    const text = selected ? drafts.get(draftKey(selected)) ?? "" : "";
    const hasDraft = Boolean(text || shots?.used);
    // Without a saved copy, the composer comes with the connection unless this
    // iPhone already holds an unsent draft for this thread.
    if (connected || (confirmed === undefined && !hasDraft)) return;
    if (confirmed === undefined && !viewer) replyScope = !remote || !refused && (access ?? 7) === 7;
    connected = true;
    editor.value = text;
    updateSend();
    fit();
    void shots?.load();
  }
  if (opens.first) detailContent.append(opens.first);
  const restored = restore();

  editor.oninput = () => {
    if (pendingInitialPrompt !== undefined) unsaid();
    pendingInitialPrompt = undefined;
    if (selected && route(host, selected) === expectedKey) changeDraft(host, draftKey(selected), editor.value);
    fit();
    updateSend();
  };
  returnSends(editor, () => send.click());
  send.onclick = () => {
    updateSend();
    const reason = blocker();
    if (reason === "empty") return editor.focus();
    // A file this iPhone would not open while locked may open now.
    if (reason === "reading") void shots?.load();
    // The model may have changed since. Ask again rather than insist.
    if (reason === "images") void askImages().catch(() => {});
    if (reason !== undefined || !viewer || !selected || route(host, selected) !== expectedKey) return pulse();
    void submitReply(editor.value);
  };
  if (shots) {
    let shown = shots.count;
    shots.changed = () => {
      if (signal.aborted) return;
      if (shots.converting || shots.count !== shown) pendingInitialPrompt = undefined;
      const first = !shown && shots.count;
      shown = shots.count;
      const pinned = nearBottom();
      if (first) void askImages().catch(() => {});
      else updateSend();
      if (pinned) detailContent.scrollTop = detailContent.scrollHeight;
    };
    editor.onpaste = chosen?.images === false ? null : event => void pasteImages(event, editor, shots, () => !signal.aborted && !editor.readOnly);
    replyImages.photos.onclick = () => void pickPhotos(shots, imagesNeedUpdate(host, viewer, remote, behind(), named()));
    replyFiles.bind(shots, () => !signal.aborted && !editor.readOnly && replyable() && fileAccess());
    const removed = shots.removed = id => files?.remove(viewer, id);
    signal.addEventListener("abort", () => { if (shots.removed === removed) shots.removed = undefined; }, { once: true });
  }

  // The summary and the transcript can finish in either order. A failure
  // of one must not request the other again. Never let a late refusal go
  // unnoticed, even when another history read has already started.
  let titleFlight: Promise<void> | undefined;
  async function readTitle(session: Viewer, thread: Thread) {
    const lifetime = connection.signal;
    const current = () => !signal.aborted && !lifetime.aborted && session === viewer && !denied;
    if (titleFlight) {
      await titleFlight;
      if (!current() || !titleChanged) return;
    }
    if (titleRetry.pending) return;
    titleChanged = false;
    const sheet = reviewSheet;
    const request = selectedRow(session, thread, sheet ? "summary" : "compact").then(row => {
      if (!current()) return;
      titleRetry.reset();
      sheet?.reconcile(row);
      const name = String(row.get(4) || "Untitled thread");
      if (name !== thread.title) {
        detailTitle.textContent = thread.title = name;
        keepCopy(5000);
        keepPlace();
      }
    }).catch(error => {
      if (!current()) return;
      if (sheet && sheet === reviewSheet) dismissReview();
      if (accessDenied(error)) return denyRead(error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED);
      if (!(error instanceof ReadError && wireRetryable[error.code as WireErrorCode])) return;
      titleRetry.schedule(() => {
        if (current()) void readTitle(session, thread);
      }, error.retry_after_ms);
    }).finally(() => {
      if (titleFlight === request) titleFlight = undefined;
    });
    titleFlight = request;
  }

  async function load(cursor?: Cursor, showDetails = false, retrying = false) {
    if (signal.aborted || !viewer || !selected || route(host, selected) !== expectedKey) return;
    if (loading) {
      // A second tap on the in-flight cursor must not reset paged history.
      if (!cursor) dirty = true;
      return;
    }
    // A tap can shorten our backoff, never the owner's retry delay.
    if ((cursor ? olderRetry : headRetry).waitingForOwner) return;
    if (cursor) {
      olderRetry.clear();
      owedOlder = undefined;
    } else {
      clearUpdate();
      headRetry.clear();
    }
    if (cursor && explicitEarlier) {
      if (earlierReads >= earlierReadLimit) {
        explicitEarlier = false;
        earlierResult = "Reached the page limit · Pull again";
        historySaid.textContent = earlierResult;
        paintEarlier();
        return;
      }
      earlierReads++;
    }
    readingOlder = !!cursor;
    loading = true;
    dirty = false;
    const version = ++revision;
    const thread = selected;
    const session = viewer;
    const compact = cursor ? windowed : !showDetails && !fullDetails && session.historyWindow && (!remote || !!behind()?.historyWindow);
    const access = () => {
      if (signal.aborted || revision !== version || session !== viewer || denied) return 0;
      if (!remote) return session.scopes;
      const target = behind();
      return target?.historyWindow ? target.access ?? 0 : 0;
    };
    function handleRefusal(error: unknown): never {
      if (version === revision && session === viewer && accessDenied(error)) {
        denyRead(!!remote || error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED);
      }
      throw error;
    }
    try {
      if (!cursor && !remote && (!retrying || titleChanged)) void readTitle(session, thread);
      // Render and bind the page as soon as it arrives. Its feed batches can
      // follow the reply before a slower title read finishes.
      const carries = remote ? behind()?.version ?? 0 : connectActivityVersion;
      const images = chosen?.images === false ? undefined : session.pictures && carries >= connectPictureVersion ? "name"
        : session.images && carries >= connectImageVersion ? "count" : undefined;
      if (compact && cursor instanceof Uint8Array) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
      // Rehash only a screen of displayed messages, never the composer,
      // attachments, other saved threads or any old provider cursor.
      const end = cursor ? copy.fresh : copy.rows.length;
      const savedRows = compact && end && (cursor || changedBytes || !windowed || link !== "live")
        ? copy.rows.slice(Math.max(0, end - windowBounds("compact").items), end)
          .map(({ key, role, text, origin }) => ({ key, role, text, origin }))
        : undefined;
      const page = await (compact
        ? session.readWindow(historyWindows, thread, typeof cursor === "string" ? cursor : undefined, access, savedRows)
        : readHistory(session, thread, cursor, images, takesSteer(session),
          session.activity && carries >= connectActivityVersion && images === "name", () => {
            if (signal.aborted || revision !== version || session !== viewer) return false;
            if (!cursor || !explicitEarlier) return true;
            if (earlierReads >= earlierReadLimit) return false;
            earlierReads++;
            return true;
          })).catch(handleRefusal);
      if (signal.aborted || revision !== version) return;
      if (!cursor) {
        working = page instanceof Map ? page.get(workingField) === true : page.working === true;
        unread = false;
      }
      away = false;
      if (cursor) olderRetry.reset();
      else headRetry.reset();
      const rows = page instanceof Map ? transcriptItems(page.get(1)) : [];
      await restored;
      if (signal.aborted || revision !== version) return;
      if (!cursor) attempts = 0;
      if (!cursor && checkingEarlier) {
        checkingEarlier = false;
        earlierResult = recoveryExhausted ? "Messages changed again · Try again" : "";
        earlierError = recoveryExhausted;
        historySaid.textContent = earlierResult || "Earlier messages are ready";
      }
      stalled = false;
      retryPage = undefined;
      const seen = new Set<string>(), fresh: Row[] = page instanceof Map ? [] : compactRows(page);
      for (const row of rows) {
        const key = String(row.get(1)), origin = row.get(4), images = row.get(6), at = row.get(7), steps = stepCount(row.get(8));
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push({ key, role: String(row.get(2)), text: String(row.get(3)),
          ...(typeof origin === "string" && { origin }),
          ...(Array.isArray(images) ? { images: pictures(key, images) } : typeof images === "number" && { images }),
          ...(at !== undefined && { at: Number(at) }), ...(steps && { steps }) });
      }
      const next = page instanceof Map ? page.get(2) as Cursor | undefined : page.before;
      const shown = new Set(displayed.keys()), above = copy.fresh;
      const requested = !!cursor && explicitEarlier;
      if (requested) {
        const resting = await restAtTop(detailContent, signal);
        if (signal.aborted || revision !== version) return;
        if (!resting) {
          explicitEarlier = false;
          earlierError = true;
          earlierResult = "Let scrolling settle, then try again";
          historySaid.textContent = earlierResult;
          return;
        }
        // A short page can be pinned to the bottom before the first prepend.
        stick = false;
      }
      if (cursor) copy.older(fresh, next);
      else {
        // Never send a continuation to a different operation family.
        if (windowed !== !!compact) copy.disconnect();
        offerDetails = windowed = !!compact;
        manualPages = windowed || fullDetails;
        changedBytes = false;
        const gaps = new Set(copy.rows.filter(({ gap }) => gap).map(({ key }) => key));
        copy.head(fresh, next, stick ? mostRows : undefined);
        // Recover only the explicit request that lost this operation family's
        // cursor. A second expiry waits for another deliberate pull or tap.
        if (resumeEarlier !== undefined) {
          const compact = resumeEarlier;
          resumeEarlier = undefined;
          if (compact === windowed && copy.next !== undefined) {
            queuedEarlier = windowed;
            queuedRecovered = true;
          }
        }
        // Follow a new gap to where the saved copy ends, within reason. A busy
        // thread must not start over at one that the person was asked about.
        if (copy.rows.some(({ key, gap }) => gap && !gaps.has(key))) closing = gapPages;
      }
      // The person asked for older messages. Saved ones above them come first.
      if (cursor && !above && fresh.some(({ key }) => !shown.has(key)) || copy.next === undefined) climbing = false;
      if (!unread) confirmed = Date.now();
      // The operator can move or focus a link while the owner is reading.
      // draw() measures immediately before it commits the response.
      if (!cursor && !stick && shown.size) arrived += fresh.filter(({ key }) => !shown.has(key)).length;
      if (!cursor) {
        const activity = (page instanceof Map ? page.get(activityField) : undefined) as ReadonlyMap<number, DetCbor> | undefined;
        const done = stepCount(activity?.get(2));
        const latest = stepRows(activity?.get(3)), started = activity?.get(1);
        since = started === undefined ? undefined : Number(started);
        recent = undefined;
        if (done) {
          recent = { node: element("div", "", "recent") };
          if (latest.length) recent.node.append(stepList(latest, done.count - latest.length));
          else recent.node.append(element("p", stepSummary(done), "steps-note"));
        }
      }
      if (!cursor && !dirty) {
        session.followThread(page, change =>
          !signal.aborted && session === viewer && selected === thread && !denied
          && applyLive(change));
      }
      const reconnected = link !== "live";
      paintLink("live");
      // A link can name a message that this iPhone had not saved.
      const landing = cursor ? undefined : opens.at;
      if (landing) opens.at = undefined;
      const lands = landing && stick && copy.rows.some(({ key }) => key === landing.key);
      if (lands) {
        stick = false;
        undrawn = undefined;
      }
      const addedEarlier = requested && fresh.some(({ key }) => !shown.has(key));
      const repeatedCursor = next === cursor || next instanceof Uint8Array && cursor instanceof Uint8Array
        && next.length === cursor.length && next.every((value, index) => value === cursor[index]);
      const continueEarlier = requested && !addedEarlier && copy.earlier && copy.next !== undefined
        && !repeatedCursor && earlierReads < earlierReadLimit;
      draw(!cursor);
      if (requested) {
        earlierResult = !copy.earlier ? "" : copy.fresh > 0 ? "Checked saved messages · " + copy.fresh + " left"
          : !addedEarlier ? "No new messages in that part · Pull again" : "";
        if (!addedEarlier && copy.earlier && !continueEarlier) earlierResult = "No new messages after " + earlierReads + (earlierReads === 1 ? " page" : " pages") + " · Pull again";
        explicitEarlier = false;
        if (continueEarlier) {
          queuedEarlier = windowed;
          queuedRecovered = earlierRecovered;
          queuedContinuation = true;
        } else {
          stalled = true;
          historySaid.textContent = !copy.earlier ? "Start of thread" : earlierResult || "Earlier messages loaded";
        }
        paintEarlier();
        stick = nearBottom();
      }
      if (lands) {
        putAt(landing);
        stick = nearBottom();
        updatePill();
      }
      // An image that the lost connection cut off can load now.
      if (reconnected) gallery.resume();
      // iOS can end a hidden app before a later write.
      // A bounded sweep persists at its final page, rather than each verified
      // page. Live updates and suspension retain their own existing writes.
      if (!continueEarlier) keepCopy(cursor && !document.hidden ? 5000 : 0);
      updateSend();
      if (replyable() && held().length) checkRefreshed();
      else if (replyable() && !dirty && !submitting && pendingInitialPrompt !== undefined) {
        const text = pendingInitialPrompt;
        pendingInitialPrompt = undefined;
        // A draft whose images cannot go stays in the composer, with the reason.
        if ((text || shots?.count) && !blocker()) void submitReply(text);
        else unsaid();
      }
      if (problem) {
        line("fail", "alert", problem);
        problem = undefined;
      }
      if (!cursor) void refreshDetailTodos(session);
    } catch (error) {
      // A failed read never blocks a reply. The status says what failed.
      if (!signal.aborted && version === revision) {
        const code = error instanceof ReadError ? error.code : undefined;
        if (chosen && lostComputer(error)) {
          return activeDashboard?.catalog.clear(chosen);
        }
        const expired = code === WireErrorCode.ERR_CURSOR_EXPIRED;
        const limit = !!cursor && explicitEarlier && earlierReads >= earlierReadLimit;
        if (cursor && expired) checkingEarlier = true;
        if (cursor && explicitEarlier) {
          if (expired) {
            if (!earlierRecovered && !limit) resumeEarlier = !!compact;
            else recoveryExhausted = true;
          }
          explicitEarlier = !limit && (code === WireErrorCode.ERR_DEADLINE_EXCEEDED
            || code === WireErrorCode.ERR_OVERLOADED_BUSY || code === WireErrorCode.ERR_RATE_LIMITED);
          earlierError = !expired;
          earlierResult = expired ? "Checking the newest messages first" : "Couldn’t load earlier messages";
          historySaid.textContent = earlierResult;
        }
        retryPage = expired ? undefined : cursor;
        if (expired && cursor) copy.expire();
        const earlier = cursor && !limit && (code === WireErrorCode.ERR_DEADLINE_EXCEEDED
          || code === WireErrorCode.ERR_OVERLOADED_BUSY || code === WireErrorCode.ERR_RATE_LIMITED);
        if (cursor && !earlier && !expired) keepCopy(5000);
        if (!earlier) {
          closing = 0;
          climbing = false;
        }
        stalled = true;
        // The thread changed and could not say how. Only the list knows now.
        if (!cursor) unread = true;
        const kept = confirmed === undefined ? "" : " · Saved copy from " + savedAt(confirmed);
        const transient = earlier || expired || !cursor && code !== undefined && wireRetryable[code as WireErrorCode];
        // An older page cannot replace an outstanding head error, even
        // temporarily. Its retry can finish without rechecking the head.
        if (!cursor || !unread) say((transient ? "Catching up…"
          : code === WireErrorCode.ERR_ITEM_TOO_LARGE ? "Message too large · Update the owning computer"
          : "Couldn’t load these messages · Try again") + kept);
        paintTurn();
        if (compact && !cursor && code === WireErrorCode.ERR_PROFILE_UNSUPPORTED) offerDetails = true;
        if (offerDetails || copy.rows.some(row => row.gap)) draw();
        if (error instanceof ReadError) {
          const offline = !!remote && error.code === WireErrorCode.ERR_PEER_OFFLINE;
          if (earlier) {
            owedOlder = { cursor, compact: !!compact };
            olderRetry.schedule(readInView, error.retry_after_ms);
          } else if (offline || transient) ownerAway(offline, showDetails, error.retry_after_ms);
        }
      }
    } finally {
      if (version === revision) {
        loading = false;
        paintEarlier();
        const again = dirty;
        if (queuedEarlier !== undefined) readInView();
        if (again) changed();
        else if (!loading) readInView();
      }
    }
  }

  function changed() {
    titleChanged = true;
    // A pending summary may predate an attachment change. Stop sharing it
    // immediately, even when transcript refresh is deferred or coalesced.
    opening = undefined;
    // A grant downgrade shows the read-only bar at once, before any reread.
    if (viewer && !replyable()) {
      forget();
      if (!remote || !held().length) clearLine();
      else if (!submitting) showHeld();
    }
    updateSend();
    if (loading) { dirty = true; return; }
    // The pending head retry already includes these changes.
    if (headRetry.pending && !away) return;
    // Coalesce from the first event. A busy owner may never be quiet for 400 ms.
    // The resync keeps the reader's position, so it runs even when scrolled up.
    if (update !== undefined) return;
    update = setTimeout(() => {
      update = undefined;
      settings?.changed();
      void load();
    }, 400);
  }
  // The pill only scrolls. It never gates or triggers a read.
  latest.onclick = toBottom;
  refresh.onclick = () => {
    if (!loading) void load(unread ? undefined : retryPage);
    else if (readingOlder) dirty = true;
  };
  function denyRead(threadOnly = false, update?: string) {
    if (denied || signal.aborted) return;
    denied = true;
    if (chosen) {
      activeDashboard?.catalog.clear(chosen);
      threadOnly = true;
      update ??= "This computer is unavailable. Check Other computers again.";
    }
    dropWindows(host, threadOnly ? remote : undefined);
    strip?.clear();
    // It said that this iPhone may not read this. An old build said nothing.
    if (!update) void (threadOnly && selected ? saved.drop(host, remote, draftKey(selected)) : saved.drop(host));
    const purgedThread = threadOnly && selected ? route(host, selected) : undefined;
    // Another owner's summary does not need access to its messages. Its
    // gateway withdraws the row itself when this phone may not list it.
    if (!threadOnly || !remote) {
      dashboard.purge(host, purgedThread);
      activeDashboard?.purge(host, purgedThread);
    }
    clearUpdate();
    clearTimeout(retry);
    clearReadRetries();
    revision++;
    dirty = false;
    refresh.hidden = latest.hidden = watchButton.hidden = true;
    clearLine();
    updateSend();
    clearPage();
    detailTitle.textContent = threadOnly && !chosen ? named() : displayName(host);
    say(update ?? (threadOnly ? "No access to this thread" : displayName(host) + " removed access"));
    // A thread refusal still permits local recovery. No network actions remain.
    forget();
    if (threadOnly && held().length && viewer && (viewer.scopes & 7) === 7) showHeld();
    if (shared) connection.abort();
    else viewer?.close();
    viewer = undefined;
  }
  // This phone still reaches the gateway. Only the thread's owner is away, so
  // keep the session and read again. One read is in flight at a time.
  function ownerAway(offline: boolean, showDetails: boolean, hint = 0) {
    if (offline) {
      away = true;
      forget();
      revision++;
      loading = false;
      latest.hidden = true;
      working = false;
      detach();
      paintLink("away");
      updateSend();
      drawDetailTodos();
    }
    headRetry.schedule(() => void load(undefined, showDetails, true), hint);
  }
  if (remote) {
    let acting = remoteActions();
    let shownName = named();
    const follow = (changedHost: Computer) => {
      const owner = changedHost === host ? activeDashboard?.remote(host, remote) : undefined;
      const next = owner ? owner.access ?? 0 : access;
      const nextName = named();
      const nameChanged = nextName !== shownName;
      shownName = nextName;
      const acts = remoteActions();
      if (acts && !acting && viewer) void refreshDetailTodos(viewer);
      acting = acts;
      if (signal.aborted) return;
      if (nameChanged && !denied) {
        paintLink();
        updateSend();
      }
      // Services such as a terminal can change independently of reply access.
      tools?.update();
      settings?.update();
      if (reviewSheet && selected && viewer && reviewSheet.services !== reviewAccess(viewer, selected, behind())) dismissReview();
      if (owner?.state === "included" && !owner.access && activeDashboard?.viewer(host)?.routing) return denyRead(true);
      if (!owner || next === access && !refused) return;
      const before = replyable();
      access = next;
      refused = false;
      if (replyable() === before) return;
      if (viewer) void refreshDetailTodos(viewer);
      // An answer from before the change says nothing about the queue now.
      forget();
      if (held().length && !submitting) showHeld();
      if (!away) void checkDelivery();
      if (!viewer || denied || away) return updateSend();
      paintLink();
      updateSend();
    };
    remoteAccessChanged = follow;
    signal.addEventListener("abort", () => { if (remoteAccessChanged === follow) remoteAccessChanged = undefined; }, { once: true });
  }
  // Coming back to the app, and a change of network, are each worth one
  // prompt try before the usual wait.
  let suspended = false, prompt = 0;
  function redial() {
    if (signal.aborted || denied || document.hidden) return;
    clearTimeout(retry);
    retry = undefined;
    void dial();
  }
  function wake() {
    if (signal.aborted || document.hidden || suspended) return;
    if (!viewer) {
      if (!pairing) attempts = dials = 0;
      if (retry !== undefined) redial();
      return;
    }
    prompt = Date.now();
    viewer.checkLiveness();
    headRetry.wake();
    olderRetry.wake();
    titleRetry.wake();
  }
  window.addEventListener("online", wake);
  window.addEventListener("pwragent-network-change", wake);
  signal.addEventListener("abort", () => {
    window.removeEventListener("online", wake);
    window.removeEventListener("pwragent-network-change", wake);
  }, { once: true });
  openView = {
    place: () => selected && !pairing && !chosen ? { thread: { host: host.id, thread: selected, returnTo: returnTo && "reviewKey" in returnTo ? savedReturn(returnTo) : undefined } } : {},
    hide() { tools?.hide(); settings?.hide(); keepCopy(0); },
    leave() { tools?.hide(); settings?.hide(); keepCopy(0); },
    suspend() {
      if (suspended || denied) return;
      suspended = true;
      connection.abort();
      offline();
    },
    resume() {
      tools?.resume();
      settings?.resume();
      if (!suspended) return wake();
      suspended = false;
      attempts = dials = 0;
      redial();
    },
  };
  keepPlace();
  function offline() {
    // A failed Keychain read can close the socket and also reject dial().
    if (signal.aborted || denied || retry !== undefined) return;
    clearUpdate();
    clearReadRetries();
    titleFlight = undefined;
    loading = dirty = false;
    away = working = false;
    revision++;
    viewer = undefined;
    // The queue can move while this iPhone is away. Ask again before sending more.
    forget();
    refresh.hidden = latest.hidden = true;
    // Keep the composer and its draft. The line says the reply waits.
    clearLine();
    updateSend();
    drawDetailTodos();
    if (!pairing) detach();
    // Reconnecting recovers an outstanding receipt without submitting again.
    if (pairing) say(isTailnetTeam(host.team) && dials === 0 ? "Not connected over Tailscale — retrying…" : "Waiting for approval…");
    else paintLink("offline");
    if (suspended || shared) return;
    const soon = Date.now() - prompt < 4000;
    prompt = 0;
    dialIn(pairing ? 1500 : soon ? 0 : Math.min(30000, 1000 * 2 ** Math.min(5, Math.max(0, attempts - 1))));
  }
  function dialIn(ms: number) {
    retry = setTimeout(() => {
      // Nobody looks, and iOS ends what opens now. Coming back dials.
      if (outside()) return;
      retry = undefined;
      void dial();
    }, ms);
  }
  function signInRequired() {
    if (signal.aborted) return;
    if (isTailnetTeam(host.team)) {
      say("Not connected over Tailscale" + (confirmed === undefined ? "" : " · Saved copy from " + savedAt(confirmed)));
      return;
    }
    say("Cloudflare sign-in required" + (confirmed === undefined ? "" : " · Saved copy from " + savedAt(confirmed)));
    detailContent.append(signInNote);
    if (stick) toBottom();
  }
  async function readSelection(own: AbortController, opened: Viewer) {
    if (!selected) return;
    // The store keeps the receipt of a submission around this read. The stored
    // copy can predate its write or its clearing, and never replaces it.
    const busy = submitting;
    await Promise.all([loadLocal(host), readPending(host), restored]);
    if (own.signal.aborted || viewer !== opened) return;
    if (held().length) pendingInitialPrompt = undefined;
    // A reply tapped during the read is still sending and shows its own line.
    if (held().length && (busy || !submitting) && (viewer.scopes & 7) === 7) showHeld();
    dials = 0;
    refresh.hidden = false;
    paintLink("reading");
    editor.value = drafts.get(draftKey(selected)) ?? "";
    // The composer does not wait for the transcript read.
    connected = true;
    updateSend();
    fit();
    void load();
    if (shots?.count) {
      void shots.load();
      void askImages().catch(() => {});
    }
  }

  function observeRoute(state: ReturnType<ViewerRoute<Viewer>["state"]>) {
    if (!shared || signal.aborted || denied) return;
    if (chosen && (state.kind !== "ready" || state.viewer !== chosen.viewer)) return denyRead(true);
    if (state.kind === "removed") return denyRead();
    if (suspended) return;
    if (state.kind === "legacy") {
      // A pre-dashboard peer dedicates the live subscription to the lens.
      shared = undefined;
      void dial();
      return;
    }
    if (state.kind !== "ready") {
      connection.abort();
      if (viewer || state.kind === "offline") offline();
      if (state.kind === "signin") signInRequired();
      if (state.kind === "connecting") {
        // Protected data can become available before the next handshake.
        void openDraft();
        paintLink("connecting");
      }
      return;
    }
    const opened = state.viewer;
    if (viewer === opened) return;
    connection.abort();
    clearTimeout(retry);
    retry = undefined;
    const own = connection = new AbortController();
    if ((opened.scopes & 3) !== 3) return denyRead();
    if (remote && !opened.routing) return denyRead(true, "Update PwrAgent on " + displayName(host) + " to open this thread");
    const owner = behind();
    if (owner?.state === "included" && !owner.access) return denyRead(true);
    if (remote) access = owner?.access ?? 0;
    viewer = opened;
    signInNote.remove();
    opened.focusThread(own.signal, changed, scopes => {
      if (chosen || (scopes & 3) !== 3) denyRead();
      else changed();
    }, !!chosen);
    void readSelection(own, opened).catch(() => {
      if (own.signal.aborted || viewer !== opened) return;
      connection.abort();
      offline();
      // Protected local storage can be briefly unavailable after waking.
      // Retry this view without redialling the healthy gateway.
      dialIn(2000);
    });
  }
  // Until the computer's owner approves it, a new iPhone is also not known there.
  const removed = (socket: PhoneSocket) => socket.removed && !pairing;
  async function dial(interactive = false) {
    if (signal.aborted) return;
    if (shared) {
      if (interactive) activeDashboard?.signIn(host);
      else observeRoute(shared.state());
      return;
    }
    if (pairing && Date.now() >= pairing.expires) {
      detailStatus.textContent = "Pairing expired. Scan a new code.";
      return;
    }
    if (!host.team) {
      detailStatus.textContent = "This link needs Cloudflare Access. Forget this computer and pair again.";
      return;
    }
    // Signing in can overtake a try that is still on its way, or one that waits.
    clearTimeout(retry);
    retry = undefined;
    attempts++;
    connection.abort();
    const own = connection = new AbortController();
    const socket = new PhoneSocket(host, own.signal);
    try {
      const key = await vault("public", host.id);
      check(token(key) === host.device);
      if (own.signal.aborted) return;
      if (selected) void openDraft();
      if (confirmed === undefined) say("Connecting…");
      else paintLink("connecting");
      if (interactive) signingIn = own.signal;
      const ready = await socket.open(interactive, !!pairing).finally(() => {
        if (signingIn === own.signal) signingIn = undefined;
      });
      if (own.signal.aborted) return;
      if (!ready) {
        socket.close();
        if (isTailnetTeam(host.team)) {
          offline();
          return;
        }
        signInRequired();
        const wait = pairing || interactive ? undefined : ways.askAgain(host.id);
        if (wait !== undefined) dialIn(wait);
        return;
      }
      if (pairing && Date.now() >= pairing.expires) {
        socket.close();
        detailStatus.textContent = "Pairing expired. Scan a new code.";
        return;
      }
      const identity: PhoneIdentity = {
        socket,
        key: from64(key),
        sign: async data => from64(await vault("sign", host.id, to64(data))),
        pairingNonce: dials++ % 4 === 0 ? pairing?.nonce : undefined,
      };
      if (own.signal.aborted) return;
      const opened = await openViewer(host, identity, own.signal, changed, reason => {
        if (accessDenied(reason) || removed(socket)) denyRead();
        else offline();
      }, scopes => {
        if ((scopes & 3) !== 3) denyRead();
        else changed();
      });
      socket.ready();
      if (own.signal.aborted || denied) return;
      viewer = opened;
      signInNote.remove();
      if ((viewer.scopes & 3) !== 3) return denyRead();
      if (remote && !viewer.routing) {
        return denyRead(true, "Update PwrAgent on " + displayName(host) + " to open this thread");
      }
      let pairedNow = false;
      if (pairing) {
        await remember([...computers.filter(item => item.id !== host.id), host]);
        if (own.signal.aborted) return;
        pairing = undefined;
        pairedNow = true;
      }
      if (!selected) {
        if (!pairedNow && activeDashboard && !activeDashboard.signal.aborted) {
          activeDashboard.reconnect(host);
          popView();
          return;
        }
        tab = "Threads";
        scope = "All";
        filter = "";
        home();
        return;
      }
      await readSelection(own, opened);
    } catch {
      const refused = removed(socket);
      socket.close();
      if (own.signal.aborted) return;
      if (refused) denyRead();
      else if (interactive && dials === 0 && !isTailnetTeam(host.team)) signInRequired();
      else offline();
    }
  }
  if (selected) paintLink("connecting");
  else say("Connecting…");
  if (chosen) {
    chosen.signal.addEventListener("abort", () => {
      if (!signal.aborted) denyRead(true, "Connection changed. Check Other computers again.");
    }, { signal });
  }
  if (shared) {
    shared.observe(signal, observeRoute);
  } else void dial(!selected);
}

let away: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
/** The person left the app. The system's sign-in sheet hides the page too, and is not that. */
function outside() { return !!away; }
// A call has a line of its own, because the list and an open thread drop theirs
// when the app leaves the screen.
function voiceComputer() {
  const chosen = preferences.current.voiceComputer;
  const best = callComputer(computers.map(host => {
    const viewer = activeDashboard?.viewer(host);
    return { host, id: host.id, connected: !!viewer, voice: !!viewer?.voice, carries: activeDashboard?.gateway(host).carries ?? 0 };
  }), chosen?.id);
  if (!best) return chosen ? (chosen.name || "That computer") + " is not paired. Choose a computer in Settings → Voice."
    : "Pair a computer first.";
  if (best.connected && !best.voice) return "Update PwrAgent on " + displayName(best.host) + " to use voice.";
  return best.host;
}

const voice = new VoiceScreen({
  returnSends,
  computer: voiceComputer,
  hostChanged: () => activeDashboard?.voiceHostChanged(),
  name: displayName,
  instance: host => activeDashboard?.gateway(host).id ?? host.id,
  async dial(host, signal, lost) {
    if (!host.team) throw new VoiceBlocked("Forget " + displayName(host) + " and pair it again to use voice.");
    const socket = new PhoneSocket(host, signal);
    try {
      const key = await vault("public", host.id);
      check(token(key) === host.device);
      if (!await socket.open(false)) throw new VoiceBlocked("Sign in to " + displayName(host) + " first. Open it from the list of computers.");
      const viewer = await openViewer(host, { socket, key: from64(key), sign: async data => from64(await vault("sign", host.id, to64(data))) },
        signal, () => {}, lost);
      socket.ready();
      return { ...voiceLine(viewer, remote => activeDashboard?.remote(host, remote)?.version), way: () => socket.way };
    } catch (error) {
      socket.close();
      throw error;
    }
  },
  openThread(host, { owner, backend, threadId, title: name, computer }) {
    const found = activeDashboard?.linked(host, undefined, { threadId, backend: backend as ThreadLinkRef["backend"], ...(owner && { instanceId: owner }) });
    if (!found) return "This iPhone isn’t connected to " + computer + " now.";
    if (found.remote && !activeDashboard!.remote(found.host, found.remote)?.access) return "Update PwrAgent on " + computer + " to open its threads here.";
    connect(found.host, { id: threadId, backend, title: name, ...(found.remote && { remote: found.remote, machine: computer }) });
  },
  openTodo(host, { owner }, item) {
    activeDashboard?.openInbox({ owner: owner ?? activeDashboard.gateway(host).id, item, answers: new Map() });
  },
  approvals: voiceApprovals,
  alwaysLaunch: () => launchPermission.always,
  rememberLaunch: () => launchPermission.allow(),
  launchChanged: () => activeDashboard?.launchChanged(),
}, action => window.webkit.messageHandlers.phone.postMessage({ voice: action }));

document.addEventListener("visibilitychange", () => {
  if (startup !== "ready") {
    if (document.hidden) clearTimeout(startupTimer);
    else window.storageAvailable();
    return;
  }
  if (document.hidden) {
    // The system sign-in sheet can briefly background the bundled page.
    if (away || (signingIn && !signingIn.aborted)) return;
    // iOS can end the app at any moment from here on, without another event.
    // What is on screen stays there for the return, and is saved for a start.
    flushDrafts();
    keepPlace();
    openView?.hide?.();
    void saved.flush();
    dashboardSupervisor?.hide();
    away = { at: Date.now(), timer: setTimeout(() => {
      historyWindows.clear();
      openView?.suspend?.();
    }, hiddenGrace) };
    return;
  }
  if (away) {
    const elapsed = Date.now() - away.at;
    clearTimeout(away.timer);
    away = undefined;
    if (elapsed < 0 || elapsed >= hiddenGrace) {
      historyWindows.clear();
      openView?.suspend?.();
      // The person may have turned the other way on meanwhile.
      ways.clear();
    }
    openView?.resume?.();
    // Storage was closed while the iPhone was locked.
    void saved.flush();
  }
  // The person can have changed the iPhone's own text size meanwhile.
  applyTextSize(preferences.current.text);
  activeDashboard?.refreshAges();
  dashboardSupervisor?.resume();
});

void start();
