export const Pwf3ProfileId = {
  NAVIGATION: 1, THREADS_CORE: 2, THREAD_TODOS: 3, THREAD_DEPENDENCIES: 4,
  WORKSPACE_GIT: 5, SCHEDULED_ACTIONS: 6, MESSAGING: 7, FACTORY: 8,
  RESEARCH: 9, REALTIME_PTY: 10, REALTIME_TCP: 11, RESOURCE_CHECKOUTS: 12, CONNECT: 13,
} as const;
export type Pwf3ProfileId = typeof Pwf3ProfileId[keyof typeof Pwf3ProfileId];

export const Pwf3ConnectVersion = {
  threads: 5, actions: 7, link: 8, images: 9, launch: 10, inbox: 11, steer: 12, pictures: 13, activity: 14, voice: 15, reopen: 16,
  viewer: 17, starts: 18, voiceEnding: 19, factoryFeed: 20, review: 21, admission: 22, phoneRelay: 23, placement: 24, computers: 25,
  factoryBoard: 26,
  voiceLaunch: 27,
  files: 28,
  voiceText: 29,
  threadSettings: 30,
} as const;
export const PWF3_CONNECT_NAVIGATION_VERSION = 5;
export const PWF3_GIT_WORKSPACE_VERSION = 2;
export const PWF3_VOICE_MERGE_VERSION = 3;
export const PWF3_GIT_REVIEW_VERSION = 4;

export const PWF3_LENS_RANGE_VERSION = 12;
export const PWF3_MCP_AUTHORIZATION_FAILURES_VERSION = 13;
export const PWF3_SHORT_LIVED_SERVERS_VERSION = 14;
export const PWF3_LAUNCH_ORIGIN_VERSION = 15;
export const PWF3_EARLIER_TURNS_VERSION = 16;
export const PWF3_THREAD_LIST_WATCH_VERSION = 17;
export const PWF3_PIN_PAGE_VERSION = 18;
export const PWF3_SCHEDULED_RETURN_VERSION = 19;
export const PWF3_WINDOW_SUMMARY_VERSION = 20;
export const PWF3_VISUALIZATION_PREVIEW_VERSION = 21;
export const PWF3_VISUALIZATION_SNAPSHOT_VERSION = 22;
export const PWF3_USAGE_TIMELINE_VERSION = 23;
export const PWF3_MCP_EVENT_DISCOVERY_VERSION = 24;
export const PWF3_REVIEW_CONTINUATION_VERSION = 25;
export const PWF3_WINDOW_MESSAGE_ORIGIN_VERSION = 26;
export const PWF3_LINK_REFUSAL_VERSION = 4;

// A scope names the legs on which the requirement applies. In particular,
// voice is never an owner operation, even on a desktop link carrying v18.
export const pwf3ProfileLegs = {
  common: ["desktop", "viewer", "relay", "local", "gateway", "services"],
  desktop: ["desktop"],
  services: ["desktop", "services"],
  inventory: ["relay", "local", "gateway", "services"],
  local: ["local", "gateway", "services"],
  todos: ["desktop", "local", "gateway", "services"],
  routed: ["desktop", "gateway", "services"],
  gateway: ["gateway", "services"],
} as const;
type Leg = typeof pwf3ProfileLegs[keyof typeof pwf3ProfileLegs][number];
type Revision = readonly [version: number, scope: keyof typeof pwf3ProfileLegs, change: string, ...more: string[]];

const C = Pwf3ConnectVersion;
export const pwf3ProfileHistory = {
  NAVIGATION: [
    [1, "common", "collections"],
    [2, "common", "summaries"],
    [3, "inventory", "ownerName"],
    [4, "local", "exactReview"],
    [PWF3_CONNECT_NAVIGATION_VERSION, "local", "launchRoots", "inspectTodo"],
  ],
  THREADS_CORE: [
    [1, "common", "threads"],
    [2, "services", "resources"],
    [3, "desktop", "durableFiles"],
    [4, "desktop", "desktopHistory"],
    [5, "desktop", "ownerOperations", "ownerEvents", "ownerSearch"],
    [6, "desktop", "fullAccess"],
    [7, "desktop", "messagingOrigin"],
    [8, "desktop", "scheduledContacts"],
    [9, "desktop", "dependencyWatch"],
    [10, "desktop", "contactRefusal"],
    [11, "desktop", "mergeMethods", "viewerOperations"],
    [PWF3_LENS_RANGE_VERSION, "desktop", "lensRange"],
    [PWF3_MCP_AUTHORIZATION_FAILURES_VERSION, "desktop", "mcpFailures"],
    [PWF3_SHORT_LIVED_SERVERS_VERSION, "desktop", "shortLivedServers"],
    [PWF3_LAUNCH_ORIGIN_VERSION, "desktop", "launchOrigin"],
    [PWF3_EARLIER_TURNS_VERSION, "desktop", "earlierRevision"],
    [PWF3_THREAD_LIST_WATCH_VERSION, "desktop", "threadList", "directories", "subAgents", "starMap"],
    [PWF3_PIN_PAGE_VERSION, "desktop", "mountedPage"],
    [PWF3_SCHEDULED_RETURN_VERSION, "desktop", "scheduledReturn"],
    [PWF3_WINDOW_SUMMARY_VERSION, "desktop", "windowSummary"],
    [PWF3_VISUALIZATION_PREVIEW_VERSION, "desktop", "visualizationPreview"],
    [PWF3_VISUALIZATION_SNAPSHOT_VERSION, "desktop", "visualizationSnapshot"],
    [PWF3_USAGE_TIMELINE_VERSION, "desktop", "usageTimeline"],
    [PWF3_MCP_EVENT_DISCOVERY_VERSION, "desktop", "mcpEventDiscovery"],
    [PWF3_REVIEW_CONTINUATION_VERSION, "desktop", "reviewContinuation"],
    [PWF3_WINDOW_MESSAGE_ORIGIN_VERSION, "desktop", "windowMessageOrigin"],
  ],
  THREAD_TODOS: [[1, "todos", "threadTodos"]],
  THREAD_DEPENDENCIES: [[1, "desktop", "dependencies"]],
  WORKSPACE_GIT: [
    [1, "services", "git"], [PWF3_GIT_WORKSPACE_VERSION, "services", "selectedWorkspace", "mergeProposal"],
    [PWF3_VOICE_MERGE_VERSION, "services", "voiceMergeCard"],
    [PWF3_GIT_REVIEW_VERSION, "services", "attachedReview"],
  ],
  SCHEDULED_ACTIONS: [[1, "desktop", "schedules"]],
  MESSAGING: [[1, "desktop", "messaging"], [2, "desktop", "destinationLookup"], [3, "desktop", "unbind"]],
  FACTORY: [[1, "desktop", "factory"], [2, "desktop", "factoryRecovery"], [3, "desktop", "verifyRetry"]],
  RESEARCH: [[1, "desktop", "research"]],
  REALTIME_PTY: [[1, "services", "pty"]],
  REALTIME_TCP: [
    [1, "desktop", "tcp", "declareLink"],
    [2, "desktop", "threadServices"],
    [3, "desktop", "servers", "stopServer"],
    [PWF3_LINK_REFUSAL_VERSION, "desktop", "linkRefusal"],
  ],
  RESOURCE_CHECKOUTS: [[1, "desktop", "checkouts"]],
  CONNECT: [
    [1, "routed", "discardLegacyCircuit"],
    [2, "routed", "dashboard"],
    [3, "routed", "knownRevision"],
    [4, "routed", "phoneManage"],
    [C.threads, "routed", "phoneThreads"],
    [6, "gateway", "partialCoverage"],
    [C.actions, "routed", "phoneActions"],
    [C.link, "gateway", "preview"],
    [C.images, "routed", "images"],
    [C.launch, "routed", "launch"],
    [C.inbox, "routed", "inbox"],
    [C.steer, "routed", "steer"],
    [C.pictures, "routed", "pictures", "pictureDownload"],
    [C.activity, "routed", "activity", "steps"],
    [C.voice, "gateway", "voice"],
    [C.reopen, "routed", "reopen"],
    [C.viewer, "routed", "phoneOperations"],
    [C.starts, "routed", "stagedStarts"],
    [C.voiceEnding, "gateway", "voiceEnding"],
    [C.factoryFeed, "routed", "factoryFeed"],
    [C.review, "routed", "phoneReview"],
    [C.admission, "desktop", "voiceStart"],
    [C.phoneRelay, "desktop", "phoneRelay"],
    [C.placement, "desktop", "placement"],
    [C.computers, "gateway", "computerCatalog"],
    [C.factoryBoard, "routed", "factoryBoard"],
    [C.voiceLaunch, "gateway", "voiceLaunch"],
    [C.files, "routed", "replyFiles"],
    [C.voiceText, "gateway", "voiceText"],
    [C.threadSettings, "routed", "threadSettings"],
  ],
} as const satisfies Record<keyof typeof Pwf3ProfileId, readonly Revision[]>;

// Implementation declarations are independent of the ordered requirements.
// Adding a revision alone must never raise any endpoint's offer.
const viewer = ["collections", "summaries", "threads"];
const relay = [...viewer, "ownerName"];
const local = [...relay, "exactReview", "launchRoots", "inspectTodo", "threadTodos"];
const routed = [
  "discardLegacyCircuit", "dashboard", "knownRevision", "phoneManage", "phoneThreads", "phoneActions", "images", "launch",
  "inbox", "steer", "pictures", "pictureDownload", "activity", "steps", "reopen", "phoneOperations", "stagedStarts", "factoryFeed", "phoneReview",
  "factoryBoard", "replyFiles", "threadSettings",
];
const gateway = [...local, ...routed, "partialCoverage", "preview", "voice", "voiceEnding", "computerCatalog", "voiceLaunch", "voiceText"];
export const pwf3Implementations: Record<Leg, readonly string[]> = {
  viewer, relay, local, gateway,
  services: [...gateway, "resources", "git", "selectedWorkspace", "mergeProposal", "voiceMergeCard", "attachedReview", "pty"],
  desktop: [
    ...viewer, ...routed, "resources", "durableFiles", "desktopHistory", "ownerOperations", "ownerEvents",
    "ownerSearch", "fullAccess", "messagingOrigin", "scheduledContacts", "dependencyWatch", "contactRefusal",
    "mergeMethods", "viewerOperations", "lensRange", "mcpFailures", "shortLivedServers", "launchOrigin",
    "earlierRevision", "threadList", "directories", "subAgents", "starMap", "mountedPage", "scheduledReturn",
    "windowSummary",
    "visualizationPreview",
    "visualizationSnapshot", "voiceStart", "phoneRelay", "placement",
    "usageTimeline", "mcpEventDiscovery",
    "reviewContinuation",
    "windowMessageOrigin",
    "threadTodos", "dependencies", "git", "selectedWorkspace", "mergeProposal", "voiceMergeCard", "attachedReview",
    "schedules", "messaging", "destinationLookup", "unbind", "factory", "factoryRecovery", "verifyRetry",
    "research", "pty", "tcp", "declareLink", "threadServices", "servers", "stopServer", "linkRefusal", "checkouts",
  ],
};

export function pwf3ProfileOffers(leg: Leg, supported: ReadonlySet<string> = new Set(pwf3Implementations[leg])) {
  const offers = new Map<number, number>();
  for (const name of Object.keys(Pwf3ProfileId) as (keyof typeof Pwf3ProfileId)[]) {
    const revisions: readonly Revision[] = pwf3ProfileHistory[name];
    let previous = 0;
    for (const [version, scope, ...requirements] of revisions) {
      if (version !== ++previous) throw Error("Non-contiguous PWF3 history for " + name);
      if (!(pwf3ProfileLegs[scope] as readonly Leg[]).includes(leg)) continue;
      if (!requirements.every(change => supported.has(change))) break;
      offers.set(Pwf3ProfileId[name], version);
    }
  }
  return offers;
}

export const PWF3_CONNECT_DESKTOP_VERSION = pwf3ProfileOffers("desktop").get(Pwf3ProfileId.CONNECT)!;
export const PWF3_CONNECT_PHONE_VERSION = pwf3ProfileOffers("gateway").get(Pwf3ProfileId.CONNECT)!;
