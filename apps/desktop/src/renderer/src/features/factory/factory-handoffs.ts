import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { canonicalRepositoryKeyFromPrUrl, normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { isFactoryPrActionKind, type FactoryPrActionKind } from "./factory-pr-next-action";

export type FactoryHandoffKind = "pr" | "brief" | "policy";
export type FactoryHandoffDelivery = "started" | "queued" | "new_worktree" | "attention";

/**
 * A local optimistic shortcut back to accepted work until the next owner or
 * Federation observation arrives. Live status belongs to the owning thread.
 */
export interface FactoryHandoff {
  kind?: FactoryHandoffKind;
  projectKey: string;
  /** Optional normalized `provider/org/repo` identity for cross-host matching. */
  repositoryKey?: string;
  /** Optional owning Federation instance ID when dispatched to a remote peer. */
  instanceId?: string;
  /** Optional human-readable owning host label. */
  instanceLabel?: string;
  prUrl: string;
  number: number;
  title: string;
  threadRef: string;
  acceptedAt: number;
  delivery?: FactoryHandoffDelivery;
  hasFeedback?: boolean;
  /** The PR head the action was sent for. A new head makes the action new again. */
  headOid?: string;
  /** Which next step Factory sent, so reopening a drawer never offers it twice for one head. */
  action?: FactoryPrActionKind;
}

const STORAGE_KEY = "pwragent.factory.recentHandoffs.v1";
const LIMIT = 100;

export function normalizeFactoryProjectKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  return key.replace(/^directory:\/private\/var\//, "directory:/var/").replace(/\/+$/, "");
}

export function sameFactoryProjectKey(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  return left === right || normalizeFactoryProjectKey(left) === normalizeFactoryProjectKey(right);
}

export function readFactoryHandoffs(): FactoryHandoff[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, LIMIT).filter((item): item is FactoryHandoff => {
      if (item && typeof item === "object" && (typeof item.headOid !== "string" || !isFactoryPrActionKind(item.action))) {
        // An older receipt, or one without a head, records a handoff but never a sent step.
        delete item.headOid;
        delete item.action;
      }
      if (!item || typeof item !== "object" || typeof item.threadRef !== "string") return false;
      const link = parseThreadUrl(item.threadRef);
      const kind: FactoryHandoffKind = item.kind === "brief" ? "brief" : item.kind === "policy" ? "policy" : "pr";
      const validIdentity = kind === "brief" || kind === "policy"
        ? typeof item.prUrl === "string" && typeof item.number === "number" && item.number === 0
        : typeof item.prUrl === "string" && item.prUrl.length > 0 && Number.isSafeInteger(item.number) && item.number > 0;
      return Boolean(link?.backend && !link.profile)
        && typeof item.projectKey === "string" && validIdentity
        && typeof item.title === "string"
        && Number.isSafeInteger(item.acceptedAt) && item.acceptedAt > 0 && item.acceptedAt <= 8.64e15;
    });
  } catch {
    return [];
  }
}

export interface FactoryPrHandoffInput {
  projectKey: string | undefined;
  repositoryKey?: string;
  instanceId?: string;
  instanceLabel?: string;
  pr: { url: string; number: number; title?: string };
  threadRef: string;
  meta?: FactoryHandoffMeta;
}

export interface FactoryHandoffMeta {
  delivery?: FactoryHandoffDelivery;
  hasFeedback?: boolean;
  headOid?: string;
  action?: FactoryPrActionKind;
}

function normalizedPrKey(url: string): string {
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

export function projectRecentHandoffs(
  handoffs: readonly FactoryHandoff[],
  projectKey: string | undefined,
  projectRepositoryKeys?: ReadonlySet<string> | readonly string[],
): FactoryHandoff[] {
  if (!projectKey) return [];
  const repoSet = projectRepositoryKeys
    ? (projectRepositoryKeys instanceof Set ? projectRepositoryKeys : new Set(projectRepositoryKeys))
    : undefined;
  const seen = new Set<string>();
  const filtered: FactoryHandoff[] = [];
  for (const item of handoffs) {
    const itemRepo = normalizeCanonicalRepositoryKey(item.repositoryKey)
      ?? canonicalRepositoryKeyFromPrUrl(item.prUrl);
    const repoMatches = Boolean(repoSet && repoSet.size > 0 && itemRepo && repoSet.has(itemRepo));
    const keyMatches = sameFactoryProjectKey(item.projectKey, projectKey);
    if (!keyMatches && !repoMatches) continue;
    if (repoSet && repoSet.size > 0 && itemRepo && !repoSet.has(itemRepo)) continue;
    const dedupeKey = item.kind === "brief" || item.kind === "policy"
      ? `${item.kind}:${item.threadRef}`
      : `pr:${normalizedPrKey(item.prUrl)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    filtered.push(item);
  }
  return filtered;
}

export async function rememberFactoryHandoffs(entries: readonly FactoryPrHandoffInput[]): Promise<void> {
  const now = Date.now();
  const receipts: FactoryHandoff[] = [];
  const seenKeys = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const repositoryKey = normalizeCanonicalRepositoryKey(entry.repositoryKey)
      ?? canonicalRepositoryKeyFromPrUrl(entry.pr.url);
    const projectKey = entry.projectKey ?? (repositoryKey ? `repo:${repositoryKey}` : undefined);
    if (!projectKey) continue;
    const normalizedProjectKey = normalizeFactoryProjectKey(projectKey) ?? projectKey;
    const prKey = normalizedPrKey(entry.pr.url);
    const dedupeKey = `${normalizedProjectKey}\0${prKey}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const parsedLink = parseThreadUrl(entry.threadRef);
    const instanceId = entry.instanceId ?? parsedLink?.instanceId;
    receipts.push({
      kind: "pr",
      projectKey: normalizedProjectKey,
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(entry.instanceLabel ? { instanceLabel: entry.instanceLabel } : {}),
      prUrl: entry.pr.url,
      number: entry.pr.number,
      title: entry.pr.title ?? "",
      threadRef: entry.threadRef,
      acceptedAt: now,
      ...(entry.meta?.delivery ? { delivery: entry.meta.delivery } : {}),
      ...(entry.meta?.hasFeedback ? { hasFeedback: true } : {}),
      ...(entry.meta?.headOid && entry.meta.action ? { headOid: entry.meta.headOid, action: entry.meta.action } : {}),
    });
  }
  if (!receipts.length) return;
  receipts.reverse();
  await writeHandoffs(receipts, (item) => {
    if (item.kind === "brief" || item.kind === "policy") return true;
    const itemProject = normalizeFactoryProjectKey(item.projectKey) ?? item.projectKey;
    return !seenKeys.has(`${itemProject}\0${normalizedPrKey(item.prUrl)}`);
  });
}

export async function rememberFactoryHandoff(
  projectKey: string | undefined,
  pr: { url: string; number: number; title?: string },
  threadRef: string,
  meta?: FactoryHandoffMeta,
): Promise<void> {
  await rememberFactoryHandoffs([{ projectKey, pr, threadRef, meta }]);
}

/** Looks up the step Factory already sent for a PR at a head. */
export type FactorySentStepLookup = (prUrl: string, headOid: string | undefined) => FactoryPrActionKind | undefined;

/**
 * Indexes the persisted handoffs once, so a panel of many PRs looks each one
 * up without rescanning the history. The record that counts for a PR is its
 * most recent write: storage keeps the newest first, whatever the clock said.
 * A different head (a push, a rebase) clears the step.
 */
export function factorySentStepIndex(handoffs: readonly FactoryHandoff[]): FactorySentStepLookup {
  const latestByPr = new Map<string, FactoryHandoff>();
  for (const item of handoffs) {
    if (item.kind === "brief" || item.kind === "policy") continue;
    const key = normalizedPrKey(item.prUrl);
    if (!latestByPr.has(key)) latestByPr.set(key, item);
  }
  return (prUrl, headOid) => {
    if (!headOid) return undefined;
    const latest = latestByPr.get(normalizedPrKey(prUrl));
    return latest?.headOid === headOid ? latest.action : undefined;
  };
}

export async function rememberFactoryBriefHandoff(
  projectKey: string | undefined,
  title: string,
  threadRef: string,
  delivery: FactoryHandoffDelivery = "started",
): Promise<void> {
  if (!projectKey) return;
  const normalizedProjectKey = normalizeFactoryProjectKey(projectKey) ?? projectKey;
  const trimmed = title.trim().replace(/\s+/g, " ").slice(0, 120);
  const receipt: FactoryHandoff = {
    kind: "brief",
    projectKey: normalizedProjectKey,
    prUrl: "",
    number: 0,
    title: trimmed || "Project specification",
    threadRef,
    acceptedAt: Date.now(),
    delivery,
  };
  await writeHandoffs(
    [receipt],
    (item) => item.kind !== "brief"
      || !sameFactoryProjectKey(item.projectKey, normalizedProjectKey)
      || item.threadRef !== threadRef,
  );
}

export async function rememberFactoryPolicyHandoff(
  projectKey: string | undefined,
  title: string,
  threadRef: string,
  delivery: FactoryHandoffDelivery = "new_worktree",
): Promise<void> {
  if (!projectKey) return;
  const normalizedProjectKey = normalizeFactoryProjectKey(projectKey) ?? projectKey;
  const trimmed = title.trim().replace(/\s+/g, " ").slice(0, 120);
  const receipt: FactoryHandoff = {
    kind: "policy",
    projectKey: normalizedProjectKey,
    prUrl: "",
    number: 0,
    title: trimmed || "Enable Factory semi-auto policy",
    threadRef,
    acceptedAt: Date.now(),
    delivery,
  };
  await writeHandoffs(
    [receipt],
    (item) => item.kind !== "policy"
      || !sameFactoryProjectKey(item.projectKey, normalizedProjectKey)
      || item.threadRef !== threadRef,
  );
}

async function writeHandoffs(receipts: readonly FactoryHandoff[], keep: (item: FactoryHandoff) => boolean): Promise<void> {
  function write() {
    const previous = readFactoryHandoffs().filter(keep);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...receipts, ...previous].slice(0, LIMIT)));
    window.dispatchEvent(new Event(STORAGE_KEY));
  }
  try {
    if (navigator.locks) await navigator.locks.request(STORAGE_KEY, write);
    else write();
  } catch {
    // The owner already accepted the task even if the viewing history is unavailable.
  }
}

export function onFactoryHandoffsChanged(reload: () => void): () => void {
  const storage = (event: StorageEvent) => { if (event.key === STORAGE_KEY || event.key === null) reload(); };
  window.addEventListener(STORAGE_KEY, reload);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(STORAGE_KEY, reload);
    window.removeEventListener("storage", storage);
  };
}
