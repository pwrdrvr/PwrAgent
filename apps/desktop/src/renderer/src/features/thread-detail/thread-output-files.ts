import type {
  AppServerBackendKind,
  AppServerThreadActivityDetail,
  AppServerThreadEntry,
  AppServerThreadOutputFile,
} from "@pwragent/shared/contracts/normalized-app-server";

export function supportsThreadOutputFiles(backend: AppServerBackendKind | undefined): boolean {
  return backend === "codex" || backend === "claude";
}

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

// Late results replace the call snapshot while retaining previously returned file objects.
const fileKeys = new WeakMap<AppServerThreadOutputFile, string>();

export function outputFileKey(file: AppServerThreadOutputFile): string {
  const cached = fileKeys.get(file);
  if (cached !== undefined) return cached;
  const key = file.kind === "resource"
    ? JSON.stringify([file.kind, file.server, file.environmentId, file.sourceKey ?? file.connectionId, file.uri])
    : JSON.stringify([file.kind, file.documentId]);
  fileKeys.set(file, key);
  return key;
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

type FileIndex = Map<string, AppServerThreadOutputFile>;

// Activity details are immutable across streaming updates. Both Details and
// turn cards can reuse the same keys, including the result for an empty row.
const entryFiles = new WeakMap<AppServerThreadActivityDetail[], FileIndex | null>();
const turnFiles = new WeakMap<FileIndex, { sources: FileIndex[]; files: AppServerThreadOutputFile[] }>();

function outputFilesForEntry(entry: AppServerThreadEntry): FileIndex | null {
  if (entry.type !== "activity") return null;
  const cached = entryFiles.get(entry.details);
  if (cached !== undefined) return cached;
  let files: FileIndex | null = null;
  for (const detail of entry.details) {
    if (detail.status !== "completed") continue;
    for (const file of detail.outputFiles ?? []) {
      files ??= new Map();
      files.set(outputFileKey(file), file);
    }
  }
  entryFiles.set(entry.details, files);
  return files;
}

export function hasOutputFiles(entry: AppServerThreadEntry): boolean {
  return outputFilesForEntry(entry) !== null;
}

export function forEachEntryOutputFile(
  entry: AppServerThreadEntry,
  visit: (key: string, file: AppServerThreadOutputFile) => void,
): void {
  outputFilesForEntry(entry)?.forEach((file, key) => visit(key, file));
}

export function collectTurnOutputFiles(entries: readonly AppServerThreadEntry[], activeTurnId?: string) {
  const groups = new Map<string, FileIndex[]>();
  for (const entry of entries) {
    const id = entry.turn?.id;
    if (id === undefined || id === activeTurnId) continue;
    const files = outputFilesForEntry(entry);
    if (!files) continue;
    const sources = groups.get(id);
    if (sources) sources.push(files);
    else groups.set(id, [files]);
  }

  const lists = new Map<string, AppServerThreadOutputFile[]>();
  for (const [id, sources] of groups) {
    const last = sources[sources.length - 1]!;
    const cached = turnFiles.get(last);
    if (cached && sources.length === cached.sources.length && sources.every((source, i) => source === cached.sources[i])) {
      lists.set(id, cached.files);
      continue;
    }
    let index = last;
    if (sources.length > 1) {
      index = new Map();
      for (const source of sources) {
        for (const [key, file] of source) index.set(key, file);
      }
    }
    const files = [...index.values()];
    turnFiles.set(last, { sources, files });
    lists.set(id, files);
  }
  return lists;
}
