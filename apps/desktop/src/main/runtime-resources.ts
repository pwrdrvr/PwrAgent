import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface NodeRuntimeMetadata {
  version: string;
  appRoot: string;
  resourcesPath: string;
  isPackaged: boolean;
}
const metadata = new Map<string, NodeRuntimeMetadata | undefined>();

/** Normalize a bundled module directory when Rolldown code-splits it into `chunks/`. */
export function resolveMainEntryDirectory(fromDirectory: string): string {
  return path.basename(fromDirectory) === "chunks" ? path.dirname(fromDirectory) : fromDirectory;
}

/** The build writes this manifest beside every Node entry, including workers. */
export function readNodeRuntimeMetadata(moduleUrl = import.meta.url): NodeRuntimeMetadata | undefined {
  if (metadata.has(moduleUrl)) return metadata.get(moduleUrl);
  const moduleDirectory = path.dirname(fileURLToPath(moduleUrl));
  const candidates = path.basename(moduleDirectory) === "chunks"
    ? [moduleDirectory, path.dirname(moduleDirectory)]
    : [moduleDirectory];
  let directory = moduleDirectory;
  let parsed: { version: number; appVersion: string; appRoot: string; resources: string } | undefined;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(readFileSync(path.join(candidate, "runtime.json"), "utf8"));
      directory = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!parsed) {
    metadata.set(moduleUrl, undefined);
    return undefined;
  }
  if (parsed.version !== 1 || typeof parsed.appVersion !== "string" || typeof parsed.appRoot !== "string" || typeof parsed.resources !== "string") {
    throw new Error("The Node runtime manifest is invalid. Rebuild or reinstall PwrAgent.");
  }
  const appRoot = path.resolve(directory, parsed.appRoot);
  const value = {
    version: parsed.appVersion, appRoot, resourcesPath: path.resolve(directory, parsed.resources),
    isPackaged: !existsSync(path.join(appRoot, "src/main/index.ts")),
  };
  metadata.set(moduleUrl, value);
  return value;
}

/** Resolve the same asset root in Electron, its Node helpers, and plain Node. */
export function runtimeResourcesPath(moduleUrl = import.meta.url): string | undefined {
  if (typeof process.resourcesPath === "string") return process.resourcesPath;
  const runtime = readNodeRuntimeMetadata(moduleUrl);
  if (runtime) return runtime.resourcesPath;
  // Electron's runAsNode helpers do not always expose resourcesPath. Their
  // script remains inside app.asar, beside the packaged Resources directory.
  let ancestor = path.dirname(fileURLToPath(moduleUrl));
  while (path.dirname(ancestor) !== ancestor) {
    if (path.basename(ancestor) === "app.asar") return path.dirname(ancestor);
    ancestor = path.dirname(ancestor);
  }
  return undefined;
}

export function isDevelopmentRuntime(moduleUrl = import.meta.url): boolean {
  return process.defaultApp === true || readNodeRuntimeMetadata(moduleUrl)?.isPackaged === false;
}

/**
 * Resolve a sibling main-process entry script (such as `mcp-connection-bridge.js`
 * or a worker entry) even when Rolldown code-splits the caller into `out/main/chunks/`.
 */
export function resolveMainEntryPath(
  entryFileName: string,
  fromDirectory = __dirname,
): string {
  const direct = path.join(fromDirectory, entryFileName);
  if (existsSync(direct)) return direct;
  if (path.basename(fromDirectory) === "chunks") {
    return path.join(path.dirname(fromDirectory), entryFileName);
  }
  return direct;
}
