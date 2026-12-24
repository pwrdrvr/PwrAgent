import { resolveCheckState, resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import { isNavigationThreadInAttention, isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import { buildThreadIdentityKey, isNavigationThreadRunning, navigationThreadInAttentionScope, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  canonicalizeNavigationPath,
  classifyDirectory,
  formatDirectoryDisplayLabel,
  SCRATCH_WORKSPACE_LABEL,
} from "@pwragent/shared/directory-navigation";
import { isOpaqueIdentityLabel } from "@pwragent/shared/connect-display-labels";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { projectCollection, MAX_PWF3_PROJECTION_BYTES } from "../app-server/pwf3-collection-service";

// Keep the same membership rules as the owner. Only emit presentation
// fields, never pending request contents, checkout paths or forge URLs.
function attention(thread: NavigationThreadSummary, index: Inventory, now: number) {
  if (!thread.inbox) return "recent";
  const key = buildThreadIdentityKey(thread.source, thread.id);
  const approval = index.approvalRequestThreadKeys?.has(key);
  const input = index.userInputRequestThreadKeys?.has(key);
  const question = thread.hasOpenQuestion || index.openQuestionThreadKeys?.has(key);
  const needsInput = approval || input || index.inputRequestThreadKeys?.has(key);
  if (!isNavigationThreadInAttention(thread, { now, needsInput, hasOpenQuestion: question })) return "recent";
  if (approval) return "approval";
  if (input || needsInput) return "input";
  if (question) return "question";
  if (navigationThreadInAttentionScope(thread, "failed", { now })) return "failed";
  if (navigationThreadInAttentionScope(thread, "held", { now })) return "held";
  if (thread.dependencyBlocked || thread.dependencyReview) return "blocked";
  return isNavigationThreadRunning(thread) ? "running" : "review";
}

// Budgets count UTF-16 units. Keep a complete scalar at the cut so one
// presentation field cannot make the entire CBOR inventory unencodable.
export function boundedText(text: string, limit: number) {
  const last = text.charCodeAt(limit - 1);
  const end = text.length > limit && last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
  return text.slice(0, end).replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function wireTitle(value: string) {
  const title = value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
  if (Buffer.byteLength(title) <= 1024) return title;
  const buffer = new Uint8Array(1024);
  const { read } = new TextEncoder().encodeInto(title, buffer);
  return title.slice(0, read);
}

type ProjectLookup = {
  workspaceByThreadKey: Map<string, string>;
  checkoutByThreadKey: Map<string, string>;
  directoryByThreadKey: Map<string, string>;
  caseProjects: Map<string, string>;
  foldedProjects: Map<string, string>;
};

const projectLookups = new WeakMap<Inventory, ProjectLookup>();

function projectLookup(index: Inventory): ProjectLookup {
  const cached = projectLookups.get(index);
  if (cached) return cached;
  const workspaceByThreadKey = new Map<string, string>();
  const checkoutByThreadKey = new Map<string, string>();
  const directoryByThreadKey = new Map<string, string>();
  const caseProjects = new Map<string, string>();
  const foldedProjects = new Map<string, string>();
  for (const directory of index.directories ?? []) {
    if (directory.kind === "unlinked" || directory.localAvailability === "unconfigured") continue;
    const isWorkspace = directory.kind === "workspace"
      || Boolean(directory.path && classifyDirectory({
        id: directory.key,
        path: directory.path,
        label: directory.label,
        kind: "local",
      }).kind === "workspace");
    const label = isWorkspace ? SCRATCH_WORKSPACE_LABEL : formatDirectoryDisplayLabel(directory);
    if (!label) continue;
    const threadKeys = directory.threadKeys ?? [];
    if (isWorkspace) {
      for (const key of threadKeys) workspaceByThreadKey.set(key, label);
    } else if (directory.checkoutPaths) {
      for (const key of threadKeys) checkoutByThreadKey.set(key, label);
    } else {
      for (const key of threadKeys) directoryByThreadKey.set(key, label);
    }
    for (const alias of index.worktreeProjectAliases?.[directory.key] ?? []) {
      foldedProjects.set(alias, label);
    }
    const caseAliases = index.directoryCaseAliases?.[directory.key];
    if (caseAliases) {
      caseProjects.set(directory.key, label);
      for (const alias of caseAliases) caseProjects.set(alias, label);
    }
  }
  const lookup = {
    workspaceByThreadKey,
    checkoutByThreadKey,
    directoryByThreadKey,
    caseProjects,
    foldedProjects,
  };
  projectLookups.set(index, lookup);
  return lookup;
}

function safeProjectedProjectLabel(value: string | undefined, projectKey?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed && /^(?:pwr_[a-z0-9_-]{8,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32,}$|(?:directory|workspace|proj|project|pairing|remote|local|thread|session|instance|owner|peer|node|host):|(?:device|pair)-[A-Za-z0-9_-]{8,}|(?:\/(?:Users|home|var|tmp|opt|etc|Volumes|private|root|mnt|srv)\/|~\/|[a-zA-Z]:[\\/]|\\\\))/i.test(trimmed)) {
    return undefined;
  }
  if (trimmed && /\bpwr_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/i.test(trimmed)) return undefined;
  if (projectKey && trimmed && trimmed.toLowerCase() === projectKey.trim().toLowerCase() && isOpaqueIdentityLabel(trimmed, projectKey)) {
    return undefined;
  }
  return value;
}

function resolveProjectLabel(thread: NavigationThreadSummary, index: Inventory): string | undefined {
  const cleanCheckout = safeProjectedProjectLabel(thread.checkoutProject?.label, thread.checkoutProject?.key);
  if (cleanCheckout) return cleanCheckout;
  const lookup = index.directories?.length ? projectLookup(index) : undefined;
  if (lookup) {
    const threadKey = buildThreadIdentityKey(thread.source, thread.id);
    const ownerLabel = lookup.workspaceByThreadKey.get(threadKey)
      ?? lookup.checkoutByThreadKey.get(threadKey)
      ?? lookup.directoryByThreadKey.get(threadKey);
    const cleanOwner = safeProjectedProjectLabel(ownerLabel);
    if (cleanOwner) return cleanOwner;
  }
  const primary = thread.linkedDirectories?.[0];
  if (!primary) return undefined;
  const classified = classifyDirectory(primary);
  if (lookup && classified.kind !== "workspace") {
    const aliased = lookup.caseProjects.get(classified.key)
      ?? lookup.foldedProjects.get(`directory:${canonicalizeNavigationPath(primary.path)}`);
    const cleanAliased = safeProjectedProjectLabel(aliased, classified.key);
    if (cleanAliased) return cleanAliased;
  }
  return safeProjectedProjectLabel(classified.label, classified.key);
}

export const inventoryScope = tuple("lens", "summary", tuple("inventory"));

export function threadRow(thread: NavigationThreadSummary, index: Inventory, now: number, mode: "compact" | "exact" | "list") {
  // Keep the PWF3 thread list field numbers. Field 17 disambiguates ACP backends.
  const row = tuple(thread.id, undefined, undefined, wireTitle(thread.title), undefined,
    thread.source === "codex" ? 1 : thread.source === "claude" ? 2 : 3, undefined, thread.updatedAt);
  row.set(17, thread.source);
  if (mode === "compact") return row;
  const detail = mode === "exact";
  const state = attention(thread, index, now);
  row.set(18, state);
  row.set(19, thread.inbox?.inInbox === true && !isThreadSnoozed(thread, now));
  const projectLabel = resolveProjectLabel(thread, index);
  if (projectLabel) row.set(20, boundedText(projectLabel, 100));
  if (thread.prs?.length) {
    row.set(21, thread.prs.slice(0, 8).map(pr => tuple(
      pr.provider, pr.org, pr.repo, pr.number, pr.title === undefined ? undefined : boundedText(pr.title, 160),
      pr.checksAllSkipped ? "skipped" : resolveCheckState(pr),
      resolveLifecycleState(pr), pr.reviewState ?? (pr.state === "draft" ? "draft" : undefined),
      detail ? pr.baseRefName : undefined, detail ? pr.headRefName : undefined, pr.mergeState, detail ? pr.headSha : undefined,
      parsePullRequestReferenceUrl(pr.url)?.kind, pr.checksStillRunning,
      detail ? pr.mergeQueue?.kind : undefined, pr.mergeQueue?.state, detail ? pr.mergeQueue?.removedReason : undefined,
      detail ? pr.changedFiles : undefined, detail ? pr.additions : undefined, detail ? pr.deletions : undefined,
      detail ? pr.commitCount : undefined, detail ? pr.baseSha : undefined,
      detail ? pr.allowedMergeMethods : undefined, detail ? pr.mergeQueue?.position : undefined,
    )));
    row.set(22, thread.prs.length);
  }
  if (thread.summary) row.set(23, boundedText(thread.summary, 160));
  if (thread.pinnedRank !== undefined || thread.isPinned) row.set(25, true);
  if (thread.createdAt !== undefined) row.set(27, thread.createdAt);
  return row;
}

export function project(index: Inventory, seq: bigint) {
  const now = index.evaluatedAt ?? Date.now();
  // Rank the complete owner inventory before cutting a page. Attention
  // remains a separate field. Remote copies cannot authorize a phone read.
  const local = index.threads.filter(thread => !thread.federation);
  local.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rows = local.map(thread => threadRow(thread, index, now, "list"));
  const metadata = tuple(index.coverage?.state ?? "complete");
  return projectCollection(rows, seq, undefined, { scope: inventoryScope, metadata });
}

// Each immutable owner index has one sanitized projection. Session and device
// bindings are applied by the collection service, outside the shared rows.
const projections = new WeakMap<Inventory, ReturnType<typeof project> & { epoch: bigint }>();

export function ownerSummaries(index: Inventory) {
  const prior = projections.get(index);
  if (prior) return prior;
  const snapshot = project(index, 0n);
  const value = { ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE() };
  if (value.backingBytes <= MAX_PWF3_PROJECTION_BYTES) projections.set(index, value);
  return value;
}
