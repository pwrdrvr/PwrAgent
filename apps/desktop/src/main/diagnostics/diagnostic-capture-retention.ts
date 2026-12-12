import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { getMainLogger } from "../log";

const HOUR_MS = 60 * 60 * 1_000;
const DEFAULT_RETENTION_HOURS = 24;
const SESSION_NAME = /^(hot-cpu|heap)-\d{4}-\d{2}-\d{2}-\d{4}-([0-9a-f]{6})$/;
const METADATA_LIMIT_BYTES = 1024 * 1024;
const EVENT_TAIL_BYTES = 4096;
const log = getMainLogger("pwragent:diagnostic-retention");
export const HEAP_CAPTURE_COMPLETION_FILE = "capture-complete.json";

function captureTime(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function readMetadata(directory: string, filename: string): Promise<string> {
  const file = path.join(directory, filename);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > METADATA_LIMIT_BYTES) return "";
  return await fs.readFile(file, "utf8");
}

function isExpiredHeapCapture(
  marker: Record<string, unknown> | undefined,
  entries: readonly string[],
  cutoff: number,
): boolean {
  if (!marker || !(captureTime(marker.completedAt) <= cutoff)) return false;
  const target = marker.target;
  if (target !== "main" && target !== "renderer" && target !== "both") return false;
  const expected = target === "both" ? ["main.heapsnapshot", "renderer.heapsnapshot"] : [`${target}.heapsnapshot`];
  return entries.length === expected.length + 1 && expected.every((name) => entries.includes(name));
}

async function isExpiredHotCpuCapture(
  directory: string,
  id: string,
  entries: readonly string[],
  cutoff: number,
): Promise<boolean> {
  if (!entries.includes("session.json") || !entries.includes("events.ndjson")) return false;
  const eventsPath = path.join(directory, "events.ndjson");
  const eventsFile = await fs.open(eventsPath, "r");
  try {
    const info = await eventsFile.stat();
    if (!info.isFile() || info.size === 0 || info.mtimeMs > cutoff) return false;
    // Rearm keeps the monitor open. Read a fixed-size tail before touching
    // the accumulated history of a live or interrupted monitor.
    const tail = Buffer.alloc(Math.min(EVENT_TAIL_BYTES, info.size));
    const offset = info.size - tail.length;
    const { bytesRead } = await eventsFile.read(tail, 0, tail.length, offset);
    if (bytesRead !== tail.length || tail.at(-1) !== 0x0a) return false;
    const boundary = tail.lastIndexOf(0x0a, tail.length - 2);
    if (boundary < 0) return false;
    const terminal = record(JSON.parse(tail.toString("utf8", boundary + 1, tail.length - 1)));
    const completedAt = captureTime(terminal?.capturedAt);
    if (terminal?.type !== "monitor-stopped" || record(terminal.detail)?.reason === "start-failed"
      || !(completedAt <= cutoff)) return false;

    const manifest = record(JSON.parse(await readMetadata(directory, "session.json")));
    if (!manifest || manifest.directoryName !== path.basename(directory) || manifest.id !== id
      || manifest.outputRoot !== path.dirname(directory) || !Array.isArray(manifest.artifacts)
      || !(captureTime(manifest.createdAt) <= completedAt)) return false;
    const target = manifest.target;
    if (target !== "main" && target !== "renderer") return false;
    const artifactPattern = new RegExp(`^${target}-hot-\\d{4,}\\.(?:cpuprofile|diagnostics\\.json|trace\\.json)$|^${target}-hot-\\d{4,}-(?:start|mid|stop)\\.heapsnapshot$`);
    const artifacts = new Set<unknown>(manifest.artifacts);
    const inventory = new Set(entries);
    if (artifacts.size !== manifest.artifacts.length
      || [...artifacts].some((entry) => typeof entry !== "string" || !artifactPattern.test(entry) || !inventory.has(entry))
      || entries.some((entry) => !artifacts.has(entry) && entry !== "session.json" && entry !== "events.ndjson" && entry !== "samples.ndjson")) return false;

    const input = eventsFile.createReadStream({ start: 0, end: offset + boundary, autoClose: false });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      return await completeHotCpuEventHistory(lines, target, artifacts, entries, cutoff);
    } finally {
      lines.close();
      input.destroy();
    }
  } finally {
    await eventsFile.close();
  }
}

async function completeHotCpuEventHistory(
  lines: AsyncIterable<string>,
  target: "main" | "renderer",
  artifacts: ReadonlySet<unknown>,
  entries: readonly string[],
  cutoff: number,
): Promise<boolean> {
  const pendingProfiles = new Set<string>();
  const unconfirmedCaptures = new Set(entries.filter((entry) => /\.(cpuprofile|heapsnapshot)$/.test(entry)));
  let started = false;
  for await (const line of lines) {
    const event = record(JSON.parse(line));
    if (!event || typeof event.type !== "string" || !(captureTime(event.capturedAt) <= cutoff)) return false;
    if (!started) {
      if (event.type !== "monitor-started") return false;
      started = true;
      continue;
    }
    const detail = record(event.detail);
    switch (event.type) {
      case "monitor-started":
      case "monitor-stopped":
      case "profile-start-failed":
      case "profile-stop-failed":
      case "heap-snapshot-failed":
      case "chromium-trace-failed":
        return false;
      case "profile-started": {
        const index = detail?.index;
        if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) return false;
        const filename = `${target}-hot-${String(index).padStart(4, "0")}.cpuprofile`;
        if (!unconfirmedCaptures.has(filename) || pendingProfiles.has(filename)) return false;
        pendingProfiles.add(filename);
        break;
      }
      case "profile-written": {
        const filename = detail?.filename;
        if (typeof filename !== "string" || !pendingProfiles.delete(filename) || !unconfirmedCaptures.delete(filename)) return false;
        break;
      }
      case "heap-snapshot-written": {
        const filename = detail?.filename;
        if (typeof filename !== "string" || !filename.endsWith(".heapsnapshot") || !unconfirmedCaptures.delete(filename)
          || !artifacts.has(filename.replace(/-(?:start|mid|stop)\.heapsnapshot$/, ".cpuprofile"))) return false;
        break;
      }
    }
  }
  return started && pendingProfiles.size === 0 && unconfirmedCaptures.size === 0;
}

async function captureFilesAreExpired(directory: string, entries: readonly string[], cutoff: number): Promise<boolean> {
  for (const filename of entries) {
    const file = await fs.lstat(path.join(directory, filename));
    if (!file.isFile() || file.size === 0 || file.mtimeMs > cutoff) return false;
  }
  return true;
}

/** Only the active profile's real diagnostics directory and recognized capture files. */
export async function pruneDiagnosticCaptures(
  outputRoot: string,
  retentionHours: number | undefined,
  now = Date.now(),
): Promise<number> {
  const hours = retentionHours !== undefined && Number.isSafeInteger(retentionHours) && retentionHours >= 0
    ? retentionHours : DEFAULT_RETENTION_HOURS;
  if (hours === 0) return 0;
  const cutoff = now - hours * HOUR_MS;
  const stateDirectory = path.dirname(outputRoot);
  try {
    for (const directory of [path.dirname(stateDirectory), stateDirectory, outputRoot]) {
      if (!(await fs.lstat(directory)).isDirectory()) return 0;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }

  let removed = 0;
  for (const entry of await fs.readdir(outputRoot, { withFileTypes: true })) {
    const session = SESSION_NAME.exec(entry.name);
    if (!entry.isDirectory() || !session) continue;
    const directory = path.join(outputRoot, entry.name);
    try {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.mtimeMs > cutoff) continue;
      const files = await fs.readdir(directory, { withFileTypes: true });
      const entries = files.map((file) => file.name);
      if (files.some((file) => !file.isFile())) continue;
      const expired = session[1] === "hot-cpu"
        ? await isExpiredHotCpuCapture(directory, session[2], entries, cutoff)
        : entries.includes(HEAP_CAPTURE_COMPLETION_FILE) && isExpiredHeapCapture(
          record(JSON.parse(await readMetadata(directory, HEAP_CAPTURE_COMPLETION_FILE))), entries, cutoff,
        );
      if (!expired) continue;
      if (!await captureFilesAreExpired(directory, entries, cutoff)) continue;
      const latest = await fs.lstat(directory);
      if (!latest.isDirectory() || latest.ino !== stat.ino || latest.mtimeMs !== stat.mtimeMs) continue;
      // Unlink only validated files. Never recursively delete anything placed
      // in this directory after the inspection, even if another sweep races us.
      for (const filename of entries) await fs.rm(path.join(directory, filename), { force: true });
      await fs.rmdir(directory);
      removed += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error instanceof SyntaxError || code === "ENOENT" || code === "ENOTEMPTY") continue;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY" && code !== "EISDIR" && code !== "ENOTDIR") throw error;
      log.warn("diagnostic capture skipped", { directory: entry.name, code });
    }
  }
  return removed;
}
