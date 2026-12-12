import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { getMainLogger } from "../log";

const HOUR_MS = 60 * 60 * 1_000;
const DEFAULT_RETENTION_HOURS = 24;
const SESSION_NAME = /^(hot-cpu|heap)-\d{4}-\d{2}-\d{2}-\d{4}-([0-9a-f]{6})$/;
const METADATA_LIMIT_BYTES = 1024 * 1024;
const EXPIRY_PLAN_LIMIT_BYTES = 8 * METADATA_LIMIT_BYTES;
const EXPIRY_PLAN_NAME = /^\.(.+)\.expiry\.json$/;
const HOT_CPU_ARTIFACT_NAME = /^(?:main|renderer)-hot-\d{4,}(?:\.(?:cpuprofile|diagnostics\.json|trace\.json)|-(?:start|mid|stop)\.heapsnapshot)$/;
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

async function readMetadata(directory: string, filename: string, sizeLimit = METADATA_LIMIT_BYTES): Promise<string> {
  const file = path.join(directory, filename);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > sizeLimit) return "";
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
    const artifacts = new Set<unknown>(manifest.artifacts);
    const inventory = new Set(entries);
    if (artifacts.size !== manifest.artifacts.length
      || [...artifacts].some((entry) => typeof entry !== "string" || !entry.startsWith(`${target}-`)
        || !HOT_CPU_ARTIFACT_NAME.test(entry) || !inventory.has(entry))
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
        return false;
      case "chromium-trace-failed": {
        // The V8 profile can finish even when optional trace export fails.
        // The manifest comparison already rejects any leftover unregistered file.
        const filename = detail?.filename;
        if (typeof filename !== "string" || !filename.startsWith(`${target}-`)
          || !HOT_CPU_ARTIFACT_NAME.test(filename) || !filename.endsWith(".trace.json") || artifacts.has(filename)) return false;
        break;
      }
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

function directoryIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

function fileIdentity(stat: Stats): string {
  return `${directoryIdentity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function expiredFileIdentities(directory: string, entries: readonly string[], cutoff: number): Promise<Record<string, string> | undefined> {
  const identities: Record<string, string> = {};
  for (const filename of entries) {
    const file = await fs.lstat(path.join(directory, filename));
    if (!file.isFile() || file.size === 0 || file.mtimeMs > cutoff) return undefined;
    identities[filename] = fileIdentity(file);
  }
  return identities;
}

type ExpiryPlan = { directory: string; identity: string; files: Record<string, unknown> };

async function writeExpiryPlan(destination: string, plan: ExpiryPlan): Promise<boolean> {
  const text = JSON.stringify({ version: 1, ...plan });
  if (Buffer.byteLength(text) > EXPIRY_PLAN_LIMIT_BYTES) return false;
  const pending = `${destination}.${randomUUID()}.tmp`;
  try {
    // Publish the entire inventory before deleting the first artifact. A
    // retry can then distinguish its own partial deletion from a partial capture.
    await fs.writeFile(pending, text, { flag: "wx", flush: true });
    await fs.rename(pending, destination);
    return true;
  } finally {
    await fs.rm(pending, { force: true });
  }
}

async function loadExpiryPlan(outputRoot: string, filename: string, directory: string): Promise<ExpiryPlan | undefined> {
  const data = record(JSON.parse(await readMetadata(outputRoot, filename, EXPIRY_PLAN_LIMIT_BYTES)));
  const files = record(data?.files);
  return data?.version === 1 && data.directory === directory && typeof data.identity === "string" && files
    ? { directory, identity: data.identity, files } : undefined;
}

function isOwnedCaptureFile(sessionKind: string, filename: string): boolean {
  return sessionKind === "hot-cpu"
    ? filename === "session.json" || filename === "events.ndjson" || filename === "samples.ndjson" || HOT_CPU_ARTIFACT_NAME.test(filename)
    : filename === HEAP_CAPTURE_COMPLETION_FILE || filename === "main.heapsnapshot" || filename === "renderer.heapsnapshot";
}

async function finishExpiry(directory: string, sessionKind: string, stat: Stats, plan: ExpiryPlan): Promise<boolean> {
  if (directoryIdentity(stat) !== plan.identity) return false;
  const files = await fs.readdir(directory, { withFileTypes: true });
  for (const file of files) {
    if (!file.isFile() || !isOwnedCaptureFile(sessionKind, file.name) || !Object.hasOwn(plan.files, file.name)) return false;
    const info = await fs.lstat(path.join(directory, file.name));
    if (!info.isFile() || fileIdentity(info) !== plan.files[file.name]) return false;
  }
  const latest = await fs.lstat(directory);
  if (!latest.isDirectory() || directoryIdentity(latest) !== plan.identity || latest.mtimeMs !== stat.mtimeMs) return false;
  // Only remove files present in both the approved and the current inventory.
  for (const file of files) await fs.rm(path.join(directory, file.name), { force: true });
  await fs.rmdir(directory);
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
  const rootEntries = new Map((await fs.readdir(outputRoot, { withFileTypes: true })).map((entry) => [entry.name, entry]));
  const sessionNames = new Set([...rootEntries.keys()].map((name) => EXPIRY_PLAN_NAME.exec(name)?.[1] ?? name));
  for (const name of sessionNames) {
    const session = SESSION_NAME.exec(name);
    if (!session) continue;
    const directory = path.join(outputRoot, name);
    const planFilename = `.${name}.expiry.json`;
    const planPath = path.join(outputRoot, planFilename);
    try {
      const planEntry = rootEntries.get(planFilename);
      if (planEntry && !planEntry.isFile()) continue;
      const plan = planEntry && await loadExpiryPlan(outputRoot, planFilename, directory);
      if (planEntry && !plan) continue;
      const stat = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!stat) {
        if (plan) await fs.rm(planPath, { force: true });
        continue;
      }
      if (!stat.isDirectory()) continue;
      if (plan) {
        if (await finishExpiry(directory, session[1], stat, plan)) {
          await fs.rm(planPath, { force: true });
          removed += 1;
        }
        continue;
      }
      if (stat.mtimeMs > cutoff) continue;
      const files = await fs.readdir(directory, { withFileTypes: true });
      const entries = files.map((file) => file.name);
      if (files.some((file) => !file.isFile())) continue;
      const expired = session[1] === "hot-cpu"
        ? await isExpiredHotCpuCapture(directory, session[2], entries, cutoff)
        : entries.includes(HEAP_CAPTURE_COMPLETION_FILE) && isExpiredHeapCapture(
          record(JSON.parse(await readMetadata(directory, HEAP_CAPTURE_COMPLETION_FILE))), entries, cutoff,
        );
      if (!expired) continue;
      const identities = await expiredFileIdentities(directory, entries, cutoff);
      if (!identities) continue;
      const approved = { directory, identity: directoryIdentity(stat), files: identities };
      if (!await writeExpiryPlan(planPath, approved)) continue;
      if (await finishExpiry(directory, session[1], stat, approved)) {
        await fs.rm(planPath, { force: true });
        removed += 1;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error instanceof SyntaxError || code === "ENOENT" || code === "ENOTEMPTY") continue;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY" && code !== "EISDIR" && code !== "ENOTDIR") throw error;
      log.warn("diagnostic capture skipped", { directory: name, code });
    }
  }
  return removed;
}
