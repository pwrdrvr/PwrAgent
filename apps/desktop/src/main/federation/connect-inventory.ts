import { resolveCheckState, resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import { isNavigationThreadInAttention, isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import { buildThreadIdentityKey, isNavigationThreadRunning, navigationThreadInAttentionScope, type NavigationDirectorySummary, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  canonicalizeNavigationPath,
  classifyDirectory,
  formatDirectoryDisplayLabel,
  SCRATCH_WORKSPACE_LABEL,
} from "@pwragent/shared/directory-navigation";
import { isOpaqueIdentityLabel } from "@pwragent/shared/connect-display-labels";
import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import type { NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { projectCollection, MAX_PWF3_PROJECTION_BYTES } from "../app-server/pwf3-collection-service";

export function opaqueConnectProjectKey(dirKey: string): string {
  return "proj:" + createHash("sha256").update(dirKey, "utf8").digest("base64url").slice(0, 22);
}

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
  const trimmed = value?.trim();
  if (!trimmed || isOpaqueIdentityLabel(trimmed, projectKey)) return undefined;
  return trimmed;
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

const localThreads = new WeakMap<Inventory, ReadonlyMap<string, NavigationThreadSummary>>();

/** This computer's own threads by identity. A remote copy authorizes nothing. */
export function inventoryThreads(index: Inventory) {
  let threads = localThreads.get(index);
  if (!threads) {
    threads = new Map(index.threads.filter(thread => !thread.federation)
      .map(thread => [buildThreadIdentityKey(thread.source, thread.id), thread]));
    localThreads.set(index, threads);
  }
  return threads;
}

type ProjectDirectories = { byKey: Map<string, NavigationDirectorySummary>; byThread: Map<string, NavigationDirectorySummary> };
const projectDirectories = new WeakMap<Inventory, ProjectDirectories>();

function directoriesOf(index: Inventory): ProjectDirectories {
  let found = projectDirectories.get(index);
  if (!found) {
    found = { byKey: new Map(), byThread: new Map() };
    for (const directory of index.directories ?? []) {
      if (directory.kind !== "directory") continue;
      const aliases = [...index.directoryCaseAliases?.[directory.key] ?? [], ...index.worktreeProjectAliases?.[directory.key] ?? []];
      for (const alias of aliases) if (!found.byKey.has(alias)) found.byKey.set(alias, directory);
      found.byKey.set(directory.key, directory);
      // An explicit checkout group wins over the folder it also contains.
      for (const key of directory.threadKeys ?? []) {
        if (directory.checkoutPaths || !found.byThread.has(key)) found.byThread.set(key, directory);
      }
    }
    projectDirectories.set(index, found);
  }
  return found;
}

/**
 * The project an item belongs to: the one a to-do names, or its thread's.
 * Every worktree of a checkout is that checkout's project. Nothing for a
 * thread that belongs to no project.
 */
export function threadProject(thread: NavigationThreadSummary, index: Inventory,
  named?: { key: string; label: string; repositoryKey?: string; repositoryKeys?: readonly string[] }) {
  const { byKey, byThread } = directoriesOf(index);
  const [primary] = thread.linkedDirectories ?? [];
  const place = primary && classifyDirectory(primary);
  const home = named ?? thread.checkoutProject;
  const directory = home ? byKey.get(home.key)
    : byThread.get(buildThreadIdentityKey(thread.source, thread.id))
      ?? (place && place.kind !== "workspace" ? byKey.get(place.key) ?? byKey.get(`directory:${canonicalizeNavigationPath(primary.path)}`) : undefined);
  const key = directory?.key ?? home?.key ?? (place && place.kind !== "workspace" ? place.key : undefined);
  if (key === undefined) return;
  // A card can name another project than its thread's, so the thread's own
  // repository says nothing about it.
  const own = named ? [] : [primary?.repositoryKey, ...primary?.repositoryKeys ?? [], thread.gitOriginUrl];
  const repositories = [
    directory?.gitStatus?.originRepository, directory?.repositoryKey,
    ...directory?.gitStatus?.remoteRepositories ?? directory?.repositoryKeys ?? [],
    home && "repositoryKey" in home ? home.repositoryKey : undefined, ...named?.repositoryKeys ?? [], ...own,
  ].flatMap(value => normalizeCanonicalRepositoryKey(value) ?? []);
  const label = safeProjectedProjectLabel(directory && formatDirectoryDisplayLabel(directory), key)
    ?? safeProjectedProjectLabel(home?.label ?? place?.label, key) ?? "Unnamed project";
  return { key, label: boundedText(label, 100), repositoryKeys: [...new Set(repositories)].slice(0, 8) };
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

type InboxSummary = { count: number; revision: Uint8Array };

/** Bind the inbox count to the revision that cursors and known-rev reads use. */
export function withInbox<T extends Pick<ReturnType<typeof project>, "metadata" | "revision">>(snapshot: T, inbox: InboxSummary): T {
  const metadata = new Map(snapshot.metadata as Map<number, DetCbor>).set(3, tuple(inbox.count, inbox.revision));
  return { ...snapshot, metadata,
    revision: createHash("sha256").update(snapshot.revision).update(encodeCbor(metadata)).digest() };
}

export function ownerSummaries(index: Inventory) {
  const prior = projections.get(index);
  if (prior) return prior;
  const snapshot = project(index, 0n);
  const value = { ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE() };
  if (value.backingBytes <= MAX_PWF3_PROJECTION_BYTES) projections.set(index, value);
  return value;
}
