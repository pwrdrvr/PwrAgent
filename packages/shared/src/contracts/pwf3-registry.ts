import { REVIEW_STEP_BYTES } from "./review-continuation";
import { inboxLimits } from "../action-inbox";
import { nil } from "./pwf3-history-entry";
import { placementReport } from "./pwf3-phone-placement";
import { phoneExtras } from "./pwf3-phone";
import { phoneSettingsMarker, threadSettingsRequest, threadSettingsSnapshot } from "./pwf3-thread-settings";
import {
  richSummaryWindowReply, richWindowReply, summaryWindowReply, validWindowReply, windowCursor, windowReply,
  windowRequest, windowThread,
  type WindowReply, type WindowRequest,
} from "./pwf3-history-window";
import * as ownerWork from "./pwf3-owner-work";
import { forgeRead, forgeReply } from "./pwf3-forge-reads";
import * as observations from "./pwf3-host-observations";
import * as mcp from "./pwf3-mcp";
import { dependency, dependencyMetadata, dependencyMutation, dependencyReply, dependencySelection } from "./pwf3-dependencies";
import * as catalog from "./pwf3-backend-catalog";
import * as factoryReads from "./pwf3-factory-reads";
import * as factoryV2 from "./pwf3-factory-v2";
import * as launchpadFields from "./pwf3-launchpad";
import {
  automationSettings, branchDrift, commitPlan, draftedMessage, heldWake, pushResult, resolveWake, retainedBranch,
  handedOff, handoff, lockState, moved, recreated, removal, removed, switchedBranch, updatedBranch, watchCommand, watchResult,
} from "./pwf3-forge";
import { activityDetail, approvalEvidence, decimal, messageOriginMessaging } from "./pwf3-history-entry";
import { CELESTIAL_ICON_IDS } from "./celestial";
import { fleetConfiguration, fleetConfigured, fleetDispatch, fleetDispatched, fleetRequest, fleetStatus } from "./pwf3-factory-fleet";
import {
  Pwf3ConnectVersion as Connect, Pwf3PeerRole, Pwf3ProfileId, pwf3ProfileHistory, PWF3_CONNECT_NAVIGATION_VERSION,
  Pwf3CollectionId as Id, Pwf3CoreFeature as Feature, Pwf3GrantScope, PWF3_CORE_FEATURE_MASK, PWF3_LENS_RANGE_VERSION,
  PWF3_EARLIER_TURNS_VERSION, PWF3_LAUNCH_ORIGIN_VERSION, PWF3_MCP_AUTHORIZATION_FAILURES_VERSION,
  PWF3_MCP_EVENT_DISCOVERY_VERSION, PWF3_SHORT_LIVED_SERVERS_VERSION,
  PWF3_VISUALIZATION_PREVIEW_VERSION,
  PWF3_VISUALIZATION_SNAPSHOT_VERSION,
  PWF3_REVIEW_CONTINUATION_VERSION,
  PWF3_PIN_PAGE_VERSION, PWF3_THREAD_LIST_WATCH_VERSION, PWF3_LINK_REFUSAL_VERSION, PWF3_GIT_WORKSPACE_VERSION,
  PWF3_USAGE_TIMELINE_VERSION, PWF3_WINDOW_MESSAGE_ORIGIN_VERSION, PWF3_WINDOW_SUMMARY_VERSION,
  PWF3_VOICE_MERGE_VERSION, PWF3_GIT_REVIEW_VERSION,
  WireErrorCode as E, wireRetryable,
  type DetCbor,
} from "./pwf3";
import {
  array, bigint, bool, bytes, decodeValue, dictionary, encodeValue, enumeration as one,
  u53, integer, literal as lit, optional as opt, pair, recordKeys, refine, SchemaError, struct as row,
  tagged, text, u8, u16, u32, u64, union, type Infer, type Schema,
} from "./pwf3-schema";

import { FACTORY_BUILDER_ISOLATION } from "./durable-turn-requests";
import { QUEUED_DISPLAY_TEXT_MAX_RAW } from "../queued-display-text";
import { acpRuntime, runtime, selection, selectionRequest } from "./pwf3-selected-detail";
import { activityReport, activityTimelineReport, activityWindow, analysisOptions, analysisReport, family, familyOptions, pricing } from "./pwf3-pricing";
import { checkoutAction, checkoutOutcome, checkoutQuery, checkoutReply } from "./pwf3-checkouts";
import { placement, parentMutation, parentReply, childOrder, ordered, mount } from "./pwf3-placement";
import { deliveryAction, destinationQuery, destinationReply } from "./pwf3-messaging";
import { accounting, coverage } from "./pwf3-accounting";
import { NAVIGATION_ATTENTION_SCOPES, NAVIGATION_GIT_FILTER_KINDS, NAVIGATION_RANGE_REVALIDATION_MAX_PAGES } from "./navigation";
import { THREAD_SEARCH_SCOPE_NAMES, THREAD_SEARCH_MATCH_REASON_KINDS } from "./thread-search";
import { inbox, pullRequest, gitWorkingState, backend as nativeBackend, directory as linkedDirectory, desktopEntry, lensMetadata, lensSelector, queueMetadata, queueOptions, selectedSummary, summaryFields, forgeAutomation } from "./pwf3-navigation-fields";

export const CORE_NATIVE = 0x100n;
export const PeerRole = Pwf3PeerRole;
export type PeerRole = Pwf3PeerRole;
export const GrantScope = Pwf3GrantScope;
export const ProfileId = Pwf3ProfileId;
export type ProfileId = Pwf3ProfileId;
export interface OperationSupport {
  profiles: ReadonlyMap<number, number>;
  coreFeatureBits: bigint;
}
export interface SubscriptionInterestPolicy {
  maxLiveTranscripts: 1 | 2 | 3 | 4;
  liveTranscriptsLru: readonly { owner: string; thread: ThreadKey }[];
  watchedWorkspaces: ReadonlySet<string>;
  attachedTerminals: ReadonlySet<string>;
}

// Each policy belongs to a single authenticated viewer. Most recent last.
// The caller releases the evicted feed before opening the new subscription.
export function selectTranscript(policy: SubscriptionInterestPolicy, owner: string, thread: ThreadKey) {
  const lru = policy.liveTranscriptsLru.filter(v => v.owner !== owner
    || v.thread.threadId !== thread.threadId || v.thread.backend !== thread.backend);
  lru.push({ owner, thread });
  const evicted = lru.splice(0, Math.max(0, lru.length - policy.maxLiveTranscripts));
  return { evicted, policy: { ...policy, liveTranscriptsLru: lru } };
}

const id = text(512, 1);
const peer = text(128, 1);
export const voiceStart = row({
  gateway: peer, device: peer, source: peer, destination: peer, token: text(64, 1), operation: text(128, 1),
});
export type VoiceStart = Infer<typeof voiceStart>;
const label = text(1024);
const body = text(32768);
const digest = bytes(32, 32);
const revision = bytes(16, 16);
const limit = integer(1, 200);
const positive = integer(1, 65535);
const cursor = bytes(64);
const profiles = dictionary(positive, 65535, 512);
const scopes = bigint(0n, 8191n);
const native = refine(u64, "CORE_NATIVE", bits => (bits & CORE_NATIVE) !== 0n);
export const clientInit = row({
  version: lit(3), ephemeral: digest, nonce: digest, offeredFeatures: native,
  offeredProfiles: profiles, requestedScopes: scopes, pqEk: opt(bytes(1184, 1184)),
});
export const serverAccept = row({
  version: lit(3), ephemeral: digest, nonce: digest, selectedFeatures: native,
  encryptedAuth: bytes(4096, 1), pqCt: opt(bytes(1088, 1088)),
});
export const hello = row({
  version: lit(3), peerId: peer, peerPk: digest, features: native,
  profiles, scopes, signature: bytes(64, 64),
});
export const sessionRole = refine(row({
  role: one(...Object.values(PeerRole)), receiveScopes: scopes,
}), "client receives no calls", v => v.role !== PeerRole.client || !v.receiveScopes);

export function checkNegotiation(offer: OperationSupport, selection: OperationSupport,
  requested: bigint, granted: bigint): E | undefined {
  if (!(offer.coreFeatureBits & CORE_NATIVE) || !(selection.coreFeatureBits & CORE_NATIVE)) {
    return E.ERR_UNSUPPORTED_VERSION;
  }
  if ((selection.coreFeatureBits & ~offer.coreFeatureBits) || (granted & ~requested)
    || (requested & ~8191n) || (selection.coreFeatureBits & ~PWF3_CORE_FEATURE_MASK)) return E.ERR_PROTOCOL_VIOLATION;
  for (const [key, version] of selection.profiles) {
    if (!(version > 0 && version <= (offer.profiles.get(key) ?? 0))) return E.ERR_PROTOCOL_VIOLATION;
  }
}

const errors = Object.values(E);
export const wireError = refine(row({
  code: one(...errors), retryable: bool, retryAfterMs: opt(u32), detailCode: opt(u16), message: opt(text(256)),
}), "registered retry policy", e => wireRetryable[e.code] === e.retryable
  && (e.retryable || e.retryAfterMs === undefined));

export const threadKey = windowThread;
export type ThreadKey = Infer<typeof threadKey>;
const project = row({ kind: lit("project"), projectKey: text(4106, 1) });
const ownerTarget = row({ owner: peer });
const viewerOwnerTarget = row({ owner: peer, viewer: opt(lit(true)) });
const watchFields = {
  owner: peer, interest: one("scheduled_actions", "agent_notifications", "todo_feed", "shutdown", "identity", "setup_proposals", "thread_dependencies", "thread_list",
    "directory_set", "sub_agent_activity", "star_map"),
};
const watchScope = row(watchFields);
// A Star Map arrangement is read in pages. `after` is the `next` of the page before it.
const watchSelector = row({ ...watchFields, after: opt(text(4096, 1)) });
const noticeId = text(4096, 1);
// The limits of `navigation-query-events` and `thread-settle`. A test compares
// them. Importing those modules would add them to the iPhone bundle.
export const THREAD_LIST_NOTICE_LIMITS = { directoryKeys: 100, rows: 32, threadIds: 1_000 } as const;
const directoryKeys = array(noticeId, THREAD_LIST_NOTICE_LIMITS.directoryKeys);
const gitRevisions = row({ version: lit(1), repository: text(43, 43), descriptor: text(43, 43) });
const directoryGit = array(row({ key: noticeId, revisions: gitRevisions }), THREAD_LIST_NOTICE_LIMITS.directoryKeys);
const noticeRows = array(threadKey, THREAD_LIST_NOTICE_LIMITS.rows);
// The compact `navigation/invalidated` notice of one owner change. It names
// what to read again and holds no thread content.
export const threadListChange = row({
  backend: id, sourceMethod: text(128, 1), threadId: opt(noticeId), threadIds: opt(array(noticeId, THREAD_LIST_NOTICE_LIMITS.threadIds)),
  settled: opt(bool), worktreePath: opt(noticeId), directoryKey: opt(noticeId), directoryGitRevisions: opt(gitRevisions),
  directoryKeys: opt(directoryKeys), sidebarEnrichmentRows: opt(noticeRows), ciWatchMarksChanged: opt(lit(false)),
  automationId: opt(noticeId), runId: opt(noticeId), directoryGitBackend: opt(id), directoryGitChanges: opt(directoryGit),
  reconciledRows: opt(row({ backend: id, rows: noticeRows, directoryGitChanges: opt(directoryGit) })),
  reconciledDirectories: opt(row({ backend: id, directoryKeys, rows: opt(noticeRows), directoryGitChanges: opt(directoryGit) })),
});
export type ThreadListChange = Infer<typeof threadListChange>;
export const THREAD_LIST_MAX_CHANGES = 64;
// What running sub-agents do, by card. The newest line of each card, or its end.
export const subAgentActivity = row({
  backend: id, threadId: noticeId, activities: array(row({ monitorId: noticeId, activity: text(4096) }), 64), cleared: opt(array(noticeId, 64, 1)),
});
export type SubAgentActivity = Infer<typeof subAgentActivity>;
const offset = union(integer(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), nil);
export const starMapEntry = row({ instanceId: id, threadKey: noticeId, dx: offset, dy: offset, updatedAt: u53, by: id });
export const STAR_MAP_PAGE_ENTRIES = 100;
export const starMapIntake = row({
  requestId: id, phase: one("resolving", "creating", "needs_disambiguation", "done", "failed"),
  message: opt(label), backend: opt(id), threadId: opt(noticeId), directoryLabel: opt(label),
});
const assignmentFields = { instanceId: peer, source: one("auto", "override"), updatedAt: u53, removed: opt(bool) };
export const ownerEvent = tagged("interest", 1, [
  ["scheduled_actions", row({ interest: lit("scheduled_actions") })],
  ["agent_notifications", row({ interest: lit("agent_notifications") })],
  ["todo_feed", row({ interest: lit("todo_feed"), delta: opt(ownerWork.todoDelta) })],
  ["shutdown", row({ interest: lit("shutdown"), sentAt: u53, notice: opt(row({
    shutdownId: text(128, 1), revision: u53, state: one("scheduled", "cancelled", "exiting"),
    reason: lit("quit"), deadlineAt: union(u53, nil),
  })) })],
  ["identity", row({ interest: lit("identity"),
    assignments: array(row({ ...assignmentFields, icon: one(...CELESTIAL_ICON_IDS) }), 512),
    entries: array(row({ ...assignmentFields, basis: label, shortLabel: label }), 512),
  })],
  ["setup_proposals", row({ interest: lit("setup_proposals") })],
  ["thread_dependencies", row({ interest: lit("thread_dependencies") })],
  // Without `changes`, or with `partial`, any row can have changed.
  ["thread_list", row({
    interest: lit("thread_list"), changes: opt(array(threadListChange, THREAD_LIST_MAX_CHANGES, 1)), partial: opt(lit(true)),
  })],
  ["directory_set", row({ interest: lit("directory_set") })],
  ["sub_agent_activity", row({ interest: lit("sub_agent_activity"), threads: opt(array(subAgentActivity, 64, 1)) })],
  ["star_map", row({
    interest: lit("star_map"), entries: opt(array(starMapEntry, STAR_MAP_PAGE_ENTRIES)), next: opt(text(4096, 1)), intake: opt(starMapIntake),
  })],
]);
export type OwnerEvent = Infer<typeof ownerEvent>;
/** Interests a viewer may open only on a link and route of this THREADS_CORE version. */
export const OWNER_INTEREST_VERSIONS: Partial<Record<OwnerEvent["interest"], number>> = {
  thread_dependencies: 9,
  thread_list: PWF3_THREAD_LIST_WATCH_VERSION, directory_set: PWF3_THREAD_LIST_WATCH_VERSION,
  sub_agent_activity: PWF3_THREAD_LIST_WATCH_VERSION, star_map: PWF3_THREAD_LIST_WATCH_VERSION,
};
const ownerInterestGate = (interest: OwnerEvent["interest"]) => {
  const profileVersion = OWNER_INTEREST_VERSIONS[interest];
  return profileVersion ? { profileVersion } : {};
};

// Owner-authored change markers. Sensitive state stays behind the matching
// authenticated read. A missing thread denotes a change to the owner inbox.
const factoryScope = row({ owner: peer, projectKey: id });
const checkoutScope = row({ owner: peer, resourceId: id });
export const subscriptionChanges = {
  git: row({ owner: peer, kind: lit("updated"), thread: threadKey }),
  operator: row({ owner: peer, kind: one("requests", "questions", "seen"), thread: opt(threadKey) }),
  notifications: row({ owner: peer, kind: lit("updated"), thread: opt(threadKey) }),
  factory: row({ owner: peer, projectKey: id, kind: one("items", "prStates", "policies") }),
  checkout: row({ owner: peer, resourceId: id, kind: one("status", "discovery") }),
};
export type SubscriptionChange = {
  [K in keyof typeof subscriptionChanges]: Infer<(typeof subscriptionChanges)[K]>
};
const directory = row({ dirId: text(4106, 1) });
const threadScope = row({ kind: lit("thread"), thread: threadKey });
// A bare ThreadKey can contain any two strings, including ["project", "p"].
// Keep the exact pair inside the thread variant wherever target types mix.
const searchTargets = [["thread", threadScope], ["project", project]] as const;
const resourceTarget = tagged("kind", 1, [
  ...searchTargets, ["owner", row({ kind: lit("owner"), owner: peer })],
]);
const todoFeed = row({ kind: lit("feed"), feedId: id });
const workScope = union(threadScope, project, todoFeed);
export const route = refine(row({
  destination: peer, path: array(peer, 8, 1), effectiveScopeMask: scopes, delegatedCaller: opt(id),
}), "simple route", r => new Set(r.path).size === r.path.length && !r.path.includes(r.destination));

const uploadPurpose = one("threadFile", "turnInput", "filePush", "messagingAttachment");
const downloadPurpose = one("filePull", "transcriptMedia", "preview");
const resourceMetadata = { digest, length: u64, name: id, mediaType: text(256, 1) };
const resourceIdentity = { transferId: id, ...resourceMetadata, owner: peer, lifetime: u64 };
export const resourceRef = row({
  ...resourceIdentity,
  purpose: union(uploadPurpose, downloadPurpose),
});
export type ResourceRef = Infer<typeof resourceRef>;
const ref = row({ ref: resourceRef });
const resources = array(resourceRef, 32);
const status = row({
  state: one("prepared", "transferring", "committed", "aborted", "expired"), verifiedOffset: u64,
});
const prepare = tagged("direction", 1, [
  ["upload", row({
    direction: lit("upload"), ...resourceMetadata, requestedLifetime: u64,
    purpose: uploadPurpose, target: resourceTarget,
  })],
  ["download", row({
    direction: lit("download"), purpose: downloadPurpose, target: resourceTarget,
    // URL/kind and turn/item are both pairs of strings. Their wire keys
    // must be disjoint or a retained URL silently decodes as a turn ID.
    selector: union(row({ path: id }), row({ turnId: id, itemId: id }),
      row({
        url: text(8192, 1), kind: one("image", "audio", "pdf", "pdfCover"), preview: opt(lit(true)),
        offset: opt(u53), maxBytes: opt(integer(1, Number.MAX_SAFE_INTEGER)),
      }, { url: 3, kind: 4, preview: 5, offset: 6, maxBytes: 7 }),
      // An older owner must never treat a chart as an ordinary preview.
      row({ visualizationPath: id, visualizationMessageId: opt(id), visualizationTurnId: opt(id) },
        { visualizationPath: 8, visualizationMessageId: 9, visualizationTurnId: 10 })),
  })],
]);

const compactFields = {
  threadId: id, parentId: opt(id), title: label, providerKind: one(1, 2, 3),
  updatedAtMs: opt(u64), backend: id,
};
export const compactRow = row(compactFields, {
  threadId: 1, parentId: 2, title: 4, providerKind: 6, updatedAtMs: 8, backend: 17,
});
// The owner cuts presentation text by UTF-16 units; three UTF-8 bytes cover each unit.
function units(max: number) {
  return refine(text(3 * max), `${max} UTF-16 units`, value => value.length <= max);
}
// Inventory rows keep compact numbering and add closed dashboard fields. Review
// rows carry no forge URL, only its product kind.
const inventoryReview = row({
  provider: id, org: id, repo: id, number: integer(1, 0xffffffff), title: opt(units(160)),
  checkState: one("failing", "passing", "pending", "unknown", "skipped"),
  lifecycleState: one("open", "merged", "closed"), reviewState: opt(one("draft", "ready_for_review")),
  baseRefName: opt(id), headRefName: opt(id), mergeState: opt(one("mergeable", "conflicting", "unknown")),
  headSha: opt(id), forgeKind: opt(one("github", "gitlab")), checksStillRunning: opt(bool),
  mergeQueueKind: opt(one("merge_queue", "merge_train")),
  mergeQueueState: opt(one("not_queued", "queued", "group_checks_running", "merging", "unmergeable",
    "removed", "merged_by_queue")),
  mergeQueueRemovedReason: opt(one("checks_failed", "checks_timed_out", "merge_conflict", "other")),
  changedFiles: opt(u32), additions: opt(u32), deletions: opt(u32), commitCount: opt(u32), baseSha: opt(id),
  allowedMergeMethods: opt(array(one("squash", "rebase", "merge"), 3)), mergeQueuePosition: opt(u32),
});
const inventoryRow = refine(row({
  ...compactFields,
  attention: one("recent", "approval", "input", "question", "failed", "held", "blocked", "running", "review"),
  inInbox: bool, projectLabel: opt(units(100)), reviews: opt(array(inventoryReview, 8, 1)), reviewCount: opt(u32),
  summary: opt(units(160)), pinned: opt(lit(true)),
  createdAtMs: opt(u64),
}, {
  threadId: 1, parentId: 2, title: 4, providerKind: 6, updatedAtMs: 8, backend: 17, attention: 18, inInbox: 19,
  projectLabel: 20, reviews: 21, reviewCount: 22, summary: 23, pinned: 25,
  createdAtMs: 27,
}), "review count covers reviews", v => v.reviews === undefined
  ? v.reviewCount === undefined
  : v.reviewCount !== undefined && v.reviewCount >= v.reviews.length);
const coverageState = one("checking", "degraded", "complete");
const inventoryMetadata = row({ coverageState });
// CONNECT v11: how many items wait on the operator at one computer. The
// revision changes whenever that list does, so a phone reads only that owner.
const inboxSummary = row({ count: u32, revision: bytes(8, 8) });
// Key 2 names an owner in the local projection, so it stays unused here.
const connectOwnerMetadata = row({ coverageState, inbox: opt(inboxSummary) }, { coverageState: 1, inbox: 3 });
const namedInventoryMetadata = row({
  coverageState,
  ownerName: opt(refine(units(64), "owner display name",
    value => !!value && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value))),
});
export const fullRow = row({
  threadId: id, parentId: opt(id), rootId: id, title: label, statusFlags: u32,
  providerKind: compactFields.providerKind, attentionRank: u64, updatedAtMs: u64, primaryRepoKey: opt(id),
  linkedRepoCount: u16, unreadCount: u16, pendingCount: u16, prBadgeCount: opt(u16),
  queueDepth: u16, linkOrigin: opt(id), rowRev: revision, backend: id, navigation: opt(desktopEntry),
});
const gitSummary = row({
  dirId: id, path: text(4096, 1), repoKey: opt(id), headBranch: opt(id), headShaShort: opt(text(64, 1)),
  gitFlags: u16, ahead: u16, behind: u16, branchCount: u16, commitCount: u16, gitRev: revision,
});
const pr = row({ org: id, repo: id, number: integer(1, 0xffffffff), title: label });
const refreshIntent = row({ provider: opt(id), trigger: opt(one("user", "scheduled", "post-turn")) });
const pullRefresh = row({
  backend: nativeBackend, threadId: id, provider: id, prs: array(pullRequest, 200),
  providerAvailable: opt(bool), providerAvailability: opt(array(row({ provider: id, cli: one("gh", "glab"), available: bool, error: opt(body) }), 64)),
  lastStatusCheckAt: opt(u53), lastStatusCheckAgeMs: opt(u53), refreshStarted: opt(bool), ghAvailable: bool, shortCircuited: opt(bool),
  skippedReason: opt(one("remote_refresh_unsupported", "remote_peer_unavailable", "thread_not_found", "no_refresh_context")),
});
const worktreeCommits = row({
  totalCommits: u32, truncated: bool, maxCommits: u32, maxFilesPerCommit: u32,
  commits: array(row({
    sha: id, shortSha: id, subject: body, committedAt: opt(u53), totalFiles: u32, filesTruncated: bool, additions: u32, removals: u32,
    files: array(row({ path: text(4096), repoPath: text(4096), binary: opt(bool), additions: opt(u32), removals: opt(u32) }), 1024),
  }), 512),
});
const commit = row({ sha: id, summary: label, author: id, time: u64 });
// Keep the owner's raw Markdown bound in UTF-16 units, including multibyte link targets.
const collaborationMode = row({
  mode: one("default", "plan"), settings: opt(row({ model: opt(id), reasoningEffort: opt(id), developerInstructions: opt(body) })),
});
const reviewTarget = tagged("type", 1, [
  ["pullRequest", row({ type: lit("pullRequest"), url: text(4096, 1) })],
  ["pullRequests", row({ type: lit("pullRequests"), pullRequests: array(row({ url: text(4096, 1) }), 32, 1) })],
  ["branch", row({ type: lit("branch"), branch: id })],
  ["path", row({ type: lit("path"), path: text(4096, 1) })],
  ["uncommittedChanges", row({ type: lit("uncommittedChanges") })],
  ["baseBranch", row({ type: lit("baseBranch"), branch: id })],
  ["commit", row({ type: lit("commit"), sha: id, title: opt(label) })],
  ["custom", row({ type: lit("custom"), instructions: body })],
]);
const reviewOptions = row({
  target: reviewTarget, delivery: opt(one("inline", "detached")), cwd: opt(text(4096, 1)),
  runMode: opt(one("codex-sub-agent", "pwragent-sub-agent", "claude-code-review")),
  afterReview: opt(one("auto-fix", "wait")), reviewBackend: opt(nativeBackend), model: opt(id),
  serviceTier: opt(id), reasoningEffort: opt(id), fastMode: opt(bool), continuation: opt(text(REVIEW_STEP_BYTES)),
});
const reviewSource = row({ ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(peer) });
const attribution = row({
  kind: one("agent", "sub-agent", "automation"),
  sourceThread: opt(row({ backend: nativeBackend, threadId: id, messageId: opt(id), turnId: opt(id), rootTurnId: opt(id), title: opt(label) })),
  threadTodo: opt(row({ id, title: opt(label) })),
  // THREADS_CORE v8. The contact whose message caused this agent's request.
  causalMessagingSource: opt(reviewSource), causalMessagingAmbiguous: opt(lit(true)),
});
// THREADS_CORE v7. A messaging contact's input, sent by the machine that runs
// the messaging connection. It names no machine: the owner stamps the source
// with the authenticated peer. `fullAccess` says that the sender cleared the
// contact for a Full Access thread. It never changes the thread's access.
const messagingOrigin = row({
  messaging: opt(messageOriginMessaging),
  source: opt(row({ ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label) })),
  fullAccess: opt(lit(true)),
});
const previousScheduledReview = {
  target: reviewTarget, delivery: opt(one("inline", "detached")), cwd: opt(text(4096, 1)),
  runMode: opt(one("codex-sub-agent", "pwragent-sub-agent", "claude-code-review")),
  afterReview: opt(one("auto-fix", "wait")), reviewBackend: opt(nativeBackend), model: opt(id),
  serviceTier: opt(id), reasoningEffort: opt(id), fastMode: opt(bool), messagingSource: opt(reviewSource),
  todo: opt(row({ id, allowOpenItems: opt(bool) })), draftText: opt(body),
};
const scheduledReview = { ...previousScheduledReview, continuation: opt(text(REVIEW_STEP_BYTES)) };
// Only the owner can capture a review. The write grammar deliberately
// accepts URL references without a caller-supplied repository snapshot.
const capturedReview = {
  url: text(4096, 1),
  snapshot: opt(row({
    pullRequest: row({ provider: id, org: id, repo: id, number: u32, url: text(4096, 1), title: opt(body),
      headRefName: opt(label), baseRefName: opt(label) }),
    baseCommit: id, headCommit: id, mergeBaseCommit: id, capturedAt: u53, changedPaths: opt(array(text(4096), 500)),
  })),
};
const scheduledReadTarget = union(reviewTarget, row({ type: lit("pullRequest"), ...capturedReview }),
  row({ type: lit("pullRequests"), pullRequests: array(row(capturedReview), 32, 1) }));
const scheduleKind = one("turn", "review", "notification");
const scheduleOrigin = one("desktop", "messaging", "agent");
const scheduleContent = {
  turn: opt(row({
    input: array(union(row({ type: lit("text"), text: body }), row({ type: lit("skill"), name: label, path: label }),
      row({ type: lit("image"), name: opt(label), url: body })), 128),
    executionMode: opt(one("default", "auto", "full-access")), approvalPolicy: opt(id), sandbox: opt(id),
    model: opt(id), collaborationMode: opt(collaborationMode), serviceTier: opt(id), reasoningEffort: opt(id),
    fastMode: opt(bool), messageOrigin: opt(attribution), reviewFix: opt(bool),
    steerFallbackInputSource: opt(one("desktop", "federation")),
    messagingOrigin: opt(messagingOrigin),
  })),
  review: opt(row(scheduledReview)),
  fileAttachments: opt(array(row({ id, label, path: text(4096),
    originalInput: opt(row({ type: lit("localFile"), path: text(4096), name: opt(label), mimeType: opt(id),
      sizeBytes: opt(u53), textPreview: opt(body), textPreviewTruncated: opt(bool),
      pdfRenderProfile: opt(one("low", "medium", "high", "actual")) })),
  }), 32)),
  imageAttachments: opt(array(row({ id, name: label, type: id, url: body, height: opt(u53), width: opt(u53), size: u53,
    originalInput: opt(union(row({ type: lit("localImage"), path: text(4096), name: opt(label) }),
      row({ type: lit("image"), url: body, name: opt(label) }))),
  }), 32)),
};
const scheduleWrite = union(
  row({ operation: lit("create"), kind: scheduleKind, origin: opt(scheduleOrigin), manualReleaseRequired: opt(bool),
    displayText: body, ...scheduleContent }),
  row({ operation: lit("update"), displayText: opt(body), reschedule: bool, ...scheduleContent }),
);
function scheduledItem<T extends typeof previousScheduledReview>(review: T) {
  const scheduleAction = row({
    id, backend: nativeBackend, threadId: id, kind: scheduleKind, origin: scheduleOrigin,
    status: one("held", "scheduled", "dispatching", "queued", "started", "cancelled", "failed"),
    scheduledFor: u53, displayText: body, ...scheduleContent, review: opt(row({ ...review, target: scheduledReadTarget })),
    notification: opt(row({ title: label, body, urgency: one("normal", "high"),
      link: opt(union(row({ kind: lit("url"), url: label }), row({ kind: lit("file"), path: label }))) })),
    queueEntryId: opt(id), turnId: opt(id), errorMessage: opt(body), manualReleaseRequired: opt(bool),
    holdCause: opt(lit("thread_lock")), createdAt: u53, updatedAt: u53,
  });
  return row({ id, kind: id, status: id, displayText: label, scheduledTime: u64, action: opt(scheduleAction) });
}
const previousScheduleItem = scheduledItem(previousScheduledReview);
export const scheduleSelection = union(
  // Only a viewer that speaks THREADS_CORE v8 can read who sent a contact's message.
  row({ actionId: id, contacts: opt(lit(true)), nextSteps: opt(lit(true)) }),
  row({ projectionProtocol: opt(lit(2)), cursor: opt(label), backend: opt(nativeBackend), threadId: opt(id),
    kind: opt(scheduleKind), includeTerminal: opt(bool), includeFailed: opt(bool), terminalUpdatedAfter: opt(u53),
    contacts: opt(lit(true)), nextSteps: opt(lit(true)) }),
);
export const scheduleMetadata = row({ projectionProtocol: opt(lit(2)), revision: opt(label), complete: opt(bool),
  nextCursor: opt(label), observedAt: opt(u53) });
const queueDisplay = refine(text(3 * QUEUED_DISPLAY_TEXT_MAX_RAW), "bounded queue display",
  value => value.length <= QUEUED_DISPLAY_TEXT_MAX_RAW);
const queueFields = {
  queueEntryId: id, origin: id, displayText: queueDisplay, createdAtMs: u64, position: u32, paused: bool, revision,
};
const queueSummary = row({ ...queueFields, options: opt(queueOptions) });
const queuedPart = union(
  row({ type: lit("text"), text: body }),
  row({ type: lit("skill"), name: label, path: text(4096) }),
  row({ type: lit("image"), url: body, name: opt(label) }),
  row({ type: lit("file"), name: label, mimeType: id, content: bytes(32768), sizeBytes: opt(u53),
    pdfRenderProfile: opt(one("low", "medium", "high", "actual")) }),
);
const queueEntry = row({ ...queueFields, input: body, resources, inspection: opt(row({
  contentHash: id, parts: array(queuedPart, 128),
  imageParts: opt(array(row({ type: lit("image"), url: body, alt: opt(label) }), 128)),
  messageOrigin: opt(row({ kind: one("agent", "automation", "messaging", "pwragent", "sub-agent"),
    sourceThread: opt(row({ backend: nativeBackend, threadId: id, messageId: opt(id), turnId: opt(id),
      rootTurnId: opt(id), title: opt(label), instanceId: opt(id), instanceLabel: opt(label) })),
    threadTodo: opt(row({ id, title: opt(label) })), dependencyId: opt(id), operatorApproved: opt(bool),
  })),
})) });
const todo = row({ id, title: label, status: id, thread: threadKey });
const edge = row({ id, mode: id, onFailure: id, from: threadKey, to: threadKey });
// NAVIGATION v2 appends desktop routing hints. The compact keys remain
// unchanged for baseline implementations. None of these fields grant access.
export const directoryMetadata = row({
  role: one("gateway", "dual", "client"),
  status: one("disabled", "listening", "connecting", "handshaking", "connected", "degraded", "rejected", "revoked", "disconnected"),
  capabilities: array(text(128, 1), 256), permissionRole: opt(one("full", "contained")),
  protocolVersion: opt(u32), navigationQueryProtocol: opt(lit(2)), resourceCheckoutProtocol: opt(lit(2)),
  endpoint: opt(text(4096)), profileName: opt(label), celestialIcon: opt(id), notes: opt(text(8192)),
  receiverPermissions: opt(row({
    remoteShells: bool, portForwarding: opt(bool), filePush: bool, filePull: opt(bool), filePullOutsideThreadDirectories: opt(bool),
  })),
  host: opt(row({
    appVersion: opt(label), platform: opt(label), osVersion: opt(label), hostname: opt(label), arch: opt(label),
    cpuCount: opt(u32), cpuModel: opt(label), memoryBytes: opt(u53), diskFreeBytes: opt(u53),
    machineId: opt(label), virtualMachine: opt(bool),
    codexSandbox: opt(row({ status: one("ready", "failed"), checkedAt: label, error: opt(text(4096)) })),
    outpost: opt(row({
      kind: lit("outpost"), role: lit("remote_agent"), persistence: one("memory_and_disk", "disk_only", "none", "unknown"),
      retainUntil: opt(u53), threadStorage: lit("owner"), installKind: opt(one("docker", "npm", "unknown")),
      selfUpdateSupported: opt(bool),
    })),
    build: opt(row({
      kind: one("packaged", "development"),
      commitSha: opt(text(64, 1)),
      branch: opt(text(128, 1)),
      detachedHead: opt(bool),
    })),
  })),
  lastConnectedAt: opt(u53), lastActivityAt: opt(u53), revokedAt: opt(u53), unavailableReason: opt(text(4096)),
  routeRevision: opt(text(64, 1)),
});
export type DirectoryMetadata = Infer<typeof directoryMetadata>;
const peerFields = { peerId: peer, displayName: label, coreFeatures: u64, domainProfiles: profiles, statusFlags: u16 };
const portablePeer = row(peerFields);
export const peerSummary = row({ ...peerFields, desktop: opt(directoryMetadata) });
function directoryDelta<T>(entry: Schema<T>) {
  return row({ epoch: u64, baseSeq: u64, newSeq: u64, upserts: array(entry, 200), removes: array(peer, 200) });
}
const portableDelta = directoryDelta(portablePeer);
export const peerDirDelta = directoryDelta(peerSummary);

const projection = one("compact", "full");
function listSelector<const K extends string, T>(kind: K, selector: Schema<T>) {
  return [kind, row({ kind: lit(kind), projection, selector })] as const;
}
const pickerKey = text(4106, 1);
export const pickerProject = row({
  key: pickerKey, kind: one("workspace", "directory"), label: text(4096), path: opt(text(4096)),
  checkoutPaths: opt(array(text(4096), 512)), localAvailability: opt(lit("unconfigured")), repositoryKey: opt(pickerKey),
  needsAttentionCount: u32, latestUpdatedAt: opt(u53), pinnedRank: opt(id),
});
export const pickerMetadata = row({
  backend: union(nativeBackend, lit("all")), fetchedAt: u53, launchpadDefaults: launchpadFields.settings, nextAfterKey: opt(pickerKey),
});
export const archivedThread = row({
  id: text(1024, 1), source: nativeBackend, title: body, titleSource: one("explicit", "derived", "fallback"),
  projectKey: opt(pickerKey), createdAt: opt(u53), updatedAt: opt(u53), archivedAt: opt(u53),
  linkedDirectories: array(linkedDirectory, 64),
});
export const archiveMetadata = row({ parentLinks: opt(array(row({ backend: nativeBackend, threadId: text(1024, 1),
  parentThreadId: opt(text(1024, 1)), parentThreadBackend: opt(nativeBackend), parentThreadInstanceId: opt(id) }), 100)) });
const baseListScope = tagged("kind", 1, [
  listSelector("lens", lensSelector),
  ["project", row({ kind: lit("project"), projection, selector: row({ projectKey: id, group: opt(id) }),
    projectPicker: opt(row({ projectKey: opt(pickerKey), afterKey: opt(pickerKey) })) })],
  listSelector("exact", threadKey),
  ["archive", row({ kind: lit("archive"), projection, selector: array(threadKey, 200, 1),
    archiveLookup: opt(row({ includeParent: opt(lit(true)) })) })],
  listSelector("search", row({ query: id, projectKey: opt(id), lensId: opt(id) })),
]);
const reviewKey = row({ provider: id, org: id, repo: id, number: integer(1, 0xffffffff) });
const reviewObservation = row({ observedAtMs: integer(1, 8640000000000000) });
// Selection belongs to the gateway's authorized federation view. A phone
// supplies neither a list of owner pins nor a delegated caller.
export const dashboardScope = row({ kind: lit("gateway"), projection: lit("summary") });
export type DashboardScope = Infer<typeof dashboardScope>;
const reviewScope = row({ kind: lit("exact"), projection: lit("summary"), selector: threadKey, verify: opt(reviewKey) });
const listScope = union(baseListScope,
  row({ kind: lit("lens"), projection: lit("summary"), selector: row({ lensId: lit("inventory") }) }),
  reviewScope,
  dashboardScope,
  row({ kind: lit("connect-owner"), projection: lit("summary"), owner: peer, device: digest }),
);
const inventoryLinkRow = refine(inventoryRow, "list links omit review details", item =>
  !item.reviews || item.reviews.every(pr => pr.baseRefName === undefined && pr.headRefName === undefined
    && pr.headSha === undefined && pr.baseSha === undefined && pr.allowedMergeMethods === undefined
    && pr.mergeQueueKind === undefined && pr.mergeQueueRemovedReason === undefined && pr.mergeQueuePosition === undefined
    && pr.changedFiles === undefined && pr.commitCount === undefined && pr.additions === undefined && pr.deletions === undefined));
const dashboardKey = row({ owner: peer, backend: id, threadId: id });
export const dashboardItem = row({ owner: peer, summary: inventoryLinkRow });
export type DashboardItem = Infer<typeof dashboardItem>;
const dashboardOwner = {
  owner: peer, state: one("included", "catching-up", "not-responding", "needs-update"),
  // CONNECT v5: absent access means summaries only. v7 adds owner actions.
  access: opt(one(3, 7)), name: opt(units(64)), version: opt(integer(7, 255)), inbox: opt(inboxSummary),
};
const historyOwner = { ...dashboardOwner, historyWindow: opt(lit(true)) };
const serviceOwner = row({ ...historyOwner, services: opt(refine(u16, "optional phone operations",
  value => value > 0 && !(value & ~Number(phoneExtras)))) });
function coverageMetadata(owner: Schema<Infer<typeof serviceOwner>>) {
  return row({ coverage: array(owner, 32), graceSeconds: lit(90), gatewayOwner: opt(peer), gatewayName: opt(units(64)) });
}
const portableDashboard = coverageMetadata(row(dashboardOwner));
const windowDashboard = coverageMetadata(row(historyOwner));
const servicesDashboard = coverageMetadata(refine(serviceOwner, "without window coverage", entry => !entry.historyWindow));
export const dashboardMetadata = coverageMetadata(serviceOwner);
function dashboardFor(features: bigint) {
  const windows = !!(features & Feature.CORE_HISTORY_WINDOW);
  if (features & Feature.CORE_PHONE_OPERATIONS) return windows ? dashboardMetadata : servicesDashboard;
  return windows ? windowDashboard : portableDashboard;
}
function changeSchema(metadata: typeof dashboardMetadata) {
  return row({
    collectionRev: digest, order: array(dashboardKey, 50), upserts: array(dashboardItem, 50),
    metadata, nextCursor: opt(cursor),
  });
}
export const dashboardChange = changeSchema(dashboardMetadata);
export type DashboardChange = Infer<typeof dashboardChange>;

function dashboardBefore(a: DashboardItem, b: DashboardItem) {
  const left = a.summary;
  const right = b.summary;
  const time = left.updatedAtMs ?? 0n;
  const next = right.updatedAtMs ?? 0n;
  if (time !== next) return time > next;
  if (a.owner !== b.owner) return a.owner < b.owner;
  if (left.backend !== right.backend) return left.backend < right.backend;
  return left.threadId < right.threadId;
}

function validDashboard(metadata: Infer<typeof dashboardMetadata>,
  items: DashboardItem[], order?: DashboardChange["order"]) {
  const coverage = new Map<string, boolean>();
  for (const { owner, state, access, version, historyWindow, services } of metadata.coverage) {
    if (services && (access !== 7 || (version ?? 0) < Connect.viewer)) return false;
    if (coverage.has(owner) || ((version !== undefined || historyWindow) && access === undefined)) return false;
    if (access !== undefined && (owner === metadata.gatewayOwner || (state !== "included" && state !== "catching-up"))) return false;
    coverage.set(owner, state === "included" || state === "catching-up");
  }
  if (metadata.gatewayOwner !== undefined ? !coverage.get(metadata.gatewayOwner) : metadata.gatewayName !== undefined) return false;
  const changes = new Map<string, DashboardItem>();
  for (const [i, item] of items.entries()) {
    const { owner, summary } = item;
    const key = JSON.stringify([owner, summary.backend, summary.threadId]);
    if (!coverage.get(owner) || changes.has(key)) return false;
    if (!order && i && !dashboardBefore(items[i - 1]!, item)) return false;
    changes.set(key, item);
  }
  if (!order) return true;
  // The receiver checks retained rows after reconstructing membership.
  // Here we can already verify relative rank among the supplied rows.
  const seen = new Set<string>();
  let prior: DashboardItem | undefined;
  for (const { owner, backend, threadId } of order) {
    const key = JSON.stringify([owner, backend, threadId]);
    if (!coverage.get(owner) || seen.has(key)) return false;
    seen.add(key);
    const item = changes.get(key);
    if (!item) continue;
    if (prior && !dashboardBefore(prior, item)) return false;
    prior = item;
    changes.delete(key);
  }
  return !changes.size;
}

const queueScope = tagged("kind", 2, [
  ["summary", row({ thread: threadKey, kind: lit("summary") })],
  ["entry", row({ thread: threadKey, kind: lit("entry"), queueEntryId: id, inspect: opt(row({ forEdit: bool })) })],
]);

const connectProjectRow = row({
  key: text(4106, 1), label: units(100), kind: one("project", "scratch"), defaultBackend: opt(id),
});
// CONNECT v10. What a phone may choose for a new thread. Every list comes from
// the owner's own catalog, and the owner checks each choice against it again.
const launchAccess = one("default", "auto", "full-access"), launchSpeed = one("standard", "fast", "ultrafast");
export const maxConnectLaunchModels = 100;
const connectLaunchProjectRow = row({
  key: text(4106, 1), label: units(100), kind: one("project", "scratch"), defaultBackend: opt(id),
  // Where a thread opens. Absent where the project has no choice.
  workspace: opt(one("local", "worktree")),
  // The project's own environments, and the one a thread opens on. Absent
  // where it has none, or where they could not be read in time.
  environments: opt(array(row({ id, name: opt(units(64)) }), 16, 1)), environment: opt(id),
});
const connectLaunchModel = row({
  id, label: opt(units(64)), group: opt(units(64)),
  // The level this model opens on, and every level it offers.
  effort: opt(id), efforts: opt(array(id, 16, 1)), speeds: opt(array(launchSpeed, 3, 2)),
});
const connectLaunch = row({
  models: array(connectLaunchModel, maxConnectLaunchModels), more: opt(u32), model: opt(id), speed: opt(launchSpeed),
  // Access this provider can run here, and the one a thread opens on.
  access: opt(array(launchAccess, 3, 1)), opens: opt(launchAccess),
});
const connectLaunchMetadata = row({
  backends: array(row({ id, label: units(64), defaultModel: opt(id), launch: connectLaunch }), 32),
  defaultBackend: opt(id),
});
const connectProjectsMetadata = row({
  backends: array(row({ id, label: units(64), defaultModel: opt(id) }), 32),
  defaultBackend: opt(id),
});
const connectTodoStep = row({
  id, text: units(300), checked: bool, prerequisite: opt(bool),
});
const connectTodoCiApproval = row({
  url: text(512, 1), repository: units(160), runId: u64, workflowName: opt(units(160)),
  environments: array(units(100), 16, 1),
});
const connectTodoAction = row({
  type: one("start_review", "merge_pull_request", "start_thread", "send_message",
    "mark_dependency_done", "add_forge_hands_off_rule", "approve_ci"),
  label: opt(units(80)), pullRequest: opt(units(240)), mergeMethod: opt(one("merge", "squash", "rebase")),
  prompt: opt(units(1000)), promptHash: opt(digest), targetBackend: opt(id), targetThreadTitle: opt(units(160)),
  executionMode: opt(one("inherit", "default", "auto", "full-access")), nativeAccessMode: opt(id),
  ciApprovals: opt(array(connectTodoCiApproval, 8, 1)),
});
// A separate, read-only projection. Review still requires the complete Inbox item.
export const connectFactoryRow = row({
  kind: one("repair", "draft", "notice", "workflow"), title: units(200), projectKey: opt(text(64, 1)),
  project: opt(units(100)), updatedAt: u53, detail: opt(units(1000)), todoId: opt(id),
  state: one("open", "running", "failed", "held", "recent", "desktop"),
  steps: opt(array(units(120), 8)), until: opt(u53),
});
// A distinct selector means a development peer that only speaks the
// original Factory projection cannot silently answer a scan-status read.
export const connectDreamingRow = row({
  kind: one("repair", "draft", "notice", "workflow", "scan", "correction", "reflection", "started", "measurement", "schedule"),
  title: units(200), projectKey: opt(text(64, 1)), project: opt(units(100)), updatedAt: u53,
  detail: opt(units(1000)), todoId: opt(id), state: one("open", "running", "failed", "held", "recent", "desktop"),
  steps: opt(array(units(120), 8)), until: opt(u53),
  scope: opt(one("profile", "project", "target")), source: opt(units(160)),
  count: opt(u32), coverage: opt(one("partial", "unknown", "old")),
  child: opt(threadKey), scanScopes: opt(array(text(80, 1), 16)),
});
export type ConnectDreamingRow = Infer<typeof connectDreamingRow>;
export type ConnectFactoryRow = Infer<typeof connectFactoryRow>;
export const connectFactoryMetadata = row({ total: u32 });

// This status snapshot never authorizes an action. An Inbox item or thread
// must be read again on its own computer using the phone's current grant.
export const connectFactoryBoardRow = row({
  kind: one("project", "workflow", "autopilot", "backlog", "notice"),
  state: one("working", "quiet", "held", "paused", "failed", "unknown", "needs_you", "recent", "not_checking", "queued"),
  title: units(200), projectKey: opt(text(64, 1)), project: opt(units(100)), detail: opt(units(300)),
  updatedAt: opt(u53), until: opt(u53), checkedAgoMs: opt(u53), thread: opt(threadKey),
  todoId: opt(id), steps: opt(array(units(120), 8)), partial: opt(bool),
});
export type ConnectFactoryBoardRow = Infer<typeof connectFactoryBoardRow>;

const connectTodoRow = row({
  id, backend: id, threadId: id, threadTitle: opt(units(160)), project: opt(units(100)),
  title: units(200), detail: opt(units(1000)), kind: id, updatedAtMs: u64,
  error: opt(units(400)), running: opt(bool), action: opt(connectTodoAction),
  items: opt(array(connectTodoStep, 32, 1)),
});

export function decodeConnectTodo(value: DetCbor) {
  return decodeValue(connectTodoRow, value);
}

function collection<S, T>(profileId: ProfileId, mask: bigint, scope: Schema<S>, item: Schema<T>) {
  return { profileId, mask, scope, item };
}

const projectRoots = row({ kind: lit("roots"), launch: opt(lit(true)) });
export const collections = {
  [Id.THREAD_LIST]: collection(1, 1n, listScope, union(fullRow, compactRow, inventoryRow)),
  [Id.PROJECT_DIRS]: collection(1, 1n, union(
    projectRoots, row({ kind: lit("children"), projectKey: id }),
  ), row({ key: id, label, path: id })),
  [Id.WORKSPACE_DIRS]: collection(5, 17n, threadKey, gitSummary),
  [Id.WORKSPACE_BRANCHES]: collection(5, 17n, directory, row({ name: id, flags: u8, lastCommitAtMs: opt(u64) })),
  [Id.WORKSPACE_COMMITS]: collection(5, 17n, directory, commit),
  [Id.THREAD_QUEUE]: collection(2, 1n, queueScope, union(queueSummary, queueEntry)),
  [Id.THREAD_PRS]: collection(5, 17n, threadKey, pr),
  [Id.THREAD_SUBAGENTS]: collection(2, 1n, threadKey, row({ monitor: id, task: id, title: label })),
  [Id.THREAD_AUDIT_LOGS]: collection(2, 3n, threadKey, row({
    transitionId: id, fromMode: id, toMode: id, status: id, time: u64,
  })),
  [Id.SCHEDULED_ACTIONS]: collection(6, 1n, union(threadScope,
    row({ kind: lit("project"), projectKey: text(4106, 1), scheduleSelection: opt(scheduleSelection) })), scheduledItem({ ...scheduledReview, continuationTooLong: opt(lit(true)) })),
  [Id.THREAD_TODOS]: collection(3, 1n, workScope, todo),
  [Id.THREAD_DEPENDENCIES]: collection(4, 1n, union(threadScope, project,
    row({ kind: lit("feed"), feedId: id, dependencySelection: opt(dependencySelection) })), edge),
  [Id.PEER_DIRECTORY]: collection(1, 1n, row({ kind: lit("visible") }), peerSummary),
} satisfies Record<Id, ReturnType<typeof collection>>;

export const replayCursor = windowCursor;
export type ReplayCursor = Infer<typeof replayCursor>;
const paging = {
  cursor: opt(cursor), pageLimit: opt(limit),
  knownRev: opt(digest), knownBaseline: opt(row({ baselineToken: revision, rangeRev: digest })), resume: opt(replayCursor),
};
const lensRange = array(row({ pageLimit: limit, baselineToken: revision, rangeRev: digest }),
  NAVIGATION_RANGE_REVALIDATION_MAX_PAGES, 1);

export function collectionRequest<K extends Id, S, A>(collectionId: K, scope: Schema<S>, anchor: Schema<A>) {
  const fields = {
    collectionId: lit(collectionId), scope, cursor: paging.cursor, pageLimit: paging.pageLimit,
    anchor: opt(anchor), knownRev: paging.knownRev, knownBaseline: paging.knownBaseline, resume: paging.resume,
  };
  const withRange = row({ ...fields, knownRange: opt(lensRange) });
  const schema: typeof withRange = collectionId === Id.THREAD_LIST ? withRange : row(fields);
  return schema;
}

const listMetadata = union(lensMetadata, queueMetadata);
export function collectionResponse<T, M = Infer<typeof listMetadata>>(
  item: Schema<T>, metadataSchema: Schema<M> = listMetadata as Schema<M>,
) {
  const base = { collectionRev: digest, snapshot: replayCursor };
  const metadata = opt(metadataSchema);
  const window = { ...base, rangeRev: digest };
  const meta = { nextCursor: opt(cursor), totalHint: opt(u32), stringTable: opt(array(text(4096), 4096)) };
  const ops = array(union(pair(lit(1), u16), pair(lit(2), item)), 200);
  return tagged("kind", 1, [
    [1, row({ kind: lit(1), ...base, metadata }, { kind: 1, collectionRev: 2, snapshot: 3, metadata: 10 })],
    [2, row({ kind: lit(2), ...window, nextCursor: meta.nextCursor, metadata }, {
      kind: 1, collectionRev: 2, snapshot: 3, rangeRev: 4, nextCursor: 7, metadata: 10,
    })],
    [3, row({ kind: lit(3), ...window, baselineToken: revision, items: array(item, 200), ...meta, metadata })],
    [4, row({ kind: lit(4), ...window, baselineToken: revision, ops, ...meta, metadata })],
  ]);
}

// THREADS_CORE v12. Only a head offering continuations can receive key 11.
// Child pages use the original closed shape, with metadata inherited from the head.
function lensRangeResponse(bases: Infer<typeof lensRange>, head: Infer<typeof paging.knownBaseline>) {
  const tail = opt(array(collectionResponse(fullRow, lensMetadata), bases.length, 1));
  const common = { collectionRev: digest, snapshot: replayCursor, rangeRev: digest };
  const meta = { nextCursor: opt(cursor), totalHint: opt(u32), stringTable: opt(array(text(4096), 4096)),
    metadata: lensMetadata, rangePages: tail };
  const ops = array(union(pair(lit(1), u16), pair(lit(2), fullRow)), 200);
  return refine(tagged("kind", 1, [
    [2, row({ kind: lit(2), ...common, nextCursor: meta.nextCursor, metadata: lensMetadata, rangePages: tail }, {
      kind: 1, collectionRev: 2, snapshot: 3, rangeRev: 4, nextCursor: 7, metadata: 10, rangePages: 11,
    })],
    [3, row({ kind: lit(3), ...common, baselineToken: revision, items: array(fullRow, 200), ...meta })],
    [4, row({ kind: lit(4), ...common, baselineToken: revision, ops, ...meta })],
  ]), "one lens snapshot and matching range proofs", result => {
    if (result.kind === 2 && !sameValue(head.rangeRev, result.rangeRev)) return false;
    let more = !!result.nextCursor;
    return !result.rangePages || result.rangePages.every((page, i) => {
      const base = bases[i];
      if (!more || page.kind === 1 || page.metadata || !sameValue(page.collectionRev, result.collectionRev)
        || page.snapshot.epoch !== result.snapshot.epoch || page.snapshot.seq !== result.snapshot.seq) return false;
      more = !!page.nextCursor;
      return page.kind === 2 ? sameValue(base.rangeRev, page.rangeRev)
        : (page.kind === 3 ? page.items : page.ops).length <= base.pageLimit;
    });
  });
}

const header = refine(row({
  threadId: id, model: opt(id), executionMode: opt(id), providerState: opt(id), lease: opt(id),
  workspaceCount: u16, inline: array(gitSummary, 16), manifest: dictionary(row({ count: u32, rev: digest }), 13),
  selected: opt(selectedSummary), selection: opt(selection),
}), "inline subset", h => h.inline.length <= h.workspaceCount);
export const describe = refine(row({ thread: threadKey, viewOnly: bool, selection: opt(selectionRequest) }),
  "read-only link lookup", request => request.selection?.inspection
    ? request.viewOnly && Object.keys(request.selection).length === 1
    : !request.viewOnly || !request.selection?.probeWorkingStates && !request.selection?.collection);
export const detail = refine(row({ thread: threadKey, header, snapshot: replayCursor }),
  "matching header thread", v => v.header.threadId === v.thread.threadId);
export function descriptionFor(request: Infer<typeof describe>) {
  return refine(detail, "matching selected thread and page", result => {
    if (result.thread.backend !== request.thread.backend || result.thread.threadId !== request.thread.threadId) return false;
    const answer = result.header.selection;
    if (!answer || !request.selection) return !answer && !request.selection;
    if (request.selection.inspection) {
      if (answer.collectionPage || answer.unchanged || answer.collections || answer.workspaceDirectories) return false;
      if (answer.identity === "present" || answer.identity === "archived") {
        return !!answer.configuration && !!answer.inspection && answer.readiness === "ready";
      }
      return !answer.configuration && !answer.inspection;
    }
    if (answer.inspection) return false;
    const expected = request.selection.collection;
    if (answer.collectionPage) {
      return answer.collectionPage.name === expected?.name && answer.collectionPage.revision === answer.revision
        && !answer.configuration && !answer.unchanged;
    }
    if (answer.unchanged) return !expected && answer.revision === request.selection.knownRevision && !answer.configuration;
    if (answer.identity === "present" || answer.identity === "archived") return !expected && !!answer.configuration;
    return !answer.configuration;
  });
}

export const history = refine(row({
  thread: threadKey, limit, beforeTurnId: opt(id), gapCursor: opt(cursor), desktop: opt(lit(true)),
  // CONNECT v9. Count the images of each message for a phone that asks.
  images: opt(lit(true)),
  // CONNECT v12. Say whether a turn is running, for a phone that asks.
  working: opt(lit(true)),
  // THREADS_CORE v16. Ask when the turns before the running one last changed.
  earlierRevision: opt(lit(true)),
  // CONNECT v13. Name and measure the images instead, so the phone can read them.
  pictures: opt(lit(true)),
  // CONNECT v14. Also say when each message was written and what a turn did, or
  // list only the steps before one message.
  activity: opt(lit(true)), steps: opt(lit(true)),
}), "one history continuation", v => (v.beforeTurnId === undefined || v.gapCursor === undefined)
  && !(v.desktop && (v.images || v.working || v.pictures || v.activity || v.steps)) && !(v.images && v.pictures)
  && (!v.activity || !!v.working && !!v.pictures)
  && (!v.steps || !!v.beforeTurnId && !(v.images || v.working || v.pictures || v.activity))
  && (!v.earlierRevision || (!!v.desktop && v.beforeTurnId === undefined && v.gapCursor === undefined)));
const segment = {
  itemId: id, role: one("user", "assistant", "tool", "system", "developer"),
  content: union(body, resourceRef), origin: id, offset: u32,
};
const turnFields = { turnId: id, items: array(row(segment), 512), gapAfterOffset: opt(u32) };
const turn = row(turnFields);
const threadEvent = row({ ...turnFields, status: opt(one("inProgress", "completed", "failed", "interrupted")) });
export type ThreadEvent = Infer<typeof threadEvent>;
const desktopTurn = row({
  turnId: id, items: array(row({ ...segment, entry: opt(bytes(32768, 1)) }), 512), gapAfterOffset: opt(u32),
});
const portableHistory = row({
  turns: array(turn, 200), earlierTurnId: opt(id), gapCursor: opt(cursor), snapshot: replayCursor,
});
const imageHistory = row({
  turns: array(row({ ...turnFields, items: array(row({ ...segment, images: opt(integer(1, 255)) }), 512) }), 200),
  earlierTurnId: opt(id), gapCursor: opt(cursor), snapshot: replayCursor,
});
const workingHistory = row({
  turns: array(row({ ...turnFields, items: array(row({ ...segment, images: opt(integer(1, 255)) }), 512) }), 200),
  earlierTurnId: opt(id), gapCursor: opt(cursor), snapshot: replayCursor, working: bool,
});
// A picture's reference is the owner's own name for it. `source` is where its
// message embeds it, as an absolute address, when the text names a file.
const picture = row({
  ref: bytes(16, 16), width: opt(integer(1, 0xffffffff)), height: opt(integer(1, 0xffffffff)),
  source: opt(text(4096, 1)), alt: opt(text(512, 1)),
});
const pictureFields = {
  turns: array(row({ ...turnFields, items: array(row({ ...segment, pictures: opt(array(picture, 255, 1)) }), 512) }), 200),
  earlierTurnId: opt(id), gapCursor: opt(cursor), snapshot: replayCursor,
};
const pictureHistory = row(pictureFields);
const pictureWorkingHistory = row({
  ...pictureFields, working: bool,
});
const moment = integer(0, Number.MAX_SAFE_INTEGER);
/** The steps before a message, without what they did. */
const stepCount = row({ count: u32, failed: opt(u32), start: opt(moment), end: opt(moment) });
const step = row({
  kind: one("thinking", "read", "write", "command"), label: text(640),
  status: opt(one("in_progress", "completed", "failed", "cancelled")), start: opt(moment), end: opt(moment),
  text: opt(text(12000, 1)),
});
const activityHistory = row({
  ...pictureFields,
  turns: array(row({ ...turnFields, items: array(row({
    ...segment, pictures: opt(array(picture, 255, 1)), at: opt(moment), steps: opt(stepCount),
  }), 512) }), 200),
  working: bool,
  // The steps after the newest message, and the start of a running turn.
  activity: opt(row({ since: opt(moment), steps: opt(stepCount), latest: opt(array(step, 8, 1)) })),
});
const stepHistory = row({
  turns: array(turn, 0), snapshot: replayCursor, steps: row({ rows: array(step, 200), omitted: opt(u32) }),
}, { turns: 1, snapshot: 4, steps: 7 });
const historyWindowFields = {
  turns: array(desktopTurn, 200), earlierTurnId: opt(id), gapCursor: opt(cursor), snapshot: replayCursor,
};
export const historyWindow = row(historyWindowFields);
// Only a reader that sets `earlierRevision` can receive key 5. The value is
// opaque. Two equal values prove that no change was reported outside the
// running turn between the two reads.
export const latestHistoryWindow = row({ ...historyWindowFields, earlierRevision: opt(replayCursor) });

// §8.9. Each key is a native discriminator. The migration inventory lives
// exclusively in tests. Keep selector and result together for each query.
const page = { cursor: opt(cursor), limit: opt(limit) };
const threadPage = row({ thread: threadKey, ...page });
const listing = row(page);
function list<T>(item: Schema<T>) {
  return row({ items: array(item, 200), nextCursor: opt(cursor) });
}
const named = row({ id, name: label });
const state = row({ id, status: id, revision });
const totals = row({ inputTokens: u64, outputTokens: u64, costMicros: u64 });
const file = row({ path: id, name: id, length: u64 });
const memoryVersion = row({ version: id, exists: bool });
const noteId = text(64, 1);
const promptTarget = row({ messageId: id, turnId: opt(id) });
const rewindMode = one("conversation", "conversation-and-files");
const rewindPreview = row({
  unavailableReason: opt(body), filesUnavailableReason: opt(body),
  files: opt(row({ paths: array(text(4096, 1), 200), insertions: u53, deletions: u53 })),
});
const agentDesignation = row({
  name: id, instructions: opt(body), instructionsDelivery: opt(lit("workspace-file")),
  instructionLineCount: u32, instructionsTooLong: bool, updatedAt: u53,
});
const designationResult = row({
  agent: opt(agentDesignation), agentChange: opt(row({ enabled: bool, error: opt(body), requestedAt: opt(u53) })),
});
const recentScope = one("review", "composer", "todo-dispatch");
const recentSetting = row({ backend: nativeBackend, model: opt(id), reasoningEffort: opt(id), serviceTier: opt(id), fastMode: opt(bool) });
const skillListing = row({
  backend: nativeBackend, fetchedAt: u53,
  codexSkillProfiles: opt(array(row({ id, name: label, hiddenSkills: array(id, 4096) }), 256)),
  data: array(row({
    cwd: opt(text(4096)), errors: opt(array(body, 256)),
    commands: opt(array(row({ name: id, description: opt(body), aliases: opt(array(id, 256)), argumentHint: opt(body),
      backend: opt(nativeBackend), scope: opt(one("backend", "session")), source: opt(lit("provider")) }), 4096)),
    skills: array(row({
      name: id, description: opt(body), shortDescription: opt(body), path: opt(text(4096)), enabled: opt(bool),
      scope: opt(id), mentionOnly: opt(bool), pluginId: opt(id), origin: opt(row({
        kind: one("project", "repository", "personal", "codex-home", "pwragent", "plugin", "built-in", "admin", "other"),
        label, directoryIndex: opt(u32), worktree: opt(bool), pluginId: opt(id),
      })),
    }), 4096),
  }), 256),
});
const model = row({ backend: id, model: id, effort: opt(id) });
const gitThread = row({ gitThread: threadKey });
const prMethod = one("squash", "merge", "rebase");
const mergeSummary = row({
  fallback: prMethod, remembered: opt(prMethod), neverMergeProject: opt(label), mergeBranches: opt(array(label, 256)),
});
const mergeOutcome = union(row({ ok: lit(true), summary: body, queued: opt(bool) }), row({ ok: lit(false), message: body }));
const selectedWorkspace = row({ thread: threadKey, selected: lit(true) });
const selectedDiff = row({ thread: threadKey, selected: lit(true), revision });
const workspaceScope = row({ thread: threadKey, selected: lit(true), owner: peer });
const workspaceScopes = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ | Pwf3GrantScope.SCOPE_GIT_READ;
// A page is always for one attached review on the named owner. GitLab
// reports a diff base separately from the target tip used by merge preflight.
const attachedReview = row({
  owner: peer, thread: threadKey, url: text(1024, 1), head: text(64, 40),
  sourceBranch: id, targetBranch: id, base: opt(text(64, 40)),
});
const reviewSection = one("checks", "comments", "reviews", "discussion", "diff");
const reviewCursor = row({
  page: integer(2, 100), after: opt(text(500, 1)), start: opt(integer(1, 1_200_000)), snapshot: opt(text(64, 64)),
});
const reviewPage = refine(row({ target: attachedReview, section: reviewSection, cursor: opt(reviewCursor) }),
  "cursor for the selected review section", ({ section, cursor }) => !cursor
    || ((section === "discussion") === (cursor.after !== undefined)
      && (section === "diff") === (cursor.start !== undefined)
      && (section === "diff") === (cursor.snapshot !== undefined)));
const reviewResult = row({
  target: attachedReview, section: reviewSection, fetchedAt: u53,
  rows: array(row({ label: text(1024, 1), text: text(48 * 1024) }), 20), truncated: bool, next: opt(reviewCursor),
});
export type ReviewPage = Infer<typeof reviewPage>;
export type ReviewResult = Infer<typeof reviewResult>;
const workspaceOffer = row({
  workspace: row({
    revision, branch: opt(id), head: opt(id), upstream: opt(id), ahead: opt(u32), behind: opt(u32),
    staged: u32, unstaged: u32, untracked: u32, conflicts: u32, partial: bool,
    pulls: array(row({ url: text(1024, 1), number: integer(1, 0xffffffff), title: text(512) }), 8), morePulls: bool,
  }),
  snapshot: replayCursor,
});
export type ViewerWorkspace = Infer<typeof workspaceOffer>["workspace"];
export const workspacePatchLimit = 48 * 1024;
const selectedPatch = row({ patch: text(workspacePatchLimit), truncated: bool, revision });
const previousWorkingState = row({ items: array(gitSummary, 200), nextCursor: opt(cursor), scheduled: opt(bool) });
const previousDiff = row({ items: array(row({ path: id, patch: body }), 200), nextCursor: opt(cursor),
  worktreeDiff: opt(row({ detail: opt(activityDetail) })) });
const workspaceRoute = (within: number) => ({
  within, cases: [{ version: Connect.viewer, equals: [[recordKeys(selectedWorkspace, "selected").selected, true] as const] }],
});

export function workspaceInterestKey(owner: string, thread: ThreadKey) {
  return JSON.stringify([owner, thread.backend, thread.threadId]);
}

const previousPreflight = [
  row({ head: id, base: id, mergeable: bool, checksPassed: bool }),
  row({ gitPolicy: mergeSummary, snapshot: opt(row({ repository: id, pr: u32, head: id, base: id, ready: bool })) }),
] as const;
const mergeTarget = row({ gitThread: threadKey, url: text(1024, 1) });
const mergeExpected = row({ head: id, base: id, sourceBranch: id, targetBranch: id, queue: bool });
const mergeProposal = row({ gitPolicy: mergeSummary, proposal: row({
  expected: mergeExpected, methods: array(prMethod, 3),
}) });
const mergeSelector = row({
  gitThread: threadKey, url: opt(label), method: opt(prMethod), bypassChecks: opt(bool), proposal: opt(lit(true)),
});
const guardedMerge = refine(mergeSelector, "only the attached URL and thread select a merge proposal",
  s => !s.proposal || (!!s.url && !("method" in s) && !("bypassChecks" in s)));
const mergeScopes = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
  | Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_GIT_READ | Pwf3GrantScope.SCOPE_GIT_WRITE;
const pull = row({ repository: id, pr: integer(1, 0xffffffff) });
const run = row({ runId: id });
const service = row({ serviceId: id });
const threadService = row({
  backend: nativeBackend, threadId: id, serviceId: id, ownerInstanceId: peer, ownerSessionId: id,
  address: one("127.0.0.1", "::1"), port: positive, name: id, description: label,
  protocol: one("http", "https", "tcp"), createdAt: u53, expiresAt: u53,
});
const serverIdentity = { serverId: text(512, 1), port: integer(1024, 65535) };
const linkEndpoint = row({
  protocol: one("http", "https"), host: one("localhost", "127.0.0.1", "::1"), port: integer(1024, 65535),
});
const terminal = row({ sessionId: id });
const size = { columns: positive, rows: positive };
const pty = row({
  sessionId: id, lease: id, ...size, outputSeq: u64, thread: opt(threadKey), cwd: opt(text(4096)), shell: opt(label),
  name: opt(label), foregroundCommand: opt(bool), status: opt(one("running", "exited", "restored")),
  createdAt: opt(u53), pid: opt(u53), panelHidden: opt(bool), exitCode: opt(integer(-2147483648, 4294967295)), unknownExit: opt(lit(true)),
});
const snapshot = row({
  session: pty, screen: bytes(131072), reset: bool, timestamp: opt(u53), truncated: opt(bool), pendingEscape: opt(text(131072)),
});
const lease = row({ serviceId: id, lease: id, port: positive, expiresAtMs: u64 });
const allocation = row({ allocationId: id, authority: peer, holder: peer, generation: u64, expiry: u64 });
const policy = row({ enabled: bool, revision });
const review = row({ reviewId: id, thread: threadKey, revision, status: id });
const researchItem = row({ itemId: id, runId: id, title: label, text: body, updatedAtMs: u64 });
const notification = row({ requestId: id, thread: threadKey, text: body, createdAtMs: u64 });
const destination = row({ platform: id, channelId: id, bindingId: opt(id) });
const factory = row({ projectKey: id, runId: id, step: id, generation: u64 });
const factoryItemsReply = (recovery: boolean) => row({
  items: array(factory, 200), nextCursor: opt(cursor), peerResult: opt(factoryReads.factoryPeerLocalItemsResponse(recovery)),
});
const previousFactoryItemsReply = factoryItemsReply(false);
const access = row({ peerId: peer, role: one(...Object.values(PeerRole)), revision });
const flag = row({ enabled: bool });

function query(profileId: ProfileId, mask: bigint) {
  return <S, T>(selector: Schema<S>, result: Schema<T>) => ({ profileId, mask, selector, result });
}
const terminalScope = row({ sessionId: id, lease: id });
const terminalState = row({
  sessionId: id, state: one("attached", "detached", "exit", "interrupted"), exitCode: opt(u32),
});
export const lifecycle = row({
  state: one("pending", "draining", "running", "completed", "failed"),
  progress: integer(0, 100), error: opt(wireError),
});
function atomic<T>(typedState: Schema<T>) {
  return row({ typedState, snapshot: replayCursor });
}

const execution = {
  executionMode: opt(one("default", "auto", "full-access")), serviceTier: opt(id), reasoningEffort: opt(id),
  fastMode: opt(bool), sandbox: opt(id),
  approvalPolicy: opt(union(id, row({ granular: row({
    sandbox_approval: bool, rules: bool, skill_approval: bool, request_permissions: bool, mcp_elicitations: bool,
  }) }))),
};
const agent = row({ name: label, instructions: opt(body), instructionsDelivery: opt(lit("workspace-file")) });
const parent = { parentThreadId: opt(id), parentThreadBackend: opt(nativeBackend), parentThreadInstanceId: opt(peer) };
const creation = {
  ...execution, ...parent, workMode: opt(one("local", "worktree")), branchName: opt(id),
  cyberAccessProgram: opt(one("standard", "daybreakBlue", "daybreakRed")),
};
const launch = {
  ...creation, agent: opt(agent), mcpConnectionIds: opt(array(id, 100)), mcpProviderServersEnabled: opt(bool),
  codexSkillProfileId: opt(id),
};
const launchFailure = row({ message: body });
const createdThread = {
  threadId: id, backend: nativeBackend, executionMode: one("default", "auto", "full-access"),
  pinnedRank: opt(id), autoPinFailure: opt(launchFailure), codexEnvironmentRuntime: opt(runtime),
  codexEnvironmentStartupFailure: opt(row({
    message: body, phase: one("setup", "action"), worktreeCleanupAvailable: bool,
  })),
};
const materialized = row({
  ...createdThread, workMode: one("local", "worktree"), linkedDirectory: opt(linkedDirectory), turnId: opt(id),
  scheduledAction: opt(row({
    id, kind: one("turn", "review", "notification"), origin: one("desktop", "messaging", "agent"),
    status: one("held", "scheduled", "dispatching", "queued", "started", "cancelled", "failed"),
    scheduledFor: u53, createdAt: u53, updatedAt: u53,
  })),
  codexSkillProfile: opt(row({ profileId: id, profileName: label, hiddenSkills: array(label, 4096) })),
  codexSkillProfilePersistenceFailure: opt(launchFailure), turnStartFailure: opt(row({ message: body, phase: one("turn", "review") })),
});
const creationStatus = row({
  operation: opt(row({ ...launchpadFields.creation, result: opt(materialized) })), cancellationAccepted: opt(bool),
});
const launchSettings = row({
  backend: id, model: opt(id), ...launch, codexModelProviderId: opt(id), codexEnvironmentId: opt(id),
  codexEnvironmentActionId: opt(id), codexEnvironmentExecutionTarget: opt(id), tokenMiserEnabled: opt(bool),
  prAutoDispatchEnabled: opt(bool), messagingToolUpdateMode: opt(id),
});
const reactions = row({ include: opt(array(text(128), 32)), exclude: opt(array(text(128), 32)) });
const triIds = row({ include: opt(array(id, 32)), exclude: opt(array(id, 32)) });
const threadFilter = row({ state: opt(id), reactions: opt(reactions), states: opt(triIds), git: opt(triIds) });
// Threads Core v5 carries ranked owner results. Portable thread and project
// searches keep their original literal matching, schema and operation IDs.
const attention = one(...NAVIGATION_ATTENTION_SCOPES);
const gitFilter = one(...NAVIGATION_GIT_FILTER_KINDS);
export const rankedThreadFilter = row({
  state: opt(attention), reactions: opt(reactions),
  states: opt(row({ include: opt(array(attention, 32)), exclude: opt(array(attention, 32)) })),
  git: opt(row({ include: opt(array(gitFilter, 32)), exclude: opt(array(gitFilter, 32)) })),
});
const searchFilters = row({
  backend: opt(id), includeArchived: opt(bool), dateRange: opt(row({ from: opt(u53), to: opt(u53) })),
  projectKeys: opt(array(id, 100)), directoryIds: opt(array(id, 100)), directoryPaths: opt(array(text(4096), 100)),
  models: opt(array(id, 100)), threadFilter: opt(rankedThreadFilter),
});
const searchModes = { contentMode: one("metadata", "available", "required"), semanticMode: one("disabled", "available", "required") };
const searchScope = one(...THREAD_SEARCH_SCOPE_NAMES);
const rank = refine(text(32, 1), "finite decimal", value => Number.isFinite(Number(value)) && String(Number(value)) === value);
export const ownerSearchRequest = row({
  query: text(4096), limit: integer(1, 100), filters: searchFilters,
  contentMode: opt(searchModes.contentMode), semanticMode: opt(searchModes.semanticMode),
});
export const ownerSearchHit = row({
  backend: nativeBackend, threadId: id, identityKey: text(4096), title: body, titleSource: opt(one("explicit", "derived", "fallback")),
  summary: opt(body), projectKey: opt(id), createdAt: opt(u53), updatedAt: opt(u53), archivedAt: opt(u53),
  linkedDirectories: array(linkedDirectory, 64), source: nativeBackend, gitBranch: opt(id), gitWorkingState: opt(gitWorkingState),
  threadStatus: opt(one("active", "idle", "notLoaded", "systemError", "unknown")), inbox: opt(inbox),
  reactions: opt(array(text(128), 32)), model: opt(id), score: rank, confidence: one("high", "medium", "low"),
  matchReasons: array(row({ kind: one(...THREAD_SEARCH_MATCH_REASON_KINDS), field: opt(id), value: opt(body), weight: opt(rank) }), 100),
  snippets: array(row({ scope: searchScope, field: opt(id), text: body, truncated: opt(bool), turnId: opt(id) }), 100),
});
export const ownerSearchSummary = row({
  count: u32, truncated: opt(bool), fetchedAt: u53, query: text(4096), filters: searchFilters, ...searchModes,
  searchedScopes: array(searchScope, 4), unavailableScopes: array(row({
    scope: searchScope, backend: opt(nativeBackend), reason: one("disabled", "unsupported", "not_configured", "not_indexed", "error"),
    message: body,
  }), 100),
});
export type OwnerSearchRequest = Infer<typeof ownerSearchRequest>;
export type OwnerSearchHit = Infer<typeof ownerSearchHit>;
export type OwnerSearchSummary = Infer<typeof ownerSearchSummary>;

const messagingFilter = {
  filter: opt(label), agentOnly: opt(bool), allowedBackends: opt(array(id, 64)), excludeFullAccess: opt(bool), directoryKey: opt(id),
};
const facetMode = opt(one("neutral", "include", "exclude"));
const workspaceQuery = tagged("kind", 1, [
  ["directory-index", row({ kind: lit("directory-index"), filter: opt(label), match: opt(lit("mention")),
    keys: opt(array(id, 100)), paths: opt(array(text(4096), 100)), threadFilter: opt(threadFilter) })],
  ["directory", row({ kind: lit("directory"), directoryKey: id, roots: opt(one("all", "pinned", "unpinned")),
    settled: opt(one("exclude", "only")), snoozed: opt(one("exclude", "only")),
    disclosedParentThreadKeys: opt(array(id, 200)), threadFilter: opt(threadFilter) })],
  ["children", row({ kind: lit("children"), parent: threadKey, directoryKey: opt(id),
    settled: opt(lit("exclude")), snoozed: opt(lit("exclude")) })],
  ["group-members", row({ kind: lit("group-members"), roots: array(threadKey, 100, 1), membershipOnly: opt(lit(true)) })],
  ["exact", row({ kind: lit("exact"), identities: array(threadKey, 100, 1), includeAncestry: opt(bool),
    settled: opt(lit("exclude")), ancestryScope: opt(lit("directory")) })],
  ["search", row({ kind: lit("search"), text: label })],
  ["model-inventory", row({ kind: lit("model-inventory") })],
  ["messaging-threads", row({ kind: lit("messaging-threads"), ...messagingFilter })],
  ["messaging-projects", row({ kind: lit("messaging-projects"), ...messagingFilter, scratchpadFirst: opt(bool) })],
  ["star-map", row({ kind: lit("star-map"), projectKey: opt(id), reactions: opt(reactions),
    filters: row({ attention: facetMode, approval: facetMode, pr: facetMode, unpushed: facetMode, pinned: facetMode, agent: facetMode }) })],
  ["star-map-geometry", row({ kind: lit("star-map-geometry") })],
]);
// Preserve the lens field numbers without changing the collection profile.
// Directory state counts include quiet threads outside Attention.
const workspaceFacet = row({ emoji: text(128), count: u32 });
const workspaceCounts = row({
  total: u32, active: u32, activeRemote: opt(u32), pinned: opt(u32), unread: u32, review: u32,
  approval: opt(u32), input: opt(u32), question: opt(u32), failed: opt(u32), held: opt(u32),
  delivery: opt(u32), blocked: opt(u32), waiting: opt(u32),
  threadStates: opt(row({
    active: opt(u32), "active-local": opt(u32), "active-remote": opt(u32), review: opt(u32),
    approval: opt(u32), input: opt(u32), question: opt(u32), failed: opt(u32), held: opt(u32),
    delivery: opt(u32), blocked: opt(u32), waiting: opt(u32),
  })),
  threadGitStates: opt(row({ uncommitted: u32, unpushed: u32, unknown: u32 })),
  backends: opt(array(nativeBackend, 256)), providers: opt(array(id, 256)),
});
const workspaceMetadata = row({
  counts: workspaceCounts,
  coverage: row({ state: one("checking", "degraded", "complete"), failedProviders: opt(u32), pendingProviders: opt(u32) }),
  collectionSize: opt(u32), attentionReactionFacets: opt(array(workspaceFacet, 64)), lensReactionFacets: opt(array(workspaceFacet, 64)),
});
const modelGroup = row({
  backend: nativeBackend, model: opt(label), modelMigrationRevision: opt(id), threadCount: u32, fastThreadCount: u32,
});
const interval = { start: u32, count: integer(1, 0xffffffff) };
const directoryFields = {
  counts: workspaceCounts, checkoutPaths: opt(array(text(4096), 256)), emptyCheckoutGroupCount: opt(u32),
  repositoryKey: opt(id), repositoryKeys: opt(array(id, 256)), localAvailability: opt(lit("unconfigured")),
  ownerMembershipRevision: opt(id), pinnedRootCount: u32, unpinnedRootCount: u32,
  unpinnedThreadCount: opt(u32), settledRootCount: opt(u32), settledThreadCount: opt(u32),
  settledUnpinnedRootCount: opt(u32), settledUnpinnedThreadCount: opt(u32),
  snoozedRootCount: opt(u32), snoozedThreadCount: opt(u32), snoozedPinnedRootCount: opt(u32),
  snoozedUnpinnedRootCount: opt(u32), snoozedUnpinnedThreadCount: opt(u32),
  nextSnoozeWakeAt: opt(u53), latestUpdatedAt: opt(u53), directoryThreadsCollapsed: opt(bool),
  settledCollapsed: opt(bool), snoozedCollapsed: opt(bool), forgeAutomation: opt(forgeAutomation),
  peerProject: opt(row({ target: row({ scope: lit("remote"), instanceId: peer }), directoryKey: id })),
  gitStatus: opt(launchpadFields.gitStatus), launchpadPresent: bool, launchpadBackend: opt(nativeBackend),
};
const directoryIdentity = { key: id, label, path: opt(text(4096)), kind: one("directory", "workspace", "unlinked") };
const directoryOrder = { threadFilterMatchCount: opt(u32), pinnedRank: opt(id) };
const workspaceDirectory = row({
  ...directoryIdentity, git: opt(gitSummary), threadCount: opt(u32), ...directoryOrder, directoryFields: opt(row(directoryFields)),
});
const selectionDirectory = row({ ...directoryIdentity, ...directoryOrder, ...directoryFields });
const pageDependencies = row({
  version: lit(1), threadKeys: array(text(4096), 4096), prKeys: array(text(4096), 0),
  prKeysComplete: opt(lit(true)), workingStatePaths: opt(array(text(4096), 4096)),
});
const starMapFacets = row({
  matches: row({ attention: u32, approval: u32, pr: u32, unpushed: u32, pinned: u32, agent: u32 }),
  active: u32, unread: u32, attentionReactions: opt(array(workspaceFacet, 64)),
});
const navigationSummary = row({ id, source: nativeBackend, title: label, ...summaryFields });
const admissionState = row({
  activeTurn: opt(row({ backend: nativeBackend, threadId: id, turnId: id })),
  factoryBuilderIsolation: opt(lit(FACTORY_BUILDER_ISOLATION)),
  threadStatus: summaryFields.threadStatus, thread: opt(navigationSummary),
  pendingRequest: opt(row({ method: id, params: row({
    threadId: id, turnId: opt(id), nullTurn: opt(lit(true)), requestId: id, prompt: opt(body),
    bypassSandbox: opt(bool), blockedPath: opt(body), securityWarning: opt(body), midTurnHoldReason: opt(body),
    justification: opt(body),
    acpMcpToolName: opt(label), acpMcpToolDetail: opt(body), options: opt(array(body, 100)),
    subAgent: opt(row({ kind: one("codex-native", "claude"), threadId: opt(id), label: opt(label), role: opt(label) })),
  }) })),
});
const originalContext = row({
  thread: threadKey, turnId: opt(id), causalMessagingSource: opt(row({
    ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(peer),
  })), causalMessagingAmbiguous: opt(bool), messagingTurn: opt(bool),
});
const original = row({
  attachmentId: id, name: label, mimeType: id, sizeBytes: u32, sha256: text(64, 64), receivedAt: u64, expiresAt: u64,
});

const activityTimelineReply = row({ items: array(totals, 200), nextCursor: opt(cursor), report: opt(activityTimelineReport) });

function buildQueries() {
  const nav = query(1, 1n);
  const metadata = query(2, 1n);
  const sensitive = query(2, 3n);
  const git = query(5, 17n);
  const messaging = query(7, 2048n);
  const production = query(8, 1024n);
  const research = query(9, 3n);
  const admin = query(1, 4096n);

  return {
    "directory.roots": nav(listing, list(named)),
    "directory.browse": nav(row({ path: text(4096, 1), ...page, filter: opt(text(1020)) }), row({
      items: array(row({ path: text(4352, 1), name: id, length: u64 }), 100), nextCursor: opt(cursor), truncated: bool,
    })),
    "directory.launchpad": nav(directory, row({ command: label, path: id })),
    "thread.admission": metadata(row({ threadId: id, backend: id, ownerAdmission: opt(lit(true)) }),
      row({ id, status: id, revision, admissionState: opt(admissionState) })),
    "thread.skills": metadata(row({ thread: threadKey, ...page, skillRequest: opt(row({
      cwd: opt(text(4096)), cwds: opt(array(text(4096), 256)), threadId: opt(id),
      refresh: opt(bool), catalog: opt(one("skills", "commands")),
    })) }), row({ items: array(named, 200), nextCursor: opt(cursor), skillListing: opt(skillListing) })),
    "thread.backends": metadata(row({ ...page, providerQuery: opt(catalog.listBackendsRequest) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), providers: opt(catalog.listBackendsResponse) })),
    "model.recents": metadata(row({ ...page, recentScope: opt(recentScope) }),
      row({ items: array(model, 200), nextCursor: opt(cursor), settings: opt(array(recentSetting, 200)) })),
    "usage.activity": sensitive(row({ thread: threadKey, ...page, window: opt(activityWindow) }),
      row({ items: array(totals, 200), nextCursor: opt(cursor), report: opt(activityReport) })),
    "usage.pricing": sensitive(row({
      threadId: id, backend: id, ledger: opt(lit(true)), lineage: opt(familyOptions),
    }), row({
      inputTokens: u64, outputTokens: u64, costMicros: u64, pricing: opt(pricing), family: opt(family),
    })),
    "usage.analysis": sensitive(row({ threadId: id, backend: id, options: opt(analysisOptions) }),
      row({ inputTokens: u64, outputTokens: u64, costMicros: u64, report: opt(analysisReport) })),
    "output.inspect": sensitive(row({ thread: threadKey, outputId: id, offset: u32, source: opt(one("original", "summary")) }),
      row({ text: body, end: bool, range: opt(union(row({ available: lit(false) }),
        row({ available: lit(true), offset: u53, nextOffset: opt(u53), totalCharacters: u53 }))) })),
    "tools.history": sensitive(row({ thread: threadKey, ...page, detail: opt(one("accounting", "analyze")) }), row({
      items: array(row({ tool: id, calls: u32, tokens: u64 }), 200), nextCursor: opt(cursor),
      accounting: opt(accounting), coverage: opt(coverage),
    })),
    "queue.lookup": query(2, 4n)(row({ queueEntryId: id }), row({
      waiting: opt(row({ thread: threadKey, revision })), admitted: opt(row({ turnId: opt(id) })),
    })),
    "turn.active": query(2, 4n)(threadKey, row({ turnId: opt(id) })),
    "rewind.preview": sensitive(row({ thread: threadKey, turnId: id, promptTarget: opt(promptTarget) }),
      row({ items: array(file, 200), nextCursor: opt(cursor), rewindPreview: opt(rewindPreview) })),
    "mcp.connections": sensitive(row({ ...page, mcpDetails: opt(lit(true)) }),
      row({ items: array(state, 200), nextCursor: opt(cursor), connectionPage: opt(array(mcp.connections, 200)) })),
    "mcp.threadConnections": sensitive(row({ thread: threadKey, ...page, mcpDetails: opt(lit(true)) }),
      row({ items: array(state, 200), nextCursor: opt(cursor), mcpSelection: opt(mcp.selection) })),
    "mcp.describe": sensitive(row({ thread: threadKey, ...page, mcpDetails: opt(lit(true)),
      mcpAuthorizationFailures: opt(lit(true)), mcpEventDiscovery: opt(lit(true)) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), mcpReport: opt(mcp.report) })),
    "mcp.app": sensitive(row({ appId: id, invocation: opt(mcp.invocation) }),
      row({ id, name: label, mcpDocument: opt(mcp.document) })),
    "mcp.servers": sensitive(row({ thread: threadKey, ...page, mcpDetails: opt(row({ detail: opt(mcp.detail) })) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), mcpInventory: opt(mcp.servers) })),
    "agent.memory": sensitive(row({ threadId: id, backend: id, memoryRead: opt(union(
      row({ action: one("list", "read_index") }), row({ action: lit("read_note"), noteId }),
    )) }), row({ text: body, revision, memoryResult: opt(union(memoryVersion, row({ noteIds: array(noteId, 128) }))) })),
    "files.recent": sensitive(row({ thread: threadKey, ...page, references: opt(lit(true)) }),
      row({ items: array(file, 200), nextCursor: opt(cursor), recentFiles: opt(array(row({ path: text(4096), label }), 200)) })),
    "files.browse": sensitive(row({ thread: threadKey, path: id, ...page }), list(file)),
    "git.forge": git(row({ projectKey: id, ...page, forgeRead: opt(forgeRead) }),
      row({ items: array(pr, 200), nextCursor: opt(cursor), forgeReply: opt(forgeReply) })),
    "git.review": query(5, workspaceScopes)(reviewPage, reviewResult),
    "git.preflight": git(union(pull, guardedMerge), union(...previousPreflight, mergeProposal)),
    "git.heldWakes": git(row({ projectKey: id, ...page, detailed: opt(lit(true)) }),
      row({ items: array(state, 200), nextCursor: opt(cursor), wakeups: opt(array(heldWake, 200)) })),
    "git.drift": git(union(directory, row({ gitThread: threadKey, expectedBranch: opt(id) })),
      union(row({ expected: id, actual: id }), row({ gitResult: branchDrift }))),
    "git.plan": git(union(directory, gitThread), union(list(file), row({ gitResult: commitPlan }))),
    "git.pullRequests": git(row({ thread: threadKey, ...page, refreshIntent: opt(refreshIntent) }),
      row({ items: array(pr, 200), nextCursor: opt(cursor), pullRefresh: opt(pullRefresh) })),
    "git.status": git(row({ dirId: text(4106, 1), directoryRefresh: opt(row({ additional: array(pickerKey, 511), force: opt(bool) })) }),
      union(atomic(gitSummary), row({ scheduledCount: u32 }))),
    "git.workingState": git(union(row({ thread: threadKey, ...page, refreshTrigger: opt(one("scheduled", "user")) }),
      selectedWorkspace), union(previousWorkingState, workspaceOffer)),
    "git.commits": git(row({ dirId: id, ...page, unpublished: opt(row({ thread: threadKey, maxCommits: opt(u32), maxFilesPerCommit: opt(u32) })) }),
      row({ items: array(commit, 200), nextCursor: opt(cursor), worktreeCommits: opt(worktreeCommits) })),
    "git.diff": git(union(row({ dirId: id, base: id, head: id, ...page, unpublished: opt(row({ thread: threadKey, maxBytes: opt(u32) })) }),
      selectedDiff), union(previousDiff, selectedPatch)),
    "git.lock": git(union(directory, row({ gitThread: threadKey, worktreePath: id })),
      union(row({ holder: opt(threadKey), revision }), row({ gitResult: lockState }))),
    "pty.state": query(10, 64n)(terminalScope, atomic(terminalState)),
    "pty.list": query(10, 64n)(row({ ...page, thread: opt(threadKey), background: opt(lit(true)) }), row({
      items: array(pty, 200), nextCursor: opt(cursor), inventory: opt(row({
        supported: bool, terminals: array(row({
          itemId: id, processId: id, command: body, cwd: label, osPid: opt(u53), cpuPercent: opt(decimal),
          memoryKb: opt(decimal), kind: opt(one("command", "agent", "task")), agentType: opt(label),
          progress: opt(body), background: opt(bool), startedAt: opt(u53),
        }), 200),
      })),
    })),
    "pty.snapshot": query(10, 64n)(row({ sessionId: id, lease: id, lastOutputSeq: u64 }), snapshot),
    "tcp.servers": query(11, 128n)(row({ threadId: id, backend: id, shortLived: opt(lit(true)) }),
      row({ servers: array(row({ ...serverIdentity, command: text(1024), shortLived: opt(lit(true)) }), 64) })),
    "tcp.services": query(11, 128n)(row({ ...page, thread: opt(threadKey), declarations: opt(lit(true)) }),
      row({ items: array(row({ serviceId: id, name: id, port: positive }), 200), nextCursor: opt(cursor),
        declarations: opt(array(threadService, 200)) })),
    "messaging.pdf": messaging(destination, flag),
    "messaging.platforms": messaging(row({ ...page, observation: opt(lit(true)) }),
      row({ items: array(state, 200), nextCursor: opt(cursor), platforms: opt(observations.platforms) })),
    "messaging.destinations": messaging(row({ ...page, lookup: opt(row({ context: originalContext, query: destinationQuery })) }),
      row({ items: array(destination, 200), nextCursor: opt(cursor), reply: opt(destinationReply) })),
    "messaging.binding": messaging(destination, state),
    "admin.workspace": admin(row({ dirId: text(4106, 1), viewer: opt(lit(true)) }), flag),
    "admin.applications": admin(row({ ...page, observation: opt(lit(true)), viewer: opt(lit(true)) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), applications: opt(observations.applications) })),
    "admin.capture": admin(row({ observation: opt(lit(true)), viewer: opt(lit(true)) }),
      row({ id, status: id, revision, capture: opt(observations.capture) })),
    "admin.load": admin(row({ observation: opt(lit(true)), viewer: opt(lit(true)) }),
      row({ busy: u16, capacity: u16, load: opt(observations.load) })),
    "admin.shutdown": admin(ownerTarget, atomic(lifecycle)),
    "admin.update": admin(ownerTarget, atomic(lifecycle)),
    "admin.hostPolicy": admin(row({ facts: opt(lit(true)) }), row({
      enabled: bool, revision, facts: opt(row({
        federationRole: one("full", "contained"), effectiveRole: one("full", "contained"),
        executionModes: array(one("default", "auto", "full-access"), 3),
        agentNetworkByMode: row({ default: bool, auto: bool }), approvals: one("ask", "never"),
        codexOpenAiProviderEnabled: bool,
      })),
    })),
    "admin.peers": admin(listing, list(access)),
    "admin.probe": admin(ownerTarget, row({ reachable: bool, latencyMs: u32 })),
    "factory.items": production(row({ projectKey: id, ...page, peerQuery: opt(factoryReads.factoryPeerLocalItemsRequest) }),
      factoryItemsReply(true)),
    "factory.prStates": production(row({ projectKey: id, ...page, peerQuery: opt(factoryReads.factoryPeerPrStatesRequest) }),
      row({ items: array(pr, 200), nextCursor: opt(cursor), peerResult: opt(factoryReads.factoryPeerPrStatesResponse) })),
    "factory.projects": production(row({ ...page, projectSelection: opt(row({ includeUntracked: opt(bool) })) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), catalog: opt(factoryV2.projects) })),
    "factory.policies": production(row({ projectKey: id, ...page, fleet: opt(fleetRequest), repositories: opt(array(id, 1024)) }),
      row({ items: array(policy, 200), nextCursor: opt(cursor), fleetStatus: opt(fleetStatus), peerPolicies: opt(factoryV2.policies) })),
    "todo.review": query(3, 1n)(workScope, list(review)),
    "todo.environment": query(3, 1n)(threadKey, state),
    "todo.autoFix": query(3, 1n)(threadKey, policy),
    "operator.state": sensitive(ownerTarget, atomic(row({ items: array(notification, 200) }))),
    "notifications.state": sensitive(ownerTarget, atomic(row({ items: array(notification, 200) }))),
    "factory.state": production(factoryScope, atomic(row({
      items: array(factory, 200), prStates: array(pr, 200), policies: array(policy, 200),
    }))),
    "checkout.state": query(12, 1024n)(checkoutScope, atomic(row({ resource: named, allocations: array(allocation, 200) }))),
    "navigation.workspace": nav(refine(row({
      query: workspaceQuery, consumer: id, backend: opt(id), readReason: opt(id), pageSize: opt(integer(1, 100)),
      cursor: opt(text(4096, 1)), anchor: opt(union(threadKey, row({ key: id }))), completeBaselineRevision: opt(id),
      retainedRange: opt(row({ revision: id, ownerEpoch: id, ...interval })), pageIdentity: opt(lit(true)),
      ownerPageBase: opt(text(128)),
    }), "single continuation", s => !(s.anchor && (s.cursor || s.completeBaselineRevision))
      && !(s.retainedRange && (s.cursor || s.completeBaselineRevision))
      && (s.ownerPageBase === undefined || (s.pageIdentity === true && s.consumer === "main-sidebar"
        && s.readReason === "pins" && s.query.kind === "group-members" && !s.query.membershipOnly
        && !s.anchor && !s.retainedRange && !(s.cursor && s.completeBaselineRevision)))), row({
      revision: id, ownerEpoch: id, nextCursor: opt(text(4096, 1)), unchanged: opt(bool), metadata: opt(workspaceMetadata),
      threads: array(fullRow, 100), directories: array(workspaceDirectory, 100),
      modelGroups: opt(array(modelGroup, 100)), rangeUnchanged: opt(row(interval)), rangeStart: opt(u32),
      identity: opt(row({ queryKey: body, countsRevision: id, observation: opt(u53), complete: bool, directoryMatch: opt(lit("mention")),
        selectionDirectory: opt(selectionDirectory), facets: opt(starMapFacets),
        metadataDependencies: opt(pageDependencies), childRowDependencies: opt(pageDependencies),
        directoryGitProof: opt(row({ version: lit(1), directories: array(pair(text(4096), id), 4096) })) })),
      // One slot per output row. -1 consumes a transmitted thread, a pair
      // moves a retained entry and supplies its new order key.
      ownerPagePatch: opt(row({ token: text(128, 1), delta: opt(row({
        base: text(128, 1), slots: array(union(integer(-1, 99), pair(integer(0, 99), text(4096))), 100),
      })) })),
    })),
    "navigation.launchpad": nav(row({ directoryKey: opt(id), knownRevision: opt(id), configuration: opt(lit(true)) }), row({
      revision: id, unchanged: opt(bool), directoryKey: opt(id), defaults: opt(launchSettings),
      launchpad: opt(launchSettings), directoryGitStatus: opt(gitSummary), configuration: opt(launchpadFields.config),
    })),
    "search.metadata": metadata(row({
      query: label, limit, backend: opt(id), includeArchived: opt(bool), projectKeys: opt(array(id, 100)),
      updatedAfter: opt(u64), updatedBefore: opt(u64), threadFilter: opt(threadFilter), jump: opt(lit(true)), rankedMetadata: opt(lit(true)),
    }), row({ threads: array(fullRow, 200), totalCount: u32, truncated: bool,
      jumpResults: opt(row({ results: array(navigationSummary, 50), incomplete: opt(bool), notes: opt(array(body, 100)) })),
      matches: opt(array(row({ id, source: nativeBackend, title: label, ...summaryFields,
        summary: opt(body), isPinned: opt(bool), archiveRetentionStartedAt: opt(u53), archiveRetentionProtectedReason: opt(label),
      }), 200)),
    })),
    "files.resolve": query(2, 257n)(row({ thread: threadKey, references: array(text(4096, 1), 100, 1) }),
      row({ files: array(row({ reference: text(4096, 1), path: text(4096, 1), line: opt(u32), endLine: opt(u32),
        column: opt(u32), previewable: bool }), 100) })),
    "messaging.originals": messaging(row({ context: originalContext, cursor: opt(id) }),
      row({ items: array(original, 100), nextCursor: opt(id) })),
    "launchpad.status": metadata(row({ operationId: id, creationStatus: opt(lit(true)) }), union(row({
      operationId: id, directoryKey: id, backend: opt(id), threadId: opt(id), submittedAt: u64, startedAt: u64,
      updatedAt: u64, finishedAt: opt(u64), cancellable: bool, error: opt(body),
      phase: one("preparing", "setup", "creating", "dispatching", "cancelling", "cancelled", "completed", "failed"),
    }), row({ creationStatus }))),
    "operator.requests": sensitive(row({ thread: threadKey, filter: one("all", "pending", "dismissed"), ...page }), list(notification)),
    "notifications.snapshot": sensitive(threadPage, list(notification)),
    "research.snapshot": research(run, atomic(state)),
    "research.changes": research(row({ runId: id, since: u64, ...page }), list(researchItem)),
    "research.events": research(row({ runId: id, ...page }), list(state)),
    "research.search": research(row({ runId: id, query: id, ...page }), list(researchItem)),
    "research.readItem": research(row({ runId: id, itemId: id }), researchItem),
    "research.harnessStatus": research(run, state),
    "research.harnessCheck": research(run, policy),
    "research.listMathosSwarms": research(listing, list(named)),
    "checkout.discovery": query(12, 1024n)(row({ ...page, authorityQuery: opt(checkoutQuery) }),
      row({ items: array(named, 200), nextCursor: opt(cursor), authorityReply: opt(checkoutReply) })),
    "checkout.status": query(12, 1024n)(allocation, state),
    "owner.watch": metadata(watchSelector, atomic(ownerEvent)),
    "todo.cards": query(3, 3n)(ownerWork.todoCardsRequest, ownerWork.todoCardsReply),
    "operator.queue": sensitive(ownerWork.operatorQueueRequest, ownerWork.operatorQueueReply),
    "research.records": research(ownerWork.researchRecordsRequest, ownerWork.researchRecordsReply),
    "notifications.inbox": sensitive(ownerWork.notificationsInboxRequest, ownerWork.notificationsInboxReply),
    "setup.proposals": sensitive(ownerWork.setupProposalsRequest, ownerWork.setupProposalsReply),
  };
}

export const queries = /* @__PURE__ */ buildQueries();

type Workspace = typeof queries["navigation.workspace"];
export function workspacePageError(selector: Infer<Workspace["selector"]>, page: Infer<Workspace["result"]>) {
  const size = page.threads.length + page.directories.length + (page.modelGroups?.length ?? 0);
  if (size > (selector.pageSize ?? 100)) return E.ERR_ITEM_TOO_LARGE;
  if (page.modelGroups?.length && selector.query.kind !== "model-inventory") return E.ERR_SCOPE_DENIED;
  if (page.ownerPagePatch) {
    if (selector.ownerPageBase === undefined || !page.identity || page.unchanged || page.rangeUnchanged
      || page.directories.length || page.modelGroups) return E.ERR_SCOPE_DENIED;
    const { delta } = page.ownerPagePatch;
    if (delta) {
      if (delta.slots.length > (selector.pageSize ?? 100)) return E.ERR_ITEM_TOO_LARGE;
      const used = new Set<number>();
      let inserts = 0;
      for (const slot of delta.slots) {
        const prior = typeof slot === "number" ? slot : slot[0];
        if (prior === -1) inserts++;
        else if (used.has(prior)) return E.ERR_SCOPE_DENIED;
        else used.add(prior);
      }
      if (delta.base !== selector.ownerPageBase || inserts !== page.threads.length) return E.ERR_SCOPE_DENIED;
    }
  }
  // An acknowledgement names the content the viewer already holds. A page's
  // own revision can be a snapshot ID that is new on every owner read.
  const content = page.identity?.countsRevision ?? page.revision;
  if (page.unchanged && (size || page.nextCursor || content !== selector.completeBaselineRevision)) return E.ERR_SCOPE_DENIED;
  const ack = page.rangeUnchanged;
  const range = selector.retainedRange;
  if (ack && (page.unchanged || size || !range || range.revision !== content || range.ownerEpoch !== page.ownerEpoch
    || range.start !== ack.start || range.count !== ack.count || (page.rangeStart !== undefined && page.rangeStart !== ack.start))) {
    return E.ERR_SCOPE_DENIED;
  }
}

type QueryTag = keyof typeof queries;
function queryRequest<K extends QueryTag>(tag: K) {
  const selector: (typeof queries)[K]["selector"] = queries[tag].selector;
  return row({ tag: lit(tag), selector });
}
export type DomainRead = {
  [K in QueryTag]: Infer<ReturnType<typeof queryRequest<K>>>
}[QueryTag];

const changed = row({ revision });
interface CommandSpec<T, I, R> {
  phoneVersion?: number;
  profileId: ProfileId;
  mask: bigint;
  target: Schema<T>;
  input: Schema<I>;
  result: Schema<R>;
}

function command(profileId: ProfileId, mask: bigint, phoneVersion?: number) {
  function define<T, I>(target: Schema<T>, input: Schema<I>): CommandSpec<T, I, Infer<typeof changed>>;
  function define<T, I, R>(target: Schema<T>, input: Schema<I>, result: Schema<R>): CommandSpec<T, I, R>;
  function define(target: Schema, input: Schema, result: Schema = changed): CommandSpec<unknown, unknown, unknown> {
    return { profileId, mask, target, input, result, phoneVersion };
  }
  return define;
}

const operatorDecision = row({ owner: peer, operatorAction: lit("decide"), thread: threadKey, itemKind: one("question", "request") });
const decisionKey = /* @__PURE__ */ recordKeys(operatorDecision, "operatorAction").operatorAction;
const bindingId = integer(1, 0x7fffffff);
const resourcePurposeKey = /* @__PURE__ */ recordKeys(resourceRef, "purpose").purpose;
const resourceOpen = refine(row({
  ref: resourceRef, direction: one("upload", "download"), streamId: bindingId,
  verifiedOffset: u64, prefixDigest: opt(digest),
}), "direction and verified prefix", v =>
  (v.direction === "download") === isResourceDownload(v.ref.purpose)
  && v.verifiedOffset <= v.ref.length && (!v.verifiedOffset || !!v.prefixDigest));
const resourceOpened = row({ acceptedOffset: u64, streamId: bindingId });
const resourcePrepared = row({
  ref: resourceRef, status,
  media: opt(tagged("kind", 1, [
    ["pdf", row({ kind: lit("pdf"), offset: u53, totalBytes: u53, fileVersion: opt(id) })],
    ["pdfCover", row({ kind: lit("pdfCover"), width: u32, height: u32, pageCount: u32 })],
    ["image", row({ kind: lit("image"), preview: opt(lit(true)) })],
  ] as const)),
});
const releaseResource = row({ ref: resourceRef, release: opt(lit(true)) });
export const resourceOperations = {
  "resource.prepare": { request: prepare, reply: resourcePrepared },
  "resource.open": { request: resourceOpen, reply: resourceOpened },
  "resource.commit": { request: ref, reply: resourceRef },
  "resource.status": { request: ref, reply: status },
  "resource.abort": { request: releaseResource, reply: status },
} as const;
export type ResourceMethod = keyof typeof resourceOperations;
export function isResourceMethod(method: unknown): method is ResourceMethod {
  return typeof method === "string" && Object.hasOwn(resourceOperations, method);
}
function isResourceDownload(purpose: ResourceRef["purpose"]) {
  return purpose === "filePull" || purpose === "transcriptMedia" || purpose === "preview";
}
// Consumption belongs to one live terminal binding. It has no request ID,
// receipt, replay or retry after a stream replacement.
export const ptyStreamAck = row({ sessionId: id, lease: id, streamId: bindingId, bytes: integer(1, 0xffffffff) });

// What one phone message may carry (CONNECT v9). A piece fits one phone frame.
export const maxConnectImages = 8;
export const maxConnectImageBytes = 5 * 1024 * 1024;
export const connectImagePiece = 60 * 1024;
export const connectImageType = one("image/png", "image/jpeg");
export type ConnectImageType = Infer<typeof connectImageType>;

function buildCommands() {
  const place = command(1, 8n);
  const manage = command(2, 8n);
  const submit = command(2, 7n);
  const operate = command(2, 4n);
  const todos = command(3, 8n);
  const phoneTodo = command(3, 8n, Connect.actions);
  const writeGit = command(5, 32n);
  const schedule = command(6, 8n);
  const deliver = command(7, 2048n);
  const unbind = command(7, Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE);
  const build = command(8, 1024n);
  const investigate = command(9, 1028n);
  const shell = command(10, 64n, Connect.viewer);
  const forward = command(11, 128n);
  const checkout = command(12, 1024n);
  const host = command(1, 4096n);
  const assignment = { instanceId: peer, source: one("auto", "override"), updatedAt: u53, removed: opt(bool) };
  const override = row({ instanceId: peer, clear: bool });
  const intakeResult = union(
    row({ status: lit("created"), requestId: id, backend: id, threadId: id }),
    row({ status: lit("failed"), requestId: id, error: body }),
    row({ status: lit("needs_disambiguation"), requestId: id, input: opt(body),
      candidateSource: one("resolver", "label", "recent", "unresolved"),
      candidates: array(row({ directoryKey: label, label, path: opt(label), reason: opt(label) }), 200) }),
  );

  const expected = { expectedTurnId: id };
  const reviewReceipt = row({ revision, reviewResult: opt(row({ backend: nativeBackend, threadId: id, reviewThreadId: id, turnId: id })) });
  const recoveryReceipt = row({ revision, recoveryResult: opt(row({
    dispatched: opt(bool), turnId: opt(id), status: opt(row({
      threadId: id, phase: one("idle", "offered", "armed", "dispatching", "exhausted"),
      mode: opt(one("rate-limit", "transient-error")), attempt: opt(u32), maxAttempts: opt(u32), scheduledAt: opt(u53),
      resetAt: opt(u53), reason: opt(body), armedAt: opt(u53),
    })),
  })) });
  const message = { input: body, resources: opt(resources) };
  const turnOptions = {
    ...execution, model: opt(id), clientUserMessageId: opt(id), reasoningSummary: opt(one("auto", "concise", "detailed", "none")),
    reviewFix: opt(bool), messageOrigin: opt(attribution), collaborationMode: opt(collaborationMode),
  };
  const turnInput = row({
    ...message, queuePolicy: one("reject", "queue"), ...turnOptions,
    mountCreatedThreads: opt(lit(false)), delivery: opt(lit("new_turn")), clearDeveloperInstructions: opt(lit(true)),
    acpRuntime: opt(row({
      configValues: opt(array(row({ key: id, value: label }), 128)), currentModeId: opt(id),
      currentModelId: opt(id), reasoningEffort: opt(id), updatedAt: opt(integer(0, Number.MAX_SAFE_INTEGER)),
    })),
    boundedStart: opt(row({
      before: integer(1, Number.MAX_SAFE_INTEGER), worktreePath: text(4096, 1), repository: text(140, 1),
    })),
    factoryBuilderIsolation: opt(lit(FACTORY_BUILDER_ISOLATION)),
    durableFiles: opt(row({
      textIndex: opt(integer(0, 8)), kinds: array(one("file", "sizedFile", "image", "namedImage"), 8, 1),
      displayNames: opt(array(text(1024, 1), 8, 1)),
    })),
    // CONNECT v9. Images a phone already sent ahead of this turn, in order.
    connectImages: opt(array(row({ digest, mediaType: connectImageType }), maxConnectImages, 1)),
    messagingOrigin: opt(messagingOrigin),
    // CONNECT v12. Join the running turn, or start one when none runs.
    joinRunning: opt(lit(true)),
  });
  const pushedFile = (sizeBytes: Schema<number>) => row({ path: text(4096, 1), sizeBytes, sha256: text(64, 64) });
  const receiveHandoff = command(2, Pwf3GrantScope.SCOPE_THREAD_MANAGE | Pwf3GrantScope.SCOPE_THREAD_OPERATE
    | Pwf3GrantScope.SCOPE_BLOB_WRITE);
  const handoffResult = row({
    handoffId: id, sourceThreadId: id, instanceId: peer, backend: nativeBackend, threadId: id,
    directoryPath: text(4096, 1), sourceArchived: bool, sourceLocked: opt(bool), summarySource: opt(one("agent", "digest")),
    title: opt(label), warnings: array(body, 128),
  });
  const queued = { queueEntryId: id, expectedRevision: revision };
  const scheduled = { actionId: id, expectedRevision: revision };
  const scheduleTarget = tagged("kind", 1, [
    ["thread", row({ kind: lit("thread"), ...message })],
    ["prReview", row({ kind: lit("prReview"), pull })],
    ["extendedReview", row({ kind: lit("extendedReview"), instructions: body })],
  ]);
  const approval = { ...expected, requestId: id, decision: one("approve", "decline", "cancel") };
  const executionMode = one("default", "auto", "full-access");
  const modeResult = row({ revision, modeResult: opt(row({ backend: nativeBackend, threadId: id, executionMode })) });
  const modelOptions = {
    model: opt(id), serviceTier: opt(id), reasoningEffort: opt(id), fastMode: opt(bool),
    cyberAccessProgram: opt(one("standard", "daybreakBlue", "daybreakRed")), resetCyberAccess: opt(lit(true)),
  };
  const controlled = { backend: nativeBackend, threadId: id, requestId: id };
  const controlResult = union(
    row({ ok: lit(true), ...controlled, turnId: id, disposition: one("interrupted", "queued", "steered"),
      idempotentReplay: opt(bool), queueEntryId: opt(id), position: opt(u32), sendPosition: opt(u32),
      queueBlocker: opt(one("review_auto_fix", "earlier_turn", "active_turn", "held", "paused",
        "provider_capacity", "dispatch_in_flight", "dispatch_suspended")) }),
    row({ ok: lit(false), ...controlled, error: row({
      code: one("forbidden", "invalid_arguments", "no_active_turn", "stale_target", "unsupported_backend",
        "unsupported_capability", "project_paused", "provider_automation_restricted"),
      message: body, activeTurnId: opt(id), expectedTurnId: opt(id),
    }) }),
  );
  const branch = row({ branch: id, expectedHead: id });
  const move = row({ dirId: id, destination: id, expectedHead: id });
  const work = row({ runId: id, itemId: id, revision });
  const todoAction = { itemId: id, revision };
  const reviewedStart = row({
    model: id, program: one("daybreakBlue", "daybreakRed"), promptHash: digest,
    executionMode: one("inherit", "default", "auto", "full-access"), nativeAccessMode: opt(id),
    instanceId: opt(peer), reasoningEffort: opt(id), workMode: opt(one("local", "worktree")),
    environment: opt(id), speed: opt(one("standard", "fast", "ultrafast")),
    placement: opt(one("sibling", "sub_thread", "top_level")), startNewThread: opt(bool), allowOpenItems: opt(bool),
  });
  const request = row({ requestId: id });
  const action = row({ actionId: id });
  const environmentRunResult = row({ revision, environmentResult: opt(row({
    backend: nativeBackend, threadId: id, codexEnvironmentRuntime: runtime,
  })) });
  const fallbackTurn = row({
    ...execution, queueEntryId: opt(id), model: opt(id), clientUserMessageId: opt(id), reviewFix: opt(bool),
    reasoningSummary: opt(one("auto", "concise", "detailed", "none")),
    collaborationMode: opt(collaborationMode), clearInstructions: opt(lit(true)), acpRuntime: opt(acpRuntime),
    input: array(row({ type: lit("text"), text: body }), 128, 1),
  });
  const setting = row({ name: id, value: union(id, bool, u32) });
  const order = row({ threads: array(threadKey, 200), revision });
  const binding = { lease: id, streamId: bindingId };
  const tcpBinding = row({ ...binding, port: positive, expiresAtMs: u64 });

  const placementCommands = () => ({
    "directory.register": place(ownerTarget, row({ path: text(4096, 1), name: label }), row({ dirId: text(4106, 1) })),
    "directory.remove": place(directory, row({ revision, placementInput: opt(placement.directory) }),
      row({ revision, placementResult: opt(placement.removed) })),
    "directory.archive": place(directory, row({ revision, placementInput: opt(placement.directory) }),
      row({ revision, placementResult: opt(placement.removed) })),
    "directory.seen": place(directory, row({ revision, placementInput: opt(placement.directory) }),
      row({ revision, placementResult: opt(placement.marked) })),
    "attention.release": place(ownerTarget, row({ lease: id })),
    "thread.create": command(2, 8n, Connect.actions)(ownerTarget, row({
      backend: nativeBackend, projectKey: opt(text(4106, 1)), model: opt(id), title: opt(label), ...launch,
      cwd: opt(text(4096, 1)), codexEnvironmentRuntime: opt(runtime), acpRuntime: opt(acpRuntime),
    }), row({
      ...createdThread, codexSkillProfile: opt(row({ profileId: id, profileName: label, hiddenSkills: array(label, 4096) })),
      codexSkillProfilePersistenceFailure: opt(launchFailure),
    })),
    "thread.fork": manage(threadKey, refine(row({
      turnId: opt(id), title: opt(label), ...creation, beforeTurnId: opt(id), deferGoalContinuation: opt(bool),
      model: opt(id), modelProvider: opt(id), projectKey: opt(text(4106, 1)), worktreeBranchMode: opt(one("attached", "detached")),
      excludedWorktreePaths: opt(array(text(4096), 100)), codexEnvironmentSetupProgressKey: opt(id),
      directoryPath: opt(text(4096, 1)), directoryKind: opt(one("directory", "workspace", "unlinked")), directoryLabel: opt(label),
    }), "single fork boundary", v => !v.turnId || !v.beforeTurnId), row({
      ...createdThread, sourceThreadId: id, workMode: one("local", "worktree"), linkedDirectory: opt(linkedDirectory),
      gitBranch: opt(id), observedGitBranch: opt(id),
    })),
    "thread.archive": manage(threadKey, row({ revision, placementInput: opt(placement.archive) }),
      row({ revision, placementResult: opt(placement.archived) })),
    "thread.restore": manage(threadKey, row({ revision, placementInput: opt(placement.restore) }),
      row({ revision, placementResult: opt(placement.restored) })),
    "thread.undoArchive": manage(threadKey, row({ requestId: id, placementInput: opt(placement.restore) }),
      row({ revision, placementResult: opt(placement.restored) })),
    "thread.rename": manage(threadKey, row({ title: label, expectedName: opt(label) })),
    "thread.seen": manage(threadKey, row({ seq: u64, placementInput: opt(row({ seenAt: opt(u53), keepWatermark: bool })) }),
      row({ revision, placementResult: opt(placement.seen) })),
    "thread.reaction": manage(threadKey, row({ reaction: label, present: opt(bool) }), row({ reactions: array(text(128), 200) })),
    "thread.lock": manage(threadKey, row({ enabled: bool, placementInput: opt(placement.lock) }),
      row({ revision, placementResult: opt(placement.locked) })),
    "thread.hibernate": manage(threadKey, row({ enabled: opt(bool), restore: opt(bool) }),
      row({ hibernated: bool, keepAwake: bool, restoreError: opt(body) })),
    "thread.pin": manage(threadKey, row({ enabled: bool, rank: opt(id) }), row({ pinnedRank: opt(id) })),
    "thread.settle": manage(threadKey, row({ enabled: bool, placementInput: opt(placement.settle) }),
      row({ revision, placementResult: opt(placement.settled) })),
    "directory.settle": manage(directory, row({ revision, placementInput: opt(placement.settleDirectory) }),
      row({ revision, placementResult: opt(placement.settledDirectory) })),
    "thread.snooze": manage(threadKey, row({ until: u64, placementInput: opt(lit(true)) }),
      row({ revision, placementResult: opt(placement.snoozed) })),
    "thread.undoPlacement": manage(threadKey, row({ requestId: id, placementInput: opt(placement.undo) }),
      row({ revision, placementResult: opt(placement.undone) })),
    "thread.reorderPins": manage(project, row({ threads: array(threadKey, 200), revision, placementInput: opt(placement.threadOrder) }),
      row({ revision, placementResult: opt(placement.ranks) })),
    "directory.pin": manage(directory, row({ enabled: bool, placementInput: opt(placement.pin) }),
      row({ revision, placementResult: opt(placement.pinned) })),
    "directory.reorderPins": manage(ownerTarget, row({ dirs: array(id, 200), revision, placementInput: opt(placement.directoryOrder) }),
      row({ revision, placementResult: opt(placement.ranks) })),
    "thread.mount": manage(threadKey, row({ owner: peer, child: threadKey, mount: opt(mount) }),
      row({ revision, mounted: opt(lit(true)) })),
    "thread.parent": manage(threadKey, union(row({ parent: opt(threadKey), revision }), row({ groupAction: parentMutation })),
      row({ revision, parentReply: opt(parentReply) })),
    "thread.order": manage(threadKey, union(order, row({ groupAction: childOrder })), row({ revision, ordered: opt(ordered) })),
    "thread.collapse": manage(threadKey, row({ enabled: bool, collapseDetails: opt(lit(true)) }),
      row({ revision, collapseResult: opt(row({ backend: nativeBackend, parentThreadId: id, collapsed: bool })) })),
  });
  const turnCommands = () => ({
    "turn.start": command(2, 7n, Connect.threads)(
      row({
        threadId: id, backend: id, factoryAdmission: opt(lit(true)), durableFiles: opt(lit(true)),
        // THREADS_CORE v10. Ask the owner to keep a queued contact refusal's reason on the receipt.
        refusalReason: opt(lit(true)),
      }),
      turnInput,
      union(row({ turnId: id }), row({ refusalReason: text(1024, 1) }, { refusalReason: 2 })),
    ),
    "turn.steer": submit(threadKey, row({
      ...message, ...expected, fallback: one("none", "queue", "start"), delivery: opt(one("next", "now")),
      messageOrigin: opt(attribution), mountCreatedThreads: opt(lit(false)),
      followUp: opt(row({
        displayText: body, text: opt(array(body, 128)), executionMode: opt(one("default", "auto")),
        model: opt(id), collaborationMode: opt(collaborationMode), clearDeveloperInstructions: opt(lit(true)),
        serviceTier: opt(id), reasoningEffort: opt(id), fastMode: opt(bool), reviewFix: opt(bool),
      })),
      messagingOrigin: opt(messagingOrigin),
    }), row({
      turnId: id, disposition: opt(one("held", "queued", "steered", "scheduled", "started")),
      queueEntryId: opt(id), queueEntryCreatedAt: opt(u53), holdReason: opt(body), fallbackReason: opt(lit("native-review")),
      // Retain scheduler identities and decisions without storing prompts or attachments in receipts.
      action: opt(row({
        id, status: one("held", "scheduled", "dispatching", "queued", "started", "cancelled", "failed"),
        scheduledFor: u53, queueEntryId: opt(id), turnId: opt(id), errorMessage: opt(body),
        manualReleaseRequired: opt(bool), holdCause: opt(lit("thread_lock")), createdAt: u53, updatedAt: u53,
      })),
    })),
    "turn.queue": submit(threadKey, row({ ...message, ...turnOptions }), row({ queueEntryId: id })),
    "turn.restart": operate(threadKey, row({ ...expected, recoverNow: opt(lit(true)) }), recoveryReceipt),
    "queue.edit": operate(threadKey, union(
      row({ ...queued, ...message }), row({ queueEntryId: id, replacement: attribution, ...message }),
    ), row({
      turnId: id, queueEntryId: opt(id), position: opt(u32), sendPosition: opt(u32), queueEntryCreatedAt: opt(u53),
      queueBlocker: opt(one("review_auto_fix", "earlier_turn", "active_turn", "held", "paused",
        "provider_capacity", "dispatch_in_flight", "dispatch_suspended")),
    })),
    "queue.cancel": operate(threadKey, row({ ...queued, queueOptions: opt(row({ expectedContentHash: opt(id) })) }),
      row({ revision, queueResult: opt(row({ queueEntryId: id, cancelled: bool, turnId: opt(id),
        disposition: opt(one("cancelled", "already_admitted", "not_found", "content_changed")) })) })),
    "queue.release": operate(threadKey, row({ ...queued, queueOptions: opt(lit(true)) }),
      row({ revision, queueResult: opt(row({ queueEntryId: id, turnId: opt(id), errorMessage: opt(body),
        disposition: one("started", "blocked", "busy", "not_found", "not_head", "not_held") })) })),
    "queue.reorder": operate(threadKey, row({ ...queued, position: u32, queueOptions: opt(row({ beforeQueueEntryId: opt(id) })) }),
      row({ revision, queueResult: opt(row({ queueEntryId: id, queueEntryIds: opt(array(id, 4096)),
        disposition: one("moved", "unchanged", "not_found", "anchor_not_found", "held") })) })),
    "queue.pause": operate(threadKey, row({ ...queued, paused: bool, queueOptions: opt(lit(true)) }),
      row({ revision, queueResult: opt(row({ queueEntryId: id, paused: opt(bool), pauseRevision: opt(u53),
        disposition: one("updated", "unchanged", "not_found", "held") })) })),
    "turn.recover": operate(threadKey, row({ ...expected, action: one("resume", "abandon", "retry"),
      recoveryAction: opt(one("arm", "disarm", "cancel", "retry-now")) }), recoveryReceipt),
    "review.start": operate(threadKey, row({ ...expected, instructions: body, reviewOptions: opt(reviewOptions) }), reviewReceipt),
    "review.pr": operate(threadKey, row({ ...expected, pull, reviewOptions: opt(reviewOptions) }), reviewReceipt),
    "review.extended": operate(threadKey, row({ ...expected, instructions: body, scope: id, reviewOptions: opt(reviewOptions) }), reviewReceipt),
    "review.messaging": command(2, 2052n)(threadKey, row({ ...expected, destination,
      reviewOptions: opt(reviewOptions), reviewSource: opt(reviewSource) }), reviewReceipt),
    "turn.control": operate(threadKey, union(row({ ...expected, action: one("pause", "resume", "stop") }),
      row({ operation: one("stop", "steer"), requestId: id, expectedTurnId: opt(id), texts: opt(array(body, 128)),
        messageOrigin: opt(attribution), resources: opt(resources) })), row({ revision, controlResult: opt(controlResult) })),
    "turn.interrupt": operate(threadKey, row(expected)),
    "agent.stop": operate(threadKey, row({ ...expected, agentId: id, stopDetails: opt(lit(true)) }),
      row({ revision, stoppedAt: opt(u53) })),
    "agent.dismissFailed": operate(threadKey, row({ ...expected, attempts: opt(array(row({ monitorId: id, attemptId: id }), 256)) }),
      row({ revision, dismissedCount: opt(u32) })),
    "thread.compact": operate(threadKey, row({ ...expected, compactDetails: opt(lit(true)) }),
      row({ revision, compactResult: opt(row({ backend: nativeBackend, threadId: id, turnId: id, itemId: opt(id) })) })),
    "thread.rewind": operate(threadKey, row({ ...expected, toTurnId: id,
      rewindRequest: opt(row({ target: promptTarget, mode: rewindMode, removedTurnCount: opt(u32) })),
    }), row({ revision, rewindResult: opt(row({ updatedAt: u53, restoredFileCount: opt(u32), logged: bool })) })),
    "thread.undoRewind": operate(threadKey, row({ requestId: id, undoDetails: opt(lit(true)) }),
      row({ revision, undoneAt: opt(u53) })),
    "schedule.upsert": schedule(threadKey, row({
      existing: opt(row(scheduled)), scheduledAt: u64, repeatMs: opt(bigint(1n)), target: scheduleTarget, scheduleWrite: opt(scheduleWrite),
    }), action),
    "schedule.cancel": schedule(threadKey, row({ ...scheduled, nextSteps: opt(lit(true)) })),
    "schedule.run": schedule(threadKey, row(scheduled)),
    "mcp.configure": manage(threadKey, row({ connections: array(id, 100), mcpOptions: opt(mcp.options) }),
      row({ revision, mcpSelection: opt(mcp.selection) })),
    "execution.set": manage(threadKey, row({ mode: id, acpMode: opt(row({
      source: one("configOption", "mode", "model"), optionId: id, value: id,
    })), modeDetails: opt(lit(true)), phoneSettings: opt(phoneSettingsMarker) }), modeResult),
    "execution.queue": manage(threadKey, row({ mode: id, ...expected, modeDetails: opt(lit(true)) }),
      row({ revision, queuedMode: opt(row({ backend: nativeBackend, threadId: id, queuedExecutionMode: executionMode, queuedAt: u53 })) })),
    "execution.cancel": manage(threadKey, row({ requestId: id, modeDetails: opt(lit(true)) }), modeResult),
    "runtime.option": manage(threadKey, row({ name: id, value: union(id, bool, u32), source: opt(one("configOption", "mode", "model")) }),
      row({ revision, runtimeResult: opt(row({ backend: nativeBackend, threadId: id, runtimeState: opt(acpRuntime) })) })),
    "thread.agent": manage(threadKey, row({ agentId: id, agentEdit: opt(union(
      lit("clear"), row({ name: id, instructions: opt(body) }),
    )) }), row({ revision, designationResult: opt(designationResult) })),
    "agent.writeMemory": manage(threadKey, row({ text: body, revision, memoryEdit: opt(union(
      row({ action: lit("write_index"), version: id }),
      row({ action: one("write_note", "delete_note"), noteId, version: id }),
    )) }), row({ revision, memoryVersion: opt(memoryVersion) })),
    "thread.tokenMiser": manage(threadKey, row({ enabled: union(bool, lit("inherit")) })),
    "thread.jobMonitor": manage(threadKey, flag),
    "thread.model": manage(threadKey, row({ backend: id, model: id, effort: opt(id), modelOptions: opt(row(modelOptions)), phoneSettings: opt(phoneSettingsMarker) }),
      row({ revision, modelResult: opt(row({ backend: nativeBackend, threadId: id, ...modelOptions })) })),
    "model.record": manage(ownerTarget, union(model, row({ recentScope, recent: recentSetting }))),
    "mcp.call": operate(threadKey, row({ ...expected, appId: id, tool: id, arguments: array(setting, 64),
      toolCall: opt(mcp.toolCall) }), row({ revision, toolReply: opt(mcp.toolReply) })),
    "approval.decide": operate(threadKey, row({ ...approval, answer: opt(approvalEvidence),
      screenshots: opt(array(row({ questionId: id, ref: resourceRef }), 8, 1)) }),
      row({ revision, answered: opt(row({ ...controlled, turnId: opt(id) })) })),
    "approval.guardian": operate(threadKey, row({ ...approval, event: opt(approvalEvidence) }),
      row({ revision, approved: opt(bool) })),
    "environment.continue": operate(threadKey, row({ actionId: id, environmentRequest: opt(row({ fallbackTurn: opt(fallbackTurn) })) }),
      row({ revision, environmentResult: opt(row({
        backend: nativeBackend, threadId: id, turnId: opt(id),
        scheduledActionId: opt(id),
        turnStartFailure: opt(row({ message: body, phase: one("turn", "review") })),
      })) })),
    "environment.acknowledge": operate(threadKey, row({ actionId: id, environmentRequest: opt(row({ acknowledgedAt: opt(u53) })) }),
      row({ revision, environmentResult: opt(row({ backend: nativeBackend, threadId: id, acknowledged: bool })) })),
    "environment.run": operate(threadKey, row({ actionId: id, environmentRequest: opt(row({ cwd: opt(text(4096, 1)) })) }), environmentRunResult),
    "environment.stop": operate(threadKey, row({ actionId: id, environmentRequest: opt(row({ mode: one("stop", "terminate") })) }), environmentRunResult),
    "environment.set": manage(threadKey, row({
      environmentId: id, environmentRequest: opt(row({ clear: bool, actionId: opt(id) })),
    }), row({ revision, environmentResult: opt(row({
      backend: nativeBackend, threadId: id, codexEnvironmentRuntime: opt(runtime),
    })) })),
    "launchpad.ensure": manage(directory, row({ ensure: opt(launchpadFields.ensure) }),
      row({ revision, ensured: opt(launchpadFields.ensured) })),
    "directory.attach": manage(threadKey, row({ dirId: text(4106, 1), attachment: opt(row({ preferredBackend: opt(nativeBackend) })) }),
      row({ revision, attachedDirectory: opt(launchpadFields.attached) })),
    "directory.detach": manage(threadKey, row({ dirId: text(4106, 1), detachment: opt(row({
      id, path: label, label, kind: one("local", "worktree"), worktreePath: opt(label),
    })) }), row({ revision, detachedDirectory: opt(launchpadFields.detached) })),
    "launchpad.materialize": manage(directory, row({
      operationId: opt(id), submittedAt: opt(u53), input: opt(body), resources: opt(resources),
      launchpad: opt(row({
        backend: nativeBackend, directoryKind: one("directory", "workspace", "unlinked"), directoryLabel: label,
        directoryPath: opt(text(4096)), createdAt: u53, updatedAt: u53, workMode: one("local", "worktree"),
        executionMode: one("default", "auto"), agent: opt(agent), branchName: opt(id), acpRuntime: opt(acpRuntime),
        model: opt(id), reasoningEffort: opt(id), fastMode: opt(bool), serviceTier: opt(id),
        mcpConnectionIds: opt(array(id, 100)), mcpProviderServersEnabled: opt(bool),
        cyberAccessProgram: opt(one("standard", "daybreakBlue", "daybreakRed")),
        codexSkillProfileId: opt(id), clearSkillProfile: opt(lit(true)), codexModelProviderId: opt(id),
        codexEnvironmentId: opt(id), codexEnvironmentActionId: opt(id), codexEnvironmentExecutionTarget: opt(one("local", "remote")),
        messagingToolUpdateMode: opt(one("show_none", "show_less", "show_some", "show_more", "show_all")),
        tokenMiserEnabled: opt(bool), prAutoDispatchEnabled: opt(bool), ...parent,
        fullAccess: opt(lit(true)),
      })), agent: opt(agent), ...parent, messageOrigin: opt(attribution), clearDeveloperInstructions: opt(lit(true)),
      scheduledFor: opt(u53), releaseLaunchpadOnSubmit: opt(bool), codexEnvironmentSetupProgressKey: opt(id),
      codexEnvironmentSelector: opt(id), worktreeBase: opt(one("current_branch", "default_branch")),
      requiredWorkMode: opt(one("local", "worktree")), collaborationMode: opt(collaborationMode), reviewTarget: opt(reviewTarget),
      // THREADS_CORE v15. An intake launch is automated even without a source thread.
      pwragentOrigin: opt(lit(true)), voiceStart: opt(voiceStart),
    }), materialized),
    "launchpad.manage": manage(union(directory, row({ creationKey: row({ operationId: id }) })),
      union(row({ action: one("create", "cancel"), revision, operationId: opt(id) }), row({ cancelCreation: lit(true) })),
      row({ revision, creationStatus: opt(creationStatus) })),
    "files.record": manage(threadKey, row({ files: array(file, 100) })),
  });
  const workspaceCommands = () => ({
    "git.clone": writeGit(union(project, ownerTarget), row({
      repository: text(2048, 1), branch: opt(id), root: opt(text(4096, 1)), folderName: opt(text(255, 1)),
    }), union(row({ directoryKey: text(4106, 1), directoryPath: text(4096, 1), directoryLabel: label }), row({ cancelled: lit(true) }))),
    "git.cancelClone": writeGit(union(project, ownerTarget), request, row({ requested: bool })),
    "git.detach": writeGit(threadKey, row({ repository: id, pr: integer(1, 0xffffffff), provider: opt(id) }),
      row({ revision, detached: opt(row({ backend: nativeBackend, threadId: id, detachedPrKeys: array(id, 128), prs: array(pullRequest, 128) })) })),
    "git.autoDispatch": writeGit(union(pull, row({ gitThread: threadKey, prKey: opt(id) })), flag,
      row({ revision, autoFix: opt(row({ backend: nativeBackend, threadId: id, enabled: bool, prKey: opt(id) })) })),
    "git.cancelDispatch": writeGit(union(pull, gitThread), union(request, row({ fingerprint: id, pending: lit(true) })),
      row({ revision, cancellation: opt(row({ backend: nativeBackend, threadId: id, fingerprint: id, cancelled: bool })) })),
    "git.dispatch": writeGit(union(pull, gitThread), union(row({ expectedHead: id }), row({ fingerprint: id, pending: lit(true) })),
      row({ revision, acceptance: opt(row({ backend: nativeBackend, threadId: id, fingerprint: id, accepted: bool })) })),
    "git.watch": writeGit(union(pull, gitThread), union(flag, row({ watchCommand })),
      row({ revision, watchResult: opt(watchResult) })),
    "git.automation": writeGit(project, union(policy, row({ automation: automationSettings })),
      row({ revision, configured: opt(row({ directoryKey: id, automation: automationSettings })) })),
    "git.resolveWake": writeGit(project, union(row({ wakeId: id, decision: one("resume", "dismiss") }),
      row({ resolutions: array(resolveWake, 512, 1) })), row({ revision, results: opt(array(row({
        entryId: id, status: one("sent", "discarded", "suppressed", "not_found", "failed"), error: opt(body),
      }), 512)) })),
    "git.squashMerge": writeGit(union(pull, row({ gitThread: threadKey, repository: id, pr: integer(1, 0xffffffff), url: label })),
      row({ expectedHead: id, expectedBase: id, strategy: lit("squash"), rememberMethod: opt(bool), method: opt(prMethod), bypassChecks: opt(bool) }),
      union(row({ sha: id }), row({ gitMerge: mergeOutcome }))),
    "git.expectedBranch": writeGit(union(directory, gitThread), union(branch,
      row({ gitAction: row({ branch: id }) })), union(changed, row({ gitResult: updatedBranch }))),
    "git.retainDrift": writeGit(union(directory, gitThread), union(branch,
      row({ gitAction: row({ expectedBranch: id, observedBranch: id }) })), union(changed, row({ gitResult: retainedBranch }))),
    "git.switch": writeGit(union(directory, gitThread), union(branch,
      row({ gitAction: row({ branch: id }) })), union(changed, row({ gitResult: switchedBranch }))),
    "git.draft": writeGit(union(directory, gitThread), union(branch,
      row({ gitAction: lit(true) })), union(row({ message: body }), row({ gitResult: draftedMessage }))),
    "git.commitPush": writeGit(union(directory, gitThread), union(row({ expectedHead: id, message: body, branch: id }),
      row({ gitAction: row({ remote: id, message: body }) })), union(changed, row({ gitResult: pushResult }))),
    "git.handoff": writeGit(threadKey, union(move, row({ gitAction: handoff })), union(changed, row({ gitResult: handedOff }))),
    "git.newWorktree": writeGit(threadKey, union(move, row({ gitAction: handoff })), union(changed, row({ gitResult: handedOff }))),
    "git.recreate": writeGit(threadKey, union(move, row({ gitAction: row({
      worktreePath: id, skipCheckpoint: opt(bool), detached: opt(bool),
    }) })), union(changed, row({ gitResult: recreated }))),
    "git.moveMain": writeGit(threadKey, union(move, row({ gitAction: row({
      worktreePath: id, approvedLockReason: opt(body),
    }) })), union(changed, row({ gitResult: moved }))),
    "git.remove": writeGit(threadKey, union(row({ dirId: id, lease: id }), row({ gitAction: array(removal, 256, 1) })),
      union(changed, row({ gitResult: row({ results: array(removed, 256) }) }))),
    "pty.open": shell(ownerTarget, row({ ...size, dirId: opt(id), thread: opt(threadKey),
      streamId: opt(bindingId), resumeSessionId: opt(id) }), pty),
    "pty.resize": command(10, 64n)(terminal, row({ ...binding, ...size })),
    "pty.detach": shell(terminal, row(binding)),
    "pty.reattach": shell(terminal, row({ lease: opt(id), streamId: bindingId, lastOutputSeq: u64 }), snapshot),
    "pty.close": shell(terminal, union(row({ lease: id, retainHistory: opt(bool), streamId: opt(bindingId) }),
      row({ backgroundThread: threadKey })), row({ revision, terminated: opt(bool) })),
    "tcp.lease": forward(service, row({ port: positive, requestedExpiry: u64 }), lease),
    "tcp.renew": forward(service, lease, lease),
    "tcp.release": forward(service, lease),
    "tcp.open": forward(service, tcpBinding, tcpBinding),
    "tcp.close": forward(service, tcpBinding),
    "tcp.remove": forward(service, lease),
    "dependency.write": command(4, 8n)(threadKey, union(row({ action: one("upsert", "remove"), edge, revision }),
      row({ dependencyMutation })), row({ revision, dependencyReply: opt(dependencyReply) })),
    "todo.write": todos(workScope, row({ ...todoAction, title: label, status: id })),
    "todo.review": todos(workScope, review),
    // CONNECT v16. Take back the dismissal that made this revision.
    "todo.resolve": phoneTodo(workScope, row({ ...todoAction, reopen: opt(lit(true)) })),
    "todo.batch": todos(workScope, row({ items: array(row(todoAction), 200, 1) })),
    "todo.check": phoneTodo(workScope, row({ ...todoAction, checked: bool })),
    "todo.project": todos(workScope, row({ ...todoAction, projectKey: id })),
    "todo.access": todos(workScope, row({ ...todoAction, peerId: peer, enabled: bool })),
    "todo.action": phoneTodo(workScope, refine(row({ ...todoAction, actionId: id, start: opt(reviewedStart), voiceStart: opt(voiceStart) }),
      "reviewed choices belong to a thread start", v => (!v.voiceStart || !!v.start) && (!v.start || v.actionId === "start_thread")),
      row({ revision, startedThread: opt(row({ backend: id, threadId: id, instanceId: opt(peer), instanceLabel: opt(label),
        setupFailure: opt(label) })), result: opt(body), prelaunchRefusal: opt(bool) })),
    "todo.plan": todos(workScope, row({ ...todoAction, plan: body })),
    "todo.disarm": todos(workScope, row(todoAction)),
    "todo.deploy": phoneTodo(workScope, row({ ...todoAction, environment: id })),
    "todo.ack": todos(row({ feedId: id }), row({ seq: u64 })),
    "operator.reply": operate(threadKey, row({ requestId: id, text: body })),
    "notifications.seen": operate(threadKey, request),
    "notifications.dismiss": operate(threadKey, request),
    "notifications.manage": operate(threadKey, row({ requestId: id, enabled: bool })),
    "handoff.prepare": receiveHandoff(ownerTarget, row({
      repository: opt(text(4096, 1)), automatedInitiator: opt(bool), continuation: opt(row({ backend: nativeBackend })),
      git: opt(row({ head: id, ref: id, origin: text(4096, 1), sourceBranch: opt(id), cwdRelative: opt(text(4096)) })),
      gitBundle: opt(row({
        head: id, indexCommit: id, worktreeCommit: id, bundleRefPrefix: id, origin: opt(text(4096)),
        sourceBranch: opt(id), upstreamRef: opt(id), fetchRefs: array(id, 4096), prerequisites: array(id, 4096),
        cwdRelative: opt(text(4096)),
      })),
    }), row({
      version: one(2, 3), platform: id, git: opt(row({ head: id })), gitBundle: opt(row({ head: id })),
      backends: opt(array(nativeBackend, 256)),
    })),
    "handoff.send": command(2, 12n)(threadKey, row({
      targetInstanceId: peer, handoffId: opt(id), operation: one("copy", "move"), targetRepositoryPath: opt(text(4096, 1)),
      automatedInitiator: opt(bool), continuation: opt(row({
        backend: opt(nativeBackend), model: opt(id), reasoningEffort: opt(id), executionMode: opt(one("default", "auto")),
        summaryMode: opt(one("agent", "digest")), instructions: opt(body), runningPolicy: opt(one("wrap_up", "wait", "stop")),
        fullAccess: opt(lit(true)),
      })),
    }), handoffResult),
    "handoff.import": receiveHandoff(ownerTarget, row({
      handoffId: id, file: pushedFile(u32), targetRepositoryPath: opt(text(4096, 1)), automatedInitiator: opt(bool),
    }), handoffResult),
    "messaging.deliver": deliver(destination, row({ ...message, delivery: opt(row({ context: originalContext, action: deliveryAction })) }),
      row({ revision, reply: opt(destinationReply) })),
    "file.push": command(2, 512n)(ownerTarget, row({ ref: row({ ...resourceIdentity, purpose: lit("filePush") }) }),
      // resource.prepare requires CORE_BULK_WINDOW for the second size range.
      pushedFile(union(u32, integer(2 ** 32, Number.MAX_SAFE_INTEGER)))),
    "messaging.exportOriginal": deliver(originalContext, row({ attachmentId: id, receiptId: id }), original),
    "pty.rename": command(10, 64n)(terminal, row({ lease: id, name: label })),
    "messaging.upload": deliver(destination, ref),
    "factory.step": build(project, union(row({ projectKey: id, runId: id, step: id, generation: u64, dispatch: opt(fleetDispatch) }),
      row({ factoryAction: factoryV2.advance })), row({ revision, dispatched: opt(fleetDispatched), factoryReply: opt(factoryV2.advanced) })),
    "factory.pr": command(8, 1056n)(project, union(row({ factory, branch: id, base: id, title: label }),
      row({ factoryAction: factoryV2.open })), row({ revision, factoryReply: opt(factoryV2.opened) })),
    "factory.continuation": build(threadKey, union(row({ factory, enabled: bool }),
      row({ factoryAction: factoryV2.control })), row({ revision, factoryReply: opt(factoryV2.controlled) })),
    "factory.autopilot": build(project, union(row({ enabled: bool, revision, configure: opt(fleetConfiguration) }),
      row({ factoryAction: factoryV2.setMode })), row({ revision, configured: opt(fleetConfigured), factoryReply: opt(factoryV2.modeResult) })),
    "factory.refinery": build(project, union(row({ factory, assignee: peer }),
      row({ factoryAction: factoryV2.sync })), row({ revision, factoryReply: opt(factoryV2.synced) })),
    "research.work": investigate(run, work),
    "research.prepare": investigate(run, row({ instructions: body })),
    "research.withdraw": investigate(run, work),
    "research.update": investigate(run, researchItem),
    "research.harnessStart": investigate(run, model),
    "research.harnessReconcile": investigate(run, work),
    "checkout.request": checkout(ownerTarget, row({ resourceId: id, units: positive, durationMs: bigint(1n), holder: peer,
      authorityAction: opt(checkoutAction) }), union(allocation, checkoutOutcome)),
    "checkout.extend": checkout(allocation, row({ expiry: u64, authorityAction: opt(checkoutAction) }), union(allocation, checkoutOutcome)),
    "checkout.release": checkout(allocation, row({ authorityAction: opt(checkoutAction) }), union(changed, checkoutOutcome)),
    "checkout.cancel": checkout(ownerTarget, row({ requestId: id, authorityAction: opt(checkoutAction) }), union(changed, checkoutOutcome)),
    "checkout.delegate": checkout(allocation, row({ delegate: peer, authorityAction: opt(checkoutAction) }), union(allocation, checkoutOutcome)),
  });
  const administration = () => ({
    "admin.reloadMcp": host(viewerOwnerTarget, row({ reloadThread: opt(threadKey) })),
    "admin.launch": host(viewerOwnerTarget, row({ applicationId: id, launch: opt(row({
      kind: one("editor", "terminal"), targetPath: label, targetLine: opt(u32), targetColumn: opt(u32),
    })) })),
    "admin.trust": host(project, row({ enabled: bool, trust: opt(row({ configPath: opt(label) })) }),
      row({ revision, trustResult: opt(row({ projectPath: label, configPath: opt(label), trusted: bool })) })),
    "admin.icon": host(viewerOwnerTarget, row({ icon: id, assignment: opt(override) }),
      row({ revision, assignments: opt(array(row({ ...assignment, icon: one(...CELESTIAL_ICON_IDS) }), 256)) })),
    "admin.name": host(viewerOwnerTarget, row({ shortName: id, assignment: opt(override) }),
      row({ revision, entries: opt(array(row({ ...assignment, basis: label, shortLabel: label }), 256)) })),
    "admin.intake": host(viewerOwnerTarget, row({ peerId: peer, intake: opt(row({
      requestId: id, request: body, directoryKey: opt(label), input: opt(body),
    })), resources: opt(resources) }), row({ revision, intakeResult: opt(intakeResult) })),
    "admin.peerPolicy": host(ownerTarget, row({
      peerId: peer, role: one(...Object.values(PeerRole)), revision,
      assignedRole: opt(one("full", "contained")), sequence: opt(u53),
    })),
    "admin.membership": host(ownerTarget, row({ peerId: peer, member: bool, declaredRole: opt(one("full", "contained")) }),
      row({ revision, assignedRole: opt(one("full", "contained")) })),
    "outpost.modelSync": host(ownerTarget, row({
      backend: id, model: id, effort: opt(id), providers: opt(array(row({
        id, name: label, port: integer(1, 65535), placeholder: label, models: opt(array(id, 512)),
        discoverModels: opt(bool), contextWindowCap: opt(u53), harnesses: opt(array(one("codex", "opencode"), 2)), local: opt(bool),
      }), 256)),
    }), row({ revision, sync: opt(union(lit("synced"), row({ conflicts: array(id, 256), reason: body }),
      row({ status: lit("failed"), reason: body }))) })),
    "outpost.update": host(ownerTarget, row({ version: id, details: opt(lit(true)) }), row({
      revision, installation: opt(row({ status: one("updated", "up_to_date", "unsupported", "failed"),
        currentVersion: opt(id), targetVersion: opt(id), restarting: opt(bool), message: body })),
    })),
    "outpost.shutdown": host(ownerTarget, row({ drainMs: u32 })),
    "tcp.declareLink": forward(row({ threadId: id, backend: id, refusalReason: opt(lit(true)) }), linkEndpoint,
      union(threadService, row({ refusalReason: one("port_unmentioned", "forwarding_disabled") }, { refusalReason: 13 }))),
    "tcp.stopServer": forward(threadKey, row(serverIdentity)),
    "todo.change": todos(row({ owner: peer, nextSteps: opt(lit(true)) }), ownerWork.todoChangeRequest, ownerWork.todoChangeReply),
    "operator.respond": operate(union(row({ owner: peer, operatorAction: one("reply", "markSeen", "dismiss") }), operatorDecision),
      ownerWork.operatorRespondRequest, ownerWork.operatorRespondReply),
    "research.apply": investigate(ownerTarget, ownerWork.researchApplyRequest, ownerWork.researchApplyReply),
    "notifications.change": operate(ownerTarget, ownerWork.notificationsChangeRequest, ownerWork.notificationsChangeReply),
    // A binding ID joins its conversation key and its thread, so it can
    // outgrow the 512 bytes either part may have.
    "messaging.unbind": unbind(threadKey, row({ bindingId: text(1024, 1), connectionId: opt(text(1024, 1)) }),
      row({ outcome: one("revoked", "not_found"), notifiedPlatform: bool })),
    "setup.decide": operate(ownerTarget, ownerWork.setupDecideRequest, ownerWork.setupDecideReply),
    "git.merge": command(5, mergeScopes, Connect.viewer)(mergeTarget,
      row({ expected: mergeExpected, method: prMethod, rememberMethod: opt(bool),
        voiceCard: opt(row({ key: ownerWork.inboxKey, digest })) }), mergeOutcome),
  });
  return { ...placementCommands(), ...turnCommands(), ...workspaceCommands(), ...administration() };
}

export const commands = /* @__PURE__ */ buildCommands();

type Command = typeof commands;
export type CommandTag = keyof Command;
type CommandValue<S extends "dispatch" | "lookup" | "receipt"> = {
  [K in CommandTag]: Infer<ReturnType<typeof commandSchemas<K>>[S]>
}[CommandTag];
export type Dispatch = CommandValue<"dispatch">;
export type Lookup = CommandValue<"lookup">;
export type Receipt = CommandValue<"receipt">;

export const staleDispatchMs = 5n * 60_000n;

/**
 * The owner's work ended without an outcome, so no later read can add one. An
 * uncertain receipt that only went stale can still be completed by its work.
 */
export function endedUncertain({ state, acceptedAtMs, updatedAtMs }: Pick<Receipt, "state" | "acceptedAtMs" | "updatedAtMs">) {
  return state === "uncertain" && updatedAtMs - acceptedAtMs < staleDispatchMs;
}

type HashInput<D> = D extends Dispatch ? Pick<D, "tag" | "owner" | "target" | "typedInput"> : never;
export function dispatchHashInput(dispatch: HashInput<Dispatch>): DetCbor {
  const spec = commands[dispatch.tag];
  return encodeValue(row({
    tag: lit(dispatch.tag), owner: peer, target: spec.target, typedInput: spec.input,
  }, dispatchKeys), {
    tag: dispatch.tag, owner: dispatch.owner, target: dispatch.target, typedInput: dispatch.typedInput,
  });
}

export function commandSchemas<K extends CommandTag>(tag: K):
  ReturnType<typeof commandRecords<K, Command[K]["target"], Command[K]["input"], Command[K]["result"]>> {
  const spec: Command[K] = commands[tag];
  const target: Command[K]["target"] = spec.target;
  const input: Command[K]["input"] = spec.input;
  const result: Command[K]["result"] = spec.result;
  return commandRecords(tag, target, input, result);
}

// CONNECT v18. The steps of a thread start that is still running: only those it
// has begun, in order, by the owner's clock. `updatedAtMs` is then the owner's
// time of the answer, so a phone can time the last one without its own clock.
const startupStages = array(row({
  id: one("worktree", "setup", "provider"), startedAtMs: u64, endedAtMs: opt(u64),
  outcome: opt(one("failed", "cancelled", "skipped")),
}), 3);
export type StartupStages = Infer<typeof startupStages>;

// Infer the common envelope independently of the growing command union.
function commandRecords<K extends string, T extends Schema, I extends Schema, R extends Schema>(
  tag: K, target: T, input: I, result: R,
) {
  const identity = { tag: lit(tag), owner: peer, requestId: id };
  const callerScope = opt(id);
  // Only a thread start has steps to ask for.
  const start = tag === "thread.create";
  const asked = opt(lit(true)), steps = opt(startupStages);
  const ask = (start ? { stages: asked } : {}) as { stages: typeof asked };
  const phoneAsk = (tag === "thread.model" || tag === "execution.set" ? { phoneSettings: asked } : {}) as { phoneSettings: typeof asked };
  const answer = (start ? { stages: steps } : {}) as { stages: typeof steps };
  const dispatch = row({
    ...identity, createdAtMs: u64, payloadHash: digest, target, typedInput: input, callerScope,
  });
  const subscriptionLookup = row({ ...identity, target, callerScope, ...ask });
  const lookup = row({ ...identity, target, callerScope, ...ask, ...phoneAsk });
  const receipt = refine(row({
    requestId: id, owner: peer, payloadHash: digest,
    state: one("accepted", "dispatching", "dispatched", "completed", "uncertain"),
    acceptedAtMs: u64, updatedAtMs: u64, expiresAtMs: u64,
    queueEntryId: opt(id), result: opt(result), outcome: opt(one("completed", "failed", "cancelled")),
    tag: lit(tag), target, snapshot: replayCursor, ...answer,
  }), "owner receipt lifecycle", v => {
    if (tag === "operator.respond") {
      const { target, result } = v as { target: { operatorAction: string }; result?: Infer<typeof ownerWork.operatorRespondReply> };
      if (target.operatorAction === "decide" || result?.kind === "decide") {
        if (target.operatorAction !== "decide") return false;
        if (!result && v.outcome === "completed") return false;
        if (result && (result.kind !== "decide" || v.outcome !== ("refused" in result.value ? "failed" : "completed"))) return false;
      }
    }
    const r = v as { result?: unknown; target?: unknown; stages?: unknown };
    return (v.state === "dispatching" || r.stages === undefined)
      && (v.state === "completed") === (v.outcome !== undefined)
      && v.acceptedAtMs <= v.updatedAtMs && v.updatedAtMs <= v.expiresAtMs
      && (tag !== "turn.queue" || v.queueEntryId !== undefined)
      && ((tag !== "turn.start" && tag !== "tcp.declareLink") || !r.result || typeof r.result !== "object" || !("refusalReason" in r.result)
        || (v.outcome === (tag === "turn.start" ? "cancelled" : "failed") && typeof r.target === "object" && r.target !== null
          && "refusalReason" in r.target && (r.target as { refusalReason?: unknown }).refusalReason === true));
  });
  return { dispatch, lookup, receipt, subscriptionLookup };
}

const streamId = integer(0x40000000, 0x7fffffff);
const relay = row({ linkStreamId: streamId });
const relayed = row({ ownerLinkStreamId: streamId });
const ack = row({ subId: u32, current: replayCursor });

// CONNECT v8: the TCP streams behind one localhost link, carried in calls
// because a phone has no Lane 4. The phone numbers the streams. `end` is a
// FIN, `reset` drops the stream, and `hold` asks the other side to pause it.
export const linkStreams = array(refine(row({
  stream: integer(1, 0xffffffff), data: opt(bytes(32768, 1)), end: opt(lit(true)), reset: opt(lit(true)), hold: opt(bool),
}), "a stream change", item => item.data !== undefined || !!item.end || !!item.reset || item.hold !== undefined), 64);
export type LinkStreams = Infer<typeof linkStreams>;
const link = row({ link: u32 });
const empty = row({});
const linkCalls = {
  open: [row({
    tag: lit("open"), thread: threadKey, protocol: one("http", "https"),
    host: one("localhost", "127.0.0.1", "::1"), port: integer(1024, 65535),
    // Absent for the gateway's own threads.
    owner: opt(peer),
  }), link],
  pull: [row({ tag: lit("pull"), link: u32 }), row({ streams: linkStreams })],
  push: [row({ tag: lit("push"), link: u32, streams: linkStreams }), empty],
  close: [row({ tag: lit("close"), link: u32 }), empty],
} as const;
export type LinkOpen = Infer<(typeof linkCalls)["open"][0]>;

// CONNECT v9: a phone sends the images of one message ahead of it, in calls
// that fit its frames. They are named by content, so a repeated piece changes
// nothing, and a turn that names them is bound to exactly these bytes.
const imageCalls = {
  // Asks before anything is sent. A refusal is a sentence for the person.
  check: [refine(row({
    tag: lit("check"), thread: opt(threadKey), launch: opt(row({ backend: id, model: opt(id) })),
  }), "one destination", v => !v.thread !== !v.launch), row({ refusal: opt(text(240, 1)) })],
  put: [refine(row({
    tag: lit("put"), digest, mediaType: connectImageType, length: integer(1, maxConnectImageBytes),
    offset: integer(0, maxConnectImageBytes), data: bytes(connectImagePiece, 1),
  }), "one aligned piece", v => v.offset % connectImagePiece === 0
    && v.data.length === Math.min(connectImagePiece, v.length - v.offset)), row({ complete: bool })],
} as const;
// CONNECT v11, on verified phone ingress, for any computer. One computer's
// share of the action inbox: a page of what waits on the operator, everything
// about one item, and the operator's decision on a request. A to-do's own
// action still runs through the v7 commands.
const inboxKey = ownerWork.inboxKey, inboxText = text(3 * 65536);
const inboxProjectKey = text(64, 1);
export const inboxPageLimit = 50;
const inboxItem = row({
  key: inboxKey, kind: one("approval", "mcp-approval", "mcp-input", "questionnaire", "question", "dependency", "todo"),
  label: units(80), title: units(200), detail: opt(units(200)),
  // The owner's record of when the item opened. It never follows the thread.
  openedAtMs: u53,
  backend: id, threadId: id, threadTitle: opt(units(160)), project: opt(inboxProjectKey),
  // Its turn is paused until this is answered.
  blocking: opt(lit(true)),
  // An answer was accepted and has not reached the thread yet.
  answered: opt(lit(true)),
});
const inboxPosition = row({ openedAtMs: u53, key: inboxKey });
const inboxSection = row({ kind: one("text", "code", "diff", "fact", "warning"), label: opt(inboxText), text: inboxText });
const inboxChoice = row({
  id: inboxKey, label: inboxText, effect: one("allow", "decline", "cancel"), role: one("primary", "decline", "other"),
});
const inboxField = row({
  id: inboxKey, label: inboxText, description: opt(inboxText), kind: one("text", "number", "boolean", "single", "multi"),
  required: opt(lit(true)), options: opt(array(row({
    value: inboxText, label: inboxText, description: opt(inboxText), preview: opt(inboxText),
  }), inboxLimits.options, 1)),
  other: opt(lit(true)), secret: opt(lit(true)), value: opt(array(inboxText, 256)),
});
const inboxRequest = row({
  title: inboxText, sections: array(inboxSection, inboxLimits.sections), fields: array(inboxField, inboxLimits.fields), choices: array(inboxChoice, 128),
  note: opt(units(400)),
});
const inboxTodoFields = {
  todo: connectTodoRow, sections: array(inboxSection, 64),
  // The whole prompt, and the hash that the v7 start command repeats.
  prompt: opt(inboxText), promptHash: opt(digest),
};
const inboxTodo = row({ ...inboxTodoFields, startDestination: opt(digest) });
const legacyInboxItem = refine(row({ item: inboxItem, digest, request: opt(inboxRequest), todo: opt(row(inboxTodoFields)) }),
  "one kind of item", v => (v.item.kind === "todo") === !!v.todo && !v.request === !!v.todo);
const inboxCalls = {
  list: [
    row({
      tag: lit("list"), oldestFirst: opt(lit(true)), projects: opt(array(inboxProjectKey, 64, 1)),
      after: opt(inboxPosition), limit: opt(integer(1, inboxPageLimit)),
    }),
    row({
      items: array(inboxItem, inboxPageLimit), next: opt(inboxPosition),
      // Everything the filter matches, not just this page.
      total: u32, revision: bytes(8, 8),
      projects: array(row({
        key: inboxProjectKey, label: units(100), repositoryKeys: array(text(512, 1), 8), count: u32,
      }), 64),
      // Items this phone cannot open, and whether requests were left out
      // because this link may not answer them.
      hidden: opt(u32), withheld: opt(lit(true)),
    }),
  ],
  item: [
    row({ tag: lit("item"), key: inboxKey, identifyStart: opt(lit(true)) }),
    refine(row({ item: inboxItem, digest, request: opt(inboxRequest), todo: opt(inboxTodo) }), "one kind of item",
      v => (v.item.kind === "todo") === !!v.todo && !v.request === !!v.todo),
  ],
  decide: [
    row({ tag: lit("decide"), requestId: id, ...ownerWork.decisionFields }),
    ownerWork.decisionOutcome,
  ],
} as const;
type InboxCalls = typeof inboxCalls;
export type InboxCall = { [K in keyof InboxCalls]: Infer<InboxCalls[K][0]> }[keyof InboxCalls];
export type InboxReply<K extends keyof InboxCalls> = Infer<InboxCalls[K][1]>;
export type InboxWireItem = Infer<typeof inboxItem>;
export function encodeInboxReply<K extends keyof InboxCalls>(tag: K, value: InboxReply<K>): DetCbor {
  return encodeValue(inboxCalls[tag][1] as unknown as Schema<InboxReply<K>>, value);
}
export function decodeInboxReply<K extends keyof InboxCalls>(tag: K, value: DetCbor): InboxReply<K> {
  return decodeValue(inboxCalls[tag][1] as unknown as Schema<InboxReply<K>>, value);
}
export function encodeInboxCall(value: InboxCall): DetCbor {
  return encodeValue(inboxCalls[value.tag][0] as unknown as Schema<InboxCall>, value);
}

// CONNECT v13: a phone reads a picture of a message it can read, in pieces
// that fit its frames. It names the picture as the history did, never a file.
const pictureType = one("image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/svg+xml");
export type ConnectPictureType = Infer<typeof pictureType>;
export const connectPictureTypes: ReadonlySet<string> = new Set<ConnectPictureType>([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/svg+xml",
]);
const pictureCall = [
  refine(row({
    tag: lit("get"), thread: threadKey, message: id, ref: bytes(16, 16), size: one("preview", "full"), offset: u32,
  }), "one aligned piece", v => v.offset % connectImagePiece === 0),
  refine(row({
    digest, mediaType: pictureType, length: integer(1, 0xffffffff), data: bytes(connectImagePiece, 1),
    // A smaller copy. Without it a preview is already the whole picture.
    reduced: opt(lit(true)),
  }), "one piece of the picture", v => v.data.length <= v.length),
] as const;
export type PictureCall = Infer<(typeof pictureCall)[0]>;
export type PicturePiece = Infer<(typeof pictureCall)[1]>;
// CONNECT v28: a phone opens a file that a reply in this thread links. It
// sends the link, and the owner looks for it in its own copy of the replies.
export const maxReplyFileBytes = 32 * 1024 * 1024;
const fileCall = [
  refine(row({ tag: lit("file"), thread: threadKey, path: text(4096, 1), offset: u32 }),
    "one aligned piece", v => v.offset % connectImagePiece === 0),
  refine(row({ digest, length: integer(1, maxReplyFileBytes), data: bytes(connectImagePiece, 1) }),
    "one piece of the file", v => v.data.length <= v.length),
] as const;
export type FileCall = Infer<(typeof fileCall)[0]>;
export type ImageCall = Infer<(typeof imageCalls)["check"][0]> | Infer<(typeof imageCalls)["put"][0]>;

// CONNECT v15: one live voice call between a phone and the computer it is
// paired with. Only the offer, the answer, words and events go here. Audio
// goes straight between the phone and the voice service.
const voiceCallId = text(64, 8), voiceSdp = text(32768, 1);
const voiceThread = row({
  // Absent for the gateway's own threads.
  owner: opt(peer), computer: units(100), backend: id, threadId: id, title: units(200),
  running: opt(lit(true)), unread: opt(lit(true)), waiting: opt(lit(true)),
});
const voiceAsk = row({
  // Names one read-back. The same request asked again has another number.
  ask: u32, owner: opt(peer), computer: units(100), backend: id, threadId: id, title: units(200),
  key: inboxKey, question: units(2000),
  // `reading` and `listening` can end in a spoken yes. `tap` never does.
  state: one("reading", "listening", "tap", "deciding", "allowed", "declined", "closed"), note: opt(units(240)),
});
export const voiceEndReasons = ["ended", "replaced", "lost-phone", "access", "service", "backend", "muted", "gateway"] as const;
const voiceEvents = [
  ["answer", row({ kind: lit("answer"), sdp: voiceSdp })],
  ["live", row({ kind: lit("live") })],
  ["said", row({ kind: lit("said"), role: one("user", "assistant"), text: units(4000), done: opt(lit(true)) })],
  ["thinking", row({ kind: lit("thinking"), active: bool })],
  ["tool", row({
    kind: lit("tool"), use: u32, tool: units(80), state: one("running", "done", "failed"), target: opt(units(160)), computer: opt(units(100)),
  })],
  ["threads", row({ kind: lit("threads"), title: units(80), threads: array(voiceThread, 50), more: opt(lit(true)) })],
  ["open", row({ kind: lit("open"), thread: voiceThread })],
  ["ask", row({ kind: lit("ask"), ask: voiceAsk })],
  ["ended", row({ kind: lit("ended"), reason: one(...voiceEndReasons), detail: opt(units(240)) })],
] as const;
const voiceEvent = tagged("kind", 1, voiceEvents);
// v19 keeps the original pull response byte-compatible. A closing instruction
// names the finished user transcript that authorized it, never just a tool name.
const voicePlaybackEvent = tagged("kind", 1, [
  ...voiceEvents,
  ["closing", row({ kind: lit("closing"), request: integer(1, 0xffffffff), summary: units(500) })],
] as const);
export type VoiceEvent = Infer<typeof voicePlaybackEvent>;
export type VoiceThread = Infer<typeof voiceThread>;
export type VoiceAsk = Infer<typeof voiceAsk>;
const voiceCalls = {
  // Asked before the microphone. A reason other than `ready` names what to fix.
  status: [row({ tag: lit("status") }), row({
    state: one("ready", "busy", "old-codex", "signed-out", "unavailable"), acts: opt(lit(true)), detail: opt(units(240)),
  })],
  // Repeating a start is harmless. A new call ends this phone's previous one.
  start: [row({ tag: lit("start"), call: voiceCallId, sdp: voiceSdp, approvals: opt(lit(true)) }), empty],
  // `line` counts the phone's connections in this call. What a broken one still
  // delivers must not undo what a later one said.
  // `after` is the last event the phone handled. Anything later comes again.
  pull: [row({ tag: lit("pull"), call: voiceCallId, line: u32, after: u32 }), row({
    events: array(row({ seq: integer(1, 0xffffffff), event: voiceEvent }), 64),
  })],
  // What only the phone knows, in the order it happened there.
  push: [refine(row({
    tag: lit("push"), call: voiceCallId, line: u32, speaking: opt(bool), hearing: opt(bool), muted: opt(bool), visible: opt(bool),
    viewing: opt(row({ owner: opt(peer), thread: opt(threadKey) })), text: opt(text(8000, 1)), dismiss: opt(u32),
    // The person can turn spoken approvals on or off during a call.
    approvals: opt(bool),
  }), "one change", v => ["speaking", "hearing", "muted", "visible", "viewing", "text", "dismiss", "approvals"]
    .filter(name => (v as Record<string, unknown>)[name] !== undefined).length === 1), empty],
  end: [row({ tag: lit("end"), call: voiceCallId }), empty],
  // Both peers must recognize this offer. A matching profile number alone
  // cannot opt a development build into an unfamiliar playback contract.
  startLaunch: [row({ tag: lit("startLaunch"), call: voiceCallId, sdp: voiceSdp, approvals: opt(lit(true)) }), empty],
  listenLaunch: [row({ tag: lit("listenLaunch"), call: voiceCallId, line: u32, after: u32 }), row({
    events: array(row({ seq: integer(1, 0xffffffff), event: voicePlaybackEvent }), 64),
    launch: opt(row({ use: u32, request: voiceCallId, computer: units(100), project: units(160) })),
  })],
  decideLaunch: [row({ tag: lit("decideLaunch"), call: voiceCallId, line: u32, request: voiceCallId, allow: bool }), row({ accepted: bool })],
  startPlayback: [row({ tag: lit("startPlayback"), call: voiceCallId, sdp: voiceSdp, approvals: opt(lit(true)) }), empty],
  resume: [row({ tag: lit("resume"), call: voiceCallId, line: u32, request: integer(1, 0xffffffff) }), empty],
  listen: [row({ tag: lit("listen"), call: voiceCallId, line: u32, after: u32 }), row({
    events: array(row({ seq: integer(1, 0xffffffff), event: voicePlaybackEvent }), 64),
  })],
  // v29: submit once, then check without ever dispatching missing text.
  text: [row({ tag: lit("text"), call: voiceCallId, line: u32, message: voiceCallId, text: text(8000, 1),
    viewing: row({ owner: opt(peer), thread: opt(threadKey) }),
  }), row({ state: one("pending", "accepted", "uncertain", "missing") })],
  textStatus: [row({ tag: lit("textStatus"), call: voiceCallId, line: u32, message: voiceCallId }),
    row({ state: one("pending", "accepted", "uncertain", "missing") })],
  openStatus: [row({ tag: lit("openStatus"), call: voiceCallId, line: u32, use: u32,
    target: row({ owner: opt(peer), backend: id, threadId: id }),
  }), row({ current: bool })],
} as const;
type VoiceCalls = typeof voiceCalls;
export type VoiceCall<K extends keyof VoiceCalls = keyof VoiceCalls> = { [T in K]: Infer<VoiceCalls[T][0]> }[K];
export type VoiceReply<K extends keyof VoiceCalls> = Infer<VoiceCalls[K][1]>;
export function encodeVoiceCall(value: VoiceCall): DetCbor {
  return encodeValue(voiceCalls[value.tag][0] as unknown as Schema<VoiceCall>, value);
}
export function encodeVoiceReply<K extends keyof VoiceCalls>(tag: K, value: VoiceReply<K>): DetCbor {
  return encodeValue(voiceCalls[tag][1] as unknown as Schema<VoiceReply<K>>, value);
}
export function decodeVoiceReply<K extends keyof VoiceCalls>(tag: K, value: DetCbor): VoiceReply<K> {
  return decodeValue(voiceCalls[tag][1] as unknown as Schema<VoiceReply<K>>, value);
}
export const reset = row({ subId: u32, current: replayCursor, reasonCode: u16 });
export const close = row({ subId: u32, reasonCode: opt(u16) });
export function eventBatch<T>(event: Schema<T>) {
  return refine(row({
    subId: u32, baseSeq: u64, newSeq: u64, events: array(event, 512, 1),
    stringTable: opt(array(text(4096), 4096)), epoch: u64,
  }), "increasing sequence", b => b.newSeq > b.baseSeq);
}

function dashboardBatch(event: Schema<DashboardChange>) {
  return refine(eventBatch(event), "one dashboard change per sequence",
    batch => batch.newSeq - batch.baseSeq === BigInt(batch.events.length));
}

// Only an applied snapshot or successfully committed batch advances the cursor.
// Neither SUB_ACK nor SUB_RESET supplies a cursor.
export function replayDecision(applied: ReplayCursor | undefined, batch: { epoch: bigint; baseSeq: bigint; newSeq: bigint }) {
  if (applied === undefined) return "snapshot";
  if (batch.epoch !== applied.epoch || batch.newSeq <= batch.baseSeq) return "reset";
  if (batch.newSeq <= applied.seq) return "duplicate";
  return batch.baseSeq === applied.seq ? "apply" : "reset";
}

type Streaming = "unary" | "server_stream" | "duplex_lane4" | "bulk_lane5";
/** The origin of an agent's request, wherever its command carries it. */
export function attributedOrigin(input: object): Infer<typeof attribution> | undefined {
  const { scheduleWrite: write, replacement, messageOrigin } = input as {
    scheduleWrite?: Infer<typeof scheduleWrite>; replacement?: Infer<typeof attribution>; messageOrigin?: Infer<typeof attribution>;
  };
  return write?.turn?.messageOrigin ?? replacement ?? messageOrigin;
}

interface Gate {
  requiresConnectIngress?: boolean;
  requiresConnectOwner?: boolean;
  profileId: ProfileId;
  profileVersion: number;
  additionalProfiles: readonly (readonly [ProfileId, number])[];
  requiredGrantScopes: bigint;
  coreFeatureBits: bigint;
  allowedResponderRoles: readonly PeerRole[];
}

// First matching case wins. These are routing floors, never permission
// to act. The receiving leg must still resolve the full request and grants.
interface PhoneRoute {
  within?: number;
  cases: readonly {
    version: number;
    equals?: readonly (readonly [number, string | boolean])[];
    has?: number;
    nestedHas?: readonly [number, number];
    after?: number;
  }[];
}

export interface Operation extends Gate {
  phoneRoute?: PhoneRoute;
  conditional?: boolean;
  method: string;
  variant?: string | number;
  lane: 1 | 2 | 3;
  streaming: Streaming;
  allowedCallerRoles: readonly PeerRole[];
  requestSchema: Schema;
  responseSchema: Schema;
  streamItemSchema?: Schema;
  errorCodes: readonly E[];
  resolve: (request: DetCbor, navigationVersion?: number, features?: bigint) => Operation;
}
export const turnCommand = /* @__PURE__ */ commandSchemas("turn.start");
export const dispatchKeys = /* @__PURE__ */ recordKeys(turnCommand.dispatch,
  "tag", "owner", "requestId", "createdAtMs", "payloadHash", "target", "typedInput");
export const lookupKeys = /* @__PURE__ */ recordKeys(turnCommand.lookup, "tag", "owner", "requestId", "target");
const receiptKeys = /* @__PURE__ */ recordKeys(turnCommand.receipt, "requestId", "owner", "payloadHash", "target");
const createCommand = /* @__PURE__ */ commandSchemas("thread.create");
export const lookupStagesField = /* @__PURE__ */ recordKeys(createCommand.lookup, "stages").stages;
export const receiptStagesField = /* @__PURE__ */ recordKeys(createCommand.receipt, "stages").stages;
export const todoReopenField = /* @__PURE__ */ recordKeys(commands["todo.resolve"].input, "reopen").reopen;
export const turnKeys = /* @__PURE__ */ recordKeys(commands["turn.start"].input, "connectImages", "joinRunning", "resources", "queuePolicy");
export const historyKeys = /* @__PURE__ */ recordKeys(history, "images", "working", "pictures", "activity", "steps");
export const activityField = /* @__PURE__ */ recordKeys(activityHistory, "activity").activity;
export const stepsField = /* @__PURE__ */ recordKeys(stepHistory, "steps").steps;
export const workingField = /* @__PURE__ */ recordKeys(workingHistory, "working").working;
const creationInput = commands["thread.create"].input;
export const launchFields = {
  .../* @__PURE__ */ recordKeys(creationInput, "executionMode", "serviceTier", "reasoningEffort", "fastMode", "workMode"),
  environment: /* @__PURE__ */ recordKeys(creationInput, "codexEnvironmentRuntime").codexEnvironmentRuntime,
};
export const lastPlainLaunchField = /* @__PURE__ */ recordKeys(creationInput, "title").title;
export const createdSetupFailureField = /* @__PURE__ */ recordKeys(commands["thread.create"].result,
  "codexEnvironmentStartupFailure").codexEnvironmentStartupFailure;

function collectionPhoneRoute(key: Id, request: ReturnType<typeof collectionRequest>): PhoneRoute | undefined {
  if (key !== Id.PROJECT_DIRS && key !== Id.THREAD_TODOS && key !== Id.THREAD_LIST) return;
  const { scope: within } = recordKeys(request, "scope");
  const version = Connect.actions;
  if (key === Id.PROJECT_DIRS) {
    const { kind, launch } = recordKeys(projectRoots, "kind", "launch");
    return { within, cases: [
      { equals: [[kind, "roots"]], has: launch, version: Connect.launch },
      { equals: [[kind, "roots"]], version },
    ] };
  }
  if (key === Id.THREAD_TODOS) {
    const feed = recordKeys(todoFeed, "kind", "feedId");
    return { within, cases: [
      { equals: [[recordKeys(threadScope, "kind").kind, "thread"]], version },
      { equals: [[feed.kind, "feed"], [feed.feedId, "connect"]], version },
      { equals: [[feed.kind, "feed"], [feed.feedId, "connect-factory"]], version: Connect.factoryFeed },
      { equals: [[feed.kind, "feed"], [feed.feedId, "connect-dreaming"]], version: Connect.factoryFeed },
      { equals: [[feed.kind, "feed"], [feed.feedId, "connect-factory-board"]], version: Connect.factoryBoard },
    ] };
  }
  const { kind, projection, verify } = recordKeys(reviewScope, "kind", "projection", "verify");
  return { within, cases: [{ equals: [[kind, "exact"], [projection, "summary"]], has: verify, version }] };
}

const requesters = [PeerRole.client, PeerRole.owner, PeerRole.dual];
const owners = [PeerRole.owner, PeerRole.dual];
const gateways = [PeerRole.gateway, PeerRole.dual];
const servers = [...owners, PeerRole.gateway];
const relayFeature = Feature.CORE_STREAM_RELAY;

// Construct the index privately so bundlers can drop all registrations when
// an import only needs a standalone contract or replay helper.
function buildRegistry() {
  const variants = new Map<string, Map<string | number | undefined, Operation>>();
  type Options = Partial<Omit<Operation, "method" | "profileId" | "requiredGrantScopes" | "resolve">>;

  function register<T>(
    method: string, profileId: ProfileId, mask: bigint, requestSchema: Schema<T>, responseSchema: Schema,
    options: Options = {}, specialize?: (request: T, navigationVersion?: number, features?: bigint) =>
      Partial<Gate & Pick<Operation, "responseSchema" | "streamItemSchema" | "allowedCallerRoles">>,
  ) {
    const operation: Operation = {
      method, conditional: !!specialize, lane: 2, streaming: "unary", profileId, profileVersion: 1, additionalProfiles: [],
      allowedCallerRoles: requesters, allowedResponderRoles: mask === 4096n ? servers : owners,
      requiredGrantScopes: mask, requestSchema, responseSchema, errorCodes: errors, ...options,
      coreFeatureBits: CORE_NATIVE | (options.coreFeatureBits ?? 0n),
      resolve(request, navigationVersion, features) {
        const value = decodeValue(requestSchema, request);
        return specialize ? { ...operation, ...specialize(value, navigationVersion, features) } : operation;
      },
    };
    const family = variants.get(method) ?? new Map();
    if (family.has(operation.variant)) throw RangeError("duplicate operation " + method);
    family.set(operation.variant, operation);
    variants.set(method, family);
  }

  function subscription<S>(topic: string, scope: Schema<S>) {
    return row({ subId: u32, topic: lit(topic), scope, resume: replayCursor, route: opt(route) });
  }
  const viewerRoute = { cases: [{ version: Connect.viewer }] };
  function subscribe<S, T>(
    topic: string, profile: ProfileId, mask: bigint, scope: Schema<S>, event: Schema<T>,
    matches?: (scope: S, event: T) => boolean,
  ) {
    register(topic === "thread" ? "thread.subscribe" : "events.subscribe", profile, mask,
      subscription(topic, scope), ack,
      { variant: topic, lane: 3, streaming: "server_stream", streamItemSchema: eventBatch(event),
        ...(topic === "terminal" && { phoneRoute: viewerRoute }) },
      matches ? request => ({
        streamItemSchema: eventBatch(refine(event, "matching subscription scope", v => matches(request.scope, v))),
      }) : undefined);
  }

  for (const key of Object.values(Id)) {
    const { scope, item, profileId, mask } = collections[key];
    const request = collectionRequest<Id, unknown, unknown>(key, scope, key === Id.THREAD_LIST ? threadKey : id);
    register("collection.read", profileId, mask, request, collectionResponse<unknown>(item), {
      variant: key, phoneRoute: collectionPhoneRoute(key, request), additionalProfiles: profileId === 1 ? [] : [[1, 1]],
      allowedResponderRoles: key === Id.PEER_DIRECTORY ? gateways : owners,
    }, (value, navigationVersion, features = CORE_NATIVE) => {
      let projection: Schema = item;
      let metadata: Schema | undefined;
      let profileVersion = 1;
      let requiredGrantScopes = mask;
      if (key === Id.THREAD_TODOS) {
        const selected = workScope.parse(value.scope, "encode", []).value;
        if (selected.kind === "feed" && (selected.feedId === "connect-factory" || selected.feedId === "connect-dreaming"
          || selected.feedId === "connect-factory-board")) {
          const board = selected.feedId === "connect-factory-board";
          return {
            requiredGrantScopes: 3n, requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
            additionalProfiles: [[ProfileId.NAVIGATION, PWF3_CONNECT_NAVIGATION_VERSION],
              [ProfileId.CONNECT, board ? Connect.factoryBoard : Connect.factoryFeed]] as const,
            responseSchema: board ? collectionResponse(connectFactoryBoardRow, connectFactoryMetadata)
              : selected.feedId === "connect-dreaming" ? collectionResponse(connectDreamingRow, connectFactoryMetadata)
                : collectionResponse(connectFactoryRow, connectFactoryMetadata),
          };
        }
      }
      if (key === Id.THREAD_LIST) {
        const selected = listScope.parse(value.scope, "encode", []).value;
        if (value.knownRange) {
          if (selected.kind !== "lens" || selected.projection !== "full"
            || !["inbox", "recents", "attention"].includes(selected.selector.lensId)
            || !value.knownBaseline || value.cursor || value.anchor || value.resume || value.knownRev) {
            throw new SchemaError("constraint", ["collection.read"], "retained full lens head");
          }
          return { additionalProfiles: [[ProfileId.THREADS_CORE, PWF3_LENS_RANGE_VERSION]] as const,
            coreFeatureBits: CORE_NATIVE | Feature.CORE_COLLECTION_DELTA,
            responseSchema: lensRangeResponse(value.knownRange, value.knownBaseline) };
        }
        if ((selected.kind === "project" && selected.projectPicker) || (selected.kind === "archive" && selected.archiveLookup)) {
          if (selected.projection !== "full" || value.anchor || value.knownRev || value.knownBaseline || value.resume
            || (selected.kind === "project" && (selected.selector.projectKey !== "picker" || selected.selector.group))
            || (selected.kind === "archive" && (selected.selector.length > 100
              || selected.selector.some(key => key.backend !== selected.selector[0]?.backend)))) {
            throw new SchemaError("constraint", ["collection.read"], "bounded project or archived lookup");
          }
          return { requiredGrantScopes: 1n, additionalProfiles: [[2, 5]] as const,
            responseSchema: selected.kind === "project" ? collectionResponse(pickerProject, pickerMetadata)
              : collectionResponse(archivedThread, archiveMetadata) };
        }
        if (selected.kind === "connect-owner") {
          if ((value.pageLimit ?? 50) > 50 || value.anchor || (value.knownRev && value.cursor) || value.knownBaseline || value.resume) {
            throw new SchemaError("constraint", ["collection.read"], "bounded Connect owner page");
          }
          return {
            requiredGrantScopes: 3n, additionalProfiles: [[ProfileId.CONNECT, value.knownRev ? 3 : 2]] as const,
            allowedCallerRoles: gateways, requiresConnectOwner: true,
            responseSchema: refine(collectionResponse(inventoryLinkRow, connectOwnerMetadata), "owner summaries", response =>
              !!response.metadata && (response.kind === 1
                ? !!value.knownRev && sameValue(value.knownRev, response.collectionRev)
                : response.kind === 3 && response.items.length <= (value.pageLimit ?? 50)
                  && response.stringTable === undefined)),
          };
        }
        if (selected.kind === "gateway") {
          if ((value.pageLimit ?? 50) > 50 || value.anchor || value.knownRev || value.knownBaseline || value.resume) {
            throw new SchemaError("constraint", ["collection.read"], "bounded dashboard page");
          }
          return {
            requiredGrantScopes: 3n, profileVersion: 3, additionalProfiles: [[ProfileId.CONNECT, 2]] as const,
            allowedCallerRoles: [PeerRole.client], requiresConnectIngress: true,
            responseSchema: refine(collectionResponse(dashboardItem, dashboardFor(features)), "authorized dashboard", response =>
              response.kind === 3 && response.items.length <= (value.pageLimit ?? 50)
              && response.totalHint === undefined && response.stringTable === undefined && !!response.metadata
              && validDashboard(response.metadata, response.items)),
          };
        }
        projection = selected.projection === "full" ? fullRow : compactRow;
        if (selected.projection === "summary") {
          profileVersion = 2;
          const target = selected.kind === "exact" ? selected.selector : undefined;
          projection = target ? refine(inventoryRow, "requested thread", item =>
            item.threadId === target.threadId && item.backend === target.backend) : inventoryLinkRow;
          // Exact selections and peers without a negotiated version keep
          // the closed, coverage-only metadata shape.
          metadata = !target && (navigationVersion ?? 0) >= 3 ? namedInventoryMetadata : inventoryMetadata;
          if (selected.kind === "exact" && selected.verify) {
            if (value.pageLimit !== 1 || value.cursor || value.anchor || value.knownRev || value.knownBaseline || value.resume) {
              throw new SchemaError("constraint", ["collection.read"], "single selected review");
            }
            profileVersion = 4;
            const key = selected.verify;
            projection = refine(inventoryRow, "selected review", item => {
              const pr = item.reviews?.[0];
              return item.threadId === selected.selector.threadId && item.backend === selected.selector.backend
                && item.reviews?.length === 1 && !!pr && pr.provider === key.provider && pr.org === key.org
                && pr.repo === key.repo && pr.number === key.number;
            });
            metadata = reviewObservation;
          }
        }
      } else if (key === Id.PROJECT_DIRS && (navigationVersion ?? 0) >= PWF3_CONNECT_NAVIGATION_VERSION) {
        requiredGrantScopes = 3n;
        profileVersion = PWF3_CONNECT_NAVIGATION_VERSION;
        const selected = collections[Id.PROJECT_DIRS].scope.parse(value.scope, "encode", []).value;
        if (selected.kind === "roots" && selected.launch) {
          return { requiredGrantScopes, profileVersion, additionalProfiles: [[ProfileId.CONNECT, Connect.launch]] as const,
            responseSchema: collectionResponse(connectLaunchProjectRow, connectLaunchMetadata) };
        }
        projection = connectProjectRow;
        metadata = connectProjectsMetadata;
      } else if (key === Id.THREAD_TODOS && (navigationVersion ?? 0) >= PWF3_CONNECT_NAVIGATION_VERSION) {
        requiredGrantScopes = 3n;
        projection = connectTodoRow;
      } else if (key === Id.PEER_DIRECTORY && (navigationVersion ?? 0) < 2) {
        projection = portablePeer;
      } else if (key === Id.THREAD_DEPENDENCIES) {
        const selected = collections[Id.THREAD_DEPENDENCIES].scope.parse(value.scope, "encode", []).value;
        if (selected.kind === "feed" && selected.dependencySelection) {
          return { requiredGrantScopes: 3n, additionalProfiles: [[1, 1], [2, 5]] as const,
            responseSchema: collectionResponse(dependency, dependencyMetadata) };
        }
      } else if (key === Id.SCHEDULED_ACTIONS) {
        const selected = collections[Id.SCHEDULED_ACTIONS].scope.parse(value.scope, "encode", []).value;
        projection = previousScheduleItem;
        if (selected.kind === "project" && selected.scheduleSelection) {
          const steps = selected.scheduleSelection.nextSteps;
          return { requiredGrantScopes: 3n, additionalProfiles: [[1, 1], [2, steps ? PWF3_REVIEW_CONTINUATION_VERSION : 5]] as const,
            responseSchema: collectionResponse(steps ? collections[Id.SCHEDULED_ACTIONS].item : previousScheduleItem, scheduleMetadata) };
        }
      } else if (key === Id.THREAD_QUEUE) {
        const selected = queueScope.parse(value.scope, "encode", []).value;
        const entry = selected.kind === "entry";
        if (entry && selected.inspect) profileVersion = 5;
        requiredGrantScopes = entry ? 3n : mask;
        projection = entry ? queueEntry : queueSummary;
      }
      return {
        requiredGrantScopes, profileVersion,
        responseSchema: refine(collectionResponse(projection, metadata), "matching reuse revision", response => {
          if (profileVersion === 4) {
            return (navigationVersion ?? 0) >= 4 && response.kind === 3 && response.items.length === 1 && !response.nextCursor;
          }
          if (response.kind === 1) return !!value.knownRev && sameValue(value.knownRev, response.collectionRev);
          if (response.kind === 2) {
            return !!value.knownBaseline && sameValue(value.knownBaseline.rangeRev, response.rangeRev);
          }
          return true;
        }),
      };
    });
  }

  register("thread.describe", 2, 1n, describe, detail, {}, request => ({
    responseSchema: descriptionFor(request),
    ...(request.selection?.inspection && { requiredGrantScopes: 3n, coreFeatureBits: CORE_NATIVE | Feature.CORE_THREAD_INSPECTION }),
  }));
  register("thread.window", ProfileId.THREADS_CORE, 3n, windowRequest, windowReply, {
    coreFeatureBits: Feature.CORE_HISTORY_WINDOW, phoneRoute: { cases: [{ version: Connect.threads }] },
  }, request => request.messageOrigins
    ? {
      profileVersion: PWF3_WINDOW_MESSAGE_ORIGIN_VERSION,
      responseSchema: request.summaries ? richSummaryWindowReply : richWindowReply,
    }
    : request.summaries
      ? { profileVersion: PWF3_WINDOW_SUMMARY_VERSION, responseSchema: summaryWindowReply }
      : {});
  // First match selects both the delegated route floor and the owner's reply.
  // Activity also asks for pictures and working state, in that order of precedence.
  const phoneHistory = [
    { field: "steps", version: Connect.activity, response: stepHistory },
    { field: "activity", version: Connect.activity, response: activityHistory },
    { field: "pictures", version: Connect.pictures, response: pictureHistory },
    { field: "working", version: Connect.steer, response: workingHistory },
    { field: "images", version: Connect.images, response: imageHistory },
  ] as const;
  register("thread.history", 2, 3n, history, portableHistory, {
    phoneRoute: { cases: [
      ...phoneHistory.map(({ field, version }) => ({ has: historyKeys[field], version })),
      { version: Connect.threads },
    ] },
  }, request => {
    const selected = phoneHistory.find(({ field }) => request[field]);
    if (selected) return {
      additionalProfiles: [[ProfileId.CONNECT, selected.version]] as const,
      responseSchema: selected.field === "pictures" && request.working ? pictureWorkingHistory : selected.response,
    };
    return request.earlierRevision ? { profileVersion: PWF3_EARLIER_TURNS_VERSION, responseSchema: latestHistoryWindow }
      : request.desktop ? { profileVersion: 4, responseSchema: historyWindow } : {};
  });
  register("search.threads", 1, 3n, ownerSearchRequest, ownerSearchSummary, {
    profileVersion: 2, additionalProfiles: [[2, 5]], streaming: "server_stream", coreFeatureBits: Feature.CORE_RPC_CANCEL, streamItemSchema: ownerSearchHit,
  });
  register("search.content", 1, 3n,
    row({ scope: tagged("kind", 1, [["thread", threadScope], ["project", row({ kind: lit("project"), projectKey: id, backend: opt(id) })]] as const), query: id, limit }), row({ count: u32 }), {
      streaming: "server_stream", coreFeatureBits: Feature.CORE_RPC_CANCEL,
      streamItemSchema: row({ thread: threadKey, turnId: id, itemId: id, excerpt: text(4096) }),
    });
  for (const tag of Object.keys(queries) as QueryTag[]) {
    const q = queries[tag];
    if (tag === "owner.watch") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag, profileVersion: 5 },
        ({ selector }) => ownerInterestGate(selector.interest));
      continue;
    }
    if (tag === "todo.cards") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag, additionalProfiles: [[2, 5]] },
        ({ selector }) => selector.kind === "readReviewAutoFix" && selector.nextSteps
          ? { additionalProfiles: [[2, PWF3_REVIEW_CONTINUATION_VERSION]] as const }
          : { responseSchema: ownerWork.previousTodoCardsReply });
      continue;
    }
    if (tag === "operator.queue" || tag === "research.records"
      || tag === "notifications.inbox" || tag === "setup.proposals") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag, additionalProfiles: [[2, 5]] });
      continue;
    }
    if (tag === "factory.projects") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.projectSelection ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "factory.items") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) => ({
        ...(selector.peerQuery && { additionalProfiles: [[2, 5]] as const, requiredGrantScopes: q.mask | 1n }),
        profileVersion: selector.peerQuery?.verifyThread ? 3 : selector.peerQuery?.recovery ? 2 : 1,
        ...(!selector.peerQuery?.recovery && { responseSchema: previousFactoryItemsReply }),
      }));
      continue;
    }
    if (tag === "factory.prStates") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.peerQuery ? { additionalProfiles: [[2, 5]], requiredGrantScopes: q.mask | 1n } : {});
      continue;
    }
    if (tag === "thread.backends") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.providerQuery ? { profileVersion: 5, requiredGrantScopes: q.mask | 2n } : {});
      continue;
    }
    if (tag === "factory.policies") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.fleet || selector.repositories ? { additionalProfiles: [[2, 5]], requiredGrantScopes: q.mask | 1n } : {});
      continue;
    }
    if (tag === "navigation.launchpad" || tag === "launchpad.status") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "configuration" in selector || "creationStatus" in selector ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "pty.list") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag, phoneRoute: viewerRoute }, ({ selector }) =>
        selector.background ? { additionalProfiles: [[2, 5]], requiredGrantScopes: q.mask | 1n } : {});
      continue;
    }
    if (tag === "git.heldWakes") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.detailed ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "git.review") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, {
        variant: tag, profileVersion: PWF3_GIT_REVIEW_VERSION, additionalProfiles: [[ProfileId.CONNECT, Connect.review]],
        phoneRoute: { cases: [{ version: Connect.review }] },
      });
      continue;
    }
    if (tag === "git.preflight") {
      const request = queryRequest(tag);
      register("domain.read", q.profileId, q.mask, request, q.result, {
        variant: tag, phoneRoute: {
          within: recordKeys(request, "selector").selector,
          cases: [{ version: Connect.viewer, has: recordKeys(mergeSelector, "proposal").proposal }],
        },
      }, ({ selector }) => {
        if ("gitThread" in selector && selector.proposal) return {
          profileVersion: PWF3_GIT_WORKSPACE_VERSION, requiredGrantScopes: mergeScopes, responseSchema: mergeProposal,
        };
        return {
          ...("gitThread" in selector && { additionalProfiles: [[2, ("method" in selector || "bypassChecks" in selector) ? 11 : 5] as const] }),
          responseSchema: union(...previousPreflight),
        };
      });
      continue;
    }
    if (tag === "git.drift" || tag === "git.plan" || tag === "git.lock") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "gitThread" in selector ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "git.forge") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.forgeRead ? { requiredGrantScopes: q.mask | 2n, additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "git.workingState" || tag === "git.diff") {
      const request = queryRequest(tag);
      register("domain.read", q.profileId, q.mask, request, q.result, {
        variant: tag, phoneRoute: workspaceRoute(recordKeys(request, "selector").selector),
      }, ({ selector }) => "selected" in selector ? {
        profileVersion: PWF3_GIT_WORKSPACE_VERSION, requiredGrantScopes: workspaceScopes,
        responseSchema: tag === "git.workingState" ? workspaceOffer : selectedPatch,
      } : {
        responseSchema: tag === "git.workingState" ? previousWorkingState : previousDiff,
        ...("unpublished" in selector ? { requiredGrantScopes: q.mask | 2n, additionalProfiles: [[2, 5]] as const }
          : "refreshTrigger" in selector ? { additionalProfiles: [[2, 5]] as const } : {}),
      });
      continue;
    }
    if (tag === "git.status" || tag === "git.pullRequests" || tag === "git.commits") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "unpublished" in selector ? { requiredGrantScopes: q.mask | 2n, additionalProfiles: [[2, 5]] }
          : "refreshIntent" in selector || "directoryRefresh" in selector
            ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "admin.workspace") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.viewer
          ? { additionalProfiles: [[2, 11]] as const, requiredGrantScopes: 3n }
          : {});
      continue;
    }
    if (tag === "messaging.platforms" || tag === "admin.applications" || tag === "admin.capture" || tag === "admin.load") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) => {
        if ("viewer" in selector && selector.viewer) {
          if (!selector.observation) throw new SchemaError("constraint", ["selector"], "viewer observation");
          return {
            additionalProfiles: [[2, tag === "admin.applications" ? 11 : 6]] as const,
            requiredGrantScopes: tag === "admin.load" ? 1n : 3n,
          };
        }
        return selector.observation ? { additionalProfiles: [[2, 5]] as const } : {};
      });
      continue;
    }
    if (tag === "thread.skills" || tag === "model.recents" || tag === "files.recent") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "skillRequest" in selector || "recentScope" in selector || "references" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "mcp.describe") {
      const previous = row({ items: array(named, 200), nextCursor: opt(cursor), mcpReport: opt(mcp.previousReport) });
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "mcpEventDiscovery" in selector ? { profileVersion: PWF3_MCP_EVENT_DISCOVERY_VERSION } : {
          responseSchema: previous,
          profileVersion: "mcpAuthorizationFailures" in selector ? PWF3_MCP_AUTHORIZATION_FAILURES_VERSION
            : "mcpDetails" in selector ? 5 : 1,
        });
      continue;
    }
    if (tag.startsWith("mcp.")) {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "mcpDetails" in selector || "invocation" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "agent.memory" || tag === "rewind.preview") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "memoryRead" in selector || "promptTarget" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "queue.lookup") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag, profileVersion: 5 });
      continue;
    }
    if (tag === "checkout.discovery") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.authorityQuery ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "messaging.destinations") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.lookup ? { profileVersion: 2 } : {});
      continue;
    }
    if (tag === "admin.hostPolicy") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.facts ? { additionalProfiles: [[2, 5]] } : {});
      continue;
    }
    if (tag === "usage.activity") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        selector.window?.includeTimeline ? { profileVersion: PWF3_USAGE_TIMELINE_VERSION, responseSchema: activityTimelineReply }
          : "window" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "usage.analysis" || tag === "output.inspect") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "options" in selector || "source" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "tcp.servers") {
      // THREADS_CORE v14. Only a viewer that asks can read the mark on a row.
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, {
        variant: tag, profileVersion: 3, additionalProfiles: [[2, 5]],
      }, ({ selector }) => selector.shortLived ? { additionalProfiles: [[2, PWF3_SHORT_LIVED_SERVERS_VERSION]] } : {});
      continue;
    }
    if (tag === "tools.history" || tag === "tcp.services" || tag === "usage.pricing") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) => {
        if (tag === "tcp.services") return "declarations" in selector ? { profileVersion: 2, additionalProfiles: [[2, 5]] }
          : "thread" in selector ? { profileVersion: 2 } : {};
        return "detail" in selector || "ledger" in selector || "lineage" in selector ? { profileVersion: 5 } : {};
      });
      continue;
    }
    if (tag === "thread.admission" || tag === "search.metadata") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) =>
        "ownerAdmission" in selector ? { profileVersion: 5, requiredGrantScopes: q.mask | 2048n }
          : "jump" in selector || "rankedMetadata" in selector ? { profileVersion: 5 } : {});
      continue;
    }
    if (tag === "navigation.workspace") {
      register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, { variant: tag }, ({ selector }) => ({
        ...(selector.pageIdentity && { additionalProfiles: [[2, selector.ownerPageBase === undefined ? 5 : PWF3_PIN_PAGE_VERSION] as const] }),
        responseSchema: refine(queries[tag].result, "matching workspace page", page => !workspacePageError(selector, page)),
      }));
      continue;
    }
    register("domain.read", q.profileId, q.mask, queryRequest(tag), q.result, {
      variant: tag, ...((tag === "pty.snapshot" || tag === "pty.state") && { phoneRoute: viewerRoute }),
    });
  }

  function attached(input: unknown): boolean {
    if (!input || typeof input !== "object") return false;
    if ("ref" in input) return true;
    if ("resources" in input && Array.isArray(input.resources) && input.resources.length) return true;
    return "target" in input && attached(input.target);
  }

  // These published rows name only Default and Auto. An owner before v6 must
  // refuse the marker rather than run the thread with less access.
  function asksFullAccess(input: object): boolean {
    const marked = (row: unknown) => !!row && typeof row === "object" && "fullAccess" in row;
    return ("launchpad" in input && marked(input.launchpad)) || ("continuation" in input && marked(input.continuation));
  }

  for (const tag of Object.keys(commands) as CommandTag[]) {
    const { profileId, mask, phoneVersion } = commands[tag];
    if (tag === "todo.change") {
      const { dispatch, lookup, receipt } = commandSchemas(tag);
      // Bind the offer to the command identity so receipt reads and streams
      // select the same reply even after a reconnect.
      const previous = commandRecords(tag, ownerTarget, ownerWork.todoChangeRequest, ownerWork.previousTodoChangeReply);
      const options = { variant: tag, additionalProfiles: [[2, 5]] as const };
      const select = ({ target }: { target: object }) => "nextSteps" in target
        ? { additionalProfiles: [[2, PWF3_REVIEW_CONTINUATION_VERSION]] as const }
        : { responseSchema: previous.receipt };
      register("command.dispatch", profileId, mask, dispatch, receipt, options, (request) => {
        if (request.typedInput.kind === "disarmReviewAutoFix" && request.typedInput.value.displayedStep !== undefined
          && !request.target.nextSteps) {
          throw new SchemaError("constraint", ["typedInput"], "a displayed step requires the review continuation offer");
        }
        return select(request);
      });
      register("command.receipt", profileId, mask, lookup, receipt, options, select);
      continue;
    }
    const { dispatch, lookup, receipt } = commandSchemas(tag);
    if (tag === "git.merge") {
      const options = { variant: tag, profileVersion: PWF3_GIT_WORKSPACE_VERSION, phoneRoute: viewerRoute };
      register("command.dispatch", profileId, mask, dispatch, receipt, options, ({ typedInput }) =>
        "voiceCard" in typedInput ? { profileVersion: PWF3_VOICE_MERGE_VERSION } : {});
      register("command.receipt", profileId, mask, lookup, receipt, options);
      continue;
    }
    const additionalProfiles: Gate["additionalProfiles"] =
      tag === "tcp.declareLink" || tag === "tcp.stopServer" || tag === "messaging.unbind"
      || tag === "operator.respond" || tag === "research.apply"
      || tag === "notifications.change" || tag === "setup.decide" ? [[2, 5]] : tag === "factory.pr" ? [[5, 1]] : tag === "review.messaging" ? [[7, 1]] : [];
    const shared = {
      variant: tag, additionalProfiles,
      phoneRoute: phoneVersion ? { cases: [{ version: phoneVersion }] } : undefined,
      ...((tag === "tcp.stopServer" || tag === "messaging.unbind") && { profileVersion: 3 }),
      coreFeatureBits: tag === "pty.reattach" ? relayFeature : 0n,
    };
    function commandRoute(within: number): PhoneRoute | undefined {
      return tag === "operator.respond"
        ? { within, cases: [{ equals: [[decisionKey, "decide"]], version: Connect.viewer }] }
        : shared.phoneRoute;
    }
    function turnGate(target: object) {
      if (tag === "operator.respond" && "operatorAction" in target && target.operatorAction === "decide") {
        return { profileVersion: 2, requiredGrantScopes: 7n, additionalProfiles: [],
          coreFeatureBits: CORE_NATIVE | Feature.CORE_PHONE_OPERATIONS };
      }
      if (tag === "tcp.declareLink" && "refusalReason" in target) {
        return { profileVersion: PWF3_LINK_REFUSAL_VERSION };
      }
      if (tag === "operator.respond" && "operatorAction" in target && target.operatorAction === "markSeen") {
        return { requiredGrantScopes: 3n };
      }
      if (tag === "turn.start" && "refusalReason" in target) {
        if ("factoryAdmission" in target || "durableFiles" in target) {
          throw new SchemaError("constraint", ["target"], "contact refusal target");
        }
        return { profileVersion: 10, requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE };
      }
      if (tag === "turn.start" && "durableFiles" in target) {
        if ("factoryAdmission" in target) throw new SchemaError("constraint", ["target"], "non-Factory file target");
        return { profileVersion: 3, requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_BLOB_WRITE };
      }
      return tag === "turn.start" && "factoryAdmission" in target ? {
        requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_FACTORY_OPERATE,
        additionalProfiles: [[8, 1]] as const,
      } : undefined;
    }
    const dispatchGate = (v: Infer<typeof dispatch>): Partial<Gate & Pick<Operation, "allowedCallerRoles">> => {
      if (tag === "operator.respond" && "operatorAction" in v.target
        && (!("kind" in v.typedInput) || v.target.operatorAction !== v.typedInput.kind)) {
        throw new SchemaError("constraint", ["target"], "matching operator action");
      }
      if ((tag === "admin.membership" && "declaredRole" in v.typedInput)
        || (tag === "admin.peerPolicy" && ("assignedRole" in v.typedInput || "sequence" in v.typedInput))) {
        return { additionalProfiles: [[2, 5]] as const };
      }
      if (tag.startsWith("admin.") && "viewer" in v.target && v.target.viewer) {
        const hasDesktopPayload =
          (tag === "admin.reloadMcp" && "reloadThread" in v.typedInput && !!v.typedInput.reloadThread)
          || (tag === "admin.launch" && "launch" in v.typedInput && !!v.typedInput.launch)
          || ((tag === "admin.icon" || tag === "admin.name") && "assignment" in v.typedInput && !!v.typedInput.assignment)
          || (tag === "admin.intake" && "intake" in v.typedInput && !!v.typedInput.intake);
        if (!hasDesktopPayload) throw new SchemaError("constraint", ["typedInput"], "viewer desktop operation");
        return {
          additionalProfiles: [[2, 11]] as const,
          requiredGrantScopes: attached(v.typedInput) ? 4n | 512n : 4n,
        };
      }
      if ("dependencyMutation" in v.typedInput || "reloadThread" in v.typedInput) {
        return { additionalProfiles: [...additionalProfiles, [2, 5] as const] };
      }
      if ("toolCall" in v.typedInput) return { profileVersion: 5, requiredGrantScopes: mask | 3n };
      if ("recentScope" in v.typedInput || "mcpOptions" in v.typedInput || "agentEdit" in v.typedInput || "memoryEdit" in v.typedInput
        || "rewindRequest" in v.typedInput || "undoDetails" in v.typedInput) return { profileVersion: 5 };
      if ("factoryAction" in v.typedInput) return {
        profileVersion: "verifyRetry" in v.typedInput.factoryAction ? 3 : 1,
        additionalProfiles: [...additionalProfiles, [2, 5] as const], requiredGrantScopes: mask | 4n,
      };
      if ("groupAction" in v.typedInput || "collapseDetails" in v.typedInput || "mount" in v.typedInput) return { profileVersion: 5 };
      if ("ensure" in v.typedInput || "attachment" in v.typedInput && tag === "directory.attach" || "detachment" in v.typedInput
        || "creationKey" in v.target || "cancelCreation" in v.typedInput) return { profileVersion: 5 };
      if ("backgroundThread" in v.typedInput) return { additionalProfiles: [[2, 5]] as const, requiredGrantScopes: mask | 4n };
      if (tag === "git.squashMerge" && ("method" in v.typedInput || "bypassChecks" in v.typedInput)) {
        return { additionalProfiles: [[2, 11]] as const };
      }
      if ("gitThread" in v.target || "gitAction" in v.typedInput || (tag.startsWith("git.") && ("fingerprint" in v.typedInput
        || "watchCommand" in v.typedInput || "automation" in v.typedInput || "resolutions" in v.typedInput
        || "rememberMethod" in v.typedInput || "provider" in v.typedInput))) {
        return { additionalProfiles: [[2, 5]] as const };
      }
      if (tag === "messaging.deliver" && "delivery" in v.typedInput && typeof v.typedInput.delivery === "object") {
        return { profileVersion: 2, requiredGrantScopes: mask
          | (v.typedInput.delivery.action.kind === "send_messaging_file" ? Pwf3GrantScope.SCOPE_BLOB_WRITE : 0n) };
      }
      if ((tag === "outpost.modelSync" && "providers" in v.typedInput)
        || (tag === "outpost.update" && "details" in v.typedInput)) return { additionalProfiles: [[2, 5]] as const };
      if ((tag === "factory.step" && "dispatch" in v.typedInput)
        || (tag === "factory.autopilot" && "configure" in v.typedInput)) {
        return { additionalProfiles: [[2, 5]] as const, requiredGrantScopes: mask | 4n };
      }
      if (tag.startsWith("admin.") && ("launch" in v.typedInput || "trust" in v.typedInput
        || "assignment" in v.typedInput || "intake" in v.typedInput)) {
        return { additionalProfiles: [[2, 5]] as const, requiredGrantScopes: attached(v.typedInput) ? mask | 512n : mask };
      }
      if (tag === "schedule.cancel" && "nextSteps" in v.typedInput) {
        return { additionalProfiles: [[2, PWF3_REVIEW_CONTINUATION_VERSION]] as const };
      }
      if (tag === "schedule.upsert" && "scheduleWrite" in v.typedInput && v.typedInput.scheduleWrite) {
        const write = v.typedInput.scheduleWrite;
        const floor = write.review?.continuation !== undefined ? PWF3_REVIEW_CONTINUATION_VERSION : 5;
        const messaging = write.operation === "create" && write.origin === "messaging" && write.review?.todo;
        if (write.turn?.messagingOrigin) {
          const { messageOrigin, executionMode, approvalPolicy, sandbox, reviewFix, steerFallbackInputSource } = write.turn;
          if (messageOrigin || executionMode || approvalPolicy || sandbox || reviewFix || steerFallbackInputSource
            || (write.operation === "create" && write.origin !== "messaging")) {
            throw new SchemaError("constraint", ["typedInput"], "one source and the thread's own access");
          }
          return { additionalProfiles: [[2, Math.max(floor, 8)]] as const, requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE };
        }
        return { additionalProfiles: [[2, floor]] as const, requiredGrantScopes: messaging ? mask | 2048n : mask };
      }
      if ("authorityAction" in v.typedInput || "placementInput" in v.typedInput) return { additionalProfiles: [[2, 5]] as const };
      if (tag === "approval.decide" && "screenshots" in v.typedInput) {
        return { profileVersion: 5, requiredGrantScopes: mask | 512n };
      }
      if (tag === "turn.control" && "operation" in v.typedInput) {
        return { profileVersion: 5, requiredGrantScopes: attached(v.typedInput) ? mask | 512n : mask };
      }
      if ("environmentRequest" in v.typedInput && v.typedInput.environmentRequest && "fallbackTurn" in v.typedInput.environmentRequest
        && v.typedInput.environmentRequest.fallbackTurn) {
        return { profileVersion: 5, requiredGrantScopes: 7n };
      }
      if ("environmentRequest" in v.typedInput) return { profileVersion: 5 };
      if ("phoneSettings" in v.typedInput) {
        return { profileVersion: 2, additionalProfiles: [[ProfileId.CONNECT, Connect.threadSettings]] as const,
          requiredGrantScopes: 15n, coreFeatureBits: CORE_NATIVE | Feature.CORE_PHONE_OPERATIONS,
          requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] };
      }
      if ((tag === "runtime.option" && "source" in v.typedInput)
        || (tag === "approval.decide" && "answer" in v.typedInput)
        || (tag === "approval.guardian" && "event" in v.typedInput)
        || "stopDetails" in v.typedInput || "attempts" in v.typedInput || "modeDetails" in v.typedInput
        || "modelOptions" in v.typedInput) return { profileVersion: 5 };
      if ("reviewOptions" in v.typedInput && v.typedInput.reviewOptions?.continuation !== undefined) {
        return { profileVersion: PWF3_REVIEW_CONTINUATION_VERSION };
      }
      if ("queueOptions" in v.typedInput || "reviewOptions" in v.typedInput || "reviewSource" in v.typedInput || "recoveryAction" in v.typedInput
        || "recoverNow" in v.typedInput || "compactDetails" in v.typedInput) return { profileVersion: 5 };
      if ("messagingOrigin" in v.typedInput) {
        if (["messageOrigin", "followUp", "executionMode", "approvalPolicy", "sandbox", "boundedStart", "factoryBuilderIsolation",
          "durableFiles", "connectImages", "joinRunning"].some(key => key in v.typedInput)
          // A steer that starts a turn would skip the access check of turn.start.
          || ("fallback" in v.typedInput && v.typedInput.fallback !== "none")
          || "factoryAdmission" in v.target || "durableFiles" in v.target) {
          throw new SchemaError("constraint", ["typedInput"], "one source and the thread's own access");
        }
        return {
          profileVersion: "refusalReason" in v.target ? 10 : 7,
          requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE
            | (attached(v.typedInput) ? Pwf3GrantScope.SCOPE_BLOB_WRITE : 0n),
        };
      }
      const gate = turnGate(v.target);
      if ("connectImages" in v.typedInput || "joinRunning" in v.typedInput) {
        // Previous paired sessions authorize key 25 under CONNECT 12. Their
        // staged images remain private to the authenticated device.
        if (!gate && "joinRunning" in v.typedInput && !("connectImages" in v.typedInput) && attached(v.typedInput)
          && v.typedInput.queuePolicy === "queue" && Object.keys(v.typedInput).every(key =>
            ["input", "resources", "queuePolicy", "joinRunning"].includes(key))) {
          return { additionalProfiles: [[ProfileId.CONNECT, Connect.viewer], [2, 2]] as const,
            requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_BLOB_WRITE, coreFeatureBits: CORE_NATIVE | Feature.CORE_PHONE_OPERATIONS,
            requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] };
        }
        if (gate || attached(v.typedInput)) throw new SchemaError("constraint", ["typedInput"], "one kind of attachment");
        return { additionalProfiles: [[ProfileId.CONNECT, "joinRunning" in v.typedInput ? Connect.steer : Connect.images]] as const,
          requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] };
      }
      // Only a phone asks this way. Another computer's request would dismiss
      // the card again on an owner that did not read the field.
      if (tag === "todo.resolve" && "reopen" in v.typedInput) {
        return { additionalProfiles: [[ProfileId.CONNECT, Connect.reopen]] as const,
          requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] };
      }
      if (tag === "turn.start") {
        if ("refusalReason" in v.target) {
          throw new SchemaError("constraint", ["target"], "contact refusal requires messagingOrigin");
        }
        const files = "durableFiles" in v.target;
        if (files !== ("durableFiles" in v.typedInput)) {
          throw new SchemaError("constraint", ["typedInput"], "matching durable file markers");
        }
        if (files && gate) {
          const layout = "durableFiles" in v.typedInput && v.typedInput.durableFiles;
          return layout && typeof layout === "object" && "displayNames" in layout ? { ...gate, profileVersion: 5 } : gate;
        }
      }
      const access = asksFullAccess(v.typedInput) ? { profileVersion: 6 } : {};
      if (!attached(v.typedInput)) return { ...access, ...gate };
      return {
        ...access,
        requiredGrantScopes: (gate?.requiredGrantScopes ?? mask) | 512n | (profileId === 7 ? 1n : 0n),
        additionalProfiles: [...(gate?.additionalProfiles ?? additionalProfiles), [2, 2]],
      };
    };
    const inputFloors: PhoneRoute["cases"] = tag === "turn.start" ? [
      { has: turnKeys.resources, equals: [[turnKeys.queuePolicy, "queue"]], version: Connect.viewer },
      { has: turnKeys.joinRunning, version: Connect.steer },
      { has: turnKeys.connectImages, version: Connect.images },
    ] : tag === "thread.create" ? [
      { after: lastPlainLaunchField, version: Connect.launch },
    ] : tag === "todo.resolve" ? [
      { has: todoReopenField, version: Connect.reopen },
    ] : [];
    register("command.dispatch", profileId, mask, dispatch, receipt, {
      ...shared,
      phoneRoute: tag === "thread.model" || tag === "execution.set" ? {
        within: dispatchKeys.typedInput,
        cases: [{ has: tag === "thread.model" ? recordKeys(commands["thread.model"].input, "phoneSettings").phoneSettings
          : recordKeys(commands["execution.set"].input, "phoneSettings").phoneSettings, version: Connect.threadSettings }],
      } : tag === "todo.action" ? {
        cases: [{ nestedHas: [dispatchKeys.typedInput, 5], version: Connect.admission }, { version: Connect.actions }],
      } : phoneVersion && inputFloors.length ? {
        within: dispatchKeys.typedInput,
        cases: [...inputFloors, { version: phoneVersion }],
      } : commandRoute(dispatchKeys.target),
    }, (v, _navigation, features = CORE_NATIVE) => {
      if ("joinRunning" in v.typedInput && !("connectImages" in v.typedInput) && (features & Feature.CORE_JOIN_RUNNING)) {
        // No mode changes, attributed contacts, durable-file or Factory targets
        // can turn a join into an ordinary queued start under different access.
        if (v.typedInput.queuePolicy !== "queue" || turnGate(v.target) || "refusalReason" in v.target
          || Object.keys(v.typedInput).some(k => !["input", "resources", "queuePolicy", "joinRunning", "mountCreatedThreads"].includes(k))) {
          throw new SchemaError("constraint", ["typedInput"], "join without changes to turn settings");
        }
        return { coreFeatureBits: CORE_NATIVE | Feature.CORE_JOIN_RUNNING, ...attached(v.typedInput) && {
          requiredGrantScopes: mask | Pwf3GrantScope.SCOPE_BLOB_WRITE, additionalProfiles: [[2, 2]] as const,
        } };
      }
      const baseGate = dispatchGate(v);
      const gate = "voiceStart" in v.typedInput ? {
        ...baseGate, additionalProfiles: [...(baseGate.additionalProfiles ?? additionalProfiles), [ProfileId.CONNECT, Connect.admission] as const],
      } : baseGate;
      if (tag === "launchpad.materialize" && "pwragentOrigin" in v.typedInput) {
        if ("messageOrigin" in v.typedInput) throw new SchemaError("constraint", ["typedInput"], "one launch origin");
        return { ...gate, profileVersion: PWF3_LAUNCH_ORIGIN_VERSION };
      }
      if (tag === "file.push" && "ref" in v.typedInput) {
        return { ...gate, coreFeatureBits: resourceFeatures(v.typedInput.ref) };
      }
      const origin = attributedOrigin(v.typedInput);
      if (!origin?.causalMessagingSource && !origin?.causalMessagingAmbiguous) return gate;
      if (origin.causalMessagingSource && origin.causalMessagingAmbiguous) {
        throw new SchemaError("constraint", ["typedInput"], "one contact or an ambiguous one");
      }
      // An older owner would run the message without the contact's limits.
      return {
        ...gate, additionalProfiles: [...(gate.additionalProfiles ?? additionalProfiles), [2, 8]],
        requiredGrantScopes: (gate.requiredGrantScopes ?? mask)
          | (origin.causalMessagingSource ? Pwf3GrantScope.SCOPE_MESSAGING_MANAGE : 0n),
      };
    });
    register("command.receipt", profileId, mask, lookup, receipt, { ...shared, phoneRoute: tag === "thread.model" || tag === "execution.set" ? {
      cases: [{ has: recordKeys(lookup, "phoneSettings").phoneSettings, version: Connect.threadSettings }],
    } : tag === "thread.create" ? {
      cases: [{ has: lookupStagesField, version: Connect.starts }, { version: phoneVersion! }],
    } : commandRoute(lookupKeys.target) }, v =>
      // An older owner refuses the field, so only ask one that can answer it.
      "phoneSettings" in v ? { profileVersion: 2, additionalProfiles: [[ProfileId.CONNECT, Connect.threadSettings]] as const,
        requiredGrantScopes: 15n, coreFeatureBits: CORE_NATIVE | Feature.CORE_PHONE_OPERATIONS,
        requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] }
      : "stages" in v ? { additionalProfiles: [[ProfileId.CONNECT, Connect.starts]] as const,
        requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] }
      : "creationKey" in v.target ? { profileVersion: 5 }
        : "gitThread" in v.target ? { additionalProfiles: [[2, 5]] as const }
          : "viewer" in v.target && v.target.viewer
            ? { additionalProfiles: [[2, 11]] as const, requiredGrantScopes: 4n }
            : turnGate(v.target) ?? {});
  }

  const bulk = { profileVersion: 2, phoneRoute: {
    within: 1, cases: [{ version: Connect.viewer, equals: [[resourcePurposeKey, "turnInput"]] }],
  } } as const;
  // Earlier hops validate file.push receipts as u32. A reconnect may change
  // routes between prepare, resume, commit and the one-shot delivery command.
  function resourceFeatures(ref: { purpose: ResourceRef["purpose"]; length?: bigint }) {
    return CORE_NATIVE | (ref.purpose === "filePush" && (ref.length ?? 0n) > 0xffffffffn ? Feature.CORE_BULK_WINDOW : 0n);
  }
  function resourceGate(ref: { purpose: ResourceRef["purpose"]; length?: bigint }, resume = false) {
    const { purpose } = ref;
    const read = isResourceDownload(purpose);
    return {
      requiredGrantScopes: (read ? 256n : 512n)
        | (purpose === "transcriptMedia" || purpose === "preview" ? 3n : 0n)
        | (purpose === "messagingAttachment" ? 2049n : 0n),
      additionalProfiles: purpose === "messagingAttachment" ? [[7, 1]] as const : [],
      coreFeatureBits: resourceFeatures(ref) | (resume ? Feature.CORE_BULK_RESUME : 0n),
    };
  }

  register("resource.prepare", 2, 512n, prepare, resourcePrepared, {
    profileVersion: 2, phoneRoute: { cases: [{ version: Connect.viewer, equals: [[1, "upload"], [7, "turnInput"]] }] },
  }, v => {
    const gate = resourceGate(v);
    if (v.direction === "download" && "visualizationPath" in v.selector) {
      if (v.purpose !== "preview" || v.target.kind !== "thread") {
        throw new SchemaError("constraint", ["selector"], "visualization requires a thread preview");
      }
      if (v.selector.visualizationMessageId !== undefined) {
        return { ...gate, profileVersion: PWF3_VISUALIZATION_SNAPSHOT_VERSION };
      }
      if (v.selector.visualizationTurnId !== undefined) {
        throw new SchemaError("constraint", ["selector"], "a visualization turn requires a message");
      }
      return { ...gate, profileVersion: PWF3_VISUALIZATION_PREVIEW_VERSION };
    }
    if (v.direction === "download" && "url" in v.selector) {
      const { preview, offset, maxBytes, kind } = v.selector;
      if (v.purpose !== "transcriptMedia" || (preview && kind !== "image")
        || (kind !== "pdf" && (offset !== undefined || maxBytes !== undefined))) {
        throw new SchemaError("constraint", ["selector"], "retained media selector");
      }
      if (v.target.kind === "owner" || preview || offset !== undefined || maxBytes !== undefined) return { ...gate, profileVersion: 5 };
    }
    return gate;
  });
  register("resource.open", 2, 512n, resourceOpen, resourceOpened,
    { ...bulk, streaming: "bulk_lane5", streamItemSchema: bytes(262144, 8) },
    v => ({
      ...resourceGate(v.ref, !!v.verifiedOffset),
      responseSchema: refine(resourceOpened, "offset within resource", reply => reply.acceptedOffset <= v.ref.length),
    }));
  // A normal abort preserves a committed receipt for recovery. A failed
  // upload batch can explicitly surrender unclaimed staging reservations.
  // Cleanup needs no delivery receipt, even on a downgraded route.
  register("resource.abort", 2, 512n, releaseResource, status, bulk,
    v => resourceGate({ purpose: v.ref.purpose }));
  for (const method of ["resource.status", "resource.commit"]) {
    register(method, 2, 512n, ref, method === "resource.commit" ? resourceRef : status, bulk,
      v => resourceGate(v.ref));
  }
  for (const [method, profile, grant] of [["relay.pty", 10, 64n], ["relay.tcp", 11, 128n]] as const) {
    register(method, profile, grant, relay, relayed, {
      streaming: "duplex_lane4", coreFeatureBits: relayFeature, streamItemSchema: bytes(65536),
      ...(method === "relay.pty" && { phoneRoute: viewerRoute }),
    });
  }

  // Direct only. The gateway opens the port as itself, and that owner's Allow
  // port forwarding and thread checks decide, as they do for a desktop viewer.
  for (const [tag, [request, response]] of Object.entries(linkCalls)) {
    register<unknown>("connect.link", ProfileId.CONNECT, 7n, request, response, {
      variant: tag, profileVersion: Connect.link, requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
    });
  }
  for (const [tag, [request, response]] of Object.entries(imageCalls)) {
    register<unknown>("connect.image", ProfileId.CONNECT, 7n, request, response, {
      variant: tag, profileVersion: Connect.images, phoneRoute: { cases: [{ version: Connect.images }] },
      requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
    });
  }
  // Reading a picture takes what reading its message takes.
  register<unknown>("connect.image", ProfileId.CONNECT, 3n, ...pictureCall, {
    variant: "get", profileVersion: Connect.pictures, phoneRoute: { cases: [{ version: Connect.pictures }] },
    requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
  });
  register<unknown>("connect.image", ProfileId.CONNECT, 3n, ...fileCall, {
    variant: "file", profileVersion: Connect.files, phoneRoute: { cases: [{ version: Connect.files }] },
    requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
  });
  // Desktop legs only. The return call is direct and has no phone route.
  register("connect.admitStart", ProfileId.CONNECT, 7n, voiceStart, bool, {
    profileVersion: Connect.admission, allowedCallerRoles: owners, allowedResponderRoles: gateways,
  });
  register("connect.checkStart", ProfileId.CONNECT, 15n, row({ destination: peer }), bool, {
    profileVersion: Connect.admission, phoneRoute: { cases: [{ version: Connect.admission }] },
    requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
  });
  for (const [tag, [request, response]] of Object.entries(inboxCalls)) {
    if (tag === "item") {
      register("connect.inbox", ProfileId.CONNECT, 3n, inboxCalls.item[0], response, {
        variant: tag, profileVersion: Connect.inbox, requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
        phoneRoute: { cases: [{ has: 3, version: Connect.admission }, { version: Connect.inbox }] },
      }, item => item.identifyStart ? { profileVersion: Connect.admission, requiredGrantScopes: 15n }
        : { responseSchema: legacyInboxItem });
      continue;
    }
    register<unknown>("connect.inbox", ProfileId.CONNECT, tag === "decide" ? 15n : 3n, request, response, {
      variant: tag, profileVersion: Connect.inbox, phoneRoute: { cases: [{ version: Connect.inbox }] },
      requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
    });
  }
  // Desktop only. The attested route identifies the pairing and the
  // destination. The request cannot claim either of them.
  register("connect.phoneGrant", ProfileId.CONNECT, 3n, empty, row({ access: one(3, 7, 15) }), {
    profileVersion: Connect.phoneRelay, requiresConnectOwner: true, allowedCallerRoles: gateways,
    phoneRoute: { cases: [{ version: Connect.phoneRelay }] },
  });
  register("connect.settings", ProfileId.CONNECT, 3n, threadSettingsRequest, threadSettingsSnapshot, {
    profileVersion: Connect.threadSettings, phoneRoute: { cases: [{ version: Connect.threadSettings }] },
    requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
  });
  // Only an attested phone route on a desktop link can serve this read.
  // Only ConnectDelegation handles the operation after verifying the route.
  register("connect.placement", ProfileId.CONNECT, 15n, row({}), placementReport, {
    profileVersion: Connect.placement, phoneRoute: { cases: [{ version: Connect.placement }] },
    requiresConnectOwner: true, allowedCallerRoles: gateways, coreFeatureBits: Feature.CORE_PHONE_OPERATIONS,
  });
  const catalog = { profileVersion: Connect.computers, requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client] };
  const computer = row({
    owner: peer, name: opt(units(64)), access: one(3, 7, 15), version: integer(Connect.threads, Connect.factoryFeed),
    code: refine(text(8, 8), "computer display code", value => /^[0-9A-F]{8}$/.test(value)), images: bool,
  });
  register("connect.computers", ProfileId.CONNECT, 3n,
    refine(row({ tag: lit("scan"), revision: opt(revision), cursor: opt(revision) }), "paired catalog continuation",
      request => !!request.revision === !!request.cursor),
    refine(row({ revision, computers: array(computer, 16), next: opt(revision) }), "distinct computers",
      page => new Set(page.computers.map(entry => entry.owner)).size === page.computers.length),
    { ...catalog, variant: "scan" });
  register("connect.computers", ProfileId.CONNECT, 3n,
    row({ tag: lit("threads"), revision, owner: peer, cursor: opt(revision) }),
    row({ revision, threads: array(inventoryLinkRow, 25), next: opt(revision) }),
    { ...catalog, variant: "threads" });
  // Direct only, like connect.link. A phone that can only read may still talk.
  // The gateway checks this phone's grant again for everything the voice does.
  for (const [tag, [request, response]] of Object.entries(voiceCalls)) {
    const launches = tag === "startLaunch" || tag === "listenLaunch" || tag === "decideLaunch";
    register<unknown>("connect.voice", ProfileId.CONNECT, launches ? 15n : 3n, request, response, {
      variant: tag, profileVersion: tag === "text" || tag === "textStatus" || tag === "openStatus" ? Connect.voiceText : launches ? Connect.voiceLaunch
        : tag === "startPlayback" || tag === "listen" || tag === "resume" ? Connect.voiceEnding : Connect.voice, requiresConnectIngress: true, allowedCallerRoles: [PeerRole.client],
    });
  }
  const dashboardStream = (event: typeof dashboardChange) => dashboardBatch(refine(event, "matching dashboard", change =>
    validDashboard(change.metadata, change.upserts, change.order)));
  const dashboards = new Map([portableDashboard, windowDashboard, servicesDashboard, dashboardMetadata]
    .map(metadata => [metadata, dashboardStream(changeSchema(metadata))] as const));
  register("events.subscribe", ProfileId.CONNECT, 3n,
    refine(subscription("dashboard", dashboardScope), "direct dashboard", v => !v.route), ack, {
      variant: "dashboard", lane: 3, streaming: "server_stream", profileVersion: 2, requiresConnectIngress: true,
      additionalProfiles: [[ProfileId.NAVIGATION, 3]], allowedCallerRoles: [PeerRole.client],
      streamItemSchema: dashboards.get(portableDashboard)!,
    }, (_, _navigation, features = CORE_NATIVE) => ({ streamItemSchema: dashboards.get(dashboardFor(features))! }));
  register("events.subscribe", 2, 1n, subscription("owner", watchScope), ack, {
    variant: "owner", profileVersion: 5, lane: 3, streaming: "server_stream", streamItemSchema: eventBatch(ownerEvent),
  }, request => ({
    ...ownerInterestGate(request.scope.interest),
    streamItemSchema: eventBatch(refine(ownerEvent, "matching owner interest", event => event.interest === request.scope.interest)),
  }));
  subscribe("thread", 2, 3n, threadKey, threadEvent);
  const gitOpen = subscription("git", union(directory, workspaceScope));
  register("events.subscribe", 5, 17n, gitOpen, ack, {
    variant: "git", lane: 3, streaming: "server_stream", phoneRoute: workspaceRoute(recordKeys(gitOpen, "scope").scope),
    streamItemSchema: eventBatch(union(gitSummary, subscriptionChanges.git)),
  }, ({ scope }) => "selected" in scope ? {
    profileVersion: PWF3_GIT_WORKSPACE_VERSION, requiredGrantScopes: workspaceScopes,
    streamItemSchema: eventBatch(refine(subscriptionChanges.git, "matching workspace", change =>
      change.owner === scope.owner && change.thread.backend === scope.thread.backend && change.thread.threadId === scope.thread.threadId)),
  } : {
    streamItemSchema: eventBatch(refine(gitSummary, "matching subscription scope", event => event.dirId === scope.dirId)),
  });
  subscribe("terminal", 10, 64n, terminalScope, terminalState, (scope, event) => event.sessionId === scope.sessionId);
  subscribe("research", 9, 3n, run, researchItem, (scope, event) => event.runId === scope.runId);
  const operator = queries["operator.state"];
  const notifications = queries["notifications.state"];
  const factoryRead = queries["factory.state"];
  const checkout = queries["checkout.state"];
  subscribe("operator", operator.profileId, operator.mask, ownerTarget, subscriptionChanges.operator,
    (scope, event) => event.owner === scope.owner);
  subscribe("notifications", notifications.profileId, notifications.mask, ownerTarget, subscriptionChanges.notifications,
    (scope, event) => event.owner === scope.owner);
  subscribe("factory", factoryRead.profileId, factoryRead.mask, factoryScope, subscriptionChanges.factory,
    (scope, event) => event.owner === scope.owner && event.projectKey === scope.projectKey);
  subscribe("checkout", checkout.profileId, checkout.mask, checkoutScope, subscriptionChanges.checkout,
    (scope, event) => event.owner === scope.owner && event.resourceId === scope.resourceId);
  for (const topic of ["shutdown", "update"]) subscribe(topic, 1, 4096n, ownerTarget, lifecycle);

  // Subscriptions inherit the exact same access and projection as their read.
  function subscribeFamily(topic: "collection" | "command", method: string, name: string) {
    const sources = [...variants.get(method)!.values()].filter(op => op.variant !== Id.PEER_DIRECTORY);
    // Settings recovery is one-shot. Keep the published subscription schema
    // and its desktop receipt identities unchanged.
    const cases = sources.map(op => [op.variant!, topic === "command" && (op.variant === "thread.model" || op.variant === "execution.set")
      ? commandSchemas(op.variant).subscriptionLookup : op.requestSchema] as const);
    const scope = tagged(name, 1, cases);
    register("events.subscribe", 1, 1n, subscription(topic, scope), ack, {
      variant: topic, lane: 3, streaming: "server_stream",
      streamItemSchema: eventBatch(union(...sources.map(op => op.responseSchema))),
    }, (v, navigationVersion) => {
      const request = encodeValue(scope, v.scope);
      if (topic === "collection" && request instanceof Map && request.has(9)) {
        throw new SchemaError("constraint", [method], "retained ranges are one-shot reads");
      }
      const source = resolveOperation(method, request, v.route ? undefined : navigationVersion);
      if (topic === "collection" && (source.requiresConnectIngress || source.requiresConnectOwner)) {
        throw new SchemaError("constraint", [method], "use dashboard subscription");
      }
      if (topic === "collection" && source.profileId === ProfileId.NAVIGATION && source.profileVersion === 4) {
        throw new SchemaError("constraint", [method], "verification is a one-shot read");
      }
      return {
        profileId: source.profileId, profileVersion: source.profileVersion, additionalProfiles: source.additionalProfiles,
        requiredGrantScopes: source.requiredGrantScopes, allowedResponderRoles: source.allowedResponderRoles,
        coreFeatureBits: source.coreFeatureBits, streamItemSchema: eventBatch(source.responseSchema),
      };
    });
  }
  subscribeFamily("command", "command.receipt", "tag");
  subscribeFamily("collection", "collection.read", "collectionId");
  // Control PEER_DIR_DELTA travels from the gateway to an interested peer.
  // No Lane 3 SUB_OPEN or additional wire RPC is involved.
  register("directory", 1, 1n, row({ kind: lit("visible") }), peerDirDelta, {
    lane: 1, streaming: "server_stream", allowedResponderRoles: gateways,
    coreFeatureBits: Feature.CORE_PEER_DIR_DELTA, streamItemSchema: peerDirDelta,
  }, (_, navigationVersion) => (navigationVersion ?? 0) >= 2 ? {} : {
    responseSchema: portableDelta, streamItemSchema: portableDelta,
  });
  return variants;
}

const variants = /* @__PURE__ */ buildRegistry();

function allOperations(): readonly Operation[] {
  return Array.from(variants.values()).flatMap(family => [...family.values()]);
}

export const pwf3Operations = /* @__PURE__ */ allOperations();

/** JSON-safe application ABI. Pass op.resolve(params, navigationVersion) for
 * a payload-specific gate and negotiated reply. Field identity is the path of
 * record names inside this method, variant and direction, independent of key. */
export function describePwf3Operation(op: Operation) {
  return {
    method: op.method, variant: op.variant, lane: op.lane, streaming: op.streaming,
    request: op.requestSchema.describe(), response: op.responseSchema.describe(),
    stream: op.streamItemSchema?.describe(), errors: op.errorCodes,
    admission: {
      profile: op.profileId, minimum: op.profileVersion, additional: op.additionalProfiles,
      features: String(op.coreFeatureBits), grants: String(op.requiredGrantScopes),
      from: op.allowedCallerRoles, to: op.allowedResponderRoles,
      connectIngress: !!op.requiresConnectIngress, connectOwner: !!op.requiresConnectOwner,
      conditional: !!op.conditional, phone: op.phoneRoute,
    },
  };
}

export function getPwf3Operation(method: string, variant: string | number): Operation | undefined;
export function getPwf3Operation(method: string): {
  method: string; variants: Operation[]; requestSchema: Schema;
  resolve: (request: DetCbor, navigationVersion?: number, features?: bigint) => Operation;
} | undefined;
export function getPwf3Operation(method: string, variant?: string | number) {
  const family = variants.get(method);
  if (!family) return undefined;
  if (variant !== undefined) return family.get(variant);
  const entries = [...family.values()];
  const key = variantKey(method);
  const name = key === 2 ? "topic" : method === "collection.read" ? "collectionId" : "tag";
  return {
    method, variants: entries,
    requestSchema: entries.length === 1 ? entries[0].requestSchema
      : tagged(name, key, entries.map(v => [v.variant!, v.requestSchema] as const)),
    resolve: (request: DetCbor, navigationVersion?: number, features?: bigint) => resolveOperation(method, request, navigationVersion, features),
  };
}

function variantKey(method: string) {
  if (method === "events.subscribe" || method === "thread.subscribe") return 2;
  return method === "command.dispatch" ? dispatchKeys.tag : method === "command.receipt" ? lookupKeys.tag : 1;
}

function findOperation(method: string, request: DetCbor) {
  const key = variantKey(method);
  const tag = request instanceof Map ? request.get(key) : undefined;
  const family = variants.get(method);
  return family?.get(undefined) ?? (typeof tag === "string" || typeof tag === "number" ? family?.get(tag) : undefined);
}

export function connectCallVersion(method: unknown, params: DetCbor | undefined) {
  if (typeof method !== "string" || !(params instanceof Map)) return;
  const route = findOperation(method, params)?.phoneRoute;
  if (!route) return;
  const value = route.within === undefined ? params : params.get(route.within);
  if (!(value instanceof Map)) return;
  for (const rule of route.cases) {
    if (rule.equals?.some(([key, expected]) => value.get(key) !== expected)) continue;
    if (rule.has !== undefined && !value.has(rule.has)) continue;
    if (rule.nestedHas) {
      const nested = value.get(rule.nestedHas[0]);
      if (!(nested instanceof Map) || !nested.has(rule.nestedHas[1])) continue;
    }
    if (rule.after !== undefined) {
      for (const key of value.keys()) if (key > rule.after) return rule.version;
      continue;
    }
    return rule.version;
  }
}

/** Explicitly opted-in shared viewer services. A route floor never grants access on its own. */
export function phoneService(method: unknown, params: DetCbor | undefined) {
  if (typeof method !== "string" || !(params instanceof Map)) return;
  const spec = findOperation(method, params);
  if (!spec?.phoneRoute || !connectCallVersion(method, params)) return;
  if (method === "connect.settings") return 3n;
  if (spec.variant === "thread.model" || spec.variant === "execution.set") return 15n;
  if (spec.variant === "operator.respond") return 15n;
  if (!(spec.requiredGrantScopes & phoneExtras)) return;
  return 7n | (method === "domain.read" ? spec.resolve(params).requiredGrantScopes : spec.requiredGrantScopes);
}

/** Image reads and uploads share a method but require different delegated grants. */
export function connectImageScopes(request: DetCbor) {
  return operationFor("connect.image", request).requiredGrantScopes;
}

function operationFor(method: string, request: DetCbor) {
  const op = findOperation(method, request);
  if (!op) throw new SchemaError("tag", [method, variantKey(method)], "registered method and variant");
  return op;
}

function resolveOperation(method: string, request: DetCbor, navigationVersion?: number, features?: bigint) {
  return operationFor(method, request).resolve(request, navigationVersion, features);
}

export function validatePwf3Request(method: "command.dispatch", request: DetCbor): Dispatch;
export function validatePwf3Request(method: "command.receipt", request: DetCbor): Lookup;
export function validatePwf3Request(method: "command.dispatch" | "command.receipt", request: DetCbor): Dispatch | Lookup;
export function validatePwf3Request(method: "domain.read", request: DetCbor): DomainRead;
export function validatePwf3Request(method: "thread.describe", request: DetCbor): Infer<typeof describe>;
export function validatePwf3Request(method: "thread.window", request: DetCbor): WindowRequest;
export function validatePwf3Request(method: "thread.history", request: DetCbor): Infer<typeof history>;
export function validatePwf3Request(method: string, request: DetCbor): unknown;
export function validatePwf3Request(method: string, request: DetCbor) {
  return decodeValue(operationFor(method, request).requestSchema, request);
}

// Only compared after the registered request and response have validated.
function sameValue(a: DetCbor, b: DetCbor): boolean {
  if (a instanceof Map && b instanceof Map) {
    return a.size === b.size && [...a].every(([k, v]) => b.has(k) && sameValue(v, b.get(k)));
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  if (typeof a === "number" && typeof b === "bigint") return BigInt(a) === b;
  if (typeof a === "bigint" && typeof b === "number") return a === BigInt(b);
  return a === b;
}

export function validatePwf3Response(method: "thread.window", request: DetCbor, response: DetCbor, features: bigint): WindowReply;
export function validatePwf3Response(
  method: "command.dispatch" | "command.receipt", request: DetCbor, response: DetCbor, features?: bigint,
): Receipt;
export function validatePwf3Response(method: string, request: DetCbor, response: DetCbor, features?: bigint, navigationVersion?: number): unknown;
export function validatePwf3Response(method: string, request: DetCbor, response: DetCbor, features = CORE_NATIVE, navigationVersion?: number) {
  const operation = operationFor(method, request);
  const portableDirectory = method === "collection.read" && operation.variant === Id.PEER_DIRECTORY
    && !(features & Feature.CORE_PEER_DIR_DELTA);
  const op = operation.resolve(request, portableDirectory ? undefined : navigationVersion, features);
  const result = decodeValue(op.responseSchema, response);
  if (method === "thread.window" && (!(features & Feature.CORE_HISTORY_WINDOW)
    || !validWindowReply(decodeValue(windowRequest, request), result as WindowReply))) {
    throw new SchemaError("constraint", [method], "negotiated window matching the request and coverage");
  }
  if (request instanceof Map && response instanceof Map) {
    if (method === "command.dispatch" || method === "command.receipt") {
      const dispatch = method === "command.dispatch";
      const keys = dispatch ? dispatchKeys : lookupKeys;
      if (response.get(receiptKeys.requestId) !== request.get(keys.requestId)
        || response.get(receiptKeys.owner) !== request.get(keys.owner)
        || !sameValue(response.get(receiptKeys.target), request.get(keys.target))
        || (dispatch && !sameValue(response.get(receiptKeys.payloadHash), request.get(dispatchKeys.payloadHash)))) {
        throw new SchemaError("constraint", [method], "matching command identity");
      }
      if (operation.variant === "thread.create" && response.has(receiptStagesField) && (dispatch || !request.has(lookupStagesField))) {
        throw new SchemaError("constraint", [method], "startup steps only for a lookup that asked");
      }
    }
    if (method === "resource.commit" && !sameValue(request.get(1), response)) {
      throw new SchemaError("constraint", [method], "matching committed resource");
    }
    if (op.lane === 3 && response.get(1) !== request.get(1)) {
      throw new SchemaError("constraint", [method], "matching subscription");
    }
  }
  if (method === "collection.read" && response instanceof Map
    && (response.has(11) || response.get(1) === 2 || response.get(1) === 4) && !(features & Feature.CORE_COLLECTION_DELTA)) {
    throw new SchemaError("constraint", [method], "CORE_COLLECTION_DELTA");
  }
  return result;
}

export function validatePwf3StreamItem(method: string, request: DetCbor, item: DetCbor, features: bigint, navigationVersion?: number) {
  return resolvePwf3Stream(method, request, features, navigationVersion).validate(item);
}

// Resolve immutable subscription scope once per open. Keep all wire checks
// attached to that request, including the ID and nested response bindings.
// Live authorization and grant revocation remain the session's responsibility.
export function resolvePwf3Stream(method: string, request: DetCbor, features: bigint, navigationVersion?: number) {
  const op = resolveOperation(method, request, navigationVersion, features);
  function validate(item: DetCbor) {
    if (!op.streamItemSchema || (op.coreFeatureBits & ~features)) {
      throw new SchemaError("constraint", [method], "negotiated stream");
    }
    const value = decodeValue(op.streamItemSchema, item);
    if (op.lane === 3 && request instanceof Map && item instanceof Map) {
      if (request.get(1) !== item.get(1)) throw new SchemaError("constraint", [method], "subscription ID");
      if (op.variant === "collection" || op.variant === "command") {
        const events = item.get(4);
        if (Array.isArray(events)) for (const event of events) {
          validatePwf3Response(op.variant === "collection" ? "collection.read" : "command.receipt",
            request.get(3), event, features, navigationVersion);
        }
      }
    }
    return value;
  }
  return { operation: op, validate };
}

// A gateway-only offer can be numerically higher than desktop-only work
// skipped on this leg. Check the resolved variant, including command tails.
const desktopConnect = new Set<number>(pwf3ProfileHistory.CONNECT.filter(([, leg]) => leg === "desktop").map(([v]) => v));

export function authorizePwf3Operation(
  role: PeerRole, support: OperationSupport & { authenticatedConnectIngress?: boolean },
  grants: bigint, method: string, request: DetCbor,
  responder: PeerRole = PeerRole.owner,
  interest?: SubscriptionInterestPolicy,
  authenticatedOwner?: string,
): E | undefined {
  if (!(support.coreFeatureBits & CORE_NATIVE)) return E.ERR_UNSUPPORTED_VERSION;
  let op: Operation;
  try {
    op = resolveOperation(method, request, undefined, support.authenticatedConnectIngress ? undefined : support.coreFeatureBits);
  } catch (error) {
    if (error instanceof SchemaError) return E.ERR_INVALID_REQUEST;
    throw error;
  }
  if (!op.allowedCallerRoles.includes(role) || !op.allowedResponderRoles.includes(responder)) return E.ERR_SCOPE_DENIED;
  if (op.requiresConnectIngress && !support.authenticatedConnectIngress) return E.ERR_SCOPE_DENIED;
  if (support.authenticatedConnectIngress
    && ((op.profileId === ProfileId.CONNECT && desktopConnect.has(op.profileVersion))
      || op.additionalProfiles.some(([key, v]) => key === ProfileId.CONNECT && desktopConnect.has(v)))) return E.ERR_PROFILE_UNSUPPORTED;
  if ((op.coreFeatureBits & ~support.coreFeatureBits)
    || !((support.profiles.get(op.profileId) ?? 0) >= op.profileVersion)
    || op.additionalProfiles.some(([key, version]) => !((support.profiles.get(key) ?? 0) >= version))) {
    return E.ERR_PROFILE_UNSUPPORTED;
  }
  if (interest && !matchesPwf3Interest(method, op.variant, request, interest, authenticatedOwner)) return E.ERR_SCOPE_DENIED;
  if (grants < 0n || grants > 8191n || (op.requiredGrantScopes & ~grants)) return E.ERR_SCOPE_DENIED;
}

export function matchesPwf3Interest(
  method: string, variant: string | number | undefined, request: DetCbor, interest: SubscriptionInterestPolicy, authenticatedOwner?: string,
): boolean {
  // Transport support and grants can be checked independently at setup.
  // Supply the current viewer's interest again at delivery time.
  if (method === "thread.subscribe" && request instanceof Map) {
    const thread = decodeValue(threadKey, request.get(3));
    if (!authenticatedOwner || !interest.liveTranscriptsLru.some(live =>
      live.owner === authenticatedOwner && live.thread.threadId === thread.threadId
      && live.thread.backend === thread.backend)) return false;
  }
  if (method === "events.subscribe" && request instanceof Map) {
    const scope = request.get(3);
    if (scope instanceof Map && variant === "git") {
      const selected = decodeValue(union(directory, workspaceScope), scope);
      if ("selected" in selected) {
        if (selected.owner !== authenticatedOwner
          || !interest.watchedWorkspaces.has(workspaceInterestKey(selected.owner, selected.thread))) return false;
      } else if (!interest.watchedWorkspaces.has(selected.dirId)) return false;
    }
    if (scope instanceof Map && variant === "terminal" && !interest.attachedTerminals.has(scope.get(1))) return false;
  }
  return true;
}
