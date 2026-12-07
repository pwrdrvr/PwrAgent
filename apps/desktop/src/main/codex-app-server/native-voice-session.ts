import { cameraCueText, type VoiceCameraCue } from "../../shared/native-voice-camera";
import type { NativeVoiceEvent, NativeVoiceStart, NativeVoiceTarget, NativeVoiceText } from "../../shared/native-voice";
import { getMainLogger } from "../log";
import { describeNativeVoiceAction, type NativeVoiceBackend, type NativeVoiceNotification } from "./native-voice-protocol";
import { cameraStatusText, DIRECTOR_BACKEND_INSTRUCTIONS, NATIVE_VOICE_PROMPTS, typedMessageParts } from "./native-voice-prompts";

export { NATIVE_VOICE_PROMPTS } from "./native-voice-prompts";

const log = getMainLogger("pwragent:native-voice");

type EventPayload<T = NativeVoiceEvent> = T extends NativeVoiceEvent ? Omit<T, "sessionId"> : never;

type Session = {
  owner: number;
  request: NativeVoiceStart;
  emit: (event: NativeVoiceEvent) => void;
  backend?: NativeVoiceBackend;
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

  constructor(private readonly acquire: (threadId: string) => Promise<NativeVoiceBackend>) {}

  start(owner: number, request: NativeVoiceStart, emit: Session["emit"]): Promise<void> {
    if (this.session) return Promise.reject(new Error("A voice session is already open. Stop it before starting another."));
    const session: Session = { owner, request, emit, off: [], cancelled: false, start: Promise.resolve() };
    this.session = session;
    session.start = this.establish(session);
    return session.start;
  }

  private async establish(session: Session): Promise<void> {
    try {
      const mode = session.request.mode ?? "thread";
      const backend = await this.acquire(session.request.threadId);
      session.backend = backend;
      if (session.cancelled) return;
      session.off.push(backend.onEvent((event) => this.onEvent(session, event)));
      const offToolCall = backend.onToolCall?.((call) => {
        if (call.threadId !== session.request.threadId || session.cancelled) return;
        this.emit(session, { type: "action", ...describeNativeVoiceAction(call) });
      });
      if (offToolCall) session.off.push(offToolCall);
      session.off.push(backend.onDisconnect(() => {
        session.disconnected = true;
        if (session.cancelled) this.release(session);
        else {
          this.emit(session, { type: "error", message: "Voice backend disconnected." });
          void this.stop(session.owner, session.request, "backend-disconnected").catch(() => undefined);
        }
      }));
      await backend.start({
        threadId: session.request.threadId,
        realtimeSessionId: session.request.sessionId,
        version: "v3",
        outputModality: "audio",
        transport: { type: "webrtc", sdp: session.request.sdp },
        clientManagedHandoffs: false,
        // The Voice manager's progress messages can be spoken as a second acknowledgment.
        ...(mode === "director" ? { realtimeStartInstructions: DIRECTOR_BACKEND_INSTRUCTIONS } : {}),
        flushTranscriptTailOnSessionEnd: false,
        prompt: NATIVE_VOICE_PROMPTS[mode],
        // Codex's startup context summarizes the thread's recent turns. The
        // Voice manager's last turn is the operator's previous request, and
        // the realtime model answers it again the moment the session opens.
        // Its machine map scans the manager's empty workspace, so the
        // director loses nothing.
        includeStartupContext: mode === "thread",
      });
      session.established = true;
      log.info("native voice session started", { threadId: session.request.threadId, mode });
    } catch (error) {
      this.emit(session, { type: "error", message: error instanceof Error ? error.message : "Voice startup failed." });
      // Do not await stop here: stop waits for this startup promise to settle.
      void this.stop(session.owner, session.request, "startup-failed").catch(() => undefined);
      throw error;
    }
  }

  private emit(session: Session, event: EventPayload): void {
    if (this.session === session && !session.cancelled) {
      session.emit({ ...event, sessionId: session.request.sessionId } as NativeVoiceEvent);
    }
  }

  private onEvent(session: Session, event: NativeVoiceNotification): void {
    if (event.params.threadId !== session.request.threadId || session.cancelled) return;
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
        log.warn("native voice realtime error", { threadId: session.request.threadId, message: event.params.message.slice(0, 500) });
        this.emit(session, { type: "error", message: event.params.message });
        void this.stop(session.owner, session.request, "realtime-error").catch(() => undefined);
        break;
      case "thread/realtime/closed":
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
        if (!session.disconnected) await session.backend?.stop(session.request.threadId);
        // The record that the billed realtime session ended.
        log.info("native voice session stopped", {
          threadId: session.request.threadId,
          cause: session.stopCause,
          established: session.established === true,
          disconnected: session.disconnected === true,
        });
        this.release(session);
      } catch (error) {
        // Keep ownership when the service could still be live. A retry or a
        // backend disconnect can release it; a second session cannot race it.
        session.stop = undefined;
        if (session.disconnected) this.release(session);
        throw error;
      }
    })();
    return session.stop;
  }

  private release(session: Session): void {
    if (session.released) return;
    session.released = true;
    for (const off of session.off.splice(0)) off();
    session.backend?.release();
    if (this.session === session) this.session = undefined;
    session.emit({ type: "closed", sessionId: session.request.sessionId });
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
      await session.backend.text(session.request.threadId, cameraStatusText(enabled), "developer");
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
    return session?.owner === owner ? this.stop(owner, session.request, cause) : Promise.resolve();
  }

  async cameraCue(owner: number, request: VoiceCameraCue): Promise<void> {
    const session = this.session;
    if (!session || !this.allowsCameraSession(owner, request.sessionId) || !this.allowsCamera(owner)) {
      throw new Error("Enable the camera in this voice session first.");
    }
    if (!session.backend) throw new Error("Camera cue has no live voice backend.");
    const route = { threadId: session.request.threadId, sessionId: request.sessionId, cue: request.cue };
    try {
      await session.backend.text(session.request.threadId, cameraCueText(request.cue), "developer");
      log.info("camera cue appendText accepted by Codex", route);
    } catch (error) {
      log.warn("camera cue appendText failed", route);
      throw error;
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
        await backend.text(session.request.threadId, part);
      }
    } catch (error) {
      log.warn("typed voice message was not accepted", {
        threadId: session.request.threadId,
        length: request.text.length,
        error: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      throw error;
    }
  }
}
