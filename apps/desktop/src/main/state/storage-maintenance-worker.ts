import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { compactAntigravityRollouts } from "../acp/acp-rollout-compaction.js";
import { getMainLogger } from "../log.js";
import { retireLegacyToolHistory } from "./legacy-tool-history.js";
import { StateDb } from "./state-db.js";
import {
  claimStorageMaintenance, compactStorage, createStorageArchiveGraceReader, eligibleStorageThreads, fenceStorageRetention,
  observeStorageArchive, planStorageCompaction, readStorageMaintenance, StorageCompactionLowDiskError, storageDetailSlices, storageProcessAlive, writeStorageMaintenance,
  type StorageThreadIdentity,
} from "./storage-maintenance.js";
import type { StorageMaintenanceStatus } from "../../shared/storage-maintenance.js";

type Request = {
  dbPath: string; hostPid?: number; database?: boolean; rolloutRoot?: string;
  toolWarningPercent?: number;
  historyEnabled: boolean; archived: StorageThreadIdentity[]; active: StorageThreadIdentity[];
};
const storageLog = getMainLogger("pwragent:storage-maintenance");
const lowDiskMessage = "Cleanup finished, but there is not enough free disk space to compact safely. PwrAgent will try again later.";
const sleep = () => new Promise((resolve) => setTimeout(resolve, 5));
let started = false;
process.on("message", (request: Request) => {
  if (started) return;
  started = true;
  void run(request).then(() => setImmediate(() => process.exit(0))).catch(() => {
    process.send?.({ phase: "error", message: "Storage optimization could not finish. Your remaining data is intact; PwrAgent will try again on a later startup." });
    setImmediate(() => process.exit(1));
  });
});

async function run(request: Request): Promise<void> {
  const state = StateDb.open(request.dbPath);
  const db = state.raw;
  db.pragma("busy_timeout=100");
  db.pragma("wal_autocheckpoint=0");
  const databaseBeforeBytes = Math.max(
    fs.statSync(request.dbPath).size,
    (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number),
  );
  let status: StorageMaintenanceStatus = {
    phase: "cleanup", historyEnabled: request.historyEnabled,
    beforeBytes: databaseBeforeBytes,
    completedThreads: 0, eligibleThreads: 0,
  };
  const send = (patch: Partial<StorageMaintenanceStatus>) => {
    status = { ...status, ...patch };
    process.send?.(status);
  };
  try {
    const admitted = claimStorageMaintenance(db, Date.now(), {
      // The original worker request always ran SQLite maintenance. Only an
      // explicit false opts out for the rollout-only startup migration.
      database: request.database !== false, antigravityRollouts: request.rolloutRoot !== undefined,
    });
    if (!admitted) { send({ phase: "deferred", message: "Storage was already checked today." }); return; }
    const updateRecord = (patch: Partial<ReturnType<typeof readStorageMaintenance>>) =>
      db.transaction(() => writeStorageMaintenance(db, { ...readStorageMaintenance(db), ...patch })).immediate();
    let rolloutAfterBytes = 0;
    if (admitted.antigravityRollouts && request.rolloutRoot) {
      send({ phase: "cleanup" });
      const otherProcesses = db.prepare("SELECT process_id FROM app_runtime_instances WHERE exited_at IS NULL AND process_id != ?");
      const commitIfExclusive = db.transaction((commit: () => void) => {
        // Owners publish their runtime PID before creating the ACP registry.
        // Serialize only the final swap with runtime registration. The long
        // stream runs outside SQLite and changes to the old file cause a retry.
        const rows = otherProcesses.all(request.hostPid ?? process.ppid) as Array<{ process_id: number }>;
        if (rows.some(({ process_id }) => storageProcessAlive(process_id))) return false;
        commit();
        return true;
      });
      const rollouts = await compactAntigravityRollouts(request.rolloutRoot, (commit) => commitIfExclusive.immediate(commit));
      storageLog.info("Antigravity rollout compaction", rollouts);
      send({ beforeBytes: databaseBeforeBytes + rollouts.bytesBefore });
      rolloutAfterBytes = rollouts.bytesAfter;
      if (!rollouts.complete) {
        updateRecord({ ownerPid: undefined });
        send({ phase: "deferred", message: "Unfinished rollout compaction will continue on a later startup." });
        return;
      }
      updateRecord({ antigravityRolloutsCompacted: true, ...(admitted.database ? {} : { ownerPid: undefined }) });
      if (!admitted.database) {
        send({ phase: "complete", afterBytes: databaseBeforeBytes + rolloutAfterBytes });
        return;
      }
    }
    // A database migration, independent of the recurring archive preference.
    // Rollout-only runs never enter this path.
    if (admitted.database && !readStorageMaintenance(db).legacyToolHistoryRetired) {
      send({ phase: "cleanup" });
      const result = retireLegacyToolHistory(db, {
        hostPid: request.hostPid ?? process.ppid, now: Date.now(), warningPercent: request.toolWarningPercent,
      });
      if (result === "busy" || result === "low-disk") {
        updateRecord({ ownerPid: undefined });
        send({ phase: "deferred", message: result === "busy"
          ? "Another process is using this profile. Storage optimization will wait."
          : "There is not enough free space to retire old tool history safely. PwrAgent will try again later." });
        return;
      }
      storageLog.info("Retired legacy routine tool history", { removed: result });
    }
    const activeKeys = new Set(request.active.map((id) => JSON.stringify([id.backend, id.threadId])));
    const archivedThreads = request.archived.filter((id) => !activeKeys.has(JSON.stringify([id.backend, id.threadId])));
    // Conservatively start unknown archive ages now. Positive active evidence
    // clears receipts; absent/disconnected providers never do.
    for (const [identities, archived] of [[request.active, false], [archivedThreads, true]] as const) {
      for (let i = 0; i < identities.length; i += 100) {
        db.transaction(() => {
          for (const id of identities.slice(i, i + 100)) {
            const now = Date.now();
            const verifiedArchiveTime = archived && Number.isFinite(id.archivedAt) && id.archivedAt! > 0 && id.archivedAt! <= now;
            observeStorageArchive(db, id.backend, id.threadId, archived, verifiedArchiveTime ? id.archivedAt! : now, verifiedArchiveTime);
          }
        }).immediate();
        await sleep();
      }
    }
    const eligible = request.historyEnabled ? eligibleStorageThreads(db, archivedThreads, Date.now()) : [];
    send({ eligibleThreads: eligible.length });
    for (const identity of eligible) {
      let fenced = false;
      const archiveStillEligible = createStorageArchiveGraceReader(db, identity);
      for (const operation of storageDetailSlices(db, identity)) {
        let limit = 128;
        while (true) {
          const walPath = request.dbPath + "-wal";
          const bytesBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
          const startedAt = performance.now();
          const slice = db.transaction(() => {
            // An observed unarchive from another connection cancels this thread.
            if (!archiveStillEligible(Date.now())) return undefined;
            if (!fenced) fenceStorageRetention(db, identity);
            return operation.run(limit);
          }).immediate();
          if (!slice) break;
          fenced = true;
          if (!slice.changes && !slice.more) break;
          const bytesWritten = (fs.existsSync(walPath) ? fs.statSync(walPath).size : 0) - bytesBefore;
          if (performance.now() - startedAt > 8 || bytesWritten > 1024 * 1024) {
            limit = Math.max(1, Math.floor(limit / 2));
          }
          await sleep();
          // Avoid building an unbounded WAL behind a pinned reader.
          if (fs.existsSync(request.dbPath + "-wal") && fs.statSync(request.dbPath + "-wal").size > 64 * 1024 * 1024) {
            const checkpoint = db.pragma("wal_checkpoint(PASSIVE)") as Array<{ log: number; checkpointed: number }>;
            if (checkpoint[0].log > checkpoint[0].checkpointed) {
              send({ phase: "deferred", message: "Another connection is holding older data open. Cleanup will continue on a later startup." });
              return;
            }
            db.pragma("wal_checkpoint(TRUNCATE)");
          }
          if (!slice.more) break;
        }
      }
      send({ completedThreads: status.completedThreads + 1 });
      await sleep();
    }
    state.cleanupExpired(Date.now(), 0);
    const strategy = planStorageCompaction(db);
    if (strategy === "legacy-rebuild") {
      const available = fs.statfsSync(request.dbPath);
      const required = databaseBeforeBytes * 3;
      if (available.bavail * available.bsize < required) {
        send({ phase: "deferred", message: lowDiskMessage });
        return;
      }
    }
    if (strategy !== "skip") {
      send({ phase: "vacuum" });
      await sleep();
    }
    let afterBytes: number;
    try {
      afterBytes = await compactStorage(db, strategy) + rolloutAfterBytes;
    } catch (error) {
      if (!(error instanceof StorageCompactionLowDiskError)) throw error;
      send({ phase: "deferred", message: lowDiskMessage });
      return;
    }
    updateRecord({ completedAt: Date.now(), ownerPid: undefined });
    send({ phase: "complete", afterBytes });
  } finally {
    state.close();
  }
}

// IPC lifetime is ownership: a crashed host must not leave a read/cleanup running.
process.once("disconnect", () => process.exit(0));
