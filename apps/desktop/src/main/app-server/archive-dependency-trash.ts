import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { getMainLogger } from "../log";
import { isProcessAlive } from "../profile";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";

const log = getMainLogger("pwragent:archive-dependency-trash");
const ENTRY_OWNER = /^([1-9]\d*)-(?:[a-zA-Z0-9]{6}|[0-9a-f-]{36})$/;
const MAX_PARKED_CHECKOUTS = 32;

/** Owns ignored dependencies once archive crosses its destructive boundary. */
export class ArchiveDependencyTrash {
  private readonly pending = new Set<string>();
  private readonly purges = new PerKeyAsyncLock();
  private parking = 0;

  constructor(private readonly root: string) {}

  async withParking<T>(dependencies: string, remove: (park?: () => void) => Promise<T>): Promise<T> {
    if (this.pending.size + this.parking >= MAX_PARKED_CHECKOUTS) return await remove();
    this.parking++;
    try {
      let entry: string;
      try {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        entry = await mkdtemp(path.join(this.root, `${process.pid}-`));
      } catch (error) {
        log.debug("archive dependency trash unavailable", { error: String(error) });
        return await remove();
      }
      let parked = false;
      try {
        return await remove(() => {
          // The Git spawn hook calls this synchronously after admission. A
          // cross-volume checkout falls back to Git's in-place removal.
          try { renameSync(dependencies, path.join(entry, "node_modules")); }
          catch (error) {
            log.debug("archive dependencies kept in checkout for Git removal", { error: String(error) });
            return;
          }
          parked = true;
        });
      } finally {
        if (parked) this.pending.add(entry);
        else await rmdir(entry).catch(() => {});
      }
    } finally {
      this.parking--;
    }
  }

  async purgeWhenIdle(isIdle: () => boolean): Promise<void> {
    await this.purges.run(this.root, async () => {
      if (!isIdle()) return;
      await this.recover();
      for (const entry of this.pending) {
        if (!isIdle()) return;
        try {
          await rm(entry, { recursive: true, force: true, maxRetries: 2 });
          this.pending.delete(entry);
        } catch (error) {
          log.warn("archive dependency trash purge failed", { entry, error: String(error) });
        }
      }
    });
  }

  private async recover(): Promise<void> {
    try {
      for (const entry of await readdir(this.root, { withFileTypes: true })) {
        const owner = ENTRY_OWNER.exec(entry.name);
        if (!entry.isDirectory() || !owner || isProcessAlive(Number(owner[1]))) continue;
        // Claim before purging so two instances recovering a dead owner's
        // entry cannot traverse its tree together.
        const claimed = path.join(this.root, `${process.pid}-${randomUUID()}`);
        try { await rename(path.join(this.root, entry.name), claimed); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        this.pending.add(claimed);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("archive dependency trash recovery failed", { error: String(error) });
    }
  }
}
