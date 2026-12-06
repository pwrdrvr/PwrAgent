import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDevelopmentRuntime, runtimeResourcesPath } from "./runtime-resources";

/** Bundled entries run under out/main or out/headless. Installed helpers live outside ASAR. */
export function nativeRelayPath(): string {
  return nativeRelayResource("mcp-ipc-relay", "mcp-ipc-relay");
}

export function nativeStdioRelayPath(): string {
  return nativeRelayResource("mcp-stdio-relay", "pwragent-mcp-stdio-relay");
}

function nativeRelayResource(directory: string, name: string): string {
  const filename = name + (process.platform === "win32" ? ".exe" : "");
  const resources = runtimeResourcesPath();
  if (!isDevelopmentRuntime() && resources) return path.join(resources, directory, filename);
  // Electron Vite can place this module one level below the main entry.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const entryDir = path.basename(moduleDir) === "chunks" ? path.dirname(moduleDir) : moduleDir;
  return path.resolve(entryDir, "../../build", directory, process.platform + "-" + process.arch, filename);
}
