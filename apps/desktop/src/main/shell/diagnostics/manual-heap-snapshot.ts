import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import type { WebContents } from "electron";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
  HeapSnapshotArtifact,
  HeapSnapshotTarget,
} from "../../../shared/heap-snapshot";
import { getMainLogger } from "../../log";
import { HEAP_CAPTURE_COMPLETION_FILE } from "../../diagnostics/diagnostic-capture-retention";
import { writeHeapSnapshotFile, writeRendererHeapSnapshot } from "./heap-snapshot-file";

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
    try {
      const bytes = process === "main"
        ? await writeHeapSnapshotFile(filePath, (staging) => { v8.writeHeapSnapshot(staging); })
        : await writeRendererHeapSnapshot(options.webContents, filePath);
      artifacts.push({ process, filename, path: filePath, bytes });
    } catch (error) {
      const message = errorMessage(error);
      errors.push(`${process}: ${message}`);
      logger.warn(`${process}-heap-snapshot-failed`, { error: message });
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
