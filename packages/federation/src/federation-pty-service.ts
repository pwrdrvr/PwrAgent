import type { IntegratedTerminalSessionSummary, TerminalSnapshot } from "./terminal-types";
import { restoredHistoryPrelude, TerminalReplay } from "./terminal-replay";
import { TerminalHistoryStore, type TerminalHistoryRecord } from "./terminal-history-store";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isWithinWorktree } from "./worktree-terminals";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FederationCapability,
  FederationInstanceId,
  FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import { isFederationInstanceId } from "@pwragent/shared/contracts/federation";
import type { FederationRouter } from "./federation-router";
import type { FederationRpcEndpoint } from "./federation-rpc";
import { terminalHasForegroundCommand } from "./terminal-foreground-command";
import {
  clampTerminalColumns,
  clampTerminalRows,
  PtyResizeCoalescer,
} from "./pty-resize";

/**
 * Remote PTY protocol for federated threads.
 *
 * Control plane (viewer → owner, capability-checked RPC requests):
 * `pty.open` / `pty.input` / `pty.resize` / `pty.ack` / `pty.close`.
 * Stream plane (owner → viewer, notifications): `pty.output` / `pty.exit` /
 * `pty.error`. Sessions stay bound end-to-end to the opener instance even
 * when their frames transit a gateway: only the opener may write input to or
 * close a session.
 *
 * This module must stay importable outside Electron (no settings singleton,
 * no electron imports): the in-process E2E federation gateway harness runs the
 * owner service inside the Playwright test process.
 */

export const FEDERATION_PTY_METHODS = {
  open: "pty.open",
  list: "pty.list",
  snapshot: "pty.snapshot",
  rename: "pty.rename",
  input: "pty.input",
  resize: "pty.resize",
  ack: "pty.ack",
  close: "pty.close",
} as const;

export type FederationPtyMethod =
  (typeof FEDERATION_PTY_METHODS)[keyof typeof FEDERATION_PTY_METHODS];

export const FEDERATION_PTY_OUTPUT_METHOD = "pty.output";
/** Owner → viewer: "this shell is running a command" / "it is at a prompt".
 *  An owner that never sends it (an older build) leaves the viewer on the
 *  conservative answer, so nothing regresses to a silently skipped warning. */
export const FEDERATION_PTY_STATE_METHOD = "pty.state";
export const FEDERATION_PTY_EXIT_METHOD = "pty.exit";
export const FEDERATION_PTY_ERROR_METHOD = "pty.error";

/** Every control method requires the dedicated capability — a direct shell
 *  stays revocable independently of `turn_control`. */
export const FEDERATION_PTY_METHOD_CAPABILITIES: Record<
  FederationPtyMethod,
  FederationCapability
> = {
  [FEDERATION_PTY_METHODS.open]: "remote_pty",
  [FEDERATION_PTY_METHODS.list]: "remote_pty",
  [FEDERATION_PTY_METHODS.snapshot]: "remote_pty",
  [FEDERATION_PTY_METHODS.rename]: "remote_pty",
  [FEDERATION_PTY_METHODS.input]: "remote_pty",
  [FEDERATION_PTY_METHODS.resize]: "remote_pty",
  [FEDERATION_PTY_METHODS.ack]: "remote_pty",
  [FEDERATION_PTY_METHODS.close]: "remote_pty",
};

/** Output chunks are capped so a burst can't monopolize the shared socket. */
export const FEDERATION_PTY_OUTPUT_CHUNK_CHARS = 32 * 1024;
/** Unacked output bytes at which the owner pauses the PTY. */
export const FEDERATION_PTY_HIGH_WATER_BYTES = 1024 * 1024;
/** Unacked output bytes below which a paused PTY resumes. */
export const FEDERATION_PTY_LOW_WATER_BYTES = 256 * 1024;
/** The viewer acknowledges consumed output at this interval. */
export const FEDERATION_PTY_ACK_INTERVAL_BYTES = 256 * 1024;
/** Sessions survive a close/disconnect this long before the PTY is killed. */
export const FEDERATION_PTY_REAP_GRACE_MS = 10_000;
/** Ceiling on live + spawning sessions per peer. Well above anything the one
 *  pane-per-thread UI can produce; purely a runaway/abuse backstop. */
export const FEDERATION_PTY_MAX_SESSIONS_PER_PEER = 16;
/**
 * How long a session may sit paused at the high-water mark with no ack
 * before the peer is presumed dead and the session reaps. This is the
 * ssh ClientAlive analogue for the one link-failure mode the transport
 * cannot observe: a silently dropped connection (sleep, NAT timeout,
 * power loss) never fires a disconnect, so without this the shell would
 * park paused forever. A live viewer acks within a round trip; one that
 * takes a minute to drain 768 KiB is gone.
 */
export const FEDERATION_PTY_PAUSED_ACK_TIMEOUT_MS = 60_000;

export type FederationPtyOpenRequest = {
  pwf3StreamId?: number;
  backend: AppServerBackendKind;
  threadId: string;
  cols: number;
  rows: number;
  /**
   * Saved history this requester owns: the new shell takes that session's id
   * and starts below its saved screen. An owner that predates this field
   * ignores it and opens a plain new shell.
   */
  resumeSessionId?: string;
};

type TerminalThread = Pick<FederationPtyOpenRequest, "threadId" | "backend">;

export type FederationPtyOpenResponse = {
  thread?: TerminalThread;
  sessionId: string;
  cwd: string;
  shell: string;
  /** Absent from an owner that predates `pty.state`. */
  foregroundCommand?: boolean;
  snapshot?: TerminalSnapshot;
  status?: "running" | "exited" | "restored";
};

export type FederationPtyInputRequest = {
  sessionId: string;
  dataBase64: string;
};

export type FederationPtyResizeRequest = {
  sessionId: string;
  cols: number;
  rows: number;
};

export type FederationPtyAckRequest = {
  sessionId: string;
  bytes: number;
};

export type FederationPtyCloseRequest = {
  pwf3StreamId?: number;
  sessionId: string;
  retainHistory?: boolean;
};

export type FederationPtyOutputParams = {
  snapshot?: TerminalSnapshot;
  sessionId: string;
  /** Gapless per-session counter. The transport is ordered, so a gap on the
   *  viewer means a bug — surfaced, never silently repaired. */
  seq: number;
  dataBase64: string;
};

export type FederationPtyStateParams = {
  sessionId: string;
  /** The owner's `terminalHasForegroundCommand` answer. Only the owner can
   *  compute it: both signals it reads live on the machine running the shell. */
  foregroundCommand: boolean;
};

export type FederationPtyExitParams = {
  sessionId: string;
  exitCode: number | null;
  signal?: number | string | null;
};

export type FederationPtyErrorParams = {
  sessionId: string;
  message: string;
};

/** Owner → viewer stream event, dispatched by the runtime on the viewer. */
export type FederationPtyStreamEvent =
  /** `reattached` marks a snapshot this viewer read itself, not one the owner sent. */
  | { kind: "output"; peerId: FederationInstanceId; params: FederationPtyOutputParams; reattached?: true }
  | { kind: "state"; peerId: FederationInstanceId; params: FederationPtyStateParams }
  | { kind: "exit"; peerId: FederationInstanceId; params: FederationPtyExitParams }
  | { kind: "error"; peerId: FederationInstanceId; params: FederationPtyErrorParams };

/** The slice of node-pty's IPty the owner service needs; narrow so unit tests
 *  and the E2E harness can substitute fakes. */
export type FederationPtyProcess = {
  pid?: number;
  /** node-pty's live foreground-process getter, where the platform has one. */
  readonly process?: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  destroy?(): void;
  pause(): void;
  resume(): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): { dispose(): void };
};

export type FederationPtySpawn = (params: {
  cwd?: string;
  thread: { backend: AppServerBackendKind; threadId: string };
  cols: number;
  rows: number;
}) => Promise<{
  pty: FederationPtyProcess;
  cwd: string;
  startupNotice?: string;
  shell: { file: string; args: string[] };
}>;

export type FederationPtyAuditEntry = {
  peerId: FederationInstanceId;
  kind: "remote_pty_open" | "remote_pty_close";
  sessionId: string;
  detail: string;
};

type FederationPtyServiceOptions = {
  historyStore?: Pick<TerminalHistoryStore, "load" | "save" | "remove">;
  allowOpen?: () => boolean;
  /** Spawns the shell. The desktop runtime passes the shared
   *  integrated-terminal spawn core; harnesses inject their own. */
  spawnPty: FederationPtySpawn;
  /** Owner-side cwd resolution from the owner's OWN thread state. The viewer
   *  never sends a path or shell. */
  resolveThreadCwd: (params: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => Promise<string | undefined>;
  /** End-to-end notification send. May route through the enrolled gateway;
   *  returns false when the opener is unreachable. */
  sendNotification: (
    peerId: FederationInstanceId,
    method: string,
    params: unknown,
  ) => boolean;
  onAudit?: (entry: FederationPtyAuditEntry) => void;
  log?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
  graceMs?: number;
  pausedAckTimeoutMs?: number;
  now?: () => number;
  /** Foreground-command detection seams, mirroring the local service so the
   *  two answer identically for the same shell. */
  platform?: NodeJS.Platform;
  readLinuxProcessStat?: (pid: number) => string;
};

export type RawOutput = {
  (sessionId: string, seq: number, data: Uint8Array): void;
  /** Settles once the viewer has consumed all output so far, or will not.
   *  Undefined when nothing is outstanding. */
  drained?(): Promise<void> | undefined;
  /** The stream ended, so its viewer may be gone. */
  closed?(): boolean;
  /** A verified client can recover this screen only for the lifetime of this owner. */
  transient?: boolean;
};

type FederationPtySession = {
  rawOutput?: RawOutput;
  volatileThread?: TerminalThread;
  /** Output waiting behind a recovery snapshot that is still being read. */
  heldOutput?: FederationPtyOutputParams[];
  /** Settles once that snapshot and the held output are sent. */
  recovered?: Promise<void>;
  /** The process ended, and its exit waits for the output before it. Sends
   *  that exit now. With "hold", one that cannot be sent keeps waiting. */
  ended?: (hold?: boolean) => void;
  decoder?: TextDecoder;
  sessionId: string;
  peerId: FederationInstanceId;
  backend: AppServerBackendKind;
  threadId: string;
  cwd: string;
  shell: string;
  pty: FederationPtyProcess;
  seq: number;
  replay: TerminalReplay;
  name?: string;
  createdAt: number;
  unackedBytes: number;
  paused: boolean;
  parsePaused?: boolean;
  disposables: { dispose(): void }[];
  reapTimer?: ReturnType<typeof setTimeout>;
  reapReason?: "close" | "disconnect";
  /** Last state reported to the viewer, and when it was computed. */
  foregroundCommand: boolean;
  foregroundCheckedAt: number;
  /** Fires once output settles, catching the prompt returning. */
  foregroundSettleTimer?: ReturnType<typeof setTimeout>;
  /** When output last arrived, so a timer that fires early can re-arm. */
  lastOutputAt: number;
  /** Armed while paused at the high-water mark; an ack re-arms or clears it. */
  ackWatchdog?: ReturnType<typeof setTimeout>;
  /** Owns this PTY's size: clamping, deduplication, and pacing. */
  resizes: PtyResizeCoalescer;
};

/** Output is the only evidence a foreground command started or ended — both
 *  transitions print (the newline echo, then the next prompt). Checking on
 *  that schedule costs nothing while a shell sits idle, which is the whole
 *  point: a polling timer per remote session would bill every idle terminal
 *  on every peer forever. */
const FOREGROUND_SETTLE_MS = 250;
/** Ceiling on how stale the answer can get under continuously streaming
 *  output, where the settle timer never fires. */
const FOREGROUND_MAX_INTERVAL_MS = 1_000;

/**
 * Owner-side remote PTY sessions. Wraps the shared integrated-terminal spawn
 * core (injected as `spawnPty`) with per-peer session keying, ack-window flow
 * control, and grace-period reaping.
 */
export class FederationPtyService {
  private readonly sessionsById = new Map<string, FederationPtySession>();
  /** Bumped per peer on disconnect so an in-flight spawn can detect that its
   *  requester went away and kill the shell instead of leaking it. */
  private readonly peerEpochs = new Map<FederationInstanceId, number>();
  /** Bumped when a connected peer's route is replaced. Only a reply without
   *  its own stream depends on the route it was requested over. */
  private readonly routeEpochs = new Map<FederationInstanceId, number>();
  /** Spawns that have not registered a session yet, counted toward the
   *  per-peer cap so concurrent opens cannot slip past it. */
  private readonly spawningCountByPeer = new Map<FederationInstanceId, number>();
  private readonly pendingOpens = new Set<{ cwd?: string; promise: Promise<FederationPtyOpenResponse> }>();
  private readonly removingWorktrees = new Set<string>();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  /** Viewer removal does not release ownership of a still-exiting PTY. */
  private readonly closing = new Set<Promise<void>>();
  private readonly archived = new Map<string, TerminalHistoryRecord & { volatileThread?: TerminalThread }>();
  private readonly ready: Promise<void>;
  /** In-flight checkpoints by session id. A snapshot waits only for its own
   *  session's, so one peer's large saves never delay another's reattach. */
  private readonly checkpoints = new Map<string, Set<Promise<void>>>();

  constructor(private readonly options: FederationPtyServiceOptions) {
    this.ready = options.historyStore?.load().then((records) => {
      for (const record of records) {
        if (!record.peerId) continue;
        record.summary = { ...record.summary, status: "restored", pid: undefined };
        this.archived.set(record.summary.sessionId, record);
      }
    }).catch((error) => options.log?.warn("terminal history load failed", { error: String(error) })) ?? Promise.resolve();
  }

  /** Local owning-agent reads are scoped to its authenticated thread, not an
   * opening peer. These methods MUST NOT call snapshot(peerId), which cancels
   * disconnect reaping. They grant no control, ack, lease or process lifetime. */
  async listForOwnerThread(
    context: { backend: AppServerBackendKind; threadId: string },
  ): Promise<IntegratedTerminalSessionSummary[]> {
    await this.ready;
    await Promise.all([...this.checkpoints.values()].flatMap((pending) => [...pending]));
    if (this.options.allowOpen?.() === false) return [];
    const threadKey = `${context.backend}:${context.threadId}`;
    return [
      ...[...this.sessionsById.values()]
        .filter((session) =>
          session.backend === context.backend
          && session.reapReason !== "close"
          && session.threadId === context.threadId,
        )
        .map((session) => this.summary(session)),
      ...[...this.archived.values()]
        .filter((record) => record.summary.threadKey === threadKey)
        .map((record) => ({ ...record.summary })),
    ];
  }

  outputForOwnerThread(
    context: { backend: AppServerBackendKind; threadId: string },
    sessionId: string,
  ): Pick<TerminalReplay, "generation" | "range" | "read" | "readPlain" | "snapshot"> | undefined {
    if (this.options.allowOpen?.() === false) return undefined;
    const session = this.sessionsById.get(sessionId);
    return session?.backend === context.backend
      && session.threadId === context.threadId
      && session.reapReason !== "close"
      ? session.replay
      : undefined;
  }

  async snapshotForOwnerThread(
    context: { backend: AppServerBackendKind; threadId: string },
    sessionId: string,
  ) {
    await this.ready;
    await Promise.all([...this.checkpoints.get(sessionId) ?? []]);
    if (this.options.allowOpen?.() === false) return undefined;
    const replay = this.outputForOwnerThread(context, sessionId);
    if (replay) return replay.snapshot();
    const record = this.archived.get(sessionId);
    return record?.summary.threadKey === `${context.backend}:${context.threadId}`
      ? { ...record.snapshot }
      : undefined;
  }

  async list(peerId: FederationInstanceId, request: { backend: AppServerBackendKind; threadId: string }): Promise<IntegratedTerminalSessionSummary[]> {
    await this.ready;
    if (this.options.allowOpen?.() === false) throw new Error("Remote shells are disabled.");
    const threadKey = `${request.backend}:${request.threadId}`;
    return [
      ...[...this.sessionsById.values()].filter((session) => session.peerId === peerId
        && session.reapReason !== "close"
        && session.backend === request.backend && session.threadId === request.threadId).map((session) => this.summary(session)),
      ...[...this.archived.values()].filter((record) => record.peerId === peerId
        && record.summary.threadKey === threadKey).map((record) => record.summary),
    ];
  }

  // Discovery never acquires a writer, cancels a reap or serializes scrollback.
  describe(peerId: FederationInstanceId, request: FederationPtyCloseRequest) {
    if (this.options.allowOpen?.() === false) throw new Error("Remote shells are disabled.");
    const record = this.archived.get(request.sessionId);
    if (record?.peerId === peerId) {
      const { cols, rows, seq } = record.snapshot;
      return { ...record.summary, foregroundCommand: undefined, snapshot: { cols, rows, seq } };
    }
    const session = this.requireSession(peerId, request.sessionId);
    if (session.reapReason === "close") throw new Error("Remote terminal session not found for this peer.");
    return { ...this.summary(session), foregroundCommand: session.foregroundCommand, snapshot: session.replay.geometry() };
  }

  async snapshot(peerId: FederationInstanceId, request: FederationPtyCloseRequest, rawOutput?: RawOutput): Promise<FederationPtyOpenResponse> {
    await this.ready;
    await Promise.all([...this.checkpoints.get(request.sessionId) ?? []]);
    if (this.options.allowOpen?.() === false) throw new Error("Remote shells are disabled.");
    const record = this.archived.get(request.sessionId);
    if (record?.peerId === peerId) return { ...record.summary, snapshot: record.snapshot,
      ...(record.volatileThread && { thread: record.volatileThread }) };
    const session = this.requireSession(peerId, request.sessionId);
    if (session.reapReason === "close") throw new Error("Remote terminal session not found for this peer.");
    if (rawOutput && !session.ended) {
      session.rawOutput = rawOutput;
      // A new snapshot supersedes notification debt and any retired stream.
      // Reset before accepting the first byte on the new writer.
      session.unackedBytes = 0;
      this.clearAckWatchdog(session);
      if (session.paused) { session.paused = false; session.pty.resume(); }
    }
    const returned = session.reapReason === "disconnect" && session.reapTimer;
    if (returned) {
      clearTimeout(returned);
      session.reapTimer = undefined;
      session.reapReason = undefined;
    }
    const snapshot = await session.replay.snapshot();
    if (returned) this.settleExit(session);
    return { sessionId: session.sessionId, cwd: session.cwd, shell: session.shell,
      ...(session.volatileThread && { thread: session.volatileThread }),
      foregroundCommand: session.foregroundCommand, status: this.liveStatus(session, rawOutput), snapshot };
  }

  rename(peerId: FederationInstanceId, request: { sessionId: string; name: string }): void {
    if (this.options.allowOpen?.() === false) throw new Error("Remote shells are disabled.");
    if (typeof request.name !== "string") throw new Error("Invalid terminal name.");
    const name = request.name.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 80);
    const record = this.archived.get(request.sessionId);
    if (record?.peerId === peerId) {
      record.summary.name = name;
      if (!record.volatileThread) void this.options.historyStore?.save(record).catch(() => undefined);
      return;
    }
    const session = this.requireSession(peerId, request.sessionId);
    session.name = name;
    this.checkpoint(session);
  }

  /** Plumbing for the separately authorized read-only output-tool stack. */
  outputForThread(peerId: FederationInstanceId, backend: AppServerBackendKind, threadId: string, sessionId: string): TerminalReplay | undefined {
    if (this.options.allowOpen?.() === false) throw new Error("Remote shells are disabled.");
    const session = this.requireSession(peerId, sessionId);
    return session.backend === backend && session.threadId === threadId ? session.replay : undefined;
  }

  private summary(session: FederationPtySession): IntegratedTerminalSessionSummary {
    return { sessionId: session.sessionId, threadKey: `${session.backend}:${session.threadId}`,
      cwd: session.cwd, shell: session.shell, name: session.name, createdAt: session.createdAt,
      panelHidden: false, status: "running" };
  }

  private checkpoint(session: FederationPtySession, status: "exited" | "restored" = "restored", exitCode?: number): void {
    const saving = session.replay.snapshot().then(async (snapshot) => {
      if (session.reapReason === "close") return;
      // Resumed under the same id before this snapshot settled: the live
      // shell owns the id and its own checkpoints now.
      const current = this.sessionsById.get(session.sessionId);
      if (current && current !== session) return;
      const record: TerminalHistoryRecord = { version: 1, peerId: session.peerId,
        summary: { ...this.summary(session), status, exitCode }, snapshot: { ...snapshot, pendingEscape: undefined }, savedAt: this.now() };
      if (!this.sessionsById.has(session.sessionId)) {
        const { volatileThread } = session;
        this.archived.set(session.sessionId, volatileThread ? { ...record, volatileThread } : record);
        while (this.archived.size > 64) this.archived.delete(this.archived.keys().next().value!);
      }
      if (!session.volatileThread) await this.options.historyStore?.save(record);
    }).catch((error) => this.options.log?.warn("terminal history save failed", { error: String(error) }));
    const pending = this.checkpoints.get(session.sessionId) ?? new Set<Promise<void>>();
    pending.add(saving);
    this.checkpoints.set(session.sessionId, pending);
    void saving.finally(() => {
      pending.delete(saving);
      if (!pending.size && this.checkpoints.get(session.sessionId) === pending) this.checkpoints.delete(session.sessionId);
    });
  }

  async open(
    peerId: FederationInstanceId,
    request: FederationPtyOpenRequest,
    rawOutput?: RawOutput,
  ): Promise<FederationPtyOpenResponse> {
    // openSession yields before resolving cwd, so the record is installed
    // before any spawn can cross removal admission.
    const pending: { cwd?: string; promise: Promise<FederationPtyOpenResponse> } = {
      promise: this.openSession(peerId, request, (cwd) => { pending.cwd = cwd; }, rawOutput),
    };
    this.pendingOpens.add(pending);
    try { return await pending.promise; }
    finally { this.pendingOpens.delete(pending); }
  }

  private async openSession(
    peerId: FederationInstanceId,
    request: FederationPtyOpenRequest,
    onCwd: (cwd: string) => void,
    rawOutput?: RawOutput,
  ): Promise<FederationPtyOpenResponse> {
    await this.ready;
    if (this.options.allowOpen?.() === false) throw new Error("This machine does not allow remote shells.");
    if (this.disposed) {
      throw new Error("Remote terminal service is shutting down.");
    }
    const threadId = typeof request.threadId === "string" ? request.threadId.trim() : "";
    if (!threadId) {
      throw new Error("A thread id is required to open a remote terminal.");
    }
    const resumeId = typeof request.resumeSessionId === "string" ? request.resumeSessionId : undefined;
    const resumed = resumeId ? this.archived.get(resumeId) : undefined;
    // Same answer for "unknown" and "not yours", as requireSession gives.
    if (resumeId && (resumed?.peerId !== peerId || resumed.summary.threadKey !== `${request.backend}:${threadId}`)) {
      throw new Error("Remote terminal session not found for this peer.");
    }
    if (
      this.sessionCountForPeer(peerId)
        + (this.spawningCountByPeer.get(peerId) ?? 0)
      >= FEDERATION_PTY_MAX_SESSIONS_PER_PEER
    ) {
      throw new Error("Remote terminal session limit reached for this peer.");
    }
    const epoch = this.peerEpochs.get(peerId) ?? 0;
    const routeEpoch = this.routeEpochs.get(peerId) ?? 0;
    this.spawningCountByPeer.set(
      peerId,
      (this.spawningCountByPeer.get(peerId) ?? 0) + 1,
    );
    let spawned;
    try {
      const cwd = await this.options.resolveThreadCwd({
        backend: request.backend,
        threadId,
      });
      onCwd(cwd ?? homedir());
      this.assertWorktreeAvailable(cwd);
      if (this.disposed) throw new Error("Remote terminal service is shutting down.");
      if (this.options.allowOpen?.() === false) throw new Error("This machine does not allow remote shells.");
      spawned = await this.options.spawnPty({
        cwd,
        thread: { backend: request.backend, threadId },
        cols: clampTerminalColumns(request.cols),
        rows: clampTerminalRows(request.rows),
      });
    } finally {
      const remaining = (this.spawningCountByPeer.get(peerId) ?? 1) - 1;
      if (remaining > 0) {
        this.spawningCountByPeer.set(peerId, remaining);
      } else {
        this.spawningCountByPeer.delete(peerId);
      }
    }
    // The requester disconnected (or the service shut down) while the shell
    // was spawning: nobody can ever learn this sessionId, so a live shell
    // here is a leak, not a session. A raw output stream outlives a route
    // notice, and its owner closes the shell if that stream ended meanwhile.
    if (this.disposed || this.options.allowOpen?.() === false || (this.peerEpochs.get(peerId) ?? 0) !== epoch
      || (!rawOutput && (this.routeEpochs.get(peerId) ?? 0) !== routeEpoch)) {
      await this.terminatePty(spawned.pty);
      throw new Error("Federation peer disconnected while the terminal was starting.");
    }
    // A second resume of the same history raced this one and won.
    if (resumed && this.sessionsById.has(resumed.summary.sessionId)) {
      await this.terminatePty(spawned.pty);
      throw new Error("That terminal was already resumed.");
    }
    const sessionId = resumed?.summary.sessionId ?? randomUUID();
    const session: FederationPtySession = {
      rawOutput,
      ...(rawOutput?.transient && { volatileThread: { backend: request.backend, threadId } }),
      sessionId,
      peerId,
      backend: request.backend,
      threadId,
      cwd: spawned.cwd,
      shell: spawned.shell.file,
      pty: spawned.pty,
      seq: 0,
      replay: new TerminalReplay(request.cols, request.rows),
      createdAt: this.now(),
      unackedBytes: 0,
      paused: false,
      disposables: [],
      foregroundCommand: false,
      foregroundCheckedAt: 0,
      lastOutputAt: 0,
      // Seeded with the grid the spawn above just sized this PTY to. A remote
      // viewer's resize is a network round trip before it reaches the shell,
      // so pacing matters more here than it does locally.
      resizes: new PtyResizeCoalescer({
        apply: (cols, rows) => {
          spawned.pty.resize(cols, rows);
          session.replay.resize(cols, rows);
        },
        // `now` is a method here, so it has to stay bound.
        now: () => this.now(),
        onDeferredError: (error) => {
          this.options.log?.warn("remote pty resize failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        },
        spawnedCols: request.cols,
        spawnedRows: request.rows,
      }),
    };
    if (resumed) {
      session.createdAt = resumed.summary.createdAt;
      if (resumed.summary.name) session.name = resumed.summary.name;
      // Seeded before the PTY's first byte, so every snapshot carries the
      // saved screen above the new prompt.
      session.seq = session.replay.append(restoredHistoryPrelude(resumed.snapshot), this.now()).seq;
      this.archived.delete(resumed.summary.sessionId);
    }
    if (spawned.startupNotice) session.seq = session.replay.append(spawned.startupNotice, this.now()).seq;
    session.foregroundCommand = this.detectForegroundCommand(session);
    session.foregroundCheckedAt = this.now();
    this.sessionsById.set(session.sessionId, session);
    session.disposables.push(
      spawned.pty.onData((data) => this.handleOutput(session, data)),
      spawned.pty.onExit((event) =>
        this.handleExit(session, event.exitCode, event.signal),
      ),
    );
    this.options.log?.info("remote pty opened", {
      peerId,
      pid: spawned.pty.pid,
      sessionId: session.sessionId,
      threadId,
    });
    this.options.onAudit?.({
      peerId,
      kind: "remote_pty_open",
      sessionId: session.sessionId,
      detail: `${request.backend}:${threadId}`,
    });
    const snapshot = await session.replay.snapshot();
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      shell: session.shell,
      foregroundCommand: session.foregroundCommand,
      status: this.liveStatus(session, rawOutput),
      snapshot,
    };
  }

  /** The shell can exit while its screen is read. A caller then told "running"
   *  would hold a stream that nothing ends. */
  private liveStatus(session: FederationPtySession, rawOutput?: RawOutput): "running" | "exited" {
    return this.sessionsById.get(session.sessionId) === session
      && (!session.ended || (rawOutput && session.rawOutput === rawOutput)) ? "running" : "exited";
  }

  input(peerId: FederationInstanceId, request: FederationPtyInputRequest): void {
    this.inputBytes(peerId, request.sessionId, Buffer.from(request.dataBase64, "base64"));
  }

  inputBytes(peerId: FederationInstanceId, sessionId: string, bytes: Uint8Array): void {
    const session = this.requireSession(peerId, sessionId);
    // Nobody is left to read it, and an error here would close the peer's
    // whole connection.
    if (session.ended) return;
    // The shell must be at every size this owner has accepted before it
    // reads the next input. A paced resize is applied now, and a recent one
    // is set again in case the shell wrote an older size back. ConPTY keeps
    // the console size itself.
    session.resizes.flush();
    if ((this.options.platform ?? process.platform) !== "win32") {
      session.resizes.reassert((cols, rows) => session.pty.resize(cols, rows));
    }
    session.decoder ??= new TextDecoder("utf-8", { ignoreBOM: true });
    const text = session.decoder.decode(bytes, { stream: true });
    if (text) session.pty.write(text);
  }

  resize(peerId: FederationInstanceId, request: FederationPtyResizeRequest): void {
    const session = this.requireSession(peerId, request.sessionId);
    if (session.ended) return;
    session.resizes.request(request.cols, request.rows);
  }

  ack(peerId: FederationInstanceId, request: FederationPtyAckRequest): void {
    const session = this.requireSession(peerId, request.sessionId);
    const bytes = Number.isFinite(request.bytes) ? Math.max(0, request.bytes) : 0;
    session.unackedBytes = Math.max(0, session.unackedBytes - bytes);
    if (session.paused && session.unackedBytes <= FEDERATION_PTY_LOW_WATER_BYTES) {
      session.paused = false;
      session.pty.resume();
    }
    // Any ack proves the peer is alive and draining: clear the dead-peer
    // watchdog, re-arming it only if the session is still parked.
    this.clearAckWatchdog(session);
    if (session.paused) {
      this.armAckWatchdog(session);
    }
  }

  close(peerId: FederationInstanceId, request: FederationPtyCloseRequest): void {
    const record = this.archived.get(request.sessionId);
    if (record?.peerId === peerId) {
      if (!request.retainHistory) {
        this.archived.delete(request.sessionId);
        if (!record.volatileThread) void this.options.historyStore?.remove(request.sessionId).catch(() => undefined);
      }
      if (!this.sessionsById.has(request.sessionId)) return;
    }
    const session = this.requireSession(peerId, request.sessionId);
    this.scheduleReap(session, request.retainHistory ? "disconnect" : "close");
  }

  /** Live session count for a peer (diagnostics/tests). */
  sessionCountForPeer(peerId: FederationInstanceId): number {
    let count = 0;
    for (const session of this.sessionsById.values()) {
      if (session.peerId === peerId) count += 1;
    }
    return count;
  }

  /** A viewer-only client has no notification route. Keep its muted sink
   * until reattachment so late output cannot enter the legacy transport. */
  suspendRawOutput(peerId: string, sessionId: string, output: RawOutput): void {
    const session = this.sessionsById.get(sessionId);
    if (session?.peerId !== peerId || session.rawOutput !== output) return;
    this.scheduleReap(session, "disconnect");
  }

  detachRawOutput(peerId: string, sessionId: string, output: RawOutput): void {
    const session = this.sessionsById.get(sessionId);
    // A snapshot may have already rebound the shell on another transport.
    if (session?.peerId === peerId && session.rawOutput === output) session.rawOutput = undefined;
  }

  notifyPeerDisconnected(peerId: FederationInstanceId): void {
    this.peerEpochs.set(peerId, (this.peerEpochs.get(peerId) ?? 0) + 1);
    this.detachPeer(peerId);
  }

  /** The peer stayed connected, but over a different route. The notice is
   *  coalesced through every gateway, so an open that already uses the new
   *  route can still be starting when it arrives. */
  notifyPeerRerouted(peerId: FederationInstanceId): void {
    this.routeEpochs.set(peerId, (this.routeEpochs.get(peerId) ?? 0) + 1);
    this.detachPeer(peerId);
    this.notifyPeerConnected(peerId);
  }

  private detachPeer(peerId: FederationInstanceId): void {
    for (const session of this.sessionsById.values()) {
      if (session.peerId === peerId) {
        // A raw stream belongs to one transport. A surviving shell resumes
        // through the peer's current notification route after its snapshot.
        session.rawOutput = undefined;
        session.heldOutput = undefined;
        this.scheduleReap(session, "disconnect");
      }
    }
  }

  notifyPeerConnected(peerId: FederationInstanceId): void {
    for (const session of this.sessionsById.values()) {
      if (
        session.peerId === peerId &&
        session.reapTimer &&
        session.reapReason === "disconnect"
      ) {
        // A transport blip healed inside the grace window: the viewer's
        // renderer still holds this sessionId and resumes on it directly.
        clearTimeout(session.reapTimer);
        session.reapTimer = undefined;
        session.reapReason = undefined;
        // The snapshot waits for the parser. Output printed meanwhile follows
        // it, or the viewer reports the outage as skipped frames.
        const held: FederationPtyOutputParams[] = [];
        session.heldOutput = held;
        session.recovered = session.replay.snapshot().then((snapshot) => {
          if (session.heldOutput !== held) return;
          session.heldOutput = undefined;
          if (this.sessionsById.get(session.sessionId) !== session || session.rawOutput || session.reapTimer) return;
          this.options.sendNotification(peerId, FEDERATION_PTY_OUTPUT_METHOD, {
            sessionId: session.sessionId, seq: snapshot.seq, dataBase64: "", snapshot,
          } satisfies FederationPtyOutputParams);
          for (const frame of held) this.options.sendNotification(peerId, FEDERATION_PTY_OUTPUT_METHOD, frame);
          session.unackedBytes = 0;
          if (session.paused) { session.paused = false; session.pty.resume(); }
          this.clearAckWatchdog(session);
        }).catch(() => {
          if (session.heldOutput === held) this.releaseHeldOutput(session);
        });
        this.settleExit(session);
      }
    }
  }

  private assertWorktreeAvailable(cwd: string | undefined): void {
    if ([...this.removingWorktrees].some((worktree) => this.isInWorktree(cwd, worktree))) {
      throw new Error("This worktree is being removed; a remote terminal cannot be opened here.");
    }
  }

  private isInWorktree(cwd: string | undefined, worktreePath: string): boolean {
    return isWithinWorktree(cwd, worktreePath, this.options.platform ?? process.platform);
  }

  hasOpenIn(worktreePath: string): boolean {
    return [...this.sessionsById.values()].some((session) => this.isInWorktree(session.cwd, worktreePath))
      || [...this.pendingOpens].some((pending) => pending.cwd === undefined || this.isInWorktree(pending.cwd, worktreePath));
  }

  async withWorktreeClosed<T>(worktreePath: string, work: () => Promise<T>, assertCurrent?: () => void): Promise<T> {
    assertCurrent?.();
    this.assertWorktreeAvailable(worktreePath);
    this.removingWorktrees.add(worktreePath);
    try {
      // Unknown cwd resolutions must pass the guard above before spawning.
      // Spawns already admitted here must finish registering before collection.
      await Promise.allSettled([...this.pendingOpens]
        .filter((pending) => pending.cwd !== undefined && this.isInWorktree(pending.cwd, worktreePath))
        .map((pending) => pending.promise));
      assertCurrent?.();
      await Promise.all([...this.sessionsById.values()]
        .filter((session) => this.isInWorktree(session.cwd, worktreePath))
        .map(async (session) => {
          assertCurrent?.();
          await this.closeSessionForWorktreeRemoval(session);
        }));
      return await work();
    } finally {
      this.removingWorktrees.delete(worktreePath);
    }
  }

  /** Owner shutdown: kill every remote session immediately. */
  disposeAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    for (const session of Array.from(this.sessionsById.values())) {
      this.killSession(session, "owner_shutdown");
    }
    this.disposePromise = (async () => {
      // A spawn admitted before shutdown still belongs to this owner. Its
      // aborted-open path must observe exit before the daemon can retire.
      await Promise.allSettled([...this.pendingOpens].map((pending) => pending.promise));
      await Promise.all([...this.closing]);
      await Promise.all([...this.checkpoints.values()].flatMap((pending) => [...pending]));
    })();
    return this.disposePromise;
  }

  private requireSession(
    peerId: FederationInstanceId,
    sessionId: string,
  ): FederationPtySession {
    const session = this.sessionsById.get(sessionId);
    // One message for "unknown" and "not yours": a peer probing session ids
    // learns nothing about sessions it does not own.
    if (!session || session.peerId !== peerId) {
      throw new Error("Remote terminal session not found for this peer.");
    }
    return session;
  }

  private scheduleReap(
    session: FederationPtySession,
    reason: "close" | "disconnect",
  ): void {
    if (session.reapTimer) {
      // An explicit close outranks a disconnect reap; never downgrade.
      if (session.reapReason === "close" || reason === "disconnect") {
        return;
      }
      clearTimeout(session.reapTimer);
    }
    session.reapReason = reason;
    const timer = setTimeout(() => {
      session.reapTimer = undefined;
      this.killSession(session, reason);
    }, this.options.graceMs ?? FEDERATION_PTY_REAP_GRACE_MS);
    if (timer.unref) timer.unref();
    session.reapTimer = timer;
  }

  private handleOutput(session: FederationPtySession, data: string): void {
    if (this.sessionsById.get(session.sessionId) !== session) return;
    // Chunk on character boundaries (never mid-code-point) but meter flow
    // control in transported bytes, matching the viewer's ack accounting.
    const limit = session.rawOutput ? 16 * 1024 : FEDERATION_PTY_OUTPUT_CHUNK_CHARS;
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(data.length, offset + limit);
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
      const chunk = data.slice(offset, end);
      offset = end;
      const bytes = Buffer.from(chunk, "utf8");
      session.seq = session.replay.append(chunk, this.now()).seq;
      session.unackedBytes += bytes.length;
      if (session.rawOutput) {
        session.rawOutput(session.sessionId, session.seq, bytes);
        continue;
      }
      // A false return means the peer link is down: the frame is lost (the
      // viewer surfaces the seq gap on resume, we never repair it) and the
      // disconnect reap owns cleanup. Unacked bytes still accrue, which is
      // exactly what parks the PTY at the high-water mark instead of letting
      // it burn CPU into a dead link.
      const frame = {
        sessionId: session.sessionId,
        seq: session.seq,
        dataBase64: bytes.toString("base64"),
      } satisfies FederationPtyOutputParams;
      if (session.heldOutput) session.heldOutput.push(frame);
      else this.options.sendNotification(session.peerId, FEDERATION_PTY_OUTPUT_METHOD, frame);
    }
    if (
      !session.paused &&
      session.unackedBytes >= FEDERATION_PTY_HIGH_WATER_BYTES
    ) {
      session.paused = true;
      session.pty.pause();
      this.armAckWatchdog(session);
    }
    if (!session.parsePaused && session.replay.pendingCharacters >= 256 * 1024) {
      session.parsePaused = true;
      if (!session.paused) { session.paused = true; session.pty.pause(); }
      void session.replay.whenDrained().then(() => {
        session.parsePaused = false;
        if (this.sessionsById.get(session.sessionId) === session
          && session.paused && session.unackedBytes < FEDERATION_PTY_LOW_WATER_BYTES) {
          session.paused = false;
          session.pty.resume();
        }
      });
    }
    this.scheduleForegroundCheck(session);
  }

  /** Check now if the last answer is stale, and again once output settles.
   *  The immediate arm catches a command that starts and keeps printing; the
   *  settle arm catches the prompt coming back, which is the transition that
   *  decides whether this shell blocks the viewer's quit.
   *
   *  The settle timer is armed once and left alone rather than re-armed per
   *  chunk: `handleOutput` runs for every delta a streaming command emits
   *  (hundreds a second is normal), and a clear+set on each one is pure
   *  churn. A timer that fires early re-arms itself for the remainder. */
  private scheduleForegroundCheck(session: FederationPtySession): void {
    session.lastOutputAt = this.now();
    if (
      session.lastOutputAt - session.foregroundCheckedAt
      >= FOREGROUND_MAX_INTERVAL_MS
    ) {
      this.publishForegroundCommand(session);
    }
    this.armForegroundSettleTimer(session, FOREGROUND_SETTLE_MS);
  }

  private armForegroundSettleTimer(
    session: FederationPtySession,
    delayMs: number,
  ): void {
    if (session.foregroundSettleTimer) return;
    const timer = setTimeout(() => {
      session.foregroundSettleTimer = undefined;
      const quietFor = this.now() - session.lastOutputAt;
      if (quietFor < FOREGROUND_SETTLE_MS) {
        // Output arrived while this was pending: wait out the remainder
        // instead of reporting a state read mid-stream.
        this.armForegroundSettleTimer(session, FOREGROUND_SETTLE_MS - quietFor);
        return;
      }
      this.publishForegroundCommand(session);
    }, delayMs);
    if (timer.unref) timer.unref();
    session.foregroundSettleTimer = timer;
  }

  private publishForegroundCommand(session: FederationPtySession): void {
    if (this.sessionsById.get(session.sessionId) !== session) return;
    // A reaped session is already gone from the viewer's side; probing the
    // shell and framing a notification for it is wasted work either way.
    if (session.reapReason || session.ended) return;
    const foregroundCommand = this.detectForegroundCommand(session);
    session.foregroundCheckedAt = this.now();
    if (foregroundCommand === session.foregroundCommand) return;
    // Commit only what the peer actually received. `sendNotification` reports
    // an unreachable opener, and this is a send-on-change stream: recording a
    // change that never landed means it is never sent again, leaving the
    // viewer's cached answer stale for the life of the shell.
    const delivered = this.options.sendNotification(
      session.peerId,
      FEDERATION_PTY_STATE_METHOD,
      {
        sessionId: session.sessionId,
        foregroundCommand,
      } satisfies FederationPtyStateParams,
    );
    if (delivered) {
      session.foregroundCommand = foregroundCommand;
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private detectForegroundCommand(session: FederationPtySession): boolean {
    return terminalHasForegroundCommand(
      {
        processName: () => session.pty.process ?? "",
        pid: session.pty.pid,
        shell: session.shell,
      },
      {
        platform: this.options.platform ?? process.platform,
        ...(this.options.readLinuxProcessStat
          ? { readLinuxProcessStat: this.options.readLinuxProcessStat }
          : {}),
        onError: (error) => {
          this.options.log?.warn("remote pty foreground check failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId: session.sessionId,
          });
        },
      },
    );
  }

  private armAckWatchdog(session: FederationPtySession): void {
    if (session.ackWatchdog) return;
    const timer = setTimeout(() => {
      session.ackWatchdog = undefined;
      // Still paused with a full window and not one ack in the whole
      // timeout: the peer's link died without a disconnect event. Reap so
      // the shell cannot sit orphaned forever (the transport never observes
      // this failure mode — this is the ssh ClientAlive analogue).
      this.killSession(session, "ack_timeout");
    }, this.options.pausedAckTimeoutMs ?? FEDERATION_PTY_PAUSED_ACK_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    session.ackWatchdog = timer;
  }

  private clearAckWatchdog(session: FederationPtySession): void {
    if (session.ackWatchdog) {
      clearTimeout(session.ackWatchdog);
      session.ackWatchdog = undefined;
    }
  }

  /** The shell is ending now, before its recovery snapshot was read. Send
   *  the last output, unless a new stream's own snapshot already covers it. */
  private releaseHeldOutput(session: FederationPtySession): void {
    const held = session.heldOutput ?? [];
    session.heldOutput = undefined;
    if (session.rawOutput) return;
    for (const frame of held) this.options.sendNotification(session.peerId, FEDERATION_PTY_OUTPUT_METHOD, frame);
  }

  private releaseListeners(session: FederationPtySession): void {
    for (const disposable of session.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch (error) {
        this.options.log?.warn("remote pty listener dispose failed", {
          error: error instanceof Error ? error.message : String(error),
          sessionId: session.sessionId,
        });
      }
    }
  }

  private handleExit(
    session: FederationPtySession,
    exitCode: number | undefined,
    signal: number | undefined,
  ): void {
    if (this.sessionsById.get(session.sessionId) !== session || session.ended) return;
    session.ended = (hold) => this.finishExit(session, exitCode, signal, hold);
    // Reconnect grace can retain an exited screen, never its process listeners.
    this.releaseListeners(session);
    // A paced resize must not reach a PTY that is gone.
    session.resizes.dispose();
    this.settleExit(session);
  }

  /** The exit travels apart from the output, so it follows everything the
   *  viewer has yet to see: what the shell printed offline, with its recovery
   *  snapshot, or a newer one after another drop, then the live stream. */
  private settleExit(session: FederationPtySession): void {
    if (!session.ended) return;
    // The link is down, so the exit would be lost. It waits for the viewer to
    // return, or for the reap.
    if (session.reapTimer && session.reapReason === "disconnect") return;
    const output = session.rawOutput;
    const recovering = session.heldOutput && session.recovered;
    const waiting = recovering || output?.drained?.();
    if (waiting) {
      void waiting.then(() => {
        // A viewer that stalled has nothing more to wait for.
        if (!recovering && session.rawOutput === output && !output?.closed?.()) session.rawOutput = undefined;
        this.settleExit(session);
      });
      return;
    }
    // A stream closes ahead of the notice that its viewer's link is down.
    if (output?.closed?.() && !session.reapReason) {
      session.rawOutput = undefined;
      return this.scheduleReap(session, "disconnect");
    }
    session.ended(true);
  }

  private finishExit(
    session: FederationPtySession,
    exitCode: number | undefined,
    signal: number | undefined,
    hold = false,
  ): void {
    if (this.sessionsById.get(session.sessionId) !== session) return;
    const sent = this.options.sendNotification(session.peerId, FEDERATION_PTY_EXIT_METHOD, {
      sessionId: session.sessionId,
      exitCode: exitCode ?? null,
      signal: signal ?? null,
    } satisfies FederationPtyExitParams);
    if (!sent && hold && !session.reapReason) return this.scheduleReap(session, "disconnect");
    if (session.reapReason === "close") {
      this.archived.delete(session.sessionId);
      if (!session.volatileThread) void this.options.historyStore?.remove(session.sessionId).catch(() => undefined);
    } else {
      this.checkpoint(session, "exited", exitCode);
    }
    this.deleteSession(session, "exit");
  }

  private killSession(session: FederationPtySession, reason: string): void {
    if (this.sessionsById.get(session.sessionId) !== session) return;
    // Best-effort exit frame first: a still-connected viewer (reconnected
    // inside the grace, or an ack-timeout on a wedged-but-live link) should
    // see its pane end rather than a stale prompt. Returns false harmlessly
    // when the peer is truly gone.
    this.releaseHeldOutput(session);
    // There is no process left to kill, and its exit never fires again.
    if (session.ended) return session.ended();
    this.options.sendNotification(session.peerId, FEDERATION_PTY_EXIT_METHOD, {
      sessionId: session.sessionId,
      exitCode: null,
      signal: null,
    } satisfies FederationPtyExitParams);
    if (reason !== "close") this.checkpoint(session);
    else if (!session.volatileThread) void this.options.historyStore?.remove(session.sessionId).catch(() => undefined);
    // Drop the session first so the kill's own exit event can't re-notify.
    const replayDisposed = this.deleteSession(session, reason);
    void this.terminatePty(session.pty, replayDisposed).catch((error) => {
      this.options.log?.warn("remote pty kill failed", {
        error: error instanceof Error ? error.message : String(error),
        sessionId: session.sessionId,
      });
      this.options.sendNotification(session.peerId, FEDERATION_PTY_ERROR_METHOD, {
        sessionId: session.sessionId,
        message: error instanceof Error ? error.message : String(error),
      } satisfies FederationPtyErrorParams);
    });
  }

  private async closeSessionForWorktreeRemoval(session: FederationPtySession): Promise<void> {
    session.reapReason = "close";
    if (session.ended) return session.ended();
    this.options.sendNotification(session.peerId, FEDERATION_PTY_EXIT_METHOD, {
      sessionId: session.sessionId, exitCode: null, signal: null,
    } satisfies FederationPtyExitParams);
    const replayDisposed = this.deleteSession(session, "worktree_archive");
    if (!session.volatileThread) void this.options.historyStore?.remove(session.sessionId).catch(() => undefined);
    await this.terminatePty(session.pty, replayDisposed);
  }

  private terminatePty(pty: FederationPtyProcess, replayDisposed = Promise.resolve()): Promise<void> {
    const closing = this.waitForPtyExit(pty).then(() => replayDisposed);
    this.closing.add(closing);
    void closing.then(() => this.closing.delete(closing), () => this.closing.delete(closing));
    return closing;
  }

  private async waitForPtyExit(pty: FederationPtyProcess): Promise<void> {
    // node-pty's kill() only signals the shell. destroy() also closes the
    // master; onExit observes both waitpid and the master stream closing.
    // Keep this listener outside the viewer session's disposable listeners.
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    const exitListener = pty.onExit(() => resolveExit());
    let forceKill: NodeJS.Timeout | undefined;
    try {
      if (pty.destroy) pty.destroy();
      else pty.kill();
      if ((this.options.platform ?? process.platform) !== "win32") {
        forceKill = setTimeout(() => {
          try { pty.kill("SIGKILL"); }
          catch (error) { this.options.log?.warn("remote pty force kill failed", { pid: pty.pid, error: String(error) }); }
        }, 500);
      }
      await exited;
    } finally {
      if (forceKill) clearTimeout(forceKill);
      exitListener.dispose();
    }
  }

  private deleteSession(session: FederationPtySession, reason: string): Promise<void> {
    // A queued resize must not reach a PTY that is being torn down.
    session.resizes.dispose();
    const replayDisposed = session.replay.dispose();
    if (session.reapTimer) {
      clearTimeout(session.reapTimer);
      session.reapTimer = undefined;
    }
    this.clearAckWatchdog(session);
    if (session.foregroundSettleTimer) {
      clearTimeout(session.foregroundSettleTimer);
      session.foregroundSettleTimer = undefined;
    }
    this.releaseListeners(session);
    this.sessionsById.delete(session.sessionId);
    this.options.log?.info("remote pty closed", {
      peerId: session.peerId,
      reason,
      sessionId: session.sessionId,
    });
    this.options.onAudit?.({
      peerId: session.peerId,
      kind: "remote_pty_close",
      sessionId: session.sessionId,
      detail: reason,
    });
    return replayDisposed;
  }
}

/**
 * Register the owner-side control handlers. A relayed request remains keyed
 * to its end-to-end origin, not the gateway that carried it, so another
 * client cannot operate the opener's session. Only a gateway-authorized,
 * already-relayed envelope may name an origin other than its transport peer.
 */
export function registerFederationPtyHandlers(params: {
  router: FederationRouter;
  service: FederationPtyService;
  snapshotRaw?: (via: string, peer: string, request: FederationPtyCloseRequest) => Promise<FederationPtyOpenResponse>;
  openRelayed?: (via: string, peer: string, request: FederationPtyOpenRequest) => Promise<FederationPtyOpenResponse>;
  openRaw?: (peer: string, request: FederationPtyOpenRequest) => Promise<FederationPtyOpenResponse>;
}): void {
  const requester = (
    envelope: FederationRequestEnvelope,
    sourcePeerId: FederationInstanceId | undefined,
  ): FederationInstanceId => {
    const originInstanceId = envelope.sourceInstanceId;
    if (!sourcePeerId || !isFederationInstanceId(originInstanceId)) {
      throw new Error(
        "Remote terminal request is missing a valid authenticated origin.",
      );
    }
    if (sourcePeerId === originInstanceId) {
      return originInstanceId;
    }
    if (!params.router.authenticatesOrigin(envelope, sourcePeerId)) {
      throw new Error(
        "Remote terminal relay is not authorized for the claimed origin.",
      );
    }
    return originInstanceId;
  };
  params.router.registerHandler(FEDERATION_PTY_METHODS.list, (envelope, sourcePeerId) =>
    params.service.list(requester(envelope, sourcePeerId), envelope.params as { backend: AppServerBackendKind; threadId: string }));
  params.router.registerHandler(FEDERATION_PTY_METHODS.snapshot, (envelope, sourcePeerId) => {
    const peer = requester(envelope, sourcePeerId);
    const request = envelope.params as FederationPtyCloseRequest;
    if (request.pwf3StreamId !== undefined && sourcePeerId && params.snapshotRaw) {
      return params.snapshotRaw(sourcePeerId, peer, request);
    }
    return params.service.snapshot(peer, request);
  });
  params.router.registerHandler(FEDERATION_PTY_METHODS.rename, (envelope, sourcePeerId) => {
    params.service.rename(requester(envelope, sourcePeerId), envelope.params as { sessionId: string; name: string });
    return {};
  });
  params.router.registerHandler(
    FEDERATION_PTY_METHODS.open,
    async (envelope, sourcePeerId) => {
      const peer = requester(envelope, sourcePeerId);
      const request = envelope.params as FederationPtyOpenRequest;
      if (request.pwf3StreamId !== undefined) {
        if (sourcePeerId && sourcePeerId !== peer && params.openRelayed) {
          return params.openRelayed(sourcePeerId, peer, request);
        }
        if (sourcePeerId !== peer || !params.openRaw) throw new Error("Direct terminal link required");
        return params.openRaw(peer, request);
      }
      return params.service.open(peer, request);
    },
  );
  params.router.registerHandler(
    FEDERATION_PTY_METHODS.input,
    (envelope, sourcePeerId) => {
      params.service.input(
        requester(envelope, sourcePeerId),
        envelope.params as FederationPtyInputRequest,
      );
      return {};
    },
  );
  params.router.registerHandler(
    FEDERATION_PTY_METHODS.resize,
    (envelope, sourcePeerId) => {
      params.service.resize(
        requester(envelope, sourcePeerId),
        envelope.params as FederationPtyResizeRequest,
      );
      return {};
    },
  );
  params.router.registerHandler(
    FEDERATION_PTY_METHODS.ack,
    (envelope, sourcePeerId) => {
      params.service.ack(
        requester(envelope, sourcePeerId),
        envelope.params as FederationPtyAckRequest,
      );
      return {};
    },
  );
  params.router.registerHandler(
    FEDERATION_PTY_METHODS.close,
    (envelope, sourcePeerId) => {
      params.service.close(
        requester(envelope, sourcePeerId),
        envelope.params as FederationPtyCloseRequest,
      );
      return {};
    },
  );
}

export type FederationRemotePtyOperations = {
  list?(request: { backend: AppServerBackendKind; threadId: string }): Promise<IntegratedTerminalSessionSummary[]>;
  snapshot?(request: FederationPtyCloseRequest): Promise<FederationPtyOpenResponse>;
  /** Bind a new output stream after the owner reports that it dropped the
   *  last one. Absent where output is not carried on its own stream. */
  recover?(request: { sessionId: string }): Promise<void>;
  rename?(request: { sessionId: string; name: string }): Promise<void>;
  open(request: FederationPtyOpenRequest): Promise<FederationPtyOpenResponse>;
  input(request: FederationPtyInputRequest): Promise<void>;
  resize(request: FederationPtyResizeRequest): Promise<void>;
  ack(request: FederationPtyAckRequest): Promise<void>;
  close(request: FederationPtyCloseRequest): Promise<void>;
};

/** Viewer-side control client over the peer's RPC endpoint. */
export class FederationRemotePtyClient implements FederationRemotePtyOperations {
  constructor(private readonly rpc: FederationRpcEndpoint) {}

  async list(request: { backend: AppServerBackendKind; threadId: string }): Promise<IntegratedTerminalSessionSummary[]> {
    return this.rpc.request({ method: FEDERATION_PTY_METHODS.list, params: request });
  }
  async snapshot(request: FederationPtyCloseRequest): Promise<FederationPtyOpenResponse> {
    return this.rpc.request({ method: FEDERATION_PTY_METHODS.snapshot, params: request });
  }
  async rename(request: { sessionId: string; name: string }): Promise<void> {
    await this.rpc.request({ method: FEDERATION_PTY_METHODS.rename, params: request });
  }
  async open(request: FederationPtyOpenRequest): Promise<FederationPtyOpenResponse> {
    return await this.rpc.request<FederationPtyOpenResponse>({
      method: FEDERATION_PTY_METHODS.open,
      params: request,
    });
  }

  async input(request: FederationPtyInputRequest): Promise<void> {
    await this.rpc.request({
      method: FEDERATION_PTY_METHODS.input,
      params: request,
    });
  }

  async resize(request: FederationPtyResizeRequest): Promise<void> {
    await this.rpc.request({
      method: FEDERATION_PTY_METHODS.resize,
      params: request,
    });
  }

  async ack(request: FederationPtyAckRequest): Promise<void> {
    await this.rpc.request({
      method: FEDERATION_PTY_METHODS.ack,
      params: request,
    });
  }

  async close(request: FederationPtyCloseRequest): Promise<void> {
    await this.rpc.request({
      method: FEDERATION_PTY_METHODS.close,
      params: request,
    });
  }
}

export function isFederationPtyStreamMethod(method: string): boolean {
  return (
    method === FEDERATION_PTY_OUTPUT_METHOD ||
    method === FEDERATION_PTY_STATE_METHOD ||
    method === FEDERATION_PTY_EXIT_METHOD ||
    method === FEDERATION_PTY_ERROR_METHOD
  );
}
