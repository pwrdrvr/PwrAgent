import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type {
  FactoryAutopilotMode,
  FactoryRun,
  FactoryRunRole,
  FactoryRunStatus,
} from "@pwragent/shared/factory-autopilot";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import {
  formatFactoryBackendName,
  formatFactoryHarnessLabel,
  isRawFactoryIdentifier,
  type FactoryEvidenceSnapshot,
  type FactoryLinkedThreadSummary,
  type FactoryReceiptProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "./factory-board";
import { formatFactoryHostLabel, type FactoryGlyphStatus } from "./FactoryPrimitives";
import { isFactoryThreadOffline } from "./prepare-for-merge";
import {
  factoryExternalTrackerName,
  parseSafeFactoryExternalUrl,
  type SafeFactoryExternalUrl,
} from "./factory-external-url";

export type FactoryDrawerTabId = "overview" | "evidence" | "timeline";

export type FactoryDrawerThreadRole =
  | "Owner"
  | "Fixer"
  | "Reviewer"
  | "Verifier"
  | "Builder"
  | "Spec"
  | "Steward"
  | "Linked";

export interface FactoryDrawerThreadItem {
  threadRef: string;
  /** Human-readable title (`title ?? "#<pr> · <backend>"`), never a raw UUID. */
  displayTitle: string;
  role: FactoryDrawerThreadRole;
  instanceId?: string;
  instanceLabel?: string;
  hostLabel: string;
  peerStatus?: FederationConnectionState;
  offline: boolean;
  harnessLabel?: string;
  running: boolean;
  snoozed: boolean;
  settled: boolean;
  stateLabel: string;
  canOpen: boolean;
  isOwner: boolean;
}

export interface FactoryDrawerRunBarState {
  canControl: boolean;
  canPause: boolean;
  canResume: boolean;
  canTakeOver: boolean;
  dotMode: "off" | "observe" | "paused" | "active" | "done";
  modeTitle: string;
  modeDetail: string;
}

export interface FactoryDrawerLandingGate {
  key: "ci" | "review" | "approval";
  label: string;
  value: string;
  status: FactoryGlyphStatus;
  ok: boolean;
}

export interface FactoryDrawerContextInfo {
  repoSlug?: string;
  prNumber?: number;
  issueKey?: string;
  issueUrl?: SafeFactoryExternalUrl;
  issueTrackerName?: string;
  prUrl?: string;
  fallbackContext: string;
}

export interface FactoryDrawerMetrics {
  elapsedFrom?: number;
  elapsedValue: string;
  observedAt?: number;
  agentLabel: string;
  host?: {
    instanceId?: string;
    instanceLabel?: string;
    peerStatus?: FederationConnectionState;
  };
  agentSub: string;
  checksValue: string;
  checksTone: "danger" | "success" | "neutral";
  reviewSub: string;
  costValue: string;
  costSub: string;
}

const MODE_LABELS: Record<FactoryAutopilotMode, string> = {
  off: "Autopilot off",
  observe: "Observe",
  semi_auto: "Semi-auto",
  enforce: "Enforce",
};

/**
 * Formats a human-readable thread label (`title ?? "#<pr> · <backend>"`).
 * Never returns a raw UUID, hex ID, or `pwragent://` URL.
 */
export function formatFactoryThreadTitle(params: {
  title?: string;
  threadRef: string;
  prNumber?: number;
  contextLabel?: string;
}): string {
  const cleanTitle = params.title?.trim();
  if (cleanTitle && !isRawFactoryIdentifier(cleanTitle)) {
    return cleanTitle;
  }
  const parsed = parseThreadUrl(params.threadRef);
  const backendName = formatFactoryBackendName(parsed?.backend) ?? "Agent";
  if (params.prNumber !== undefined) {
    return `#${params.prNumber} · ${backendName}`;
  }
  const cleanContext = params.contextLabel?.trim();
  if (cleanContext && !isRawFactoryIdentifier(cleanContext)) {
    return `${cleanContext} · ${backendName}`;
  }
  return `${backendName} thread`;
}

/** Shortens a harness label for compact metric sub-lines. */
export function shortHarnessLabel(harnessLabel?: string): string | undefined {
  const trimmed = harnessLabel?.trim();
  if (!trimmed || isRawFactoryIdentifier(trimmed)) return undefined;
  return trimmed;
}

/**
 * Resolves the mode-aware Run bar state.
 * Pause/Resume and Take over are shown ONLY when `run` exists,
 * `run.policy.autopilot.mode !== "off"`, and `run.status` is not
 * `taken_over`, `completed`, or `cancelled`.
 */
export function resolveDrawerRunBar(run: FactoryRun | undefined): FactoryDrawerRunBarState {
  if (!run || run.policy.autopilot.mode === "off") {
    return {
      canControl: false,
      canPause: false,
      canResume: false,
      canTakeOver: false,
      dotMode: "off",
      modeTitle: "Autopilot off",
      modeDetail: "manual PR, no automated run",
    };
  }
  if (run.status === "taken_over") {
    return {
      canControl: false,
      canPause: false,
      canResume: false,
      canTakeOver: false,
      dotMode: "off",
      modeTitle: "Taken over",
      modeDetail: "Factory stopped acting on this PR",
    };
  }
  if (run.status === "completed") {
    return {
      canControl: false,
      canPause: false,
      canResume: false,
      canTakeOver: false,
      dotMode: "done",
      modeTitle: "Completed",
      modeDetail: "Factory run finished",
    };
  }
  if (run.status === "cancelled") {
    return {
      canControl: false,
      canPause: false,
      canResume: false,
      canTakeOver: false,
      dotMode: "off",
      modeTitle: "Cancelled",
      modeDetail: "Factory run stopped",
    };
  }
  const modeLabel = MODE_LABELS[run.policy.autopilot.mode];
  if (run.status === "paused") {
    return {
      canControl: true,
      canPause: false,
      canResume: true,
      canTakeOver: true,
      dotMode: "paused",
      modeTitle: modeLabel,
      modeDetail: "paused",
    };
  }
  return {
    canControl: true,
    canPause: true,
    canResume: false,
    canTakeOver: true,
    dotMode: run.policy.autopilot.mode === "observe" ? "observe" : "active",
    modeTitle: modeLabel,
    modeDetail: "run active",
  };
}

/** Pure transition function for the Run bar control actions (used by MBT and UI specs). */
export function applyRunBarControl(
  status: FactoryRunStatus,
  mode: FactoryAutopilotMode,
  action: "pause" | "resume" | "take_over",
): FactoryRunStatus {
  if (mode === "off") return status;
  if (status === "taken_over" || status === "completed" || status === "cancelled") return status;
  if (action === "pause") return status === "paused" ? status : "paused";
  if (action === "resume") return status === "paused" ? "active" : status;
  return "taken_over";
}

function inferRoleFromRun(run: FactoryRun | undefined, threadRef: string, isOwner: boolean): FactoryDrawerThreadRole {
  if (run) {
    if (run.threads.steward === threadRef) return "Steward";
    if (run.threads.reviewer === threadRef) return "Reviewer";
    if (run.threads.verifier === threadRef) return "Verifier";
    if (run.threads.builder === threadRef) return "Builder";
    if (run.threads.spec === threadRef) return "Spec";
  }
  return isOwner ? "Owner" : "Linked";
}

function canOpenThreadRef(threadRef: string): boolean {
  const parsed = parseThreadUrl(threadRef);
  return Boolean(parsed?.backend && !parsed.profile);
}

function threadStateLabel(params: { offline: boolean; running: boolean; settled: boolean; snoozed: boolean }): string {
  if (params.offline) return "offline";
  if (params.running) return "running";
  if (params.settled) return "settled";
  if (params.snoozed) return "snoozed";
  return "idle";
}

function pickHumanLabel(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && !isRawFactoryIdentifier(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

const PEER_STATUS_RANK: Record<FederationConnectionState, number> = {
  connected: 9,
  degraded: 8,
  handshaking: 7,
  connecting: 6,
  listening: 5,
  disconnected: 4,
  rejected: 3,
  revoked: 2,
  disabled: 1,
};

function mergePeerStatus(
  left: FederationConnectionState | undefined,
  right: FederationConnectionState | undefined,
): FederationConnectionState | undefined {
  if (!left) return right;
  if (!right) return left;
  return PEER_STATUS_RANK[left] >= PEER_STATUS_RANK[right] ? left : right;
}

function isSummarySnoozed(summary: FactoryLinkedThreadSummary, now: number): boolean {
  if (summary.snoozedUntil !== undefined && Number.isFinite(summary.snoozedUntil)) {
    return now < summary.snoozedUntil;
  }
  return Boolean(summary.snoozed);
}

function roleFromActiveRole(activeRole: FactoryRunRole | undefined): FactoryDrawerThreadRole | undefined {
  switch (activeRole) {
    case "Spec":
    case "Builder":
    case "Verifier":
    case "Reviewer":
    case "Steward":
      return activeRole;
    default:
      return undefined;
  }
}

const ROLE_PRIORITY: Record<FactoryDrawerThreadRole, number> = {
  Steward: 6,
  Reviewer: 5,
  Verifier: 4,
  Builder: 3,
  Spec: 2,
  Fixer: 2,
  Owner: 1,
  Linked: 0,
};

function mergeThreadRole(
  existing: FactoryDrawerThreadRole | undefined,
  incoming: FactoryDrawerThreadRole | undefined,
  activeRoleForThread: FactoryDrawerThreadRole | undefined,
): FactoryDrawerThreadRole | undefined {
  if (activeRoleForThread) return activeRoleForThread;
  if (!existing) return incoming;
  if (!incoming) return existing;
  return ROLE_PRIORITY[incoming] > ROLE_PRIORITY[existing] ? incoming : existing;
}

/**
 * Returns the earliest future `snoozedUntil` timestamp across the row's linked
 * threads so the drawer can schedule a single one-shot refresh only when needed.
 */
export function nextDrawerSnoozeExpiry(row: FactoryRow, now: number): number | undefined {
  let earliest: number | undefined;
  const consider = (until?: number) => {
    if (until !== undefined && Number.isFinite(until) && until > now) {
      earliest = earliest === undefined ? until : Math.min(earliest, until);
    }
  };
  consider(row.linkedThread?.snoozedUntil);
  for (const summary of row.pr?.localState?.threads ?? []) {
    consider(summary.snoozedUntil);
  }
  return earliest;
}

/** Resolves the timestamp used as the start of the drawer's `Elapsed` metric. */
export function resolveDrawerElapsedFrom(row: FactoryRow): number | undefined {
  return row.run?.createdAt ?? row.pr?.activity?.updatedAt ?? row.branch?.authority.observedAt;
}

function activeRoleThreadRef(run: FactoryRun | undefined): string | undefined {
  if (!run?.activeRole) return undefined;
  switch (run.activeRole) {
    case "Spec":
      return run.threads.spec;
    case "Builder":
      return run.threads.builder;
    case "Verifier":
      return run.threads.verifier;
    case "Reviewer":
      return run.threads.reviewer;
    case "Steward":
      return run.threads.steward;
    default:
      return undefined;
  }
}

/**
 * Resolves the single owner thread and the deduplicated list of all linked threads
 * for the drawer. Enforces:
 * - Owner selection order: `row.linkedThread` -> single PR thread -> run's active thread.
 * - Zero duplicate `threadRef` entries.
 * - Monotonic, permutation-invariant merge of running/settled/snoozed state, peer status,
 *   and human titles/host/harness labels.
 * - Zero raw UUID labels.
 */
export function resolveDrawerThreads(row: FactoryRow, now = Date.now()): {
  ownerThread?: FactoryDrawerThreadItem;
  threads: FactoryDrawerThreadItem[];
} {
  const prNumber = row.pr?.number ?? row.run?.prNumber;
  const prThreads = row.pr?.localState?.threads ?? [];
  const run = row.run;
  const activeRunThreadRef = activeRoleThreadRef(run)
    ?? run?.threads.steward ?? run?.threads.reviewer ?? run?.threads.verifier
    ?? run?.threads.builder ?? run?.threads.spec;
  const activeRoleRef = activeRoleThreadRef(run);
  const activeRoleLabel = roleFromActiveRole(run?.activeRole);

  const prSummaryByRef = new Map<string, FactoryLinkedThreadSummary>();
  for (const summary of prThreads) {
    const parsedUrl = parseThreadUrl(summary.threadRef);
    const summaryInstanceId = summary.instanceId ?? parsedUrl?.instanceId;
    const summaryInstanceLabel = pickHumanLabel(summary.instanceLabel);
    const summaryTitle = pickHumanLabel(summary.title);
    const summaryHarness = pickHumanLabel(summary.harnessLabel);
    const summarySnoozed = isSummarySnoozed(summary, now);
    const prev = prSummaryByRef.get(summary.threadRef);
    if (!prev) {
      prSummaryByRef.set(summary.threadRef, {
        threadRef: summary.threadRef,
        running: summary.running,
        snoozed: summarySnoozed,
        ...(summarySnoozed && summary.snoozedUntil !== undefined ? { snoozedUntil: summary.snoozedUntil } : {}),
        settled: summary.settled,
        ...(summaryInstanceId ? { instanceId: summaryInstanceId } : {}),
        ...(summaryInstanceLabel ? { instanceLabel: summaryInstanceLabel } : {}),
        ...(summary.peerStatus ? { peerStatus: summary.peerStatus } : {}),
        ...(summaryTitle ? { title: summaryTitle } : {}),
        ...(summaryHarness ? { harnessLabel: summaryHarness } : {}),
      });
    } else {
      const mergedTitle = pickHumanLabel(prev.title, summaryTitle);
      const mergedHarness = pickHumanLabel(prev.harnessLabel, summaryHarness);
      const mergedInstanceId = prev.instanceId ?? summaryInstanceId;
      const mergedInstanceLabel = pickHumanLabel(prev.instanceLabel, summaryInstanceLabel);
      const mergedPeerStatus = mergePeerStatus(prev.peerStatus, summary.peerStatus);
      const mergedRunning = prev.running || summary.running;
      const mergedSettled = prev.settled || summary.settled;
      const mergedSnoozed = !mergedRunning && !mergedSettled && (prev.snoozed || summarySnoozed);
      const mergedSnoozedUntil = mergedSnoozed
        ? (prev.snoozedUntil !== undefined && summary.snoozedUntil !== undefined
          ? Math.max(prev.snoozedUntil, summary.snoozedUntil)
          : (prev.snoozedUntil ?? summary.snoozedUntil))
        : undefined;
      prSummaryByRef.set(summary.threadRef, {
        threadRef: summary.threadRef,
        running: mergedRunning,
        snoozed: mergedSnoozed,
        ...(mergedSnoozedUntil !== undefined ? { snoozedUntil: mergedSnoozedUntil } : {}),
        settled: mergedSettled,
        ...(mergedInstanceId ? { instanceId: mergedInstanceId } : {}),
        ...(mergedInstanceLabel ? { instanceLabel: mergedInstanceLabel } : {}),
        ...(mergedPeerStatus ? { peerStatus: mergedPeerStatus } : {}),
        ...(mergedTitle ? { title: mergedTitle } : {}),
        ...(mergedHarness ? { harnessLabel: mergedHarness } : {}),
      });
    }
  }

  const singlePrThreadRef = prSummaryByRef.size === 1 ? prSummaryByRef.keys().next().value : undefined;
  const ownerRef = row.linkedThread?.threadRef
    ?? singlePrThreadRef
    ?? activeRunThreadRef;

  const byRef = new Map<string, { item: FactoryDrawerThreadItem; hasHumanTitle: boolean }>();

  const upsert = (params: {
    threadRef: string;
    title?: string;
    running?: boolean;
    snoozed?: boolean;
    settled?: boolean;
    instanceId?: string;
    instanceLabel?: string;
    peerStatus?: FederationConnectionState;
    harnessLabel?: string;
    explicitRole?: FactoryDrawerThreadRole;
  }) => {
    const existingEntry = byRef.get(params.threadRef);
    const existing = existingEntry?.item;
    const prSummary = prSummaryByRef.get(params.threadRef);
    const isOwner = params.threadRef === ownerRef;
    const instanceId = params.instanceId ?? prSummary?.instanceId ?? existing?.instanceId;
    const instanceLabel = pickHumanLabel(existing?.instanceLabel, params.instanceLabel, prSummary?.instanceLabel);
    const peerStatus = mergePeerStatus(mergePeerStatus(existing?.peerStatus, params.peerStatus), prSummary?.peerStatus);
    const offline = isFactoryThreadOffline({ instanceId, peerStatus });
    const running = !offline && Boolean(existing?.running || params.running || prSummary?.running);
    const settled = Boolean(existing?.settled || params.settled || prSummary?.settled);
    const snoozed = !running && !settled && Boolean(existing?.snoozed || params.snoozed || prSummary?.snoozed);
    const hostLabel = formatFactoryHostLabel({ instanceId, instanceLabel });

    const incomingHumanTitle = pickHumanLabel(params.title, prSummary?.title);
    let displayTitle: string;
    let hasHumanTitle: boolean;
    if (existingEntry?.hasHumanTitle) {
      displayTitle = existingEntry.item.displayTitle;
      hasHumanTitle = true;
    } else if (incomingHumanTitle) {
      displayTitle = incomingHumanTitle;
      hasHumanTitle = true;
    } else if (existing) {
      displayTitle = existing.displayTitle;
      hasHumanTitle = false;
    } else {
      displayTitle = formatFactoryThreadTitle({
        title: undefined,
        threadRef: params.threadRef,
        prNumber,
        contextLabel: row.branch?.branch,
      });
      hasHumanTitle = false;
    }

    const harnessLabel = pickHumanLabel(existing?.harnessLabel, params.harnessLabel, prSummary?.harnessLabel);
    const activeRoleForThread = params.threadRef === activeRoleRef ? activeRoleLabel : undefined;
    const inferredRole = inferRoleFromRun(run, params.threadRef, isOwner);
    const role = mergeThreadRole(existing?.role, params.explicitRole, activeRoleForThread) ?? inferredRole;

    byRef.set(params.threadRef, {
      hasHumanTitle,
      item: {
        threadRef: params.threadRef,
        displayTitle,
        role,
        ...(instanceId ? { instanceId } : {}),
        ...(instanceLabel ? { instanceLabel } : {}),
        hostLabel,
        ...(peerStatus ? { peerStatus } : {}),
        offline,
        ...(harnessLabel ? { harnessLabel } : {}),
        running,
        snoozed,
        settled,
        stateLabel: threadStateLabel({ offline, running, settled, snoozed }),
        canOpen: canOpenThreadRef(params.threadRef),
        isOwner,
      },
    });
  };

  if (row.linkedThread) {
    const parsed = parseThreadUrl(row.linkedThread.threadRef);
    const linkedSnoozed = row.linkedThread.snoozedUntil !== undefined
      && now < row.linkedThread.snoozedUntil;
    upsert({
      threadRef: row.linkedThread.threadRef,
      title: row.linkedThread.title,
      running: row.linkedThread.running,
      snoozed: linkedSnoozed,
      settled: row.linkedThread.settledAt !== undefined,
      ...(parsed?.instanceId ? { instanceId: parsed.instanceId } : {}),
    });
  }

  for (const summary of prSummaryByRef.values()) {
    upsert({
      threadRef: summary.threadRef,
      title: summary.title,
      running: summary.running,
      snoozed: summary.snoozed,
      settled: summary.settled,
      instanceId: summary.instanceId,
      instanceLabel: summary.instanceLabel,
      peerStatus: summary.peerStatus,
      harnessLabel: summary.harnessLabel,
    });
  }

  if (run) {
    const roleRefs: Array<[FactoryDrawerThreadRole, string | undefined]> = [
      ["Steward", run.threads.steward],
      ["Reviewer", run.threads.reviewer],
      ["Verifier", run.threads.verifier],
      ["Builder", run.threads.builder],
      ["Spec", run.threads.spec],
    ];
    for (const [role, ref] of roleRefs) {
      if (ref) {
        const parsed = parseThreadUrl(ref);
        upsert({
          threadRef: ref,
          explicitRole: role,
          ...(parsed?.instanceId ? { instanceId: parsed.instanceId } : {}),
        });
      }
    }
    for (const step of run.steps) {
      if (step.threadRef && !byRef.has(step.threadRef)) {
        const parsed = parseThreadUrl(step.threadRef);
        upsert({
          threadRef: step.threadRef,
          ...(parsed?.instanceId ? { instanceId: parsed.instanceId } : {}),
        });
      }
    }
  }

  const all = [...byRef.values()].map((entry) => entry.item);
  all.sort((left, right) => {
    if (left.isOwner !== right.isOwner) return left.isOwner ? -1 : 1;
    if (left.running !== right.running) return left.running ? -1 : 1;
    return 0;
  });
  const ownerThread = ownerRef ? byRef.get(ownerRef)?.item : undefined;
  return { ownerThread, threads: all };
}

/** Resolves step host + harness attribution without rendering any UUID or button. */
export function resolveStepAttribution(
  threadRef: string | undefined,
  threadsByRef: ReadonlyMap<string, FactoryDrawerThreadItem>,
): {
  instanceId?: string;
  instanceLabel?: string;
  peerStatus?: FederationConnectionState;
  harnessLabel?: string;
} | undefined {
  if (!threadRef) return undefined;
  const known = threadsByRef.get(threadRef);
  if (known) {
    return {
      instanceId: known.instanceId,
      instanceLabel: known.instanceLabel,
      peerStatus: known.peerStatus,
      harnessLabel: known.harnessLabel,
    };
  }
  const parsed = parseThreadUrl(threadRef);
  if (!parsed) return undefined;
  return {
    instanceId: parsed.instanceId,
    harnessLabel: formatFactoryHarnessLabel(parsed.backend),
  };
}

/** Extracts owner/repo, #PR, and optional issue key for the 44px context bar. */
export function resolveFactoryDrawerContext(row: FactoryRow): FactoryDrawerContextInfo {
  const prUrl = row.pr?.url ?? row.run?.prUrl;
  const prNumber = row.pr?.number ?? row.run?.prNumber;
  let repoSlug: string | undefined = row.run?.repository;
  if (!repoSlug && prUrl) {
    const key = canonicalRepositoryKeyFromPrUrl(prUrl);
    if (key?.startsWith("github.com/")) {
      repoSlug = key.slice("github.com/".length);
    }
  }
  let issueKey: string | undefined;
  let issueUrl: SafeFactoryExternalUrl | undefined;
  let issueTrackerName: string | undefined;
  if (row.run?.source.kind === "issue") {
    issueKey = row.run.source.referenceLabel;
    issueUrl = parseSafeFactoryExternalUrl(row.run.source.url);
    issueTrackerName = factoryExternalTrackerName(row.run.source.workItem.provider);
  } else if (row.branch?.workItem) {
    const item = row.branch.workItem;
    issueKey = item.provider === "github"
      ? `${item.repositoryId} #${item.number}`
      : item.provider === "jira"
        ? `${item.siteId}/${item.id}`
        : item.id;
    issueTrackerName = factoryExternalTrackerName(item.provider);
  }
  const safePrUrl = prUrl && prUrl.startsWith("https://github.com/") ? prUrl : undefined;
  return {
    ...(repoSlug ? { repoSlug } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueKey ? { issueKey } : {}),
    ...(issueUrl ? { issueUrl } : {}),
    ...(issueTrackerName ? { issueTrackerName } : {}),
    ...(safePrUrl ? { prUrl: safePrUrl } : {}),
    fallbackContext: row.context,
  };
}

/** Formats a compact tabular elapsed duration (`4m`, `2h 18m`, `3d 4h`). */
export function formatElapsedDuration(fromMs: number | undefined, nowMs: number): string {
  if (fromMs === undefined || !Number.isFinite(fromMs)) return "—";
  const elapsedMs = Math.max(0, nowMs - fromMs);
  const totalMinutes = Math.floor(elapsedMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Maps a receipt status into a FactoryStatusGlyph status. */
export function receiptGlyphStatus(status: FactoryReceiptProjection["status"]): FactoryGlyphStatus {
  switch (status) {
    case "current": return "pass";
    case "failed":
    case "conflict": return "fail";
    case "pending": return "run";
    case "absent": return "skip";
    case "stale":
    case "stale_head":
    case "stale_base":
    case "inconclusive": return "wait";
  }
}

/** Sorts check/integration receipts with required first, then failing -> running -> waiting -> passing. */
export function sortCheckReceipts(receipts: readonly FactoryReceiptProjection[]): FactoryReceiptProjection[] {
  const statusRank = (status: FactoryReceiptProjection["status"]): number => {
    switch (status) {
      case "failed":
      case "conflict": return 0;
      case "pending": return 1;
      case "stale":
      case "stale_head":
      case "stale_base":
      case "inconclusive": return 2;
      case "current": return 3;
      case "absent": return 4;
    }
  };
  return [...receipts].sort((left, right) => {
    const reqDiff = (right.required ? 1 : 0) - (left.required ? 1 : 0);
    if (reqDiff !== 0) return reqDiff;
    const rankDiff = statusRank(left.status) - statusRank(right.status);
    if (rankDiff !== 0) return rankDiff;
    return left.name.localeCompare(right.name);
  });
}

/** Counts failing or conflicting checks for the Evidence & CI badge. */
export function countFailingChecks(
  evidence: FactoryEvidenceSnapshot | undefined,
  row: FactoryRow,
): number {
  const receipts = evidence?.receipts ?? [];
  const checkReceipts = receipts.filter((receipt) => receipt.kind === "test" || receipt.kind === "integration");
  const failing = checkReceipts.filter((receipt) => receipt.status === "failed" || receipt.status === "conflict").length;
  if (failing > 0) return failing;
  if (evidence?.ci === "failed" || evidence?.ci === "conflict") return 1;
  if (!evidence && row.pr?.activity?.checks === "failed") return 1;
  return 0;
}

/** Builds the 4-cell metric strip data for the fixed drawer head. */
export function resolveDrawerMetrics(params: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  observedAt?: number;
  ownerThread?: FactoryDrawerThreadItem;
  threadsByRef?: ReadonlyMap<string, FactoryDrawerThreadItem>;
  now: number;
}): FactoryDrawerMetrics {
  const { row, evidence, ownerThread, threadsByRef, now } = params;
  const run = row.run;
  const elapsedFrom = resolveDrawerElapsedFrom(row);
  const elapsedValue = formatElapsedDuration(elapsedFrom, now);
  const observedAt = params.observedAt ?? row.branch?.authority.observedAt;

  const activeRef = activeRoleThreadRef(run);
  const activeRoleThread = activeRef
    ? threadsByRef?.get(activeRef)
      ?? (ownerThread?.threadRef === activeRef
        ? ownerThread
        : resolveDrawerThreads(row, now).threads.find((entry) => entry.threadRef === activeRef))
    : undefined;
  const metricThread = activeRoleThread ?? ownerThread;

  const activeRole: FactoryRunRole | string = run?.activeRole
    ?? (metricThread?.role && metricThread.role !== "Owner" && metricThread.role !== "Linked"
      ? metricThread.role
      : metricThread?.running
        ? "Agent"
        : "Author");
  const host = metricThread
    ? {
        instanceId: metricThread.instanceId,
        instanceLabel: metricThread.instanceLabel,
        peerStatus: metricThread.peerStatus,
      }
    : undefined;
  const metricBackendFallback = metricThread
    ? formatFactoryBackendName(parseThreadUrl(metricThread.threadRef)?.backend)
    : undefined;
  const harnessBase = shortHarnessLabel(metricThread?.harnessLabel)
    ?? metricBackendFallback
    ?? (row.pr?.activity?.author ? `@${row.pr.activity.author}` : "—");
  const offlineBase = shortHarnessLabel(metricThread?.harnessLabel) ?? metricBackendFallback;
  const agentSub = metricThread?.offline
    ? (offlineBase ? `${offlineBase} · reconnecting` : "reconnecting")
    : harnessBase;

  const checkReceipts = (evidence?.receipts ?? []).filter(
    (receipt) => receipt.kind === "test" || receipt.kind === "integration",
  );
  const passedCount = checkReceipts.filter((receipt) => receipt.status === "current").length;
  const failedCount = checkReceipts.filter(
    (receipt) => receipt.status === "failed" || receipt.status === "conflict",
  ).length;
  const pendingCount = checkReceipts.filter((receipt) => receipt.status === "pending").length;

  let checksValue: string;
  let checksTone: "danger" | "success" | "neutral" = "neutral";
  if (checkReceipts.length > 0) {
    if (failedCount > 0) {
      checksValue = `${passedCount} of ${checkReceipts.length} passed`;
      checksTone = "danger";
    } else if (pendingCount > 0) {
      checksValue = `${passedCount} of ${checkReceipts.length} · running`;
    } else if (passedCount === checkReceipts.length) {
      checksValue = `${passedCount} of ${checkReceipts.length} passed`;
      checksTone = "success";
    } else {
      checksValue = `${passedCount} of ${checkReceipts.length} current`;
    }
  } else {
    const ci = evidence?.ci ?? row.pr?.activity?.checks;
    if (ci === "passed") {
      checksValue = "Checks passed";
      checksTone = "success";
    } else if (ci === "failed" || ci === "conflict") {
      checksValue = ci === "conflict" ? "Checks conflict" : "Checks failed";
      checksTone = "danger";
    } else if (ci === "pending") {
      checksValue = "Checks running";
    } else {
      checksValue = "Unobserved";
    }
  }

  const revisionStale = Boolean(evidence && evidence.revisionState !== "current");
  let reviewSub: string;
  if (evidence?.review === "conflict") {
    reviewSub = "review conflict";
  } else if (evidence?.review === "blocked") {
    reviewSub = "review blockers";
  } else if (revisionStale || evidence?.review === "stale_head") {
    reviewSub = "stale head";
  } else if (run && run.review.round > 0) {
    reviewSub = `round ${run.review.round} of ${run.review.maxRounds}`;
  } else if (row.pr?.localState?.managedReview === "open_findings") {
    const count = row.pr.localState.openReviewFindings ?? 1;
    reviewSub = `${count} open ${count === 1 ? "finding" : "findings"}`;
  } else if (row.pr?.localState?.managedReview === "running") {
    reviewSub = "review running";
  } else if (row.pr?.localState?.managedReview === "settled") {
    reviewSub = "review settled";
  } else if (row.pr?.activity?.review === "approved") {
    reviewSub = "owner approved";
  } else if (row.pr?.activity?.review === "changes_requested") {
    reviewSub = "changes requested";
  } else if (evidence?.review && evidence.review !== "absent") {
    reviewSub = "owner review";
  } else {
    reviewSub = "not started";
  }

  const costValue = run ? `$${run.spendUsd.toFixed(2)}` : "—";
  const costSub = run
    ? `${run.steps.length} ${run.steps.length === 1 ? "step" : "steps"}${run.review.round > 0 ? ` · ${run.review.round} ${run.review.round === 1 ? "round" : "rounds"}` : ""}`
    : "no Factory run";

  return {
    ...(elapsedFrom !== undefined ? { elapsedFrom } : {}),
    elapsedValue,
    observedAt,
    agentLabel: activeRole,
    host,
    agentSub,
    checksValue,
    checksTone,
    reviewSub,
    costValue,
    costSub,
  };
}

/** Builds the three Landing gates tiles (CI at head, Agent review, Owner approval). */
export function resolveDrawerLandingGates(params: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
}): FactoryDrawerLandingGate[] {
  const { row, evidence } = params;
  const run = row.run;
  const revisionStale = Boolean(evidence && evidence.revisionState !== "current");
  const checkReceipts = (evidence?.receipts ?? []).filter(
    (receipt) => receipt.kind === "test" || receipt.kind === "integration",
  );
  const failed = checkReceipts.filter((receipt) => receipt.status === "failed" || receipt.status === "conflict").length;
  const pending = checkReceipts.filter((receipt) => receipt.status === "pending").length;
  const passed = checkReceipts.filter((receipt) => receipt.status === "current").length;

  let ciStatus: FactoryGlyphStatus = "wait";
  let ciValue = "Not confirmed";
  if (failed > 0 || evidence?.ci === "failed" || evidence?.ci === "conflict" || (!evidence && row.pr?.activity?.checks === "failed")) {
    ciStatus = "fail";
    ciValue = failed > 0 ? `${failed} failed` : "Failed";
  } else if (revisionStale) {
    ciStatus = "wait";
    ciValue = "Stale head";
  } else if (pending > 0 || evidence?.ci === "pending" || (!evidence && row.pr?.activity?.checks === "pending")) {
    ciStatus = "run";
    ciValue = pending > 0 ? `${pending} running` : "Running";
  } else if (evidence?.ci === "passed" || (!evidence && row.pr?.activity?.checks === "passed")) {
    ciStatus = "pass";
    ciValue = checkReceipts.length > 0 ? `${passed}/${checkReceipts.length} passed` : "Passed";
  }

  let reviewStatus: FactoryGlyphStatus = "wait";
  let reviewValue = "Not started";
  if (evidence?.review === "conflict") {
    reviewStatus = "fail";
    reviewValue = "Conflicting";
  } else if (evidence?.review === "blocked") {
    reviewStatus = "fail";
    reviewValue = "Blockers";
  } else if (revisionStale || evidence?.review === "stale_head") {
    reviewStatus = "wait";
    reviewValue = "Stale head";
  } else if (row.pr?.localState?.managedReview === "open_findings") {
    const count = row.pr.localState.openReviewFindings ?? 1;
    reviewStatus = "fail";
    reviewValue = `${count} open ${count === 1 ? "finding" : "findings"}`;
  } else if (row.pr?.localState?.managedReview === "running") {
    reviewStatus = "run";
    reviewValue = "Running";
  } else if (row.pr?.localState?.managedReview === "settled" || (run?.review.settled && run.review.openBlockers === 0)) {
    reviewStatus = "pass";
    reviewValue = "Settled at head";
  } else if (run && run.review.round > 0) {
    reviewStatus = run.review.openBlockers > 0 ? "fail" : "run";
    reviewValue = `Round ${run.review.round}/${run.review.maxRounds}`;
  }

  let approvalStatus: FactoryGlyphStatus = "wait";
  let approvalValue = "Waiting";
  if (run?.seats) {
    if (run.seats.satisfied) {
      approvalStatus = "pass";
      approvalValue = run.seats.requiredSeats === 0
        ? "0 seats needed"
        : `${run.seats.filledSeats}/${run.seats.requiredSeats} seats`;
    } else {
      approvalStatus = "wait";
      approvalValue = `${run.seats.filledSeats}/${run.seats.requiredSeats} seats`;
    }
  } else if (row.pr?.activity?.review === "approved") {
    approvalStatus = "pass";
    approvalValue = "Approved";
  } else if (row.pr?.activity?.review === "changes_requested") {
    approvalStatus = "fail";
    approvalValue = "Changes requested";
  } else if (row.pr?.lifecycle === "merged") {
    approvalStatus = "pass";
    approvalValue = "Merged";
  }

  return [
    { key: "ci", label: "CI at head", value: ciValue, status: ciStatus, ok: ciStatus === "pass" },
    { key: "review", label: "Agent review", value: reviewValue, status: reviewStatus, ok: reviewStatus === "pass" },
    { key: "approval", label: "Owner approval", value: approvalValue, status: approvalStatus, ok: approvalStatus === "pass" },
  ];
}
