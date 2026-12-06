import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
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
      && (file.connectionId === undefined || typeof file.connectionId === "string")
      && (file.sourceKey === undefined || typeof file.sourceKey === "string")
      && (file.title === undefined || typeof file.title === "string");
}

export function outputFileKey(file: AppServerThreadOutputFile): string {
  return file.kind === "resource"
    ? JSON.stringify([file.kind, file.server, file.sourceKey ?? file.connectionId, file.uri])
    : JSON.stringify([file.kind, file.documentId]);
}

/** Preserve the hydrated row and its sibling calls when only the returned files arrive late. */
export function mergeDetailOutputFiles(row: AppServerThreadActivityEntry, detail: AppServerThreadActivityDetail) {
  if (!detail.outputFiles?.length || detail.status !== "completed") return row;
  const index = row.details.findIndex((item) => item.id === detail.id && item.status === "completed");
  if (index < 0) return row;
  const previous = row.details[index]!;
  const files = new Map(previous.outputFiles?.map((file) => [outputFileKey(file), file]));
  const initialSize = files.size;
  for (const file of detail.outputFiles) {
    const key = outputFileKey(file);
    if (!files.has(key)) files.set(key, file);
  }
  if (files.size === initialSize) return row;
  const details = row.details.slice();
  details[index] = { ...previous, outputFiles: [...files.values()] };
  return { ...row, details };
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
