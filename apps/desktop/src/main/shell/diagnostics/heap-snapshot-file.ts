import { promises as fs } from "node:fs";
import type { RenderProcessGoneDetails, WebContents } from "electron";
import { getMainLogger } from "../../log";
import { readAppMetrics } from "./app-metrics";

const logger = getMainLogger("pwragent:heap-snapshot");

// Only expose a final filename to consumers and retention after the native
// writer confirms success and the staged file contains data.
export async function writeHeapSnapshotFile(
  filePath: string,
  write: (staging: string) => void | Promise<void>,
): Promise<number> {
  const staging = `${filePath}.partial`;
  try {
    await write(staging);
    const { size } = await fs.stat(staging);
    if (!size) throw new Error("snapshot file was empty");
    await fs.rename(staging, filePath);
    return size;
  } catch (error) {
    await fs.rm(staging, { force: true }).catch((cleanupError: unknown) => {
      logger.warn("heap-snapshot-cleanup-failed", { error: String(cleanupError) });
    });
    throw error;
  }
}

// V8 builds the object graph in native memory before writing any bytes.
// A ~3 GB renderer grew past 11 GB and died mapping that graph on macOS.
// This conservative working-set guard is a heuristic, not a V8 heap limit.
const RENDERER_WORKING_SET_LIMIT_KIB = 2 * 1024 * 1024;

export class RendererHeapMemoryLimitError extends Error {
  readonly workingSetKiB: number;

  constructor(workingSetKiB: number) {
    super(`skipped to avoid running out of memory (${Math.round(workingSetKiB / 1024)} MiB in use, 2 GiB limit)`);
    this.workingSetKiB = workingSetKiB;
  }
}

export async function writeRendererHeapSnapshot(contents: WebContents | undefined, filePath: string): Promise<number> {
  if (!contents || contents.isDestroyed() || contents.isCrashed()) {
    throw new Error("no live window to capture");
  }
  const pid = contents.getOSProcessId();
  const metric = readAppMetrics().metrics.find((entry) => entry.pid === pid);
  const workingSetKiB = metric?.memory?.workingSetSize;
  if (workingSetKiB !== undefined && workingSetKiB >= RENDERER_WORKING_SET_LIMIT_KIB) {
    throw new RendererHeapMemoryLimitError(workingSetKiB);
  }

  return writeHeapSnapshotFile(filePath, (staging) => captureRenderer(contents, staging));
}

async function captureRenderer(contents: WebContents, filePath: string): Promise<void> {
  // The WebContents survives automatic reload. Electron's native callback
  // can disappear with the old renderer, leaving its promise pending forever.
  const exit = Promise.withResolvers<never>();
  const onGone = (_event: Electron.Event, details: RenderProcessGoneDetails) => {
    exit.reject(new Error(`process exited during capture (${details.reason}, exit code ${details.exitCode})`));
  };
  const onDestroyed = () => exit.reject(new Error("window closed during capture"));
  contents.once("render-process-gone", onGone);
  contents.once("destroyed", onDestroyed);
  try {
    await Promise.race([exit.promise, contents.takeHeapSnapshot(filePath)]);
  } finally {
    contents.removeListener("render-process-gone", onGone);
    contents.removeListener("destroyed", onDestroyed);
  }
}
