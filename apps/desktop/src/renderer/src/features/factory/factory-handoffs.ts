import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";

export type FactoryHandoffKind = "pr" | "brief";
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
      const kind = item.kind === "brief" ? "brief" : "pr";
      const validIdentity = kind === "brief"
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

export async function rememberFactoryHandoff(
  projectKey: string | undefined,
  pr: { url: string; number: number; title?: string },
  threadRef: string,
  meta?: { delivery?: FactoryHandoffDelivery; hasFeedback?: boolean },
): Promise<void> {
  if (!projectKey) return;
  const normalizedProjectKey = normalizeFactoryProjectKey(projectKey) ?? projectKey;
  const prUrlLower = pr.url.toLowerCase();
  const receipt: FactoryHandoff = {
    kind: "pr",
    projectKey: normalizedProjectKey,
    prUrl: pr.url,
    number: pr.number,
    title: pr.title ?? "",
    threadRef,
    acceptedAt: Date.now(),
    ...(meta?.delivery ? { delivery: meta.delivery } : {}),
    ...(meta?.hasFeedback ? { hasFeedback: true } : {}),
  };
  await writeHandoff(
    receipt,
    (item) => !sameFactoryProjectKey(item.projectKey, normalizedProjectKey) || item.prUrl.toLowerCase() !== prUrlLower,
  );
}

export async function rememberFactoryBriefHandoff(
  projectKey: string | undefined,
  title: string,
  threadRef: string,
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
    delivery: "started",
  };
  await writeHandoff(
    receipt,
    (item) => !sameFactoryProjectKey(item.projectKey, normalizedProjectKey) || item.threadRef !== threadRef,
  );
}

async function writeHandoff(receipt: FactoryHandoff, keep: (item: FactoryHandoff) => boolean): Promise<void> {
  function write() {
    const previous = readFactoryHandoffs().filter(keep);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([receipt, ...previous].slice(0, LIMIT)));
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
