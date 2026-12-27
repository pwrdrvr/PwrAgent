import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import type { RenderProcessGoneDetails, WebContents } from "electron";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
  HeapSnapshotArtifact,
  HeapSnapshotTarget,
} from "../../../shared/heap-snapshot";
import { getMainLogger } from "../../log";
import { HEAP_CAPTURE_COMPLETION_FILE } from "../../diagnostics/diagnostic-capture-retention";
import { readAppMetrics } from "./app-metrics";

const logger = getMainLogger("pwragent:heap-snapshot");

/** Matches the `hot-cpu-YYYY-MM-DD-HHmm-xxxxxx` convention next door. */
function formatSessionPrefix(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}-${hours}${minutes}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// V8 builds the object graph in native memory before writing any bytes.
// A ~3 GB renderer grew past 11 GB and died mapping that graph on macOS.
// This conservative working-set guard is a heuristic, not a V8 heap limit.
const RENDERER_WORKING_SET_LIMIT_KIB = 2 * 1024 * 1024;

async function writeRendererSnapshot(contents: WebContents | undefined, filePath: string): Promise<void> {
  if (!contents || contents.isDestroyed() || contents.isCrashed()) {
    throw new Error("no live window to capture");
  }
  const pid = contents.getOSProcessId();
  const metric = readAppMetrics().metrics.find((entry) => entry.pid === pid);
  const workingSetKiB = metric?.memory?.workingSetSize;
  if (workingSetKiB !== undefined && workingSetKiB >= RENDERER_WORKING_SET_LIMIT_KIB) {
    throw new Error(`skipped to avoid running out of memory (${Math.round(workingSetKiB / 1024)} MiB in use, 2 GiB limit)`);
  }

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

export type CaptureHeapSnapshotOptions = CaptureHeapSnapshotRequest & {
  outputRoot: string;
  /** The window that asked. Required for renderer capture. */
  webContents?: WebContents;
  createdAt?: Date;
  sessionId?: string;
};

/**
 * Write heap snapshots for the requested processes into a fresh session
 * directory. A failure on one target does not abandon the other — a partial
 * capture is still worth having, so failures are reported alongside whatever
 * did get written.
 */
export async function captureHeapSnapshot(
  options: CaptureHeapSnapshotOptions,
): Promise<CaptureHeapSnapshotResult> {
  const createdAt = options.createdAt ?? new Date();
  const sessionId = options.sessionId ?? randomBytes(3).toString("hex");
  const sessionDirectoryName = `heap-${formatSessionPrefix(createdAt)}-${sessionId}`;
  const sessionDirectory = path.join(options.outputRoot, sessionDirectoryName);
  const target: HeapSnapshotTarget = options.target ?? "both";
  const artifacts: HeapSnapshotArtifact[] = [];
  const errors: string[] = [];

  await fs.mkdir(options.outputRoot, { recursive: true });
  await fs.mkdir(sessionDirectory);

  for (const process of ["main", "renderer"] as const) {
    if (target !== "both" && target !== process) continue;
    const filename = `${process}.heapsnapshot`;
    const filePath = path.join(sessionDirectory, filename);
    const staging = `${filePath}.partial`;
    try {
      if (process === "main") {
        v8.writeHeapSnapshot(staging);
      } else {
        await writeRendererSnapshot(options.webContents, staging);
      }
      const { size: bytes } = await fs.stat(staging).catch(() => {
        throw new Error("snapshot file could not be read");
      });
      if (bytes === 0) throw new Error("snapshot file was empty");
      await fs.rename(staging, filePath);
      artifacts.push({ process, filename, path: filePath, bytes });
    } catch (error) {
      const message = errorMessage(error);
      errors.push(`${process}: ${message}`);
      logger.warn(`${process}-heap-snapshot-failed`, { error: message });
      await fs.rm(staging, { force: true }).catch((cleanupError: unknown) => {
        logger.warn("heap-snapshot-cleanup-failed", { error: errorMessage(cleanupError) });
      });
    }
  }

  const result: CaptureHeapSnapshotResult = {
    capturedAt: createdAt.toISOString(),
    sessionDirectory,
    sessionDirectoryName,
    artifacts,
    errors,
  };
  if (errors.length === 0 && artifacts.length > 0) {
    // Publish only after every requested snapshot has finished. Previous
    // versions left no durable way to distinguish a partial manual capture.
    await fs.writeFile(path.join(sessionDirectory, HEAP_CAPTURE_COMPLETION_FILE), JSON.stringify({
      target,
      completedAt: new Date().toISOString(),
    }), { flag: "wx" }).catch((error: unknown) => {
      logger.warn("heap-snapshot-completion-marker-failed", { error: errorMessage(error) });
    });
  }
  logger.info("captured", {
    artifacts: artifacts.map((artifact) => artifact.filename),
    errors,
    sessionDirectory,
  });
  return result;
}
