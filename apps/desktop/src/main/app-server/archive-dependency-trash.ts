import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getMainLogger } from "../log";
import { isProcessAlive } from "../profile";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { worktreeDirectoryIdentitySync, type CheckoutIdentity } from "./worktree-maintenance-registration";

const log = getMainLogger("pwragent:archive-dependency-trash");
const ENTRY_NAME = /^(parked|ready)-([1-9]\d*)-([0-9a-f]{16})-(?:[a-zA-Z0-9]{6}|[0-9a-f-]{36})$/;
const MAX_PARKED_CHECKOUTS = 48;
/** Start draining confirmed `ready-*` entries once a large batch accumulates
 * enough parked trees, so batches past 32 checkouts never fall back to
 * synchronous `node_modules` deletion under Git's repository removal lock. */
const BACKGROUND_DRAIN_HIGH_WATER = 16;
const BACKGROUND_DRAIN_LOW_WATER = 4;
const BACKGROUND_DRAIN_CONCURRENCY = 2;
const CHECKOUT_RECORD = "checkout.json";
const execFileAsync = promisify(execFile);

type ParkedCheckout = Pick<CheckoutIdentity, "worktreePath" | "checkoutIdentity">;

async function readMacProcessStart(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
      timeout: 3_000,
    });
    const start = stdout.trim();
    return start ? createHash("sha256").update(start).digest("hex").slice(0, 16) : undefined;
  } catch {
    return undefined;
  }
}

async function clearParkingRecord(entry: string): Promise<void> {
  await unlink(path.join(entry, CHECKOUT_RECORD)).catch(() => {});
  await rmdir(entry).catch(() => {});
}

function restoreDependencies(entry: string, checkout: ParkedCheckout): void {
  const parked = path.join(entry, "node_modules");
  if (!lstatSync(parked, { throwIfNoEntry: false })) return;
  const dependencies = path.join(checkout.worktreePath, "node_modules");
  if (worktreeDirectoryIdentitySync(checkout.worktreePath) !== checkout.checkoutIdentity
    || lstatSync(dependencies, { throwIfNoEntry: false })) {
    throw new Error("The original checkout is unavailable or already has dependencies.");
  }
  renameSync(parked, dependencies);
}

/** Parks ignored dependencies provisionally until Git confirms removal. */
export class ArchiveDependencyTrash {
  private readonly pending = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly purges = new PerKeyAsyncLock();
  private backgroundDrain?: Promise<void>;
  private parking = 0;
  private processStart?: string;

  constructor(
    private readonly root: string,
    private readonly readProcessStart = readMacProcessStart,
  ) {}

  async withParking<T>(checkout: ParkedCheckout, remove: (park?: () => void) => Promise<T>): Promise<T> {
    if (this.pending.size + this.deleting.size + this.parking >= MAX_PARKED_CHECKOUTS) return await remove();
    this.parking++;
    try {
      const processStart = this.processStart ??= await this.readProcessStart(process.pid);
      if (!processStart) return await remove();
      let entry: string | undefined;
      try {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        entry = await mkdtemp(path.join(this.root, `parked-${process.pid}-${processStart}-`));
        await writeFile(path.join(entry, CHECKOUT_RECORD), JSON.stringify({
          worktreePath: checkout.worktreePath,
          checkoutIdentity: checkout.checkoutIdentity,
        }), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (entry) await clearParkingRecord(entry);
        log.debug("archive dependency trash unavailable", { error: String(error) });
        return await remove();
      }
      let parked = false;
      let removed = false;
      try {
        const result = await remove(() => {
          // The Git spawn hook calls this synchronously after admission. A
          // cross-volume checkout falls back to Git's in-place removal.
          const dependencies = path.join(checkout.worktreePath, "node_modules");
          try {
            if (path.basename(realpathSync.native(dependencies)) !== "node_modules") return;
            renameSync(dependencies, path.join(entry, "node_modules"));
          } catch (error) {
            log.debug("archive dependencies kept in checkout for Git removal", { error: String(error) });
            return;
          }
          parked = true;
        });
        removed = true;
        return result;
      } finally {
        if (parked) await this.finishParking(entry, checkout, removed);
        else await clearParkingRecord(entry);
      }
    } finally {
      this.parking--;
    }
  }

  private async finishParking(entry: string, checkout: ParkedCheckout, removed: boolean): Promise<void> {
    try {
      if (removed && !lstatSync(checkout.worktreePath, { throwIfNoEntry: false })) {
        const ready = path.join(this.root, path.basename(entry).replace(/^parked-/, "ready-"));
        await rename(entry, ready);
        this.pending.add(ready);
        if (this.pending.size >= BACKGROUND_DRAIN_HIGH_WATER) this.scheduleBackgroundDrain();
      } else {
        restoreDependencies(entry, checkout);
        await clearParkingRecord(entry);
      }
    } catch (error) {
      log.warn("archive dependencies retained in trash", { entry, worktreePath: checkout.worktreePath, error: String(error) });
    }
  }

  private scheduleBackgroundDrain(): void {
    if (this.backgroundDrain) return;
    let drained = false;
    this.backgroundDrain = (async () => {
      const failed = new Set<string>();
      const worker = async () => {
        while (this.pending.size > BACKGROUND_DRAIN_LOW_WATER) {
          const entry = this.takeNextReady(failed);
          if (!entry) return;
          if (await this.deleteReadyEntry(entry)) drained = true;
          else failed.add(entry);
        }
      };
      await Promise.all(Array.from({ length: BACKGROUND_DRAIN_CONCURRENCY }, () => worker()));
    })().finally(() => {
      this.backgroundDrain = undefined;
      if (drained && this.pending.size >= BACKGROUND_DRAIN_HIGH_WATER) this.scheduleBackgroundDrain();
    });
  }

  private takeNextReady(skip?: ReadonlySet<string>): string | undefined {
    for (const candidate of this.pending) {
      if (skip?.has(candidate)) continue;
      this.pending.delete(candidate);
      this.deleting.add(candidate);
      return candidate;
    }
    return undefined;
  }

  private async deleteReadyEntry(entry: string): Promise<boolean> {
    try {
      await rm(entry, { recursive: true, force: true, maxRetries: 2 });
      return true;
    } catch (error) {
      this.pending.add(entry);
      log.warn("archive dependency trash purge failed", { entry, error: String(error) });
      return false;
    } finally {
      this.deleting.delete(entry);
    }
  }

  async purgeWhenIdle(isIdle: () => boolean): Promise<void> {
    await this.purges.run(this.root, async () => {
      while (this.backgroundDrain) {
        if (!isIdle()) return;
        await this.backgroundDrain;
      }
      if (!isIdle()) return;
      await this.recover();
      for (const entry of [...this.pending]) {
        if (!isIdle()) return;
        if (!this.pending.delete(entry)) continue;
        this.deleting.add(entry);
        await this.deleteReadyEntry(entry);
      }
    });
  }

  private async recover(): Promise<void> {
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      const processStart = this.processStart ??= await this.readProcessStart(process.pid);
      if (!processStart) return;
      const starts = new Map<number, string | undefined>([[process.pid, processStart]]);
      for (const entry of entries) {
        const owner = ENTRY_NAME.exec(entry.name);
        if (!entry.isDirectory() || !owner) continue;
        const [, state, rawPid, previousStart] = owner;
        const pid = Number(rawPid);
        if (isProcessAlive(pid)) {
          if (!starts.has(pid)) starts.set(pid, await this.readProcessStart(pid));
          const start = starts.get(pid);
          // An unreadable live process is ambiguous. Leave its entry in place.
          if (!start || start === previousStart) continue;
        }

        const claimed = path.join(this.root, `${state}-${process.pid}-${processStart}-${randomUUID()}`);
        try { await rename(path.join(this.root, entry.name), claimed); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (state === "ready") this.pending.add(claimed);
        else await this.recoverParking(claimed);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("archive dependency trash recovery failed", { error: String(error) });
    }
  }

  private async recoverParking(entry: string): Promise<void> {
    try {
      if (lstatSync(path.join(entry, "node_modules"), { throwIfNoEntry: false })) {
        const checkout = JSON.parse(await readFile(path.join(entry, CHECKOUT_RECORD), "utf8")) as Partial<ParkedCheckout>;
        if (typeof checkout?.worktreePath !== "string" || !path.isAbsolute(checkout.worktreePath)
          || typeof checkout.checkoutIdentity !== "string") throw new Error("Invalid archived checkout record.");
        restoreDependencies(entry, { worktreePath: checkout.worktreePath, checkoutIdentity: checkout.checkoutIdentity });
      }
      await clearParkingRecord(entry);
    } catch (error) {
      log.warn("unconfirmed archive dependencies retained in trash", { entry, error: String(error) });
    }
  }
}
