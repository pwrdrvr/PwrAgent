import { resolveMainEntryPath } from "./runtime-resources";
import { getOwnerHostServices } from "./owner-host";
import type { StorageMaintenanceWorker } from "./storage-maintenance-host";
import type { StorageMaintenanceStorage } from "@pwragent/owner-core/storage-maintenance-storage";
import { findLiveProfileRuntimeMarkers, resolveActiveProfileName, resolveActiveProfilePath } from "./profile";
import { antigravityRolloutsCompactionDue, STORAGE_INTERVAL_MS, storageHistoryPolicy, storageMaintenanceDue, type StorageThreadIdentity } from "@pwragent/owner-core/storage-maintenance-storage";
import { storageProcessAlive } from "./storage/desktop-storage-maintenance";
import { type StorageMaintenanceStatus } from "../shared/storage-maintenance";
import { getMainLogger } from "./log";
import { hasAntigravityRolloutDirectory } from "./acp/acp-rollout-compaction";
import { pruneDiagnosticCaptures } from "./diagnostics/diagnostic-capture-retention";

const storageLog = getMainLogger("pwragent:storage-maintenance");

let diagnosticSweep: Promise<void> | undefined;

export async function runDiagnosticCaptureMaintenance(retentionHours?: number): Promise<void> {
  diagnosticSweep ??= Promise.resolve()
    .then(() => pruneDiagnosticCaptures(resolveActiveProfilePath("state/diagnostics"), retentionHours))
    .then((removed) => {
      if (removed > 0) storageLog.info("expired diagnostic captures removed", { removed });
    })
    .catch((error: unknown) => storageLog.warn("diagnostic capture cleanup failed", { error: String(error) }))
    .finally(() => { diagnosticSweep = undefined; });
  await diagnosticSweep;
}

/**
 * Startup waits for this window before it creates the main window, and the
 * window stays hidden until its page loads. A page that never loads would
 * leave the app running with no window at all, so the wait is bounded.
 */
export const STORAGE_WINDOW_LOAD_TIMEOUT_MS = 15_000;

let interruptMaintenance: (() => Promise<void>) | undefined;
export async function interruptStartupStorageMaintenance(): Promise<void> {
  await interruptMaintenance?.();
}

/**
 * Await only the job, not dismissal: the result window outlives startup and
 * closes itself on the renderer's countdown, which pauses under the pointer.
 */
export async function runStartupStorageMaintenance(options: {
  storage: StorageMaintenanceStorage;
  existingDatabase: boolean;
  onboardingCompleted: boolean;
  diagnosticCaptureRetentionHours?: number;
  toolWarningPercent?: number;
  discover: () => Promise<{ archived: StorageThreadIdentity[]; active: StorageThreadIdentity[] }>;
}): Promise<void> {
  // Diagnostic expiry has its own lifetime. The interactive startup job must
  // register its quit handler before yielding to asynchronous work.
  void runDiagnosticCaptureMaintenance(options.diagnosticCaptureRetentionHours);
  const storage = options.storage;
  const record = storage.read();
  const policy = storageHistoryPolicy(record);
  if (!options.existingDatabase || !options.onboardingCompleted) return;
  const bytes = storage.readBytes();
  const now = Date.now();
  const rolloutRoot = resolveActiveProfilePath("state/acp-rollouts");
  const antigravityRollouts = antigravityRolloutsCompactionDue(record, now) && hasAntigravityRolloutDirectory(rolloutRoot);
  const database = (!antigravityRollouts || policy.automatic)
    && storageMaintenanceDue({ ...options, bytes, attemptedAt: record.attemptedAt, now });
  if (!database && !antigravityRollouts) return;
  const automatic = policy.automatic || antigravityRollouts;
  const otherInstances = () => {
    if (findLiveProfileRuntimeMarkers(resolveActiveProfileName()).some((marker) => marker.processId !== process.pid)) return true;
    // An old or busy process can miss a file heartbeat; a live registered PID
    // still owns its profile. Prefer a conservative deferral over stealing it.
    return storage.listRunningProcessIds().some((processId) => processId !== process.pid && storageProcessAlive(processId));
  };
  if (otherInstances()) return;
  const startedAt = Date.now();
  storageLog.info("startup storage maintenance due", {
    bytes,
    automatic,
    historyEnabled: policy.historyEnabled,
  });
  const host = getOwnerHostServices().storageMaintenance;
  if (!automatic && host.interactive === false) {
    storageLog.info("manual storage maintenance awaits an interactive host");
    return;
  }
  const view = host.createView();
  let status: StorageMaintenanceStatus = {
    phase: "ready", historyEnabled: policy.historyEnabled, beforeBytes: bytes,
    completedThreads: 0, eligibleThreads: 0,
  };
  let running = false;
  let stopping = false;
  let finished = false;
  let worker: StorageMaintenanceWorker | undefined;
  let ownershipTimer: ReturnType<typeof setInterval> | undefined;
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => { release = resolve; });
  const publish = (patch: Partial<StorageMaintenanceStatus>) => {
    status = { ...status, ...patch };
    if (!view.isClosed()) view.publish(status);
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    unsubscribeQuit();
    interruptMaintenance = undefined;
    if (ownershipTimer) clearInterval(ownershipTimer);
    storageLog.info("startup storage maintenance released startup", {
      phase: status.phase,
      durationMs: Date.now() - startedAt,
    });
    release();
  };
  const recordUnstartedAttempt = () => {
    const latest = storage.read();
    const attemptedAt = Date.now();
    const databaseDue = database && (latest.attemptedAt === undefined || attemptedAt - latest.attemptedAt >= STORAGE_INTERVAL_MS);
    const rolloutDue = antigravityRollouts && antigravityRolloutsCompactionDue(latest, attemptedAt);
    if (databaseDue || rolloutDue) storage.write({
      ...latest,
      ...(databaseDue ? { attemptedAt } : {}),
      ...(rolloutDue ? { antigravityRolloutsCompactionAttemptedAt: attemptedAt } : {}),
    });
  };
  const cancel = () => {
    if (finished) return;
    stopping = true;
    publish({ phase: "cancelled", message: "Stopped. Completed cleanup is kept; unfinished work can continue on a later startup." });
    if (worker) worker.kill();
    else {
      recordUnstartedAttempt();
      finish();
    }
  };
  interruptMaintenance = async () => { cancel(); await done; };
  const unsubscribeQuit = view.onQuit(cancel);
  const start = async () => {
    const { historyEnabled } = storageHistoryPolicy(storage.read());
    if (running || finished) return;
    running = true;
    publish({ historyEnabled, phase: "discovering" });
    try {
      // No provider access is needed for ordinary expiry/compaction when the
      // operator declines history cleanup.
      let runDatabase = database;
      const emptyIdentities = { archived: [], active: [] };
      const identities = database && historyEnabled ? await options.discover().catch((error) => {
        if (!antigravityRollouts) throw error;
        // Provider discovery only gates the optional SQLite history cleanup.
        runDatabase = false;
        storageLog.warn("archived thread discovery deferred; continuing rollout compaction");
        return emptyIdentities;
      }) : emptyIdentities;
      if (finished || status.phase === "cancelled") return;
      if (otherInstances()) {
        publish({ phase: "deferred", message: "Another PwrAgent instance is using this profile. Storage optimization will wait." });
        finish(); return;
      }
      worker = getOwnerHostServices().storageMaintenance.forkWorker(resolveMainEntryPath("storage-maintenance-worker.js", __dirname));
      ownershipTimer = setInterval(() => {
        if (worker && otherInstances()) {
          stopping = true;
          publish({ phase: "deferred", message: "Another instance opened this profile. Unfinished optimization will continue on a later startup." });
          worker.kill();
        }
      }, 250);
      worker.on("message", (next: Partial<StorageMaintenanceStatus>) => { if (!stopping) publish(next); });
      worker.once("exit", (code) => {
        if (!["complete", "cancelled", "deferred", "error"].includes(status.phase)) {
          publish({ phase: "error", message: code === 0 ? "Storage optimization finished." : "Storage optimization stopped. PwrAgent can still start; unfinished work will be retried later." });
        }
        worker = undefined;
        finish();
      });
      worker.postMessage({
        dbPath: resolveActiveProfilePath("state/state.db"), hostPid: process.pid, database: runDatabase,
        toolWarningPercent: options.toolWarningPercent,
        ...(antigravityRollouts ? { rolloutRoot } : {}), historyEnabled, ...identities,
      });
    } catch {
      if (worker) {
        stopping = true;
        publish({ phase: "error", message: "Storage optimization stopped. Unfinished work can continue on a later startup." });
        worker.kill();
        return;
      }
      recordUnstartedAttempt();
      publish({ phase: "error", message: "Archived thread status could not be verified. Nothing was removed; PwrAgent will try again later." });
      finish();
    }
  };
  view.onCommand(async (command) => {
    if (command.action === "hold") view.hold();
    if (command.action === "cancel") cancel();
    if (command.action === "dismiss") view.close();
    if (command.action === "start") void start();
    if (command.action === "preference" && (status.phase === "ready" || finished) && typeof command.historyEnabled === "boolean") {
      storage.setHistoryPreference(command.historyEnabled);
      publish({ historyEnabled: command.historyEnabled });
    }
    return status;
  });
  view.onClosed(cancel);
  const load = view.loaded;
  // Closing the window aborts the load; that rejection is expected and must
  // not reach the process-level unhandled-rejection handler.
  load.catch(() => {});
  let loadTimer: ReturnType<typeof setTimeout> | undefined;
  const loadTimedOut = new Promise<"timeout">((resolve) => {
    loadTimer = setTimeout(() => resolve("timeout"), STORAGE_WINDOW_LOAD_TIMEOUT_MS);
  });
  try {
    const loaded = await Promise.race([
      load.then(() => "loaded" as const),
      loadTimedOut,
      // A quit cancels the job while the page is still loading.
      done.then(() => "released" as const),
    ]);
    if (loaded === "released") {
      if (!view.isClosed()) view.close();
      return;
    }
    // The timer measures wall time, so a main thread blocked by startup work
    // can fire it after the page finished but before the load promise did.
    if (
      loaded === "timeout"
      && (view.isClosed() || view.isLoading() !== false)
    ) {
      // Skip the job for this launch rather than keep the app windowless.
      // cancel() records the attempt, so the next try waits for the usual
      // interval instead of repeating this wait on every launch.
      storageLog.warn("startup storage maintenance window did not load; continuing startup without it", {
        timeoutMs: STORAGE_WINDOW_LOAD_TIMEOUT_MS,
        ...view.describeLoad(),
      });
      cancel();
      if (!view.isClosed()) view.close();
      await done;
      return;
    }
    view.show();
    if (automatic) void start();
    await done;
  } catch (error) {
    if (!finished) {
      storageLog.warn("startup storage maintenance window failed to load", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    cancel();
    if (!view.isClosed()) view.close();
    await done;
  } finally {
    clearTimeout(loadTimer);
  }
}
