import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";

export type FactoryHandoffKind = "pr" | "brief" | "policy";
export type FactoryHandoffDelivery = "started" | "queued" | "new_worktree" | "attention";

/** A local shortcut back to accepted work. Live status belongs to the owning thread. */
export interface FactoryHandoff {
  kind?: FactoryHandoffKind;
  projectKey: string;
  prUrl: string;
  number: number;
  title: string;
  threadRef: string;
  acceptedAt: number;
  delivery?: FactoryHandoffDelivery;
  hasFeedback?: boolean;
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
      if (!item || typeof item !== "object" || typeof item.threadRef !== "string") return false;
      const link = parseThreadUrl(item.threadRef);
      const kind: FactoryHandoffKind = item.kind === "brief" ? "brief" : item.kind === "policy" ? "policy" : "pr";
      const validIdentity = kind === "brief" || kind === "policy"
        ? typeof item.prUrl === "string" && typeof item.number === "number" && item.number === 0
        : typeof item.prUrl === "string" && item.prUrl.length > 0 && Number.isSafeInteger(item.number) && item.number > 0;
      return Boolean(link?.backend && !link.instanceId && !link.profile)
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
  pr: { url: string; number: number; title?: string };
  threadRef: string;
  meta?: { delivery?: FactoryHandoffDelivery; hasFeedback?: boolean };
}

function normalizedPrKey(url: string): string {
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

export function projectRecentHandoffs(
  handoffs: readonly FactoryHandoff[],
  projectKey: string | undefined,
): FactoryHandoff[] {
  if (!projectKey) return [];
  const seen = new Set<string>();
  const filtered: FactoryHandoff[] = [];
  for (const item of handoffs) {
    if (!sameFactoryProjectKey(item.projectKey, projectKey)) continue;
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
    if (!entry.projectKey) continue;
    const normalizedProjectKey = normalizeFactoryProjectKey(entry.projectKey) ?? entry.projectKey;
    const prKey = normalizedPrKey(entry.pr.url);
    const dedupeKey = `${normalizedProjectKey}\0${prKey}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    receipts.push({
      kind: "pr",
      projectKey: normalizedProjectKey,
      prUrl: entry.pr.url,
      number: entry.pr.number,
      title: entry.pr.title ?? "",
      threadRef: entry.threadRef,
      acceptedAt: now,
      ...(entry.meta?.delivery ? { delivery: entry.meta.delivery } : {}),
      ...(entry.meta?.hasFeedback ? { hasFeedback: true } : {}),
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
  meta?: { delivery?: FactoryHandoffDelivery; hasFeedback?: boolean },
): Promise<void> {
  await rememberFactoryHandoffs([{ projectKey, pr, threadRef, meta }]);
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
