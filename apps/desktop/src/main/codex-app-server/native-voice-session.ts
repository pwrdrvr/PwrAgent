import { cameraCueText, type VoiceCameraCue } from "../../shared/native-voice-camera";
import type { NativeVoiceEvent, NativeVoiceResponse, NativeVoiceStart, NativeVoiceTarget, NativeVoiceText } from "../../shared/native-voice";
import { getMainLogger } from "../log";
import { describeNativeVoiceAction, type NativeVoiceBackend, type NativeVoiceNotification } from "./native-voice-protocol";
import { cameraStatusText, DIRECTOR_BACKEND_INSTRUCTIONS, NATIVE_VOICE_PROMPTS, typedMessageParts } from "./native-voice-prompts";

export { NATIVE_VOICE_PROMPTS } from "./native-voice-prompts";

const log = getMainLogger("pwragent:native-voice");

export type NativeVoiceEventPayload<T = NativeVoiceEvent> = T extends NativeVoiceEvent ? Omit<T, "sessionId"> : never;

export type DirectorVoiceBackend = NativeVoiceBackend & {
  threadId: string;
  retire: () => Promise<void>;
  respond: (request: NativeVoiceResponse) => void;
  abandonRequests: () => void;
};

/** Where a Director call gets its worker, for an owner that is not a window here. */
export type DirectorVoiceSource = {
  acquire: (emit: (event: NativeVoiceEventPayload) => void) => Promise<DirectorVoiceBackend>;
  prompt: string;
};

type Session = {
  owner: number;
  request: NativeVoiceStart;
  source?: DirectorVoiceSource;
  emit: (event: NativeVoiceEvent) => void;
  backend?: NativeVoiceBackend;
  director?: DirectorVoiceBackend;
  threadId?: string;
  realtimeClosed?: boolean;
  startSent?: boolean;
  ownerGone?: boolean;
  cleanupRetry?: ReturnType<typeof setTimeout>;
  cleanupDelayMs?: number;
  off: Array<() => void>;
  cancelled: boolean;
  cameraEnabled?: boolean;
  cameraRevision?: number;
  disconnected?: boolean;
  established?: boolean;
  released?: boolean;
  /** What ended the session, for the stop log. */
  stopCause?: string;
  start: Promise<void>;
  stop?: Promise<void>;
};

/** One voice session per backend process; all windows share this owner. */
export class NativeVoiceSessionManager {
  private session?: Session;

  constructor(
    private readonly acquire: (threadId: string) => Promise<NativeVoiceBackend>,
    private readonly acquireDirector?: (emit: (event: NativeVoiceEventPayload) => void) => Promise<DirectorVoiceBackend>,
  ) {}

  start(owner: number, request: NativeVoiceStart, emit: Session["emit"], source?: DirectorVoiceSource): Promise<void> {
    if (this.session) return Promise.reject(new Error("A voice session is already open. Stop it before starting another."));
    const session: Session = { owner, request, source, emit, off: [], cancelled: false, start: Promise.resolve() };
    this.session = session;
    session.start = this.establish(session);
    return session.start;
  }

  private async establish(session: Session): Promise<void> {
    try {
      const mode = session.request.mode ?? "thread";
      if (session.request.mode === "director") {
        const acquire = session.source?.acquire ?? this.acquireDirector;
        if (!acquire) throw new Error("Director voice is unavailable.");
        session.director = await acquire((event) => this.emit(session, event));
        session.backend = session.director;
        session.threadId = session.director.threadId;
        if (session.ownerGone) session.director.abandonRequests();
      } else {
        session.threadId = session.request.threadId;
        session.backend = await this.acquire(session.threadId);
      }
      const { backend } = session;
      if (session.cancelled) return;
      session.off.push(backend.onEvent((event) => this.onEvent(session, event)));
      const offToolCall = backend.onToolCall?.((call) => {
        if (call.threadId !== session.threadId) return;
        this.emit(session, { type: "action", ...describeNativeVoiceAction(call) });
      });
      if (offToolCall) session.off.push(offToolCall);
      session.off.push(backend.onDisconnect(() => {
        if (this.session !== session) return;
        session.disconnected = true;
        session.director?.abandonRequests();
        this.emit(session, { type: "closed", reason: "Voice backend disconnected." });
        void this.stop(session.owner, session.request, "backend-disconnected").catch(() => undefined);
      }));
      session.startSent = true;
      await backend.start({
        threadId: session.threadId!,
        realtimeSessionId: session.request.sessionId,
        version: "v3",
        outputModality: "audio",
        transport: { type: "webrtc", sdp: session.request.sdp },
        clientManagedHandoffs: false,
        // The Voice manager's progress messages can be spoken as a second acknowledgment.
        ...(mode === "director" ? { realtimeStartInstructions: DIRECTOR_BACKEND_INSTRUCTIONS } : {}),
        flushTranscriptTailOnSessionEnd: false,
        prompt: session.source?.prompt ?? NATIVE_VOICE_PROMPTS[mode],
        includeStartupContext: mode === "thread",
      });
      session.established = true;
      log.info("native voice session started", { threadId: session.threadId, mode });
    } catch (error) {
      this.emit(session, { type: "error", message: error instanceof Error ? error.message : "Voice startup failed." });
      // Do not await stop here: stop waits for this startup promise to settle.
      void this.stop(session.owner, session.request, "startup-failed").catch(() => undefined);
      throw error;
    }
  }

  private emit(session: Session, event: NativeVoiceEventPayload): void {
    if (this.session === session && !session.ownerGone
      && (!session.cancelled || event.type === "closed"
        || (session.director && (event.type === "request" || event.type === "draining" || event.type === "action")))) {
      const sessionId = session.request.sessionId;
      if (event.type === "request" && event.request) {
        // The approval renderer uses the session token as its local identity.
        session.emit({ ...event, sessionId, request: {
          ...event.request, params: { ...event.request.params, threadId: sessionId },
        } });
      } else {
        session.emit({ ...event, sessionId } as NativeVoiceEvent);
      }
    }
  }

  private onEvent(session: Session, event: NativeVoiceNotification): void {
    if (this.session !== session || event.params.threadId !== session.threadId
      || (session.cancelled && event.method !== "thread/realtime/closed")) return;
    switch (event.method) {
      case "thread/realtime/sdp":
        this.emit(session, { type: "sdp", sdp: event.params.sdp });
        break;
      case "thread/realtime/started":
        this.emit(session, { type: "started", version: event.params.version });
        break;
      case "thread/realtime/transcript/delta":
        this.emit(session, { type: "transcript", role: event.params.role, text: event.params.delta, done: false });
        break;
      case "thread/realtime/transcript/done":
        this.emit(session, { type: "transcript", role: event.params.role, text: event.params.text, done: true });
        break;
      case "thread/realtime/error":
        log.warn("native voice realtime error", { threadId: session.threadId, message: event.params.message.slice(0, 500) });
        this.emit(session, { type: "error", message: event.params.message });
        void this.stop(session.owner, session.request, "realtime-error").catch(() => undefined);
        break;
      case "thread/realtime/closed":
        if (session.director) session.realtimeClosed = true;
        this.emit(session, { type: "closed", reason: event.params.reason ?? undefined });
        void this.stop(session.owner, session.request, `realtime-closed:${(event.params.reason ?? "none").slice(0, 80)}`).catch(() => undefined);
        break;
    }
  }

  /**
   * `cause` names what ended the session: the renderer's control or rule, or
   * main's own reason. The first stop wins; a later one joins it.
   */
  stop(owner: number, request: NativeVoiceTarget, cause = "unspecified"): Promise<void> {
    const session = this.session;
    if (!session || session.owner !== owner || session.request.sessionId !== request.sessionId) return Promise.resolve();
    if (session.stop) return session.stop;
    session.cancelled = true;
    session.stopCause ??= cause;
    session.stop = (async () => {
      try {
        // A late start response must be followed by stop before admitting a
        // replacement session on the same thread (SDP carries no session id).
        await session.start.catch(() => undefined);
        if (!session.realtimeClosed && !session.disconnected && session.startSent && session.threadId) {
          await session.backend?.stop(session.threadId).catch((error: unknown) => {
            if (!session.realtimeClosed && !session.disconnected) throw error;
          });
          session.realtimeClosed = true;
        }
        if (session.director) {
          this.emit(session, { type: "draining" });
          await session.director.retire();
        }
        // The record that the billed realtime session ended.
        log.info("native voice session stopped", {
          threadId: session.threadId,
          cause: session.stopCause,
          established: session.established === true,
          disconnected: session.disconnected === true,
        });
        this.release(session);
      } catch (error) {
        // Keep ownership when the service could still be live. A retry or a
        // backend disconnect can release it; a second session cannot race it.
        session.stop = undefined;
        if (session.ownerGone && session.request.mode === "director") this.scheduleOwnerCleanup(session);
        throw error;
      }
    })();
    return session.stop;
  }

  private scheduleOwnerCleanup(session: Session): void {
    if (this.session !== session || session.cleanupRetry !== undefined) return;
    const delay = session.cleanupDelayMs ?? 1_000;
    session.cleanupDelayMs = Math.min(delay * 2, 30_000);
    session.cleanupRetry = setTimeout(() => {
      session.cleanupRetry = undefined;
      if (this.session === session) {
        void this.stop(session.owner, session.request).catch(() => undefined);
      }
    }, delay);
    session.cleanupRetry.unref?.();
  }

  private release(session: Session): void {
    if (session.released) return;
    session.released = true;
    clearTimeout(session.cleanupRetry);
    for (const off of session.off.splice(0)) off();
    session.backend?.release();
    if (this.session === session) this.session = undefined;
    if (!session.ownerGone) session.emit({ type: "closed", sessionId: session.request.sessionId });
  }

  respond(owner: number, request: NativeVoiceResponse): void {
    const session = this.session;
    if (session?.owner !== owner || session.request.sessionId !== request.sessionId || !session.director) {
      throw new Error("No Director voice request belongs to this window.");
    }
    session.director.respond(request);
  }

  allowsMicrophone(owner: number): boolean {
    return this.session?.owner === owner && this.session.established === true && !this.session.cancelled;
  }

  get active(): boolean {
    return this.session !== undefined;
  }

  async setCamera(owner: number, sessionId: string, enabled: boolean): Promise<void> {
    const session = this.session;
    if (!session || !this.allowsCameraSession(owner, sessionId)) throw new Error("No voice session is open in this window.");
    if (session.cameraEnabled === enabled) return;
    // Revoke capture immediately on opt-out, even if context submission fails.
    session.cameraEnabled = enabled;
    const revision = session.cameraRevision = (session.cameraRevision ?? 0) + 1;
    try {
      if (!session.backend) throw new Error("Camera status has no live voice backend.");
      await session.backend.text(session.threadId!, cameraStatusText(enabled), "developer");
    } catch (error) {
      // An old enable failure must not revoke a later enable or a new session.
      if (enabled && session.cameraRevision === revision) session.cameraEnabled = false;
      throw error;
    }
  }

  allowsCameraSession(owner: number, sessionId: string): boolean {
    return this.allowsMicrophone(owner) && this.session?.request.sessionId === sessionId;
  }

  allowsCamera(owner: number): boolean {
    return this.allowsMicrophone(owner) && this.session?.cameraEnabled === true;
  }

  stopOwner(owner: number, cause = "unspecified"): Promise<void> {
    const session = this.session;
    if (session?.owner !== owner) return Promise.resolve();
    session.ownerGone = true;
    session.director?.abandonRequests();
    return this.stop(owner, session.request, cause);
  }

  async cameraCue(owner: number, request: VoiceCameraCue): Promise<void> {
    const session = this.session;
    if (!session || !this.allowsCameraSession(owner, request.sessionId) || !this.allowsCamera(owner)) {
      throw new Error("Enable the camera in this voice session first.");
    }
    if (!session.backend) throw new Error("Camera cue has no live voice backend.");
    const route = { threadId: session.threadId, sessionId: request.sessionId, cue: request.cue };
    try {
      await session.backend.text(session.threadId!, cameraCueText(request.cue), "developer");
      log.info("camera cue appendText accepted by Codex", route);
    } catch (error) {
      log.warn("camera cue appendText failed", route);
      throw error;
    }
  }

  /**
   * Have the live voice say a sentence. A service without that call gets it as
   * context. Neither is certain to be said, so the caller reads the transcript.
   */
  async speak(owner: number, sessionId: string, text: string): Promise<void> {
    const session = this.session;
    const backend = session?.backend;
    if (!session || !backend || !this.allowsCameraSession(owner, sessionId)) throw new Error("No voice session is open.");
    try {
      if (!backend.speak) throw new Error("No speech call.");
      await backend.speak(text);
    } catch {
      await backend.text(session.threadId!, `[Say this now, word for word] ${text}`, "developer");
    }
  }

  async text(owner: number, request: NativeVoiceText): Promise<void> {
    const session = this.session;
    if (!session || session.owner !== owner || session.request.sessionId !== request.sessionId || session.cancelled) {
      throw new Error("No voice session is open in this window.");
    }
    await session.start;
    // Resolving here would show the line as said; the voice never heard it.
    const backend = session.backend;
    if (session.cancelled || !backend) throw new Error("Voice ended before the message was sent.");
    try {
      // In order: the voice reads numbered parts as one message.
      for (const part of typedMessageParts(request.text)) {
        if (session.cancelled || this.session !== session) throw new Error("Voice ended while the message was being sent.");
        await backend.text(session.threadId!, part);
      }
    } catch (error) {
      log.warn("typed voice message was not accepted", {
        threadId: session.threadId,
        length: request.text.length,
        error: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      throw error;
    }
  }
}
