import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { compactAcpRolloutUpdate } from "./acp-file-diff-window.js";
import {
  ACP_WORKSPACE_HANDOFF_RECORD, acpWorkspaceHistory, mergeAcpSyntheticHistory, prependAcpWorkspaceHistory,
} from "./acp-workspace-history.js";
import {
  type AcpBackendId,
  type AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpSessionReplayNormalizer,
  type AcpReplayKit,
  acpSessionReplayNormalizerOptions,
  appendAcpTranscriptChunk,
  isAcpResponseCompletedUpdateKind,
  isAcpSessionMetadataUpdateKind,
  isAcpUsageUpdateKind,
  isAcpUserBoilerplateMessage,
  isGrokTransientUpdateKind,
  readAcpContentText,
  readAcpStreamStartMs,
  readAcpToolCallId,
  readAcpTopicTitle,
} from "./acp-session-normalizer.js";

export type AcpRolloutRecord = {
  type: "update";
  receivedAt: number;
  update: Record<string, unknown>;
  clientTerminalSnapshot?: true;
};

export type AcpRolloutStoreAppendParams = {
  backendId: AcpBackendId;
  sessionId: string;
  receivedAt: number;
  update: Record<string, unknown>;
  clientTerminalSnapshot?: true;
};

type ChunkBuffer = {
  backendId: AcpBackendId;
  receivedAt: number;
  sessionId: string;
  update: Record<string, unknown>;
  text: string;
};

const CHUNK_FLUSH_TEXT_LENGTH = 2_048;
const PWRAGENT_SYNTHETIC_UPDATE_META_KEY = "pwragentSynthetic";
export const ACP_CLIENT_TERMINAL_SNAPSHOT = "pwragentClientTerminalSnapshot";
const ANTIGRAVITY_PROVIDER_HISTORY = "pwragentAntigravityProviderHistory";
const LEGACY_BACKEND_PATH_PREFIX = "acp_3A";
const COLLISION_SAFE_CURRENT_BACKEND_PATH_SUFFIX = "__current";

export function isPwrAgentSyntheticAcpUpdate(
  update: Record<string, unknown>,
): boolean {
  const meta = update._meta;
  return Boolean(
    meta
    && typeof meta === "object"
    && !Array.isArray(meta)
    && (meta as Record<string, unknown>)[PWRAGENT_SYNTHETIC_UPDATE_META_KEY] === true,
  );
}

export function usesAntigravityProviderHistory(update: Record<string, unknown>): boolean {
  return update[ANTIGRAVITY_PROVIDER_HISTORY] === true
    || readKind(update) === "pwragent_antigravity_prompt_identity";
}

export function isAcpClientTerminalSnapshot(record: Pick<AcpRolloutRecord, "clientTerminalSnapshot" | "update">): boolean {
  return record.clientTerminalSnapshot === true || record.update[ACP_CLIENT_TERMINAL_SNAPSHOT] === true;
}

/** The CLI owns these ACP frames. Keep the original local input, lifecycle,
 * and synthetic updates. Client terminal snapshots are retained independently. */
export function retainAntigravityHistoryUpdate(update: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isPwrAgentSyntheticAcpUpdate(update)) return update;
  const kind = readKind(update);
  switch (kind) {
    case "pwragent_user_prompt":
    case "pwragent_steered_user_prompt":
      return { ...update, [ANTIGRAVITY_PROVIDER_HISTORY]: true };
    case "turn_finished": {
      if (update.stopReason === "cancelled") return update;
      const { outputText: _outputText, output_text: _outputTextLegacy, ...metadata } = update;
      return typeof _outputText === "string" && _outputText.length > 0
        ? { ...metadata, pwragentHadAssistantOutput: true }
        : metadata;
    }
    default:
      // New provider frame kinds remain provider-owned. Keep only records
      // written by PwrAgent and the lifecycle metadata handled above.
      return kind.startsWith("pwragent_") ? update : undefined;
  }
}

export type AcpRolloutOverlayCut = {
  /** Content-free cut combining file stat, overlay count, and pending chunk revision. */
  cut: string;
  overlays: AcpRolloutRecord[];
  hasProviderOnlyHistory: boolean;
};

type RolloutStat = {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

type RolloutReplayParams = {
  backendId: AcpBackendId;
  sessionId: string;
  /** The session's workspace, which edit diffs name files relative to. */
  cwd?: string;
  workspaceAgentSessionId?: string;
  replayKit?: AcpReplayKit;
};

function isOverlay(record: AcpRolloutRecord): boolean {
  return record.update.kind === ACP_WORKSPACE_HANDOFF_RECORD || isPwrAgentSyntheticAcpUpdate(record.update);
}

function isAntigravityProviderHistoryRecord(record: AcpRolloutRecord): boolean {
  return usesAntigravityProviderHistory(record.update)
    || record.update.pwragentHadAssistantOutput === true;
}

type CachedRolloutRecords = RolloutStat & {
  records: AcpRolloutRecord[];
  overlays?: AcpRolloutRecord[];
  hasProviderOnlyHistory?: boolean;
  tail?: RolloutReplayParams & {
    through: number; bytes: bigint; normalizer: AcpSessionReplayNormalizer; provisional?: string;
  };
};

type PassiveLoad = {
  stat: RolloutStat;
  controller: AbortController;
  readers: number;
  work: Promise<CachedRolloutRecords | undefined>;
};

type CachedArchiveReplay = RolloutStat & {
  replay: Promise<AppServerThreadReplay | undefined>;
};

const MAX_CACHED_ROLLOUT_SESSIONS = 32;
const MAX_CACHED_ARCHIVE_REPLAYS = 4;
const ARCHIVE_REPLAY_CACHE_BYTES = 32n * 1024n * 1024n;
// Incremental replay is disposable. Bound both the input represented by
// normalizers and their number, independently of the parsed record cache.
const MAX_TAIL_REPLAYS = 4;
const MAX_TAIL_RECORDS = 8_192;
const MAX_TAIL_BYTES = 8n * 1024n * 1024n;

/**
 * Bytes `readUpdatesAsync` reads per step. The event loop runs between steps,
 * so a large rollout no longer holds the main process for its whole parse.
 */
export const ACP_ROLLOUT_READ_CHUNK_BYTES = 256 * 1024;

export class AcpRolloutStore {
  private readonly chunkBuffersBySession = new Map<string, Map<string, ChunkBuffer>>();
  private pendingChunkRevision = 0;
  private readonly lastFingerprintsBySession = new Map<string, Map<string, string>>();
  private readonly knownRolloutPaths = new Set<string>();
  private readonly recordCache = new Map<string, CachedRolloutRecords>();
  private readonly passiveLoads = new Map<string, PassiveLoad>();
  private readonly archiveReplayCache = new Map<string, CachedArchiveReplay>();

  constructor(private readonly rootDir: string) {}

  async writeArchiveReplay(params: {
    backendId: AcpBackendId;
    sessionId: string;
    archivedAt: number;
    replay: AppServerThreadReplay;
  }): Promise<void> {
    const file = this.archiveReplayPath(params);
    const temporary = file + "." + randomUUID() + ".tmp";
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(params.replay), { flag: "wx", mode: 0o600, flush: true });
      await fs.promises.rename(temporary, file);
      this.archiveReplayCache.delete(file);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }

  async readArchiveReplay(params: { backendId: AcpBackendId; sessionId: string; archivedAt: number }, passive = false): Promise<AppServerThreadReplay | undefined> {
    const file = this.archiveReplayPath(params, passive);
    const stat = await fs.promises.stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) {
      this.archiveReplayCache.delete(file);
      return undefined;
    }

    const cached = this.archiveReplayCache.get(file);
    this.archiveReplayCache.delete(file);
    if (cached && sameRolloutStat(cached, stat)) {
      this.archiveReplayCache.set(file, cached);
      return cached.replay;
    }

    // Archive snapshots are immutable for a given file version. Sharing the
    // parsed replay also lets transcript pagination reuse its entry index.
    const replay = fs.promises.readFile(file, "utf8")
      .then((data) => JSON.parse(data) as AppServerThreadReplay)
      .catch((error: NodeJS.ErrnoException) => {
        if (this.archiveReplayCache.get(file)?.replay === replay) this.archiveReplayCache.delete(file);
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
    const { ino, size, mtimeNs, ctimeNs } = stat;
    this.archiveReplayCache.set(file, { ino, size, mtimeNs, ctimeNs, replay });
    this.trimArchiveReplayCache();
    return replay;
  }

  async hasArchiveReplay(params: { backendId: AcpBackendId; sessionId: string; archivedAt: number }): Promise<boolean> {
    return await fs.promises.stat(this.archiveReplayPath(params)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
  }

  async deleteArchiveReplay(params: { backendId: AcpBackendId; sessionId: string; archivedAt: number }): Promise<void> {
    const file = this.archiveReplayPath(params);
    await fs.promises.rm(file, { force: true });
    this.archiveReplayCache.delete(file);
  }

  private archiveReplayPath(params: { backendId: AcpBackendId; sessionId: string; archivedAt: number }, passive = false): string {
    return path.join(path.dirname(this.rolloutPath(params.backendId, params.sessionId, passive)), "archive-" + params.archivedAt + ".json");
  }

  private trimArchiveReplayCache(): void {
    let bytes = 0n;
    for (const { size } of this.archiveReplayCache.values()) bytes += size;
    for (const [file, { size }] of this.archiveReplayCache) {
      // Even a large archive can be paged without reparsing it. Retain it
      // alone when it exceeds the shared budget.
      const count = this.archiveReplayCache.size;
      if (count <= MAX_CACHED_ARCHIVE_REPLAYS && (count <= 1 || bytes <= ARCHIVE_REPLAY_CACHE_BYTES)) break;
      this.archiveReplayCache.delete(file);
      bytes -= size;
    }
  }

  appendUpdate(params: AcpRolloutStoreAppendParams): void {
    if (!shouldPersistUpdate(params.update)) {
      return;
    }
    const chunkKey = streamingChunkKey(params);
    if (chunkKey) {
      this.clearSessionFingerprints(params.backendId, params.sessionId);
      this.appendChunk(chunkKey, params);
      return;
    }
    this.flushSession(params.backendId, params.sessionId);
    const duplicateKey = updateDuplicateKey(params);
    if (params.clientTerminalSnapshot) {
      // The terminal binding deduplicates by output and exit state.
      this.writeRecord(params);
      // The snapshot can change tool status between identical provider updates.
      if (duplicateKey) {
        this.lastFingerprintsBySession
          .get(rolloutSessionKey(params.backendId, params.sessionId))
          ?.delete(duplicateKey);
      }
      return;
    }

    const fingerprint = updateFingerprint(params.update);
    if (duplicateKey && fingerprint) {
      const sessionKey = rolloutSessionKey(params.backendId, params.sessionId);
      let sessionFingerprints = this.lastFingerprintsBySession.get(sessionKey);
      if (!sessionFingerprints) {
        sessionFingerprints = new Map();
        this.lastFingerprintsBySession.set(sessionKey, sessionFingerprints);
      }
      const previous = sessionFingerprints.get(duplicateKey);
      if (previous === fingerprint) {
        return;
      }
      sessionFingerprints.set(duplicateKey, fingerprint);
    } else {
      this.clearSessionFingerprints(params.backendId, params.sessionId);
    }

    this.writeRecord(params);
  }

  readUpdates(params: {
    backendId: AcpBackendId;
    sessionId: string;
  }): AcpRolloutRecord[] {
    this.flushSession(params.backendId, params.sessionId);
    const rolloutPath = this.rolloutPath(params.backendId, params.sessionId);
    const stat = statRolloutFile(rolloutPath);
    if (!stat) {
      this.recordCache.delete(rolloutPath);
      this.knownRolloutPaths.delete(rolloutPath);
      return [];
    }
    const cached = this.cachedRecordsFor(rolloutPath, stat);
    if (cached) {
      return [...cached];
    }
    const records = readRolloutRecords(rolloutPath, params.backendId);
    this.setCachedRecords(rolloutPath, { ...stat, records });
    return [...records];
  }

  /**
   * `readUpdates` without blocking: the file is read and parsed a chunk at a
   * time, yielding to the event loop between chunks. A cold open of a large
   * session reads its rollout before the provider's load is sent.
   */
  async readUpdatesAsync(params: {
    backendId: AcpBackendId;
    sessionId: string;
  }): Promise<AcpRolloutRecord[]> {
    this.flushSession(params.backendId, params.sessionId);
    const rolloutPath = this.rolloutPath(params.backendId, params.sessionId);
    const stat = statRolloutFile(rolloutPath);
    if (!stat) {
      this.recordCache.delete(rolloutPath);
      this.knownRolloutPaths.delete(rolloutPath);
      return [];
    }
    const cached = this.cachedRecordsFor(rolloutPath, stat);
    if (cached) {
      return [...cached];
    }
    // Read only the bytes the stat saw, and cache them under that stat: an
    // append made meanwhile changes the file's stat, so the next read or
    // write finds the cache stale.
    const records = await readRolloutRecordsAsync(rolloutPath, stat.size, params.backendId);
    this.setCachedRecords(rolloutPath, { ...stat, records });
    return [...records];
  }

  private cachedRecordsFor(
    rolloutPath: string,
    stat: RolloutStat,
  ): AcpRolloutRecord[] | undefined {
    const cached = this.recordCache.get(rolloutPath);
    return cached && sameRolloutStat(cached, stat) ? cached.records : undefined;
  }

  private formatOverlayCut(
    stat: RolloutStat | undefined,
    overlayCount: number,
    pendingOverlayCount: number,
  ): string {
    const statPart = stat
      ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      : "none";
    const pendingPart = pendingOverlayCount > 0
      ? `p${this.pendingChunkRevision}:${pendingOverlayCount}`
      : "p0";
    return `${statPart}|o${overlayCount}|${pendingPart}`;
  }

  /**
   * Returns only rollout overlays (workspace handoff + synthetic records) and
   * a content-free cut token validated against the rollout file's current stat
   * and any buffered chunks. Avoids copying or scanning full rollout records
   * on repeated warm reads when the file stat is unchanged.
   */
  readOverlayCut(params: {
    backendId: AcpBackendId;
    sessionId: string;
  }): AcpRolloutOverlayCut {
    const { backendId, sessionId } = params;
    const file = this.rolloutPath(backendId, sessionId, true);
    const stat = statRolloutFile(file);
    const buffers = this.chunkBuffersBySession.get(rolloutSessionKey(backendId, sessionId));
    const pending: AcpRolloutRecord[] = [];
    for (const buffer of buffers?.values() ?? []) {
      pending.push({
        type: "update",
        receivedAt: buffer.receivedAt,
        update: compactAcpRolloutUpdate(
          backendId,
          sanitizePersistedUpdate(updateWithText(buffer.update, buffer.text)),
        ),
      });
    }
    const pendingOverlays = pending.filter(isOverlay);
    let cached = this.recordCache.get(file);
    if (!stat) {
      this.recordCache.delete(file);
      this.knownRolloutPaths.delete(file);
      return {
        cut: this.formatOverlayCut(undefined, pendingOverlays.length, pendingOverlays.length),
        overlays: pendingOverlays,
        hasProviderOnlyHistory: pending.some(isAntigravityProviderHistoryRecord),
      };
    }
    if (!cached || !sameRolloutStat(cached, stat)) {
      const records = readRolloutRecords(file, backendId);
      cached = {
        ...stat,
        records,
        overlays: Object.freeze(records.filter(isOverlay)) as AcpRolloutRecord[],
        hasProviderOnlyHistory: records.some(isAntigravityProviderHistoryRecord),
      };
      this.setCachedRecords(file, cached);
    }
    const baseOverlays = cached.overlays
      ?? (cached.overlays = Object.freeze(cached.records.filter(isOverlay)) as AcpRolloutRecord[]);
    const baseProviderOnly = cached.hasProviderOnlyHistory
      ?? (cached.hasProviderOnlyHistory = cached.records.some(isAntigravityProviderHistoryRecord));
    const overlays = pendingOverlays.length > 0 ? baseOverlays.concat(pendingOverlays) : baseOverlays;
    return {
      cut: this.formatOverlayCut(stat, overlays.length, pendingOverlays.length),
      overlays,
      hasProviderOnlyHistory: baseProviderOnly || pending.some(isAntigravityProviderHistoryRecord),
    };
  }

  readReplay(params: RolloutReplayParams): AppServerThreadReplay {
    return this.normalizeReplay(params, this.readUpdates(params));
  }

  // A viewer must not flush a live chunk, migrate a directory or initialize
  // the agent. A warm client needs only local overlays. Defer normalization
  // until the adapter selects the rollout instead of that client.
  async passiveSource(params: RolloutReplayParams, signal: AbortSignal) {
    signal.throwIfAborted();
    const { backendId, sessionId } = params;
    const file = this.rolloutPath(backendId, sessionId, true);
    const stat = statRolloutFile(file);
    const buffers = this.chunkBuffersBySession.get(rolloutSessionKey(backendId, sessionId));
    const pending: AcpRolloutRecord[] = [];
    for (const buffer of buffers?.values() ?? []) {
      pending.push({
        type: "update", receivedAt: buffer.receivedAt,
        update: compactAcpRolloutUpdate(backendId, sanitizePersistedUpdate(updateWithText(buffer.update, buffer.text))),
      });
    }
    let cached = this.recordCache.get(file);
    if (!stat || (cached && !sameRolloutStat(cached, stat))) {
      this.recordCache.delete(file);
      cached = undefined;
    }
    if (stat && !cached) {
      cached = await this.loadPassiveRecords(file, stat, backendId, signal);
      if (!cached) return undefined;
    }
    const records = cached?.records ?? [];
    const length = records.length;
    const overlays = cached?.overlays
      ?? (Object.freeze(records.filter(isOverlay)) as AcpRolloutRecord[]);
    if (cached) cached.overlays = overlays;
    const hasProviderOnlyHistory = cached?.hasProviderOnlyHistory
      ?? records.some(isAntigravityProviderHistoryRecord);
    if (cached) cached.hasProviderOnlyHistory = hasProviderOnlyHistory;
    const pendingOverlays = pending.filter(isOverlay);
    const combinedOverlays = pendingOverlays.length > 0 ? overlays.concat(pendingOverlays) : overlays;
    return {
      overlayCut: this.formatOverlayCut(stat, combinedOverlays.length, pendingOverlays.length),
      overlays: combinedOverlays,
      hasProviderOnlyHistory: hasProviderOnlyHistory || pending.some(isAntigravityProviderHistoryRecord),
      records: () => (pending.length > 0 ? [...records.slice(0, length), ...pending] : records.slice(0, length)),
      replay: () => {
        signal.throwIfAborted();
        if (records.length !== length || pending.length > 1) {
          return this.normalizeReplay(params, [...records.slice(0, length), ...pending]);
        }
        return this.normalizeReplay(params, records, cached, pending[0]);
      },
    };
  }

  // The history layer joins identical requests. Different byte limits,
  // page positions or projections can still depend on one cold file cut.
  private async loadPassiveRecords(file: string, stat: RolloutStat, backend: AcpBackendId, signal: AbortSignal) {
    let load = this.passiveLoads.get(file);
    if (!load || load.controller.signal.aborted || !sameRolloutStat(load.stat, stat)) {
      const controller = new AbortController();
      const work = readRolloutRecordsAsync(file, stat.size, backend, controller.signal).then(records => {
        controller.signal.throwIfAborted();
        const current = statRolloutFile(file);
        if (!current || current.ino !== stat.ino || current.size < stat.size) return undefined;
        const entry = { ...stat, records };
        // A growing file still contains the requested prefix. Share that
        // cut with its readers, but never displace a newer cache entry.
        if (current.size > stat.size) return entry;
        if (!sameRolloutStat(stat, current)) return undefined;
        this.setCachedRecords(file, entry);
        return entry;
      }).finally(() => {
        if (this.passiveLoads.get(file)?.controller === controller) this.passiveLoads.delete(file);
      });
      load = { controller, stat, readers: 0, work };
      this.passiveLoads.set(file, load);
    }
    const joined = load;
    joined.readers++;
    const leave = () => {
      if (--joined.readers === 0) joined.controller.abort();
    };
    signal.addEventListener("abort", leave, { once: true });
    try {
      const result = await joined.work;
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", leave);
      if (!signal.aborted) leave();
    }
  }

  private normalizeReplay(
    params: RolloutReplayParams,
    records: AcpRolloutRecord[],
    cached?: CachedRolloutRecords,
    pending?: AcpRolloutRecord,
  ): AppServerThreadReplay {
    const options = {
      ...acpSessionReplayNormalizerOptions(params.backendId, params.cwd),
      replayKit: params.replayKit,
    };
    const { current, previous } = acpWorkspaceHistory(records, params.workspaceAgentSessionId);
    const prior = cached?.tail;
    // A chunk switch flushes the preceding buffer. Until the writer commits
    // that exact line, a changed chunk must replace the provisional record.
    const provisional = pending && JSON.stringify(pending) + "\n";
    const through = current.length + (pending ? 1 : 0);
    // Only a validated same-process append can extend a cached record array.
    // A workspace handoff changes the meaning of the whole prefix.
    const reuse = !previous && prior && prior.cwd === params.cwd && prior.replayKit === params.replayKit
      && (!prior.provisional || prior.provisional === provisional)
      && prior.workspaceAgentSessionId === params.workspaceAgentSessionId ? prior : undefined;
    const normalizer = reuse?.normalizer ?? new AcpSessionReplayNormalizer({ ...options, workspaceSessionId: params.workspaceAgentSessionId });
    // Never publish a partially applied update after a thrown provider error.
    if (cached) cached.tail = undefined;
    for (let index = reuse?.through ?? 0; index < through; index++) {
      const record = current[index] ?? pending!;
      if (previous && isPwrAgentSyntheticAcpUpdate(record.update)) continue;
      // A client snapshot supplements a tool row in this rollout segment.
      // Alone it cannot stand in for missing provider history.
      if (isAcpClientTerminalSnapshot(record)) {
        const toolCallId = readAcpToolCallId(record.update);
        if (!toolCallId || !normalizer.hasToolActivity(toolCallId)) continue;
      }
      normalizer.apply({
        sessionId: params.sessionId,
        receivedAt: record.receivedAt,
        update: record.update,
      });
    }
    if (!previous) {
      const bytes = (cached?.size ?? 0n) + (provisional ? BigInt(Buffer.byteLength(provisional)) : 0n);
      if (cached && bytes <= MAX_TAIL_BYTES && through <= MAX_TAIL_RECORDS) {
        cached.tail = { ...params, through, bytes, normalizer, provisional };
        if (!reuse || reuse.through !== through) this.trimTailReplays(cached);
      }
      return normalizer.replay();
    }
    const synthetic = new AcpSessionReplayNormalizer(options);
    for (const record of records) {
      if (!isPwrAgentSyntheticAcpUpdate(record.update)) continue;
      synthetic.apply({
        sessionId: params.sessionId,
        receivedAt: record.receivedAt,
        update: record.update,
      });
    }
    return mergeAcpSyntheticHistory(prependAcpWorkspaceHistory(previous, normalizer.replay()), synthetic.replay());
  }

  private trimTailReplays(selected: CachedRolloutRecords): void {
    let bytes = selected.tail!.bytes;
    let records = selected.tail!.through;
    let count = 1;
    for (const other of [...this.recordCache.values()].reverse()) {
      if (other === selected || !other.tail) continue;
      if (count >= MAX_TAIL_REPLAYS || bytes + other.tail.bytes > MAX_TAIL_BYTES || records + other.tail.through > MAX_TAIL_RECORDS) {
        other.tail = undefined;
        continue;
      }
      count++;
      bytes += other.tail.bytes;
      records += other.tail.through;
    }
  }

  flushAll(): void {
    for (const sessionKey of [...this.chunkBuffersBySession.keys()]) {
      this.flushSessionByKey(sessionKey);
    }
  }

  private appendChunk(
    chunkKey: string,
    params: AcpRolloutStoreAppendParams,
  ): void {
    const text = readUpdateText(params.update);
    if (!text) {
      return;
    }
    const sessionKey = rolloutSessionKey(params.backendId, params.sessionId);
    const sessionBuffers = this.chunkBuffersBySession.get(sessionKey);
    const existing = sessionBuffers?.get(chunkKey);
    if (existing) {
      this.pendingChunkRevision += 1;
      const kind = readKind(params.update);
      existing.text = appendAcpTranscriptChunk(
        existing.text,
        text,
        kind === "agent_thought_chunk" ? "commentary" : "final",
      );
      if (existing.text.length >= CHUNK_FLUSH_TEXT_LENGTH) {
        this.flushChunk(sessionKey, chunkKey);
      }
      return;
    }

    // Switching chunk kind or message id starts a new transcript stream; flush
    // any earlier buffered chunk for this session first so rollout.jsonl keeps
    // wire order even when the new stream hits its flush threshold.
    this.flushSessionByKey(sessionKey);

    let nextBuffers = this.chunkBuffersBySession.get(sessionKey);
    if (!nextBuffers) {
      nextBuffers = new Map();
      this.chunkBuffersBySession.set(sessionKey, nextBuffers);
    }
    nextBuffers.set(chunkKey, {
      backendId: params.backendId,
      receivedAt: params.receivedAt,
      sessionId: params.sessionId,
      update: params.update,
      text,
    });
    this.pendingChunkRevision += 1;
    if (text.length >= CHUNK_FLUSH_TEXT_LENGTH) {
      this.flushChunk(sessionKey, chunkKey);
    }
  }

  private flushSession(backendId: AcpBackendId, sessionId: string): void {
    this.flushSessionByKey(rolloutSessionKey(backendId, sessionId));
  }

  private flushSessionByKey(sessionKey: string): void {
    const sessionBuffers = this.chunkBuffersBySession.get(sessionKey);
    if (!sessionBuffers || sessionBuffers.size === 0) {
      return;
    }
    for (const chunkKey of [...sessionBuffers.keys()]) {
      this.flushChunk(sessionKey, chunkKey);
    }
  }

  private flushChunk(sessionKey: string, chunkKey: string): void {
    const sessionBuffers = this.chunkBuffersBySession.get(sessionKey);
    const buffer = sessionBuffers?.get(chunkKey);
    if (!buffer || !sessionBuffers) {
      return;
    }
    sessionBuffers.delete(chunkKey);
    this.pendingChunkRevision += 1;
    if (sessionBuffers.size === 0) {
      this.chunkBuffersBySession.delete(sessionKey);
    }
    this.writeRecord({
      backendId: buffer.backendId,
      sessionId: buffer.sessionId,
      receivedAt: buffer.receivedAt,
      update: updateWithText(buffer.update, buffer.text),
    });
  }

  private writeRecord(params: AcpRolloutStoreAppendParams): void {
    const rolloutPath = this.rolloutPath(params.backendId, params.sessionId);
    if (!this.knownRolloutPaths.has(rolloutPath)) {
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      this.knownRolloutPaths.add(rolloutPath);
    }
    const record: AcpRolloutRecord = {
      type: "update",
      receivedAt: params.receivedAt,
      update: compactAcpRolloutUpdate(params.backendId, sanitizePersistedUpdate(params.update)),
      ...(params.clientTerminalSnapshot ? { clientTerminalSnapshot: true } : {}),
    };
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = BigInt(Buffer.byteLength(line, "utf8"));
    const cached = this.recordCache.get(rolloutPath);
    let cachedMatchesPreAppend = false;
    if (cached) {
      const preStat = statRolloutFile(rolloutPath);
      if (preStat && sameRolloutStat(preStat, cached)) {
        cachedMatchesPreAppend = true;
      } else {
        this.recordCache.delete(rolloutPath);
      }
    }
    const appendOptions = {
      encoding: "utf8" as const,
      // The owner commits the replacement provider ID after this boundary.
      flush: params.update.kind === ACP_WORKSPACE_HANDOFF_RECORD,
    };
    try {
      fs.appendFileSync(rolloutPath, line, appendOptions);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        this.recordCache.delete(rolloutPath);
        throw error;
      }
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      this.knownRolloutPaths.add(rolloutPath);
      this.recordCache.delete(rolloutPath);
      cachedMatchesPreAppend = false;
      fs.appendFileSync(rolloutPath, line, appendOptions);
    }
    if (cached && cachedMatchesPreAppend) {
      const postStat = statRolloutFile(rolloutPath);
      if (
        postStat
        && postStat.ino === cached.ino
        && postStat.size === cached.size + lineBytes
      ) {
        cached.records.push(record);
        if (cached.overlays && isOverlay(record)) {
          cached.overlays = Object.freeze([...cached.overlays, record]) as AcpRolloutRecord[];
        }
        if (cached.hasProviderOnlyHistory === false && isAntigravityProviderHistoryRecord(record)) {
          cached.hasProviderOnlyHistory = true;
        }
        if (cached.tail?.provisional) {
          if (cached.tail.provisional === line) cached.tail.provisional = undefined;
          else cached.tail = undefined;
        }
        cached.size = postStat.size;
        cached.mtimeNs = postStat.mtimeNs;
        cached.ctimeNs = postStat.ctimeNs;
      } else {
        this.recordCache.delete(rolloutPath);
      }
    }
  }

  private clearSessionFingerprints(backendId: AcpBackendId, sessionId: string): void {
    this.lastFingerprintsBySession.delete(rolloutSessionKey(backendId, sessionId));
  }

  deleteSession(backendId: AcpBackendId, sessionId: string): void {
    this.flushSession(backendId, sessionId);
    this.clearSessionFingerprints(backendId, sessionId);
    const rolloutPath = this.rolloutPath(backendId, sessionId);
    this.knownRolloutPaths.delete(rolloutPath);
    this.recordCache.delete(rolloutPath);
    const directory = path.dirname(rolloutPath);
    fs.rmSync(directory, { recursive: true, force: true });
    for (const file of this.archiveReplayCache.keys()) {
      if (path.dirname(file) === directory) this.archiveReplayCache.delete(file);
    }
  }

  private setCachedRecords(rolloutPath: string, entry: CachedRolloutRecords): void {
    this.recordCache.delete(rolloutPath);
    this.recordCache.set(rolloutPath, entry);
    if (this.recordCache.size > MAX_CACHED_ROLLOUT_SESSIONS) {
      const oldestKey = this.recordCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.recordCache.delete(oldestKey);
      }
    }
  }

  private rolloutPath(backendId: AcpBackendId, sessionId: string, passive = false): string {
    const rolloutPath = path.join(
      this.rootDir,
      encodeBackendPathSegment(backendId),
      encodePathSegment(sessionId),
      "rollout.jsonl",
    );
    if (passive) {
      if (fs.existsSync(path.dirname(rolloutPath))) return rolloutPath;
      return path.join(this.rootDir, encodePathSegment(backendId), encodePathSegment(sessionId), "rollout.jsonl");
    }
    if (!this.knownRolloutPaths.has(rolloutPath)) {
      this.recoverLegacySession(backendId, sessionId, rolloutPath);
    }
    return rolloutPath;
  }

  /**
   * Older desktop builds encoded `acp:grok` as `acp_3Agrok`; current builds
   * use `acp_grok`. An older process can still recreate the old directory
   * after a newer build has migrated it, so a one-time root marker cannot make
   * the layout durable. Recover only the exact requested session instead.
   *
   * The canonical session directory always wins. This deliberately leaves a
   * duplicate old-path session alone rather than merging or overwriting it.
   */
  private recoverLegacySession(
    backendId: AcpBackendId,
    sessionId: string,
    currentRolloutPath: string,
  ): void {
    const currentSessionPath = path.dirname(currentRolloutPath);
    if (fs.existsSync(currentSessionPath)) {
      return;
    }

    const legacySessionPath = path.join(
      this.rootDir,
      encodePathSegment(backendId),
      encodePathSegment(sessionId),
    );
    if (!fs.existsSync(legacySessionPath)) {
      return;
    }

    fs.mkdirSync(path.dirname(currentSessionPath), { recursive: true });
    try {
      fs.renameSync(legacySessionPath, currentSessionPath);
    } catch (error) {
      // Another current build may have recovered this same session first.
      if (
        isErrnoException(error) &&
        error.code === "ENOENT" &&
        !fs.existsSync(legacySessionPath) &&
        fs.existsSync(currentSessionPath)
      ) {
        return;
      }
      throw error;
    }

    try {
      fs.rmdirSync(path.dirname(legacySessionPath));
    } catch (error) {
      // Keep a non-empty legacy backend directory for any other sessions an
      // older app instance may still own. Its next current-build access will
      // recover that session independently.
      if (
        !isErrnoException(error) ||
        (error.code !== "ENOENT" && error.code !== "ENOTEMPTY")
      ) {
        throw error;
      }
    }
  }
}

function shouldPersistUpdate(update: Record<string, unknown>): boolean {
  const kind = readKind(update);
  if (
    kind === "available_commands_update" ||
    kind === "config_option_update" ||
    kind === "current_mode_update" ||
    kind === "model_changed"
  ) {
    return false;
  }
  // Session metadata, context fill, and the provider's own transient
  // bookkeeping describe the session, not the conversation. A title-less
  // session_info_update carries no topic for the check below to catch, so
  // match on the kind as well.
  if (
    isAcpSessionMetadataUpdateKind(kind)
    || isAcpUsageUpdateKind(kind)
    || isGrokTransientUpdateKind(kind)
  ) {
    return false;
  }
  if (readAcpTopicTitle(update)) {
    return false;
  }
  // Don't persist ACP user boilerplate. These chunks arrive during session/load
  // replay, so without this guard every reload appends another copy to the
  // rollout and permanently pollutes durable history with setup/control text.
  if (
    kind === "user_message_chunk" &&
    isAcpUserBoilerplateMessage(readUpdateText(update))
  ) {
    return false;
  }
  return kind !== "unknown";
}

function sanitizePersistedUpdate(
  update: Record<string, unknown>,
): Record<string, unknown> {
  if (!isAcpResponseCompletedUpdateKind(readKind(update)) || !("signature" in update)) {
    return update;
  }
  const { signature: _signature, ...rest } = update;
  return rest;
}

function streamingChunkKey(
  params: AcpRolloutStoreAppendParams,
): string | undefined {
  if (isPwrAgentSyntheticAcpUpdate(params.update)) {
    return undefined;
  }
  const kind = readKind(params.update);
  if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") {
    return undefined;
  }
  const id =
    readString(params.update, "messageId") ??
    readString(params.update, "message_id") ??
    readString(params.update, "id") ??
    "default";
  const streamStartMs = readAcpStreamStartMs(params.update);
  return `${params.backendId}:${params.sessionId}:${kind}:${id}:${streamStartMs ?? "default"}`;
}

function updateDuplicateKey(
  params: AcpRolloutStoreAppendParams,
): string | undefined {
  const kind = readKind(params.update);
  if (kind !== "tool_call" && kind !== "tool_call_update") {
    return undefined;
  }
  const id =
    readString(params.update, "toolCallId") ??
    readString(params.update, "tool_call_id") ??
    readString(params.update, "id") ??
    readString(params.update, "itemId") ??
    readString(params.update, "item_id");
  return id
    ? `${params.backendId}:${params.sessionId}:${id}`
    : undefined;
}

function updateFingerprint(update: Record<string, unknown>): string | undefined {
  const kind = readKind(update);
  if (kind !== "tool_call" && kind !== "tool_call_update") {
    return undefined;
  }
  const content = readAcpContentText(update.content) ?? "";
  return JSON.stringify({
    command: readString(update, "command"),
    contentHash: hashString(content),
    contentLength: content.length,
    kind,
    status: readString(update, "status"),
    title: readString(update, "title"),
  });
}

function readUpdateText(update: Record<string, unknown>): string | undefined {
  return readAcpContentText(update.content) ?? readString(update, "text");
}

function updateWithText(
  update: Record<string, unknown>,
  text: string,
): Record<string, unknown> {
  const content = update.content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    return {
      ...update,
      content: {
        ...content,
        text,
      },
    };
  }
  return {
    ...update,
    text,
  };
}

function readKind(update: Record<string, unknown>): string {
  return (
    readString(update, "sessionUpdate") ??
    readString(update, "session_update") ??
    readString(update, "kind") ??
    readString(update, "type") ??
    "unknown"
  );
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function hashString(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return hash.toString(16);
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replaceAll("%", "_");
}

function encodeBackendPathSegment(value: AcpBackendId): string {
  const currentPathSegment = value.replace(":", "_");
  // The old URL-style encoding makes `acp:grok` `acp_3Agrok`, which is also
  // the readable encoding of a valid current backend ID, `acp:3Agrok`.
  // Never let a current backend claim a directory that an old build can own.
  return currentPathSegment.startsWith(LEGACY_BACKEND_PATH_PREFIX)
    ? `${currentPathSegment}${COLLISION_SAFE_CURRENT_BACKEND_PATH_SUFFIX}`
    : currentPathSegment;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function rolloutSessionKey(backendId: AcpBackendId, sessionId: string): string {
  return `${backendId}:${sessionId}`;
}

function sameRolloutStat(left: RolloutStat, right: RolloutStat): boolean {
  return left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function statRolloutFile(rolloutPath: string): RolloutStat | undefined {
  try {
    const stat = fs.statSync(rolloutPath, { bigint: true });
    return {
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    return undefined;
  }
}

function readRolloutRecords(
  rolloutPath: string,
  backendId: AcpBackendId,
): AcpRolloutRecord[] {
  if (!fs.existsSync(rolloutPath)) {
    return [];
  }
  const records: AcpRolloutRecord[] = [];
  for (const line of fs.readFileSync(rolloutPath, "utf8").split("\n")) {
    pushRolloutLine(records, line, backendId);
  }
  return records;
}

async function readRolloutRecordsAsync(
  rolloutPath: string,
  byteLength: bigint,
  backendId: AcpBackendId,
  signal?: AbortSignal,
): Promise<AcpRolloutRecord[]> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(rolloutPath, "r");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const records: AcpRolloutRecord[] = [];
  try {
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(ACP_ROLLOUT_READ_CHUNK_BYTES);
    const length = Number(byteLength);
    let position = 0;
    // The start of a line the chunks so far have not finished.
    let partial = "";
    while (position < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, length - position),
        position,
      );
      signal?.throwIfAborted();
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      const text = decoder.write(buffer.subarray(0, bytesRead));
      // Search only the new text, so a line spanning many chunks is scanned once.
      let newline = text.indexOf("\n");
      if (newline === -1) {
        partial += text;
        continue;
      }
      pushRolloutLine(records, partial + text.slice(0, newline), backendId);
      let start = newline + 1;
      while ((newline = text.indexOf("\n", start)) !== -1) {
        pushRolloutLine(records, text.slice(start, newline), backendId);
        start = newline + 1;
      }
      partial = text.slice(start);
    }
    pushRolloutLine(records, partial + decoder.end(), backendId);
  } finally {
    await handle.close();
  }
  return records;
}

function pushRolloutLine(
  records: AcpRolloutRecord[],
  line: string,
  backendId: AcpBackendId,
): void {
  // JSON allows the `\r` a CRLF line ending leaves behind.
  if (!line.trim()) {
    return;
  }
  const parsed = parseJson(line);
  if (!isRolloutRecord(parsed)) {
    return;
  }
  const update = compactAcpRolloutUpdate(backendId, parsed.update);
  records.push(update === parsed.update ? parsed : { ...parsed, update });
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRolloutRecord(value: unknown): value is AcpRolloutRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.type === "update" &&
    typeof record.receivedAt === "number" &&
    record.update !== null &&
    typeof record.update === "object" &&
    !Array.isArray(record.update)
  );
}
