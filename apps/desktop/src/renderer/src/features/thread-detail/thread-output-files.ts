import type {
  AppServerThreadEntry,
  AppServerThreadOutputFile,
} from "@pwragent/shared/contracts/normalized-app-server";

export function isThreadOutputFile(value: unknown): value is AppServerThreadOutputFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Record<string, unknown>;
  if (typeof file.name !== "string" || !file.name.trim()) return false;
  return file.kind === "projectDocument"
    ? typeof file.documentId === "string" && Boolean(file.documentId)
    : file.kind === "resource" && typeof file.uri === "string" && typeof file.server === "string"
      && (file.environmentId === undefined || typeof file.environmentId === "string")
      && (file.connectionId === undefined || typeof file.connectionId === "string")
      && (file.sourceKey === undefined || typeof file.sourceKey === "string")
      && (file.title === undefined || typeof file.title === "string");
}

export function outputFileKey(file: AppServerThreadOutputFile): string {
  return file.kind === "resource"
    ? JSON.stringify([file.kind, file.server, file.environmentId, file.sourceKey ?? file.connectionId, file.uri])
    : JSON.stringify([file.kind, file.documentId]);
}

// Each index belongs to one immutable snapshot. Move it to the appended snapshot;
// a later merge branching from the old snapshot will build its own index.
const fileIndexes = new WeakMap<AppServerThreadOutputFile[], Map<string, AppServerThreadOutputFile>>();

export function mergeOutputFiles(
  current: AppServerThreadOutputFile[] | undefined,
  incoming: AppServerThreadOutputFile[] | undefined,
): AppServerThreadOutputFile[] | undefined {
  if (!incoming?.length || incoming === current) return current;
  if (!current?.length && incoming.length === 1) return incoming;
  const files = (current && fileIndexes.get(current)) ?? new Map(current?.map((file) => [outputFileKey(file), file]));
  const originalSize = files.size;
  for (const file of incoming) {
    const key = outputFileKey(file);
    if (files.has(key)) continue;
    if (current && files.size === originalSize) fileIndexes.delete(current);
    files.set(key, file);
  }
  const result = files.size === originalSize ? current
    : !originalSize && files.size === incoming.length ? incoming : [...files.values()];
  if (result) fileIndexes.set(result, files);
  return result;
}

export function hasOutputFiles(entry: AppServerThreadEntry): boolean {
  return entry.type === "activity" && entry.details.some((detail) => detail.status === "completed" && Boolean(detail.outputFiles?.length));
}

export function forEachEntryOutputFile(
  entry: AppServerThreadEntry,
  visit: (key: string, file: AppServerThreadOutputFile) => void,
): void {
  if (entry.type !== "activity") return;
  for (const detail of entry.details) {
    if (detail.status !== "completed") continue;
    for (const file of detail.outputFiles ?? []) {
      visit(outputFileKey(file), file);
    }
  }
}

export function collectTurnOutputFiles(entries: readonly AppServerThreadEntry[]) {
  const groups = new Map<string, Map<string, AppServerThreadOutputFile>>();
  for (const entry of entries) {
    const id = entry.turn?.id;
    if (id === undefined || !hasOutputFiles(entry)) continue;
    const files = groups.get(id) ?? new Map<string, AppServerThreadOutputFile>();
    forEachEntryOutputFile(entry, (key, file) => files.set(key, file));
    if (files.size) groups.set(id, files);
  }
  return groups;
}
