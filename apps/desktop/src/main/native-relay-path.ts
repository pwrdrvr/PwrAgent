import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isDevelopmentRuntime,
  readNodeRuntimeMetadata,
  resolveMainEntryDirectory,
  runtimeResourcesPath,
} from "./runtime-resources";

/** Bundled entries run under out/main (or out/main/chunks) or out/headless. Installed helpers live outside ASAR. */
export function nativeRelayPath(moduleUrl = import.meta.url): string {
  return nativeRelayResource("mcp-ipc-relay", "mcp-ipc-relay", moduleUrl);
}

export function nativeStdioRelayPath(moduleUrl = import.meta.url): string {
  return nativeRelayResource("mcp-stdio-relay", "pwragent-mcp-stdio-relay", moduleUrl);
}

function nativeRelayResource(directory: string, name: string, moduleUrl: string): string {
  const filename = name + (process.platform === "win32" ? ".exe" : "");
  const resources = runtimeResourcesPath(moduleUrl);
  if (!isDevelopmentRuntime(moduleUrl) && resources) {
    return path.join(resources, directory, filename);
  }
  const runtime = readNodeRuntimeMetadata(moduleUrl);
  const appRoot = runtime
    ? runtime.appRoot
    : path.resolve(resolveMainEntryDirectory(path.dirname(fileURLToPath(moduleUrl))), "../..");
  return path.join(appRoot, "build", directory, process.platform + "-" + process.arch, filename);
}
