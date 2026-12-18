/**
 * When the operator last opened each project in Factory, newest first in the
 * project picker. A viewing preference for this machine's window, so
 * localStorage, never SQLite, never federated.
 */
const STORAGE_KEY = "pwragent.factory.recentProjects";
const LIMIT = 50;

export function readFactoryRecents(): Map<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed).filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch {
    return new Map();
  }
}

export function recordFactoryRecent(key: string, at = Date.now()): Map<string, number> {
  const next = readFactoryRecents();
  next.set(key, at);
  const kept = [...next].sort((left, right) => right[1] - left[1]).slice(0, LIMIT);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // A full or blocked store costs the operator their ordering, nothing more.
  }
  return new Map(kept);
}
