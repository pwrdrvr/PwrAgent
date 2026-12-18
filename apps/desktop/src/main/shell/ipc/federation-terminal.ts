import type { WebContents } from "electron";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { isFederationInstanceId, isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  INTEGRATED_TERMINAL_ERROR_CHANNEL,
  INTEGRATED_TERMINAL_EXIT_CHANNEL,
  INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
} from "../../../shared/ipc";
import type {
  TerminalSnapshot,
  IntegratedTerminalCloseRequest,
  IntegratedTerminalCreateRequest,
  IntegratedTerminalCreateResponse,
  IntegratedTerminalRemoteInfo,
  IntegratedTerminalResizeRequest,
  IntegratedTerminalSessionSummary,
  IntegratedTerminalSetPanelHiddenRequest,
  IntegratedTerminalWriteRequest,
} from "../../../shared/integrated-terminal";
import {
  FEDERATION_PTY_ACK_INTERVAL_BYTES,
  type FederationPtyOpenResponse,
  type FederationPtyStreamEvent,
} from "../../federation/federation-pty-service";
import { terminalsForThread } from "../../terminal/integrated-terminal-service";
import { PtyResizeCoalescer } from "../../terminal/pty-resize";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { getMainLogger } from "../../log";
import { federationWindowTargetForWebContents } from "../window";

const log = getMainLogger("pwragent:federation-terminal");

function isUnsupportedPtyMethod(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) return error.code === "method_not_found";
  return /\b(?:unknown|unsupported) method\b|\bmethod (?:not found|not supported)\b/i.test(String(error));
}

function logRemoteResizeFailure(error: unknown): void {
  log.warn("remote terminal resize failed", {
    error: error instanceof Error ? error.message : String(error),
  });
}

/** Mirrors the local service's replay buffer so a pane remount inside the
 *  viewer replays scrollback without any server-side persistence. */
const OUTPUT_BUFFER_LIMIT = 128 * 1024;

type RemoteTerminalSession = {
  sessionId: string;
  ownerSessionId: string;
  snapshot?: TerminalSnapshot;
  name?: string;
  status?: "running" | "exited" | "restored";
  threadKey: string;
  target: FederationRemoteTarget;
  cwd: string;
  shell: string;
  buffer: string;
  panelHidden: boolean;
  createdAt: number;
  webContents: WebContents;
  /** Last stream sequence number seen; gaps are surfaced, never repaired. */
  lastSeq: number;
  /** Output bytes consumed since the last pty.ack. */
  consumedBytes: number;
  /** Owner-reported "a command is running in here". Only the owner can see
   *  it, so an owner that never reports leaves this true and the shell keeps
   *  blocking quit — the conservative answer, unchanged from before. */
  foregroundCommand: boolean;
  /**
   * Paces `pty.resize` onto the wire. Holds the size this session last SENT,
   * never a belief about the shell: the owner clamps and paces again on
   * arrival and stays authoritative. Shared by every pane in the window that
   * attaches to this session, which is what makes it the shell's one writer.
   */
  resizes: PtyResizeCoalescer;
  /** Stream events held while a resume's `pty.open` is in flight. The new
   *  shell numbers its frames from 1, so judging them against the saved
   *  history's watermark would drop them as duplicates. */
  resumeQueue?: { event: FederationPtyStreamEvent; acknowledge: boolean }[];
};

/**
 * Viewer-side remote terminal sessions, one registry entry per federation
 * window pane. The renderer stays protocol-unaware: it speaks the exact
 * INTEGRATED_TERMINAL_* IPC surface it uses for local shells, and this bridge
 * translates to `pty.*` federation RPCs plus streamed notifications.
 */
type PendingRemoteOpen = {
  closeRequested: boolean;
  promise: Promise<IntegratedTerminalCreateResponse>;
};

export class FederationTerminalBridge {
  constructor(
    private readonly options: {
      /**
       * Local PTY sessions to merge into this window's session broadcasts.
       * The MAIN window hosts local and remote sessions side by side and
       * the renderer replaces its whole list per event; a federation window
       * passes nothing — local shells must never leak into peer branding.
       */
      localSessionsFor?: (
        webContents: WebContents,
      ) => IntegratedTerminalSessionSummary[];
    } = {},
  ) {}

  private readonly sessionsById = new Map<string, RemoteTerminalSession>();
  /** In-flight `pty.open`s keyed by `${webContentsId}:${threadKey}`. This is
   *  the remote analogue of the local service's close-during-spawn hardening:
   *  a close issued while the open is still in flight must kill the session
   *  the moment it exists, and a concurrent second create must attach to the
   *  first open instead of spawning a second owner-side shell. */
  private readonly pendingOpens = new Map<string, PendingRemoteOpen>();
  private readonly watchedWebContents = new Set<WebContents>();
  private unsubscribeStreamEvents?: () => void;
  private earlyEvents: FederationPtyStreamEvent[] = [];
  private earlyChars = 0;

  async createOrAttach(
    request: IntegratedTerminalCreateRequest,
    webContents: WebContents,
  ): Promise<IntegratedTerminalCreateResponse> {
    const threadKey = request.threadKey.trim();
    if (!threadKey) {
      throw new Error("A thread key is required to start a remote terminal.");
    }
    // Reattach before target resolution so a pane remount never needs to
    // re-supply the target it created with. A pane that already holds an id
    // names its own shell; without one, "this thread's terminal" is the
    // oldest the window owns.
    const requestedId = request.sessionId?.trim();
    const existing = requestedId
      ? this.ownedSession(webContents, requestedId)
      : this.sessionsForThread(webContents, threadKey)[0];
    if (existing) {
      if (existing.threadKey !== threadKey
        || (request.federationTarget && request.federationTarget.instanceId !== existing.target.instanceId)) {
        throw new Error("That terminal belongs to a different thread.");
      }
      if (request.resume && (existing.status === "restored" || existing.status === "exited")) {
        return await this.resumeRemote(existing, request);
      }
      const client = getDesktopFederationRuntime().remotePty(existing.target);
      if (client.snapshot) {
        try {
          const response = await client.snapshot({ sessionId: existing.ownerSessionId });
          existing.snapshot = response.snapshot;
          existing.lastSeq = Math.max(existing.lastSeq, response.snapshot?.seq ?? 0);
          existing.status = response.status;
          existing.foregroundCommand = response.status && response.status !== "running"
            ? false : response.foregroundCommand ?? existing.foregroundCommand;
        } catch (error) {
          // The client exposes all methods even when an older owner does not.
          // Keep its existing buffer/stream attachment; never spawn a fallback.
          if (!isUnsupportedPtyMethod(error)) throw error;
        }
      }
      return this.toCreateResponse(existing);
    }
    const target = this.requireTarget(webContents, request);
    const pendingKey = this.pendingKey(webContents, requestedId || threadKey);
    const inFlight = this.pendingOpens.get(pendingKey);
    if (inFlight) {
      return await inFlight.promise;
    }
    const identity = parseThreadIdentityKey(threadKey);
    if (!identity?.threadId) {
      throw new Error("Remote terminal thread key is malformed.");
    }
    const { backend, threadId } = identity;
    const pending: PendingRemoteOpen = {
      closeRequested: false,
      promise: Promise.resolve() as unknown as Promise<IntegratedTerminalCreateResponse>,
    };
    // Register the pending open before any runtime lookup can throw. Without
    // this boundary, synchronous denial runs finally before the map entry
    // exists, leaving the rejected promise cached after registration.
    pending.promise = Promise.resolve().then(async () => {
      try {
        // The viewer sends only the thread identity and dimensions. Shell and
        // cwd are resolved by the owning instance from ITS thread state.
        this.ensureStreamSubscription();
        const client = getDesktopFederationRuntime().remotePty(target);
        // Discover owner-held sessions when first opening a thread after viewer
        // restart. New explicitly skips discovery and creates another shell.
        const discovered = !request.newSession && !request.attachOnly && client.list
          ? await client.list({ backend, threadId }).catch((error: unknown) => {
              // Older owners do not implement discovery. A lost connection or
              // denied request must not silently turn attach into a new shell.
              if (isUnsupportedPtyMethod(error)) return [];
              throw error;
            }) : [];
        // A shell this window already holds is never adopted again under a
        // second viewer id: it would draw twice and gain a second writer.
        const held = new Set(this.sessionsForWindow(webContents)
          .filter((session) => session.target.instanceId === target.instanceId)
          .map((session) => session.ownerSessionId));
        const recovered = discovered.filter((summary) => !held.has(summary.sessionId));
        const first = recovered[0];
        const opened = first && client.snapshot
          ? await client.snapshot({ sessionId: first.sessionId })
          : request.attachOnly
            ? await Promise.reject(new Error("Remote terminal is unavailable. Create a new terminal to start a shell."))
            : await client.open({
            backend,
            threadId,
            cols: request.cols,
            rows: request.rows,
          });
        if (pending.closeRequested || webContents.isDestroyed()) {
          // The pane was dismissed (or the window died) while the open was in
          // flight. Registering + broadcasting the session anyway would make
          // the renderer re-adopt a shell the user already closed — the exact
          // regression the local service's pendingClose hardening fixed.
          void getDesktopFederationRuntime()
            .remotePty(target)
            .close({ sessionId: opened.sessionId })
            .catch(() => {
              // Peer unreachable — the owner's disconnect reap covers it.
            });
          throw new Error("Remote terminal was closed before it finished starting.");
        }
        // Seeded with the grid this pane opened at, which is exactly what
        // the `pty.open` above already carried to the owner. Unseeded, the
        // renderer's first `fitAddon.fit()` after attach — which proposes
        // that same grid straight back — spent a round trip restating it.
        const resizes: PtyResizeCoalescer = new PtyResizeCoalescer({
          apply: (cols, rows) => {
            void getDesktopFederationRuntime()
              .remotePty(target)
              .resize({ sessionId: opened.sessionId, cols, rows })
              .catch((error) => {
                // The coalescer recorded this size when the send went out.
                // Withdraw it, or the next fit asking for the same grid is
                // deduplicated away and the shell never gets it.
                resizes.forget(cols, rows);
                logRemoteResizeFailure(error);
              });
          },
          onDeferredError: logRemoteResizeFailure,
          spawnedCols: request.cols,
          spawnedRows: request.rows,
        });
        const session: RemoteTerminalSession = {
          sessionId: requestedId || opened.sessionId,
          ownerSessionId: opened.sessionId,
          snapshot: opened.snapshot,
          status: opened.status,
          name: first?.name,
          threadKey,
          target,
          cwd: opened.cwd,
          shell: opened.shell,
          buffer: "",
          panelHidden: false,
          createdAt: first?.createdAt ?? Date.now(),
          webContents,
          lastSeq: opened.snapshot?.seq ?? 0,
          consumedBytes: 0,
          // An owner that predates `pty.state` omits this; stay conservative.
          foregroundCommand: opened.status && opened.status !== "running" ? false : opened.foregroundCommand ?? true,
          resizes,
        };
        this.sessionsById.set(session.sessionId, session);
        // Each window has its own attachment to the canonical owner session.
        for (const summary of recovered.slice(1)) {
          const alias = `remote:${webContents.id}:${target.instanceId}:${summary.sessionId}`;
          if (this.sessionsById.has(alias)) continue;
          this.sessionsById.set(alias, { ...session, ...summary, sessionId: alias,
            ownerSessionId: summary.sessionId, snapshot: undefined, lastSeq: 0,
            foregroundCommand: !summary.status || summary.status === "running",
            resizes: new PtyResizeCoalescer({
              apply: (cols, rows) => { void client.resize({ sessionId: summary.sessionId, cols, rows }).catch(() => undefined); },
              spawnedCols: request.cols, spawnedRows: request.rows,
            }),
          });
        }
        const queued = this.earlyEvents;
        this.earlyEvents = [];
        this.earlyChars = 0;
        for (const event of queued) this.handleStreamEvent(event);
        this.ensureStreamSubscription();
        this.watchWebContents(webContents);
        this.broadcastSessions(webContents);
        return this.toCreateResponse(session);
      } finally {
        this.pendingOpens.delete(pendingKey);
      }
    });
    this.pendingOpens.set(pendingKey, pending);
    return await pending.promise;
  }

  write(request: IntegratedTerminalWriteRequest, webContents: WebContents): void {
    const session = this.ownedSession(webContents, request.sessionId);
    if (!session || (session.status && session.status !== "running")) return;
    void getDesktopFederationRuntime()
      .remotePty(session.target)
      .input({
        sessionId: session.ownerSessionId,
        dataBase64: Buffer.from(request.data, "utf8").toString("base64"),
      })
      .catch((error) => {
        this.sendError(session, error);
      });
  }

  /**
   * Every resize used to become a `pty.resize` RPC. The owner's own coalescer
   * then dropped the no-ops — correctly, so a remote vim never redrew — but
   * only after the round trip had already been paid, which left the redundant
   * post-attach fit costing a request for a size the owner was already at.
   *
   * Filtering here rests on this session being the shell's only writer:
   * `pty.open` spawns a fresh PTY for every open, the owner accepts a resize
   * only from the peer that opened it, and only this window can name the
   * session. If a shell ever gains a second writer, this filter has to change
   * with it — a pane re-sending its own last size is then exactly how it takes
   * the shell back, and dropping that request would strand it.
   */
  resize(request: IntegratedTerminalResizeRequest, webContents: WebContents): void {
    const session = this.ownedSession(webContents, request.sessionId);
    if (!session) return;
    session.resizes.request(request.cols, request.rows);
  }

  close(request: IntegratedTerminalCloseRequest, webContents: WebContents): void {
    // Mirrors the local service: a thread key closes every terminal the
    // thread owns in this window, an id closes exactly one — and an id that
    // names nothing live closes nothing, rather than widening to the thread
    // and dropping shells the caller never named.
    const sessions = request.sessionId
      ? toRemoteTargets(this.ownedSession(webContents, request.sessionId))
      : request.threadKey
        ? this.sessionsForThread(webContents, request.threadKey.trim())
        : [];
    if (sessions.length === 0) {
      if (request.sessionId) {
        const pending = this.pendingOpens.get(this.pendingKey(webContents, request.sessionId));
        if (pending) pending.closeRequested = true;
      }
      // Nothing registered yet. If the open is still in flight, mark it so
      // the session is closed the moment it exists instead of the close
      // being silently lost. Only for a close that named no terminal: a
      // caller holding an id already had its open resolve, so an in-flight
      // one on the same thread belongs to a different pane.
      if (request.threadKey && !request.sessionId) {
        const pending = this.pendingOpens.get(
          this.pendingKey(webContents, request.threadKey.trim()),
        );
        if (pending) {
          pending.closeRequested = true;
        }
      }
      return;
    }
    for (const session of sessions) {
      this.dropSession(session);
    }
    this.broadcastSessions(webContents);
    for (const session of sessions) {
      void getDesktopFederationRuntime()
        .remotePty(session.target)
        .close({ sessionId: session.ownerSessionId })
        .catch((error) => {
          // The owner's disconnect reap covers an undeliverable close.
          log.warn("remote terminal close failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }

  rename(sessionId: string, name: string, webContents: WebContents): void {
    const session = this.ownedSession(webContents, sessionId);
    if (!session) return;
    session.name = name.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 80);
    void getDesktopFederationRuntime().remotePty(session.target)
      .rename?.({ sessionId: session.ownerSessionId, name: session.name }).catch((error) => this.sendError(session, error));
    this.broadcastSessions(webContents);
  }

  setPanelHidden(
    request: IntegratedTerminalSetPanelHiddenRequest,
    webContents: WebContents,
  ): void {
    const session = this.ownedSession(webContents, request.sessionId);
    if (!session || session.panelHidden === request.hidden) return;
    session.panelHidden = request.hidden;
    this.broadcastSessions(webContents);
  }

  listSessions(webContents: WebContents): IntegratedTerminalSessionSummary[] {
    // Resolve peer identity ONCE per list build: connectedPeerTargets walks
    // the gateway directory, the store, and live connections and composes
    // display labels, and this runs on every session broadcast.
    const identities = this.remoteIdentities();
    return this.sessionsForWindow(webContents)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((session) => this.toSummary(session, identities));
  }

  /**
   * Live remote sessions running a command, across windows, for the quit
   * blocker. Quitting the viewer ends these shells, and silently killing one
   * mid-command is the failure this dialog exists to prevent.
   *
   * The foreground signal lives on the owner, so the owner computes it and
   * pushes it over `pty.state`; this is the viewer's cached copy. An owner
   * that never reports leaves every session flagged, which is the behavior
   * this had before the signal existed.
   *
   * Each row carries its owning peer: the quit dialog names a thread by
   * looking it up, and a remote thread is not in THIS instance's thread list,
   * so a peer-blind lookup can only fall back to the raw thread id.
   */
  quitSnapshotSessions(options?: { includeIdle?: boolean }): Array<{
    sessionId: string;
    threadKey: string;
    target: FederationRemoteTarget;
    instanceLabel?: string;
  }> {
    const identities = this.remoteIdentities();
    // Same rule the local service applies in `getQuitSnapshot`: a shell
    // sitting at a prompt is not work in progress. Before the owner reported
    // this, every idle remote shell blocked the viewer's quit while the
    // identical local shell did not.
    return [...this.sessionsById.values()]
      .filter((session) => options?.includeIdle || session.foregroundCommand)
      .map((session) => {
        const instanceLabel = identities.get(
          session.target.instanceId,
        )?.instanceLabel;
        return {
          sessionId: session.sessionId,
          threadKey: session.threadKey,
          target: session.target,
          ...(instanceLabel ? { instanceLabel } : {}),
        };
      });
  }

  /**
   * Un-hide one remote terminal's panel and report the window that hosts it.
   * The local PTY registry knows nothing about these sessions, so asking only
   * it — as the quit dialog's row link once did — reports "no such session"
   * for every shell running on a peer and reveals nothing.
   *
   * Remote mounts allocate a PTY per viewer window, so one thread open in two
   * windows is two terminals with two ids. Addressing the id therefore lands
   * on the shell whose row the operator actually clicked, where addressing
   * the thread used to reveal both and then guess which window to navigate.
   */
  revealSession(
    sessionId: string,
    instanceId?: string,
  ): { threadKey: string; owner: WebContents } | undefined {
    const session = this.sessionsById.get(sessionId);
    if (!session || session.webContents.isDestroyed()) {
      return undefined;
    }
    // Two instances can hold the same `backend:threadId`. When the caller
    // knows which one it means, honor it rather than revealing a shell on
    // the wrong machine.
    if (instanceId && session.target.instanceId !== instanceId) {
      return undefined;
    }
    if (session.panelHidden) {
      session.panelHidden = false;
      this.broadcastSessions(session.webContents);
    }
    return { threadKey: session.threadKey, owner: session.webContents };
  }

  dispose(): void {
    this.unsubscribeStreamEvents?.();
    this.unsubscribeStreamEvents = undefined;
    for (const session of this.sessionsById.values()) session.resizes.dispose();
    this.sessionsById.clear();
    this.watchedWebContents.clear();
  }

  private requireTarget(
    webContents: WebContents,
    request: IntegratedTerminalCreateRequest,
  ): FederationRemoteTarget {
    // The window's own target stays authoritative: a federation window can
    // never be steered at a different peer by a renderer-supplied field.
    const windowTarget = federationWindowTargetForWebContents(webContents);
    if (windowTarget) {
      return windowTarget;
    }
    // Main-window path: a remote-pinned thread's terminal names its owning
    // instance per request. The owner still resolves shell + cwd itself and
    // capability-checks remote_pty, exactly as for federation windows — but
    // main must not forward an unvalidated renderer-supplied id to the
    // transport, where an unknown peer falls through to the gateway relay
    // and surfaces as an opaque transport error. Same three checks
    // openFederationWindow applies to its target.
    const requested = request.federationTarget;
    if (requested && isRemoteFederationTarget(requested)) {
      if (!isFederationInstanceId(requested.instanceId)) {
        throw new Error("Invalid remote terminal federation target.");
      }
      const peer = getDesktopFederationRuntime()
        .connectedPeerTargets()
        .find(
          (candidate) => candidate.target.instanceId === requested.instanceId,
        );
      if (!peer) {
        throw new Error(
          `${getDesktopFederationRuntime().peerErrorLabel(requested.instanceId)} is not connected.`,
        );
      }
      if (!peer.capabilities.includes("remote_pty")) {
        throw new Error(
          `Remote terminal not granted by ${peer.label} (remote_pty capability).`,
        );
      }
      return requested;
    }
    // Defense in depth: never fall through to spawning a LOCAL shell for a
    // request that meant to reach a peer.
    throw new Error(
      "Remote terminal sessions run on the owning instance; no federation target was provided.",
    );
  }

  /** Whether this bridge owns the given session for this window. */
  hasSession(webContents: WebContents, sessionId: string): boolean {
    return this.ownedSession(webContents, sessionId) !== undefined
      || this.pendingOpens.has(this.pendingKey(webContents, sessionId));
  }

  /**
   * Whether a close/panel request for this thread belongs to the bridge:
   * either a registered session or an open still in flight (which the close
   * path must be able to mark).
   */
  hasThreadSession(webContents: WebContents, threadKey: string): boolean {
    const trimmed = threadKey.trim();
    return (
      this.sessionsForThread(webContents, trimmed).length > 0
      || this.pendingOpens.has(this.pendingKey(webContents, trimmed))
    );
  }

  private ensureStreamSubscription(): void {
    this.unsubscribeStreamEvents ??= getDesktopFederationRuntime()
      .onRemotePtyEvent((event) => this.handleStreamEvent(event));
  }

  private handleStreamEvent(event: FederationPtyStreamEvent): void {
    const sessions = [...this.sessionsById.values()].filter((candidate) =>
      candidate.ownerSessionId === event.params.sessionId && candidate.target.instanceId === event.peerId);
    if (!sessions.length && this.pendingOpens.size > 0 && this.earlyChars < 1024 * 1024) {
      this.earlyEvents.push(event);
      this.earlyChars += event.kind === "output" ? event.params.dataBase64.length : 256;
    }
    sessions.forEach((session, index) => this.handleSessionStreamEvent(session, event, index === 0));
  }

  private handleSessionStreamEvent(session: RemoteTerminalSession, event: FederationPtyStreamEvent, acknowledge: boolean): void {
    if (session.resumeQueue) {
      session.resumeQueue.push({ event, acknowledge });
      return;
    }
    if (event.kind === "output") {
      if (event.params.snapshot) {
        if (event.params.snapshot.seq < session.lastSeq) return;
        session.snapshot = event.params.snapshot;
        session.lastSeq = event.params.snapshot.seq;
        this.send(session, INTEGRATED_TERMINAL_OUTPUT_CHANNEL, { sessionId: session.sessionId, data: "", snapshot: session.snapshot });
        return;
      }
      if (event.params.seq <= session.lastSeq) return;
      const data = Buffer.from(event.params.dataBase64, "base64").toString("utf8");
      if (event.params.seq !== session.lastSeq + 1) {
        this.send(session, INTEGRATED_TERMINAL_ERROR_CHANNEL, {
          sessionId: session.sessionId,
          message: `Remote terminal stream skipped from frame ${session.lastSeq} to ${event.params.seq}.`,
        });
      }
      session.lastSeq = event.params.seq;
      session.buffer = trimBufferedOutput(session.buffer + data);
      this.send(session, INTEGRATED_TERMINAL_OUTPUT_CHANNEL, {
        sessionId: session.sessionId,
        data,
        seq: event.params.seq,
        timestamp: Date.now(),
      });
      session.consumedBytes += Buffer.byteLength(data, "utf8");
      if (acknowledge && session.consumedBytes >= FEDERATION_PTY_ACK_INTERVAL_BYTES) {
        const bytes = session.consumedBytes;
        session.consumedBytes = 0;
        void getDesktopFederationRuntime()
          .remotePty(session.target)
          .ack({ sessionId: session.ownerSessionId, bytes })
          .catch((error) => {
            log.warn("remote terminal ack failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      return;
    }
    if (event.kind === "state") {
      // Only an explicit `false` means idle. The params arrive as an
      // unchecked cast, and every other parse of a malformed message would
      // drop a running shell out of the quit blocker — the one direction
      // this must never fail in.
      session.foregroundCommand = event.params.foregroundCommand !== false;
      return;
    }
    if (event.kind === "exit") {
      this.send(session, INTEGRATED_TERMINAL_EXIT_CHANNEL, {
        sessionId: session.sessionId,
        exitCode: event.params.exitCode ?? null,
        signal: event.params.signal ?? null,
      });
      session.status = "exited";
      session.foregroundCommand = false;
      session.resizes.dispose();
      this.broadcastSessions(session.webContents);
      return;
    }
    this.send(session, INTEGRATED_TERMINAL_ERROR_CHANNEL, {
      sessionId: session.sessionId,
      message: event.params.message,
    });
  }

  private watchWebContents(webContents: WebContents): void {
    if (this.watchedWebContents.has(webContents)) return;
    this.watchedWebContents.add(webContents);
    webContents.once("destroyed", () => {
      this.watchedWebContents.delete(webContents);
      for (const [key, pending] of this.pendingOpens) {
        if (key.startsWith(`${webContents.id}:`)) {
          pending.closeRequested = true;
        }
      }
      for (const session of Array.from(this.sessionsById.values())) {
        if (session.webContents !== webContents) continue;
        this.dropSession(session);
        // Closing the remote window ends the PTY (owner applies its grace).
        void getDesktopFederationRuntime()
          .remotePty(session.target)
          .close({ sessionId: session.ownerSessionId, retainHistory: true })
          .catch(() => {
            // Peer unreachable — the owner's disconnect reap covers it.
          });
      }
    });
  }

  /** Explicit new tabs deduplicate by their viewer ID; legacy id-less mounts
   * still deduplicate by thread while the owner allocates its process ID. */
  private pendingKey(webContents: WebContents, threadKey: string): string {
    return `${webContents.id}:${threadKey}`;
  }

  private ownedSession(
    webContents: WebContents,
    sessionId: string,
  ): RemoteTerminalSession | undefined {
    const session = this.sessionsById.get(sessionId);
    return session && session.webContents === webContents ? session : undefined;
  }

  /** This window's remote terminals for one thread, oldest first. */
  private sessionsForThread(
    webContents: WebContents,
    threadKey: string,
  ): RemoteTerminalSession[] {
    return terminalsForThread(this.sessionsForWindow(webContents), threadKey);
  }

  private sessionsForWindow(webContents: WebContents): RemoteTerminalSession[] {
    return [...this.sessionsById.values()].filter(
      (session) => session.webContents === webContents,
    );
  }

  private dropSession(session: RemoteTerminalSession): void {
    // Stops a queued resize from reaching a session that is being torn down.
    session.resizes.dispose();
    this.sessionsById.delete(session.sessionId);
  }

  private broadcastSessions(webContents: WebContents): void {
    if (webContents.isDestroyed()) return;
    // The renderer replaces its whole session list per event, so a window
    // hosting both kinds must always see both. Federation windows never get
    // local sessions merged in (see localSessionsFor).
    const localSessions = federationWindowTargetForWebContents(webContents)
      ? []
      : this.options.localSessionsFor?.(webContents) ?? [];
    webContents.send(INTEGRATED_TERMINAL_SESSIONS_CHANNEL, {
      sessions: sortSessionsByCreatedAt([
        ...localSessions,
        ...this.listSessions(webContents),
      ]),
    });
  }

  private send(
    session: RemoteTerminalSession,
    channel: string,
    payload: unknown,
  ): void {
    if (session.webContents.isDestroyed()) return;
    session.webContents.send(channel, payload);
  }

  private sendError(session: RemoteTerminalSession, error: unknown): void {
    this.send(session, INTEGRATED_TERMINAL_ERROR_CHANNEL, {
      sessionId: session.sessionId,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Starts a new shell for saved remote history, under the owner's same
   * session id, so the pane keeps its tab and shows the history above the new
   * prompt. Another window that resumed the same history first wins; this one
   * then attaches to that shell instead of starting a second.
   */
  private async resumeRemote(
    session: RemoteTerminalSession,
    request: IntegratedTerminalCreateRequest,
  ): Promise<IntegratedTerminalCreateResponse> {
    const identity = parseThreadIdentityKey(session.threadKey);
    if (!identity?.threadId) throw new Error("Remote terminal thread key is malformed.");
    const client = getDesktopFederationRuntime().remotePty(session.target);
    this.ensureStreamSubscription();
    const savedOwnerSessionId = session.ownerSessionId;
    session.resumeQueue = [];
    let opened: FederationPtyOpenResponse;
    try {
      try {
        opened = await client.open({
          backend: identity.backend,
          threadId: identity.threadId,
          cols: request.cols,
          rows: request.rows,
          resumeSessionId: savedOwnerSessionId,
        });
      } catch (error) {
        const live = client.snapshot
          ? await client.snapshot({ sessionId: savedOwnerSessionId }).catch(() => undefined)
          : undefined;
        if (!live || live.status !== "running") throw error;
        opened = live;
      }
    } catch (error) {
      session.resumeQueue = undefined;
      throw error;
    }
    if (this.sessionsById.get(session.sessionId) !== session) {
      if (opened.sessionId !== savedOwnerSessionId) {
        void client.close({ sessionId: opened.sessionId }).catch(() => undefined);
      }
      throw new Error("Remote terminal was closed before it finished starting.");
    }
    if (opened.sessionId !== savedOwnerSessionId) {
      // An owner that predates resume opened a plain shell under a new id.
      // Release the saved record, or discovery would list it again later.
      void client.close({ sessionId: savedOwnerSessionId }).catch(() => undefined);
    }
    session.resizes.dispose();
    session.ownerSessionId = opened.sessionId;
    session.snapshot = opened.snapshot;
    session.status = opened.status ?? "running";
    session.cwd = opened.cwd;
    session.shell = opened.shell;
    session.buffer = "";
    session.lastSeq = opened.snapshot?.seq ?? 0;
    session.consumedBytes = 0;
    session.foregroundCommand = opened.foregroundCommand ?? true;
    const ownerSessionId = opened.sessionId;
    const resizes: PtyResizeCoalescer = new PtyResizeCoalescer({
      apply: (cols, rows) => {
        void client.resize({ sessionId: ownerSessionId, cols, rows }).catch((error) => {
          resizes.forget(cols, rows);
          logRemoteResizeFailure(error);
        });
      },
      onDeferredError: logRemoteResizeFailure,
      spawnedCols: request.cols,
      spawnedRows: request.rows,
    });
    session.resizes = resizes;
    // Frames the new shell sent before this reply: those already in the
    // snapshot fall under its watermark, the rest apply on top of it.
    const queued = session.resumeQueue ?? [];
    session.resumeQueue = undefined;
    for (const { event, acknowledge } of queued) this.handleSessionStreamEvent(session, event, acknowledge);
    this.broadcastSessions(session.webContents);
    return this.toCreateResponse(session);
  }

  private toCreateResponse(
    session: RemoteTerminalSession,
  ): IntegratedTerminalCreateResponse {
    return {
      sessionId: session.sessionId,
      threadKey: session.threadKey,
      cwd: session.cwd,
      shell: session.shell,
      buffer: session.snapshot ? undefined : session.buffer || undefined,
      bufferSeq: session.snapshot ? undefined : session.lastSeq,
      snapshot: session.snapshot,
      status: session.status,
    };
  }

  private toSummary(
    session: RemoteTerminalSession,
    identities: Map<string, IntegratedTerminalRemoteInfo>,
  ): IntegratedTerminalSessionSummary {
    return {
      sessionId: session.sessionId,
      threadKey: session.threadKey,
      cwd: session.cwd,
      shell: session.shell,
      panelHidden: session.panelHidden,
      createdAt: session.createdAt,
      name: session.name,
      status: session.status,
      remote: identities.get(session.target.instanceId) ?? {
        instanceId: session.target.instanceId,
        instanceLabel: session.target.instanceId,
      },
    };
  }

  /**
   * Display identity per peer that owns a live session here. Best-effort:
   * during early boot (or in harnesses) the peer store / assignment map may
   * be absent, and the raw instance id still labels the session correctly.
   */
  private remoteIdentities(): Map<string, IntegratedTerminalRemoteInfo> {
    const identities = new Map<string, IntegratedTerminalRemoteInfo>();
    const instanceIds = new Set(
      [...this.sessionsById.values()].map(
        (session) => session.target.instanceId,
      ),
    );
    if (instanceIds.size === 0) {
      return identities;
    }
    const runtime = getDesktopFederationRuntime();
    let labelByInstanceId = new Map<string, string>();
    try {
      labelByInstanceId = new Map(
        runtime
          .connectedPeerTargets()
          .map((peer) => [peer.target.instanceId, peer.label]),
      );
    } catch {
      // Keep the bare-id fallback.
    }
    for (const instanceId of instanceIds) {
      const info: IntegratedTerminalRemoteInfo = {
        instanceId,
        instanceLabel: labelByInstanceId.get(instanceId) ?? instanceId,
      };
      try {
        info.celestialIcon = runtime.celestialIconFor(instanceId);
      } catch {
        // Assignment map unavailable — the chip falls back to its glyph.
      }
      identities.set(instanceId, info);
    }
    return identities;
  }
}

/**
 * One ordering across both registries. Each side sorts its own sessions by
 * age; a merged list must too, or local and remote shells render as two
 * blocks that reshuffle as sessions come and go.
 */
export function sortSessionsByCreatedAt(
  sessions: IntegratedTerminalSessionSummary[],
): IntegratedTerminalSessionSummary[] {
  return [...sessions].sort((left, right) => left.createdAt - right.createdAt);
}

/** `[value]`, or `[]` for a lookup that found nothing. */
function toRemoteTargets(
  session: RemoteTerminalSession | undefined,
): RemoteTerminalSession[] {
  return session ? [session] : [];
}

function trimBufferedOutput(value: string): string {
  if (value.length <= OUTPUT_BUFFER_LIMIT) {
    return value;
  }
  return value.slice(value.length - OUTPUT_BUFFER_LIMIT);
}
