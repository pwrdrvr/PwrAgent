import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import type { WebContents } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { HEAP_CAPTURE_COMPLETION_FILE, pruneDiagnosticCaptures } from "../diagnostics/diagnostic-capture-retention";
import { resolveHotCpuProfileConfig } from "../diagnostics/hot-cpu-profile-config";
import { createHotCpuProfileSession } from "../diagnostics/hot-cpu-profile-session";
import { parseDesktopSettingsToml } from "../settings/desktop-config";
import { captureHeapSnapshot } from "../shell/diagnostics/manual-heap-snapshot";
import { createTemporaryTestDirectory } from "../shell/testing/test-harness";

vi.mock("../shell/diagnostics/app-metrics", () => ({ readAppMetrics: () => ({ metrics: [] }) }));

const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const OLD = new Date(NOW - 8 * 24 * HOUR_MS);
let nextSessionId = 0;

async function fixture() {
  const temp = await createTemporaryTestDirectory();
  onTestFinished(temp.cleanup);
  const state = path.join(temp.path, "profiles", "fixture", "state");
  return { state, outputRoot: path.join(state, "diagnostics"), tempPath: temp.path };
}

async function ageCapture(directory: string, date: Date) {
  for (const filename of await fs.readdir(directory)) {
    await fs.utimes(path.join(directory, filename), date, date);
  }
  await fs.utimes(directory, date, date);
}

async function hotCapture(outputRoot: string, date: Date, completion: "active" | "complete" | "partial") {
  const config = resolveHotCpuProfileConfig({
    env: { PWRAGENT_HOT_CPU_PROFILING: "1" },
    repoRoot: outputRoot,
    outputRoot,
  });
  if (!config.enabled) throw new Error("expected an enabled fixture profiler");
  const result = await createHotCpuProfileSession({
    config,
    createdAt: date,
    sessionId: (++nextSessionId).toString(16).padStart(6, "0"),
    versions: { appVersion: "test", electronVersion: "test", chromeVersion: "test", nodeVersion: "test" },
  });
  if (!result.ok) throw result.cause;
  const { session } = result;
  const capturedAt = date.toISOString();
  const profile = session.createProfilePath(1);
  const heap = session.createHeapSnapshotPath(1, "start");
  await session.appendEvent({ capturedAt, type: "monitor-started" });
  await session.appendEvent({ capturedAt, type: "profile-started", detail: { index: 1 } });
  await fs.writeFile(heap, "synthetic heap fixture");
  await session.registerArtifact(path.basename(heap));
  await session.appendEvent({ capturedAt, type: "heap-snapshot-written", detail: { filename: path.basename(heap) } });
  if (completion === "partial") {
    await session.appendEvent({ capturedAt, type: "profile-stop-failed" });
  } else {
    await fs.writeFile(profile, "synthetic CPU fixture");
    await session.registerArtifact(path.basename(profile));
    await session.appendEvent({ capturedAt, type: "profile-written", detail: { filename: path.basename(profile) } });
  }
  if (completion !== "active") await session.appendEvent({ capturedAt, type: "monitor-stopped" });
  await ageCapture(session.directoryPath, date);
  return session;
}

it("expires a complete capture at the configured age and preserves its thread attachment", async () => {
  const { state, outputRoot } = await fixture();
  const created = new Date(NOW - 4 * HOUR_MS);
  const session = await hotCapture(outputRoot, created, "complete");
  const threadAssets = path.join(state, "thread-assets", "codex", "fixture");
  await fs.mkdir(threadAssets, { recursive: true });
  const attachment = path.join(threadAssets, "profile.cpuprofile");
  await fs.copyFile(session.createProfilePath(1), attachment);
  const config = parseDesktopSettingsToml("[general]\ndiagnostic_capture_retention_hours = 4\n", "config.toml");
  const hours = config.general?.diagnosticCaptureRetentionHours;

  expect(hours).toBe(4);
  await expect(pruneDiagnosticCaptures(outputRoot, undefined, NOW)).resolves.toBe(0);
  await expect(pruneDiagnosticCaptures(outputRoot, hours, NOW - 1)).resolves.toBe(0);
  await expect(pruneDiagnosticCaptures(outputRoot, hours, NOW)).resolves.toBe(1);
  await expect(fs.readdir(outputRoot)).resolves.toEqual([]);
  await expect(fs.readFile(attachment, "utf8")).resolves.toBe("synthetic CPU fixture");
});

it("expires completed diagnostics at 24 hours by default", async () => {
  const { outputRoot } = await fixture();
  await hotCapture(outputRoot, new Date(NOW - 24 * HOUR_MS), "complete");

  await expect(pruneDiagnosticCaptures(outputRoot, undefined, NOW - 1)).resolves.toBe(0);
  await expect(pruneDiagnosticCaptures(outputRoot, undefined, NOW)).resolves.toBe(1);
});

it("expires a stopped monitor with a large event history", async () => {
  const { outputRoot } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "active");
  const ruleUpdate = JSON.stringify({ capturedAt: OLD.toISOString(), type: "rules-updated" }) + "\n";
  await fs.appendFile(session.eventsPath, ruleUpdate.repeat(16_384));
  await session.appendEvent({ capturedAt: OLD.toISOString(), type: "monitor-stopped" });
  await ageCapture(session.directoryPath, OLD);

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(1);
});

it("reads only a bounded tail from an old monitor that can still rearm", async () => {
  const { outputRoot } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "active");
  const ruleUpdate = JSON.stringify({ capturedAt: OLD.toISOString(), type: "rules-updated" }) + "\n";
  await fs.appendFile(session.eventsPath, ruleUpdate.repeat(512));
  await ageCapture(session.directoryPath, OLD);
  const open = fs.open;
  const readFile = vi.spyOn(fs, "readFile");
  let eventFile: Awaited<ReturnType<typeof fs.open>> | undefined;
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const file = await open(...args);
    if (args[0] === session.eventsPath) {
      eventFile = file;
      vi.spyOn(file, "read");
      vi.spyOn(file, "createReadStream");
    }
    return file;
  });
  onTestFinished(() => { openSpy.mockRestore(); readFile.mockRestore(); });

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(0);
  expect(readFile).not.toHaveBeenCalledWith(session.eventsPath, expect.anything());
  expect(eventFile?.read).toHaveBeenCalledExactlyOnceWith(expect.any(Buffer), 0, 4096, expect.any(Number));
  expect(eventFile?.createReadStream).not.toHaveBeenCalled();
});

it("checks artifact ages without parallel filesystem fanout", async () => {
  const { outputRoot } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "complete");
  const lstat = fs.lstat;
  let outstanding = 0;
  let peak = 0;
  const statSpy = vi.spyOn(fs, "lstat").mockImplementation((async (filename: string) => {
    const inSession = path.dirname(filename) === session.directoryPath;
    if (inSession) peak = Math.max(peak, ++outstanding);
    try {
      return await lstat(filename);
    } finally {
      if (inSession) outstanding -= 1;
    }
  }) as typeof fs.lstat);
  onTestFinished(() => { statSpy.mockRestore(); });

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(1);
  expect(peak).toBe(1);
});

it("skips unreadable capture metadata and still expires unrelated completed captures", async () => {
  const { outputRoot } = await fixture();
  const inaccessible = await hotCapture(outputRoot, OLD, "complete");
  await hotCapture(outputRoot, OLD, "complete");
  const open = fs.open;
  const readFile = fs.readFile;
  const rejectInaccessible = (file: unknown) => {
    if (file === inaccessible.eventsPath) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
  };
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    rejectInaccessible(args[0]);
    return await open(...args);
  });
  const readSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    rejectInaccessible(args[0]);
    return await readFile(...args);
  });
  onTestFinished(() => { openSpy.mockRestore(); readSpy.mockRestore(); });

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(1);
  await expect(fs.readdir(outputRoot)).resolves.toEqual([inaccessible.directoryName]);
});

it("resumes expiry after a temporary file lock while preserving files added after admission", async () => {
  const { outputRoot } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "complete");
  const before = await fs.readdir(session.directoryPath);
  const rm = fs.rm;
  let attempts = 0;
  const remove = vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
    if (typeof file === "string" && path.dirname(file) === session.directoryPath && ++attempts === 2) {
      throw Object.assign(new Error("fixture file temporarily locked"), { code: "EBUSY" });
    }
    return await rm(file, options);
  });
  onTestFinished(() => { remove.mockRestore(); });

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(0);
  expect(attempts).toBe(2);
  expect(await fs.readdir(session.directoryPath)).toHaveLength(before.length - 1);
  remove.mockRestore();

  const notes = path.join(session.directoryPath, "operator-notes.txt");
  await fs.writeFile(notes, "keep me");
  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(0);
  await expect(fs.readFile(notes, "utf8")).resolves.toBe("keep me");
  await fs.unlink(notes);

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(1);
  await expect(fs.readdir(outputRoot)).resolves.toEqual([]);
});

it.each([false, true])("expires a completed CPU capture only if a failed optional trace left no partial file (%s)", async (leftPartialTrace) => {
  const { outputRoot } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "complete");
  const filename = "renderer-hot-0001.trace.json";
  const events = await fs.readFile(session.eventsPath, "utf8");
  const traceFailure = JSON.stringify({ capturedAt: OLD.toISOString(), type: "chromium-trace-failed", detail: { filename } });
  const lines = events.trimEnd().split("\n");
  lines.splice(-2, 0, traceFailure);
  await fs.writeFile(session.eventsPath, lines.join("\n") + "\n");
  if (leftPartialTrace) await fs.writeFile(path.join(session.directoryPath, filename), "partial trace fixture");
  await ageCapture(session.directoryPath, OLD);

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(leftPartialTrace ? 0 : 1);
  await expect(fs.readdir(outputRoot)).resolves.toEqual(leftPartialTrace ? [session.directoryName] : []);
});

it("keeps active rearm sessions, partial captures, and captures whose evidence is ambiguous", async () => {
  const { outputRoot } = await fixture();
  const active = await hotCapture(outputRoot, OLD, "active");
  await active.appendEvent({ capturedAt: OLD.toISOString(), type: "profile-cap-warning" });
  await ageCapture(active.directoryPath, OLD);
  const partial = await hotCapture(outputRoot, OLD, "partial");
  const unknownFile = await hotCapture(outputRoot, OLD, "complete");
  await fs.writeFile(path.join(unknownFile.directoryPath, "operator-notes.txt"), "keep me");
  await ageCapture(unknownFile.directoryPath, OLD);
  const truncated = await hotCapture(outputRoot, OLD, "complete");
  await fs.appendFile(truncated.eventsPath, '{"type":');
  await ageCapture(truncated.directoryPath, OLD);
  const recentWrite = await hotCapture(outputRoot, OLD, "complete");
  const newTime = new Date(NOW);
  await fs.utimes(recentWrite.createProfilePath(1), newTime, newTime);
  const missingStart = await hotCapture(outputRoot, OLD, "complete");
  const startLog = await fs.readFile(missingStart.eventsPath, "utf8");
  await fs.writeFile(missingStart.eventsPath, `null\n${startLog.slice(startLog.indexOf("\n") + 1)}`);
  await ageCapture(missingStart.directoryPath, OLD);
  const invalidStop = await hotCapture(outputRoot, OLD, "complete");
  const stopLog = await fs.readFile(invalidStop.eventsPath, "utf8");
  await fs.writeFile(invalidStop.eventsPath, `${stopLog.trimEnd().split("\n").slice(0, -1).join("\n")}\nnull\n`);
  await ageCapture(invalidStop.directoryPath, OLD);

  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(0);
  expect((await fs.readdir(outputRoot)).sort()).toEqual(
    [active, partial, unknownFile, truncated, recentWrite, missingStart, invalidStop]
      .map((session) => session.directoryName).sort(),
  );
});

it("prunes a completed manual snapshot but keeps an in-progress capture and old unmarked snapshots", async () => {
  const { outputRoot } = await fixture();
  const legacy = path.join(outputRoot, "heap-2026-12-01-0900-abcdef");
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "main.heapsnapshot"), "synthetic legacy heap");
  await ageCapture(legacy, OLD);
  let release!: () => void;
  let ready!: (filename: string) => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<string>((resolve) => { ready = resolve; });
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isCrashed: () => false,
    getOSProcessId: () => 8,
    takeHeapSnapshot: async (filename: string) => {
      await fs.writeFile(filename, "synthetic renderer heap");
      ready(filename);
      await waiting;
    },
  }) as unknown as WebContents;
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(OLD);
  const capture = captureHeapSnapshot({ outputRoot, sessionId: "111111", target: "renderer", webContents });
  const directory = path.dirname(await started);
  try {
    await ageCapture(directory, OLD);
    await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(0);
  } finally {
    release();
  }
  await capture;
  await fs.utimes(path.join(directory, HEAP_CAPTURE_COMPLETION_FILE), OLD, OLD);
  await fs.utimes(directory, OLD, OLD);
  const failed = await captureHeapSnapshot({ outputRoot, sessionId: "222222", target: "renderer" });
  await ageCapture(failed.sessionDirectory, OLD);
  expect(failed.errors).toHaveLength(1);
  await expect(fs.readdir(failed.sessionDirectory)).resolves.toEqual([]);
  await expect(pruneDiagnosticCaptures(outputRoot, 4, NOW)).resolves.toBe(1);
  expect((await fs.readdir(outputRoot)).sort()).toEqual([path.basename(legacy), failed.sessionDirectoryName].sort());
});

it("limits removal to the real diagnostics directory of the chosen profile", async () => {
  const { state, outputRoot, tempPath } = await fixture();
  const session = await hotCapture(outputRoot, OLD, "complete");
  const otherOutputRoot = path.join(tempPath, "profiles", "other", "state", "diagnostics");
  const other = await hotCapture(otherOutputRoot, OLD, "complete");
  const symlink = path.join(outputRoot, other.directoryName);
  const alias = path.join(tempPath, "profiles", "alias", "state", "diagnostics");
  const unrelated = path.join(outputRoot, "startup-cpu-2026-12-01-0900-abcdef");
  await fs.mkdir(path.dirname(alias), { recursive: true });
  await fs.symlink(other.directoryPath, symlink, "junction");
  await fs.symlink(otherOutputRoot, alias, "junction");
  await fs.mkdir(unrelated);
  await fs.writeFile(path.join(unrelated, "session.json"), "keep unrelated diagnostics");
  const backups = path.join(state, "repair-backups");
  await fs.mkdir(backups);
  await fs.copyFile(path.join(session.directoryPath, "session.json"), path.join(backups, "session.json"));
  await fs.writeFile(path.join(state, "state.db"), "synthetic state fixture");

  await expect(pruneDiagnosticCaptures(outputRoot, 0, NOW)).resolves.toBe(0);
  await expect(pruneDiagnosticCaptures(alias, 4, NOW)).resolves.toBe(0);
  await expect(pruneDiagnosticCaptures(outputRoot, undefined, NOW)).resolves.toBe(1);
  expect((await fs.readdir(outputRoot)).sort()).toEqual([path.basename(symlink), path.basename(unrelated)].sort());
  await expect(fs.readdir(otherOutputRoot)).resolves.toEqual([other.directoryName]);
  await expect(fs.readdir(backups)).resolves.toEqual(["session.json"]);
  await expect(fs.readFile(path.join(state, "state.db"), "utf8")).resolves.toBe("synthetic state fixture");
});
