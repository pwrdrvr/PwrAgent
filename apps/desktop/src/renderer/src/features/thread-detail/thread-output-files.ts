import type { AppServerThreadEntry, AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";

export function isThreadOutputFile(value: unknown): value is AppServerThreadOutputFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Record<string, unknown>;
  if (typeof file.name !== "string" || !file.name.trim()) return false;
  return file.kind === "projectDocument"
    ? typeof file.documentId === "string" && Boolean(file.documentId)
    : file.kind === "resource" && typeof file.uri === "string" && typeof file.server === "string"
      && (file.connectionId === undefined || typeof file.connectionId === "string")
      && (file.title === undefined || typeof file.title === "string");
}

export function outputFileKey(file: AppServerThreadOutputFile): string {
  return file.kind === "resource"
    ? JSON.stringify([file.kind, file.server, file.connectionId, file.uri])
    : JSON.stringify([file.kind, file.documentId]);
}

export function hasOutputFiles(entry: AppServerThreadEntry): boolean {
  return entry.type === "activity" && entry.details.some((detail) => Boolean(detail.outputFiles?.length));
}

function indexOutputFiles(entries: readonly AppServerThreadEntry[], byTurn: boolean) {
  const groups = new Map<string, Map<string, AppServerThreadOutputFile>>();
  for (const entry of entries) {
    if (entry.type !== "activity") continue;
    const groupId = byTurn ? entry.turn?.id : "";
    if (groupId === undefined) continue;
    for (const detail of entry.details) {
      const outputs = detail.outputFiles;
      if (!outputs?.length || detail.status !== "completed") continue;
      let files = groups.get(groupId);
      if (!files) {
        files = new Map();
        groups.set(groupId, files);
      }
      for (const file of outputs) {
        files.set(outputFileKey(file), file);
      }
    }
  }
  return groups;
}

export function collectThreadOutputFiles(entries: readonly AppServerThreadEntry[]): AppServerThreadOutputFile[] {
  return Array.from(indexOutputFiles(entries, false).get("")?.values() ?? []);
}

export function collectTurnOutputFiles(entries: readonly AppServerThreadEntry[]) {
  return indexOutputFiles(entries, true);
}
