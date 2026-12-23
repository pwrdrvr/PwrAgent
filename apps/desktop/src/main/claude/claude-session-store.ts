import type { ClaudeChecklistDeltaRecord } from "./claude-checklist";
import type { ClaudeUsageTotals } from "./claude-usage";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import type {
  AppServerThreadEntry,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type { ClaudeSessionMetadataStorage } from "@pwragent/owner-core/claude-profile-storage";
import { createClaudeSessionMetadataStorage } from "../storage/desktop-claude-profile-storage";
import { persistTranscriptEntryImages } from "../transcript-images";
import {
  ClaudeTranscriptCache,
  ClaudeTranscriptHistory,
  type ClaudeHistoryLine,
  type ClaudeTruncationRecord,
  type ClaudeTruncationUndoRecord,
  type ClaudeTurnEndRecord,
} from "./claude-transcript-history";

export type { ClaudeTurnEndRecord } from "./claude-transcript-history";

/** Not a thread id, so list() never reads it as session metadata. */
const RATE_LIMITS_FILE = "rate-limits.json";
const sessionWrites = new Map<string, {
  writers: number;
  ready: Promise<() => Promise<void>>;
  closing?: Promise<void>;
}>();
const metadataWrites = new Map<string, Promise<void>>();

async function replaceSessionSidecar(temporary: string, destination: string): Promise<void> {
  // On Windows, even a Node read handle that shares delete access can block
  // replacement of the destination. Give short-lived readers time to close.
  for (let wait = 5; ; wait *= 2) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM" || wait > 80) throw error;
      await delay(wait);
    }
  }
}

export type ClaudeSession = {
  thread: AppServerThreadSummary;
  cwd: string;
  /** Set only after the SDK confirms initialization; used by query({ resume }). */
  sdkSessionId?: string;
  /** Claude cleared the conversation. Only a later init can name a resumable session. */
  awaitingResetInit?: true;
  /** Past reset sessions for SDK sub-agent transcript reads, newest first. */
  resetSessionIds?: string[];
  /**
   * The folder whose Claude project holds `sdkSessionId`'s file, when the
   * thread has since moved to another cwd. Claude keeps a resumed session's
   * file where it was created. Absent means `cwd`.
   */
  sdkSessionDir?: string;
  /**
   * A fork's source session. Its first query resumes there with
   * `forkSession`, and the session Claude creates becomes `sdkSessionId`.
   */
  forkFromSdkSessionId?: string;
  /**
   * A thread PwrAgent runs for its own work, such as a task monitor. Held in
   * memory only, never listed, and never written to disk.
   */
  ephemeral?: boolean;
  /** At most one native title request, including failed requests, across restarts. */
  titleGenerationAttempted?: boolean;
  modelUsage?: ClaudeUsageTotals;
  contextWindow?: { usedTokens: number; modelContextWindow: number };
  /**
   * The SDK entry the next query resumes at, set by a rewind. Claude drops
   * every later entry from the conversation it continues, and keeps them in
   * the session file as another branch. Cleared once a query resumes there.
   */
  resumeSessionAt?: string;
  /** Each rewind, oldest first. */
  rewinds?: ClaudeRewindRecord[];
  /**
   * Each time the thread continued in a new Claude session because Claude
   * Code had deleted the one it resumed, oldest first.
   */
  sessionRestarts?: { at: number; previousSdkSessionId: string }[];
  /**
   * The next query opens with PwrAgent's record of the earlier conversation.
   * Cleared once Claude confirms the new session.
   */
  primerPending?: boolean;
};

export type ClaudeRewindRecord = {
  /** The rewind's id in the thread's rewind log. Absent before undo. */
  id?: string;
  at: number;
  /** The desktop turn the rewind removed, with every later turn. */
  beforeTurnId: string;
  /** The SDK session that holds the removed turns. */
  sdkSessionId: string;
  /** The last entry of the removed branch, where an undo would resume. */
  removedLeafUuid?: string;
  restoredFiles?: string[];
  /** The history line that dropped the removed turns. */
  truncationId?: string;
  /**
   * What the rewind left the session at. Until the next turn changes it,
   * the rewind can be undone.
   */
  after?: { sdkSessionId?: string; resumeSessionAt?: string };
  /** What the rewind cleared, which an undo puts back. */
  before?: { resumeSessionAt?: string; modelUsage?: ClaudeUsageTotals; contextWindow?: ClaudeSession["contextWindow"] };
  /** The restored files' earlier contents, kept for an undo. */
  fileBackup?: boolean;
  undoneAt?: number;
};

export type ClaudeRateLimitsRecord = {
  limits: BackendRateLimitSummary[];
  /** Hash of the account the limits describe; never the account's own identifiers. */
  account?: string;
  /** When Claude last reported these limits. Absent from files before it was recorded. */
  observedAt?: number;
  /** The account's subscription, as Claude names it (`max`, `pro`). */
  plan?: string;
};

/** The latest unsaved revision of each row, and how each of their turns ended. */
type UnsavedHistory = {
  entries: Map<string, AppServerThreadEntry>;
  turnEnds: Map<string, ClaudeTurnEndRecord>;
  /** The cached history that shows these, except the ones held since. */
  shownIn?: ClaudeTranscriptHistory;
  /** Can name some that were saved or replaced meanwhile. */
  since: (AppServerThreadEntry | ClaudeTurnEndRecord)[];
};

/**
 * PwrAgent-owned metadata and append-only history. No transcript is stored in
 * SQLite, and no Claude authentication or provider-owned files are inspected.
 */
export class ClaudeSessionStore {
  /** Ephemeral sessions and their entries, by thread id. */
  private readonly memory = new Map<string, { session: string; history: ClaudeTranscriptHistory }>();
  private readonly history = new ClaudeTranscriptCache();
  /** Ended ephemeral threads. A late write for one must not create a file. */
  private readonly forgotten = new Set<string>();
  /**
   * What a failed write left out of a thread's history. Reads include it, and
   * the thread's next write saves it.
   */
  private readonly unsaved = new Map<string, UnsavedHistory>();
  /** Each thread's last history write. Settles, never rejects. */
  private readonly writing = new Map<string, Promise<void>>();
  /** Histories known to end with a whole line. */
  private readonly whole = new Set<string>();
  private readonly mutationContext = new AsyncLocalStorage<{ id: string; active: boolean }>();

  private readonly metadata: ClaudeSessionMetadataStorage<ClaudeSession>;

  constructor(
    private readonly root: string,
    private readonly imageRoot = path.join(root, "images"),
  ) {
    this.metadata = createClaudeSessionMetadataStorage<ClaudeSession>(root);
  }

  /** Starts holding an ephemeral session in memory. */
  holdEphemeral(session: ClaudeSession): void {
    this.memory.set(session.thread.id, { session: JSON.stringify({ ...session, ephemeral: true }), history: new ClaudeTranscriptHistory() });
  }

  /** Drops an ephemeral session. A later save or append for it does nothing. */
  forgetEphemeral(id: string): void {
    if (!this.memory.delete(id)) return;
    this.forgotten.add(id);
    // Late writes land within seconds of the end; recent ids are enough.
    if (this.forgotten.size > 256) this.forgotten.delete(this.forgotten.values().next().value!);
  }

  /** Whether an ephemeral session was dropped. Its late writes do nothing, and a read fails. */
  isForgotten(id: string): boolean {
    return this.forgotten.has(id);
  }

  private file(id: string, suffix: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid Claude thread id.");
    return path.join(this.root, `${id}.${suffix}`);
  }

  /** One thread mutation across profile-sharing instances. Contention fails
   * closed. The directory lock works even when
   * metadata is absent and is released after the complete read/check/write. */
  async withMutation<T>(id: string, work: () => Promise<T>): Promise<T> {
    const file = this.file(id, "json");
    const current = this.mutationContext.getStore();
    if ((current?.id === id && current.active) || this.memory.has(id)) return await work();
    const release = await this.acquireMutationLock(file);
    const scope = { id, active: true };
    try { return await this.mutationContext.run(scope, work); }
    finally { scope.active = false; await release(); }
  }

  private async acquireMutationLock(file: string): Promise<() => Promise<void>> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    try { return await lock(file, { realpath: false, retries: 0, stale: 60_000, update: 10_000 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
        throw new Error("Claude thread is being changed in another PwrAgent instance. Try again when it finishes.", { cause: error });
      }
      throw error;
    }
  }

  /** Concurrent publishers in this process share admission until all writes
   * finish, preserving image-publication coalescing across store objects. */
  private async withWrite<T>(id: string, work: () => Promise<T>): Promise<T> {
    const current = this.mutationContext.getStore();
    if (current?.id === id && current.active) return await work();
    const file = path.resolve(this.file(id, "json"));
    let admission = sessionWrites.get(file);
    if (!admission || admission.closing) {
      const closing = admission?.closing;
      admission = { writers: 0, ready: closing
        ? closing.then(async () => await this.acquireMutationLock(file))
        : this.acquireMutationLock(file) };
      sessionWrites.set(file, admission);
    }
    admission.writers += 1;
    const scope = { id, active: true };
    let release: (() => Promise<void>) | undefined;
    try {
      release = await admission.ready;
      return await this.mutationContext.run(scope, work);
    } finally {
      scope.active = false;
      if (--admission.writers === 0) {
        admission.closing = release?.() ?? Promise.resolve();
        try { await admission.closing; }
        finally { if (sessionWrites.get(file) === admission) sessionWrites.delete(file); }
      }
    }
  }

  /** Read and replace a sidecar in order across local stores. Keep the shared
   * file lock through the whole update, including any Windows rename backoff. */
  async withMetadataMutation<T>(id: string, work: () => Promise<T>): Promise<T> {
    const current = this.mutationContext.getStore();
    if (current?.id === id && current.active) return await work();
    const file = path.resolve(this.file(id, "json"));
    const previous = metadataWrites.get(file);
    const run = async () => {
      await previous;
      return await work();
    };
    const result = this.memory.has(id) ? run() : this.withWrite(id, run);
    const settled = result.then(() => {}, () => {});
    metadataWrites.set(file, settled);
    try { return await result; }
    finally { if (metadataWrites.get(file) === settled) metadataWrites.delete(file); }
  }

  async read(id: string): Promise<ClaudeSession> {
    const held = this.memory.get(id);
    if (held) return JSON.parse(held.session) as ClaudeSession;
    return await this.metadata.read(id);
  }

  /** Point lookup with the same durable membership as list(). */
  async readListedSession(id: string): Promise<ClaudeSession | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    try {
      return await this.metadata.read(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(session: ClaudeSession): Promise<void> {
    if (session.ephemeral) {
      const held = this.memory.get(session.thread.id);
      if (held) held.session = JSON.stringify(session);
      return;
    }
    await this.withMetadataMutation(session.thread.id, async () => {
      const destination = this.file(session.thread.id, "json");
      const temporary = `${destination}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(session), { mode: 0o600 });
        await replaceSessionSidecar(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    });
  }

  /** Account-wide limits last reported by Claude, so a restart does not start blank. */
  async readRateLimits(): Promise<ClaudeRateLimitsRecord> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(path.join(this.root, RATE_LIMITS_FILE), "utf8"));
    } catch {
      return { limits: [] };
    }
    // The first release wrote a bare array, with no account.
    const record = Array.isArray(value) ? { limits: value } : value;
    if (!record || typeof record !== "object" || !("limits" in record) || !Array.isArray(record.limits)) {
      return { limits: [] };
    }
    const finite = (number: unknown): number is number => typeof number === "number" && Number.isFinite(number);
    const limits = record.limits.flatMap((limit: unknown): BackendRateLimitSummary[] => {
      if (!limit || typeof limit !== "object" || !("name" in limit) || !("limitId" in limit)
        || typeof limit.name !== "string" || typeof limit.limitId !== "string") return [];
      const { usedPercent, resetAt, ...row } = limit as BackendRateLimitSummary;
      // A meter without a reading draws nothing; a reset without a time is no reset.
      if (usedPercent !== undefined && !finite(usedPercent)) return [];
      return [{
        ...row,
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(finite(resetAt) ? { resetAt } : {}),
      }];
    });
    const account = "account" in record && typeof record.account === "string" ? record.account : undefined;
    const observedAt = "observedAt" in record && finite(record.observedAt) ? record.observedAt : undefined;
    const plan = "plan" in record && typeof record.plan === "string" && record.plan ? record.plan : undefined;
    return {
      limits,
      ...(account ? { account } : {}),
      ...(observedAt !== undefined ? { observedAt } : {}),
      ...(plan ? { plan } : {}),
    };
  }

  async saveRateLimits(
    limits: BackendRateLimitSummary[],
    account?: string,
    reading: Pick<ClaudeRateLimitsRecord, "observedAt" | "plan"> = {},
  ): Promise<void> {
    const destination = path.join(this.root, RATE_LIMITS_FILE);
    if (limits.length === 0) {
      await rm(destination, { force: true });
      return;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    const record: ClaudeRateLimitsRecord = {
      limits,
      ...(account ? { account } : {}),
      ...(reading.observedAt !== undefined ? { observedAt: reading.observedAt } : {}),
      ...(reading.plan ? { plan: reading.plan } : {}),
    };
    try {
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /**
   * Moves whenever a session file is created, replaced or removed: every write
   * here renames a temporary file into the directory. Archive cleanup uses it
   * to notice a writer outside this process without rereading every session.
   */
  async changeToken(): Promise<string> {
    return await this.metadata.changeToken();
  }

  async list(options: { requireComplete?: boolean } = {}): Promise<ClaudeSession[]> {
    return await this.metadata.list(options);
  }

  /** Delete only PwrAgent's files. Metadata goes last so failed cleanup is retried. */
  async delete(id: string): Promise<void> {
    await this.withMutation(id, async () => {
      const metadata = this.file(id, "json");
      await rm(this.file(id, "jsonl"), { force: true });
      this.unsaved.delete(id);
      this.whole.delete(id);
      await rm(this.rewindBackupDirectory(id), { recursive: true, force: true });
      await rm(path.join(this.imageRoot, id), { recursive: true, force: true });
      await rm(metadata, { force: true });
    });
  }

  /**
   * Append entries, then `turnEnd` when given, in one write. A turn end
   * gives every entry of its turn the turn's final status.
   */
  async append(
    id: string, entries: AppServerThreadEntry[],
    turnEnd?: Omit<ClaudeTurnEndRecord, "type" | "createdAt">,
  ): Promise<void> {
    if ((entries.length === 0 && !turnEnd) || this.forgotten.has(id)) return;
    const record: ClaudeTurnEndRecord[] = turnEnd ? [{ type: "pwragent_turn_end", ...turnEnd, createdAt: Date.now() }] : [];
    const held = this.memory.get(id);
    if (held) {
      held.history.apply([...entries, ...record].map((line) => JSON.parse(JSON.stringify(line)) as ClaudeHistoryLine));
      return;
    }
    await this.withWrite(id, async () => {
      await this.appendLines(id, [...await this.persistImages(id, entries), ...record]);
    });
  }

  /**
   * Keep entries, and the turn end when given, that a failed append could not
   * save. The operator still sees them, and they are saved once there is room.
   */
  holdUnsaved(
    id: string, entries: AppServerThreadEntry[],
    turnEnd?: Omit<ClaudeTurnEndRecord, "type" | "createdAt">,
  ): void {
    if (this.forgotten.has(id) || this.memory.has(id)) return;
    const held: UnsavedHistory = this.unsaved.get(id) ?? { entries: new Map(), turnEnds: new Map(), since: [] };
    // The caller goes on changing its rows.
    for (const entry of structuredClone(entries)) {
      held.entries.set(entry.id, entry);
      held.since.push(entry);
    }
    if (turnEnd) {
      const end: ClaudeTurnEndRecord = { type: "pwragent_turn_end", ...turnEnd, createdAt: Date.now() };
      held.turnEnds.set(end.turnId, end);
      held.since.push(end);
    }
    this.unsaved.set(id, held);
  }

  /** Last attempt before the process ends. Returns the threads still unsaved. */
  async saveAllUnsaved(): Promise<string[]> {
    const ids = [...this.unsaved.keys()];
    await Promise.allSettled(ids.map((id) => this.withWrite(id, () => this.appendLines(id, []))));
    return ids.filter((id) => this.unsaved.has(id));
  }

  private async persistImages(id: string, entries: AppServerThreadEntry[]): Promise<AppServerThreadEntry[]> {
    return await persistTranscriptEntryImages(entries, path.join(this.imageRoot, id));
  }

  /**
   * Append lines after anything still unsaved. Writes take turns: a full disk
   * can cut one off mid-line, and the next must not join it.
   */
  private async appendLines(id: string, lines: ClaudeHistoryLine[]): Promise<void> {
    const previous = this.writing.get(id);
    const write = (async () => {
      await previous;
      await this.saveUnsaved(id);
      if (lines.length > 0) await this.writeLines(id, lines);
    })();
    const settled = write.then(() => {}, () => {});
    this.writing.set(id, settled);
    try { await write; }
    finally { if (this.writing.get(id) === settled) this.writing.delete(id); }
  }

  /** One row at a time, so finding the disk still full does not write them all again. */
  private async saveUnsaved(id: string): Promise<void> {
    const held = this.unsaved.get(id);
    if (!held) return;
    for (const entry of [...held.entries.values()]) {
      const saved = await this.persistImages(id, [entry]).catch((error: NodeJS.ErrnoException) => {
        // An image that is gone must not keep the thread from saving again.
        if (error.code === "ENOENT") return [entry];
        throw error;
      });
      await this.writeLines(id, saved);
      // A newer revision may have been held during the write.
      if (held.entries.get(entry.id) === entry) held.entries.delete(entry.id);
    }
    for (const end of [...held.turnEnds.values()]) {
      await this.writeLines(id, [end]);
      if (held.turnEnds.get(end.turnId) === end) held.turnEnds.delete(end.turnId);
    }
    if (!held.entries.size && !held.turnEnds.size && this.unsaved.get(id) === held) this.unsaved.delete(id);
  }

  private async writeLines(id: string, lines: ClaudeHistoryLine[]): Promise<void> {
    const file = this.file(id, "jsonl");
    const torn = !this.whole.has(id) && await endsMidLine(file);
    this.whole.delete(id);
    await appendFile(file, `${torn ? "\n" : ""}${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { mode: 0o600 });
    this.whole.add(id);
  }

  async appendChecklistDelta(id: string, delta: ClaudeChecklistDeltaRecord): Promise<void> {
    if (this.forgotten.has(id)) return;
    const held = this.memory.get(id);
    if (held) {
      held.history.apply([structuredClone(delta)]);
      return;
    }
    await this.withWrite(id, () => this.appendLines(id, [delta]));
  }

  /** Drop `beforeEntryId` and every entry recorded after it; returns the truncation's id. */
  async truncate(id: string, beforeEntryId: string): Promise<string> {
    const record: ClaudeTruncationRecord = {
      type: "pwragent_truncation", id: `truncation:${randomUUID()}`, beforeEntryId, createdAt: Date.now(),
    };
    await this.withWrite(id, () => this.appendLines(id, [record]));
    return record.id;
  }

  /**
   * Whether `truncationId` can still be undone: it is in effect, and no
   * entry was recorded after it. A later entry belongs to the conversation
   * the truncation left, which an undo would interleave with the old one.
   */
  async canUndoTruncation(id: string, truncationId: string): Promise<boolean> {
    let found = false;
    const undone = new Set<string>();
    const unsaved = this.unsaved.get(id)?.entries.values() ?? [];
    for (const line of [...await this.lines(id), ...unsaved]) {
      if (line.type === "pwragent_truncation_undo") {
        undone.add(line.truncationId);
      } else if (line.type === "pwragent_turn_end") {
        // Ends a turn recorded before the truncation; it adds no entry.
        continue;
      } else if (line.type === "pwragent_truncation") {
        if (line.id === truncationId) found = true;
      } else if (found) {
        return false;
      }
    }
    return found && !undone.has(truncationId);
  }

  /** Put back the entries `truncationId` dropped. */
  async undoTruncation(id: string, truncationId: string): Promise<void> {
    const record: ClaudeTruncationUndoRecord = {
      type: "pwragent_truncation_undo", truncationId, createdAt: Date.now(),
    };
    await this.withWrite(id, () => this.appendLines(id, [record]));
  }

  /**
   * A directory for the files a rewind restored, as they were before it.
   * PwrAgent owns it, beside the thread's history.
   */
  rewindBackupDirectory(id: string, rewindId?: string): string {
    if (rewindId !== undefined && !/^[0-9a-f-]{36}$/i.test(rewindId)) throw new Error("Invalid rewind id.");
    const directory = path.join(path.dirname(this.file(id, "json")), "rewind-backups", id);
    return rewindId === undefined ? directory : path.join(directory, rewindId);
  }

  private async lines(id: string): Promise<ClaudeHistoryLine[]> {
    let text: string;
    try {
      text = await readFile(this.file(id, "jsonl"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return text.split("\n").filter(Boolean).flatMap((line) => {
      // appendFile is not atomic: a crash can leave a torn final line.
      // Skip it rather than make the whole transcript unreadable.
      try { return [JSON.parse(line) as ClaudeHistoryLine]; }
      catch { return []; }
    });
  }

  async transcript(id: string): Promise<ClaudeTranscriptHistory> {
    const held = this.memory.get(id);
    if (held) return held.history;
    for (;;) {
      const history = await this.history.read(this.file(id, "jsonl"));
      const unsaved = this.unsaved.get(id);
      if (!unsaved) return history;
      // This write may have put these rows, and newer ones, in the file already.
      const writing = this.writing.get(id);
      if (writing) {
        await writing;
        continue;
      }
      // Saving these later reads the same rows again, which changes nothing.
      history.apply(unsaved.shownIn !== history ? [...unsaved.entries.values(), ...unsaved.turnEnds.values()]
        : unsaved.since.filter((line) => (line.type === "pwragent_turn_end"
          ? unsaved.turnEnds.get(line.turnId) : unsaved.entries.get(line.id)) === line));
      unsaved.shownIn = history;
      unsaved.since = [];
      return history;
    }
  }

  async entries(id: string): Promise<AppServerThreadEntry[]> {
    return (await this.transcript(id)).entries();
  }
}

/** Whether a write was cut off, by a full disk or a crash, before its last line ended. */
async function endsMidLine(file: string): Promise<boolean> {
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return false;
  try {
    const { size } = await handle.stat();
    return size > 0 && (await handle.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}
