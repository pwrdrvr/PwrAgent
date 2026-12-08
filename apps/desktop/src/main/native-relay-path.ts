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
  const filename = process.platform === "win32" ? "mcp-ipc-relay.exe" : "mcp-ipc-relay";
  const resources = runtimeResourcesPath(moduleUrl);
  if (!isDevelopmentRuntime(moduleUrl) && resources) {
    return path.join(resources, "mcp-ipc-relay", filename);
  }
  const runtime = readNodeRuntimeMetadata(moduleUrl);
  const appRoot = runtime
    ? runtime.appRoot
    : path.resolve(resolveMainEntryDirectory(path.dirname(fileURLToPath(moduleUrl))), "../..");
  return path.join(appRoot, "build/mcp-ipc-relay", process.platform + "-" + process.arch, filename);
}
