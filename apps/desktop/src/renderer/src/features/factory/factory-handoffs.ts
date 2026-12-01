import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";

/** A local shortcut back to accepted work. Live status belongs to the owning thread. */
export interface FactoryHandoff {
  projectKey: string;
  prUrl: string;
  number: number;
  title: string;
  threadRef: string;
  acceptedAt: number;
}

const STORAGE_KEY = "pwragent.factory.recentHandoffs.v1";
const LIMIT = 100;

export function readFactoryHandoffs(): FactoryHandoff[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, LIMIT).filter((item): item is FactoryHandoff => {
      if (!item || typeof item !== "object" || typeof item.threadRef !== "string") return false;
      const link = parseThreadUrl(item.threadRef);
      return Boolean(link?.backend && !link.instanceId && !link.profile)
        && typeof item.projectKey === "string" && typeof item.prUrl === "string"
        && Number.isSafeInteger(item.number) && item.number > 0 && typeof item.title === "string"
        && Number.isSafeInteger(item.acceptedAt) && item.acceptedAt > 0 && item.acceptedAt <= 8.64e15;
    });
  } catch {
    return [];
  }
}

export async function rememberFactoryHandoff(projectKey: string | undefined, pr: { url: string; number: number; title?: string }, threadRef: string): Promise<void> {
  if (!projectKey) return;
  const receipt: FactoryHandoff = { projectKey, prUrl: pr.url, number: pr.number, title: pr.title ?? "", threadRef, acceptedAt: Date.now() };
  function write() {
    const previous = readFactoryHandoffs().filter((item) => item.projectKey !== projectKey || item.prUrl !== pr.url);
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
