import { createHash } from "node:crypto";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ConnectVersion, Pwf3ProfileId, WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { encodeVoiceReply, validatePwf3Request, type VoiceCall, type VoiceEvent, type VoiceReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { NativeVoiceEvent } from "../../shared/native-voice";
import type { DirectorVoiceSource, NativeVoiceSessionManager } from "../codex-app-server/native-voice-session";
import { getMainLogger } from "../log";
import type { PhoneDirector } from "../native-voice/phone-director";
import { phoneVoicePrompt } from "../native-voice/phone-director";
import { PhoneVoiceCall, type PhoneReach } from "../native-voice/phone-voice-call";
import { wellFormed } from "./connect-inbox";
import { boundedText } from "./connect-inventory";
import { supportsVoiceMerge } from "./connect-voice-merge";
import { PhoneTextReceipts } from "../native-voice/phone-text-receipts";

const log = getMainLogger("pwragent:phone-voice");

/** How long a call outlives its phone's connection. The same phone may return to it. */
export const VOICE_GRACE_MS = 20_000;
const PULL_WAIT_MS = 8_000;
/** A call ends for good once its last tool finished. The phone waits 30 seconds for an answer. */
const CLOSE_WAIT_MS = 15_000;
const IN_USE = "Voice is in use on the computer or another phone. End it there first.";
const CLOSING = "Your last call is still finishing its work. Try again in a moment.";
const REPLY_CHARS = 40_000;
const MAX_WAITING_EVENTS = 1_000;

export type ConnectVoicePort = {
  sessions: Pick<NativeVoiceSessionManager, "start" | "stopOwner" | "text" | "speak">;
  /** Dictation, or a call from a window or another phone. */
  busy(): boolean;
  /** Whether this computer can hold a voice call at all. */
  capability(): Promise<{ available: boolean; reason?: string }>;
  acquire(emit: Parameters<DirectorVoiceSource["acquire"]>[0], director: PhoneDirector): ReturnType<DirectorVoiceSource["acquire"]>;
};

class VoiceRefusal extends Error {
  constructor(readonly code: E, message: string) { super(message); }
}

type EndReason = Extract<VoiceEvent, { kind: "ended" }>["reason"];
type Live = {
  id: string; device: string; owner: number;
  /** The connection that speaks for the phone now. */
  session: Session;
  /** A replacement line cannot supply missing evidence for an earlier one. */
  mergeCompatible: boolean;
  fullLaunch: boolean;
  /** Its number, which the phone counts up each time it connects again. */
  line: number;
  /** Last event already queued when the phone reconnected. */
  resumeThrough?: number;
  brain: PhoneVoiceCall;
  log: { seq: number; event: VoiceEvent }[];
  seq: number;
  /** The last event that was handed out. It may be on its way, so it can no longer change. */
  sent: number;
  wake?: () => void;
  usedAt: number;
  over?: { reason: EndReason; at: number };
  started: Promise<void>;
  texts: PhoneTextReceipts;
  watched: WeakSet<Session>;
  error?: string;
};

/** Windows are numbered from one, so a phone can never be taken for one. */
let owners = 0;

/**
 * Live voice for the phones that are paired with this computer (CONNECT v15).
 * It keeps one call for each phone's key, not for each connection, so a short
 * break loses no words. While no connection speaks for the phone the call can
 * read and do nothing, and it ends when the phone stays away.
 */
export class ConnectVoice {
  private readonly calls = new Map<string, Live>();
  /** The call of each phone that ended here but not yet at the voice service. */
  private readonly closing = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly port: ConnectVoicePort, private readonly reach: (session: () => Session, mergeCompatible: () => boolean) => PhoneReach,
    private readonly now: () => number = Date.now, private readonly pullWaitMs = PULL_WAIT_MS) {}

  async handle(frame: Pwf3Frame, signal: AbortSignal, session: Session): Promise<void> {
    const { streamId } = frame;
    try {
      const reply = await this.call(body(frame.payload).get(3)!, signal, session);
      if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(reply as Map<number, DetCbor>) });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof VoiceRefusal ? error.code : E.ERR_INVALID_REQUEST;
      const message = error instanceof VoiceRefusal ? boundedText(error.message, 240) : "";
      session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code], ...(message ? { message } : {}) }) });
    }
  }

  private async call(params: DetCbor, signal: AbortSignal, session: Session): Promise<DetCbor> {
    // The session validated this against the registered variant.
    const request = validatePwf3Request("connect.voice", params) as VoiceCall;
    const device = this.authorize(session);
    if (request.tag === "status") return encodeVoiceReply("status", await this.status(device, session));
    if (request.tag === "start" || request.tag === "startPlayback" || request.tag === "startLaunch") {
      await this.start(request, device, session);
      return encodeVoiceReply(request.tag, {});
    }
    const live = this.calls.get(device);
    if (request.tag === "end") {
      if (live?.id === request.call) this.finish(live, "ended");
      return encodeVoiceReply("end", {});
    }
    if (live?.id !== request.call) throw new VoiceRefusal(E.ERR_RESOURCE_NOT_FOUND, "This call ended.");
    // The newest connection speaks for the phone. A broken one can still deliver what it held.
    if (request.line < live.line) throw new VoiceRefusal(E.ERR_RESOURCE_NOT_FOUND, "The phone connected again.");
    if (session !== live.session || (live.line && live.line !== request.line)) {
      live.mergeCompatible &&= supportsVoiceMerge(session.profiles);
      live.brain.reconnect();
    }
    if (live.line && request.line > live.line) live.resumeThrough = live.seq;
    live.line = request.line;
    live.session = session;
    this.watch(live, session);
    live.usedAt = this.now();
    if (request.tag === "openStatus") return encodeVoiceReply("openStatus", { current: !live.over && live.brain.openCurrent(request.use, request.target) });
    if (request.tag === "textStatus") return encodeVoiceReply("textStatus", { state: live.texts.check(request.message) });
    if (request.tag === "text") {
      if (live.over) throw new VoiceRefusal(E.ERR_RESOURCE_NOT_FOUND, "This call ended.");
      let state: ReturnType<PhoneTextReceipts["submit"]>;
      try {
        state = live.texts.submit(request.message, request.text, JSON.stringify(request.viewing), async () => {
          // Only first admission changes consent or appends. A receipt read has
          // no effects, even after reconnect or a different viewed thread.
          this.authorize(live.session);
          if (live.over || session.signal.aborted || live.session !== session || live.line !== request.line) throw new Error("The phone connection changed.");
          live.brain.typed(request.viewing.thread && { ...request.viewing.thread, ...(request.viewing.owner ? { owner: request.viewing.owner } : {}) });
          await this.port.sessions.text(live.owner, { sessionId: live.id, text: request.text });
        });
      } catch (error) {
        throw new VoiceRefusal(E.ERR_CONFLICT, error instanceof Error ? error.message : "That message was not sent.");
      }
      return encodeVoiceReply("text", { state });
    }
    if (request.tag === "decideLaunch") {
      const accepted = live.fullLaunch && live.brain.decideLaunch(request.request, request.allow);
      return encodeVoiceReply("decideLaunch", { accepted });
    }
    if (request.tag === "resume") {
      live.brain.interruptEnding(request.request);
      return encodeVoiceReply("resume", {});
    }
    if (request.tag === "push") {
      await this.push(live, request);
      return encodeVoiceReply("push", {});
    }
    const { events } = await this.pull(live, request.after, signal, session);
    if (request.tag === "listenLaunch") {
      const pending = live.brain.launchPrompt;
      // Send only alongside the original running event, never as a stored decision.
      const launch = pending && session === live.session && request.line === live.line
        && events.some(({ event }) => event.kind === "tool" && event.use === pending.use && event.state === "running")
        ? wellFormed(pending) : undefined;
      return encodeVoiceReply("listenLaunch", { events, ...(launch && { launch }) });
    }
    if (request.tag === "listen") return encodeVoiceReply("listen", { events });
    // A returning phone may have negotiated an older profile on its new line.
    if (events.some(entry => entry.event.kind === "closing")) {
      live.log = live.log.filter(entry => entry.event.kind !== "closing");
      live.brain.interruptEnding();
    }
    return encodeVoiceReply("pull", { events: events.flatMap(({ seq, event }) => event.kind === "closing" ? [] : [{ seq, event }]) });
  }

  private authorize(session: Session): string {
    session.refresh();
    if (!session.peer?.startsWith("device-") || (session.scopes & 3n) !== 3n) {
      throw new VoiceRefusal(E.ERR_SCOPE_DENIED, "This iPhone can’t use voice on that computer.");
    }
    return session.peer;
  }

  private async status(device: string, session: Session): Promise<VoiceReply<"status">> {
    const acts = (session.scopes & 15n) === 15n ? { acts: true as const } : {};
    // Its own earlier call is no reason to refuse. A new one takes its place.
    if (this.port.busy() && !this.calls.has(device)) {
      return { state: "busy", ...acts, detail: this.inUse(device) };
    }
    try {
      const { available, reason } = await this.port.capability();
      return available ? { state: "ready", ...acts } : { state: "old-codex", ...acts, detail: boundedText(reason ?? "Update Codex on the computer.", 240) };
    } catch {
      return { state: "signed-out", ...acts, detail: "Codex isn’t running or signed in on the computer. Open PwrAgent there and connect Codex." };
    }
  }

  private async start({ tag, call, sdp, approvals }: VoiceCall<"start" | "startPlayback" | "startLaunch">, device: string, session: Session): Promise<void> {
    if (!sdp.startsWith("v=0")) throw new VoiceRefusal(E.ERR_INVALID_REQUEST, "The phone’s audio offer was not valid.");
    const previous = this.calls.get(device);
    const fullLaunch = tag === "startLaunch";
    if (fullLaunch && ((session.scopes & 15n) !== 15n || (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < Pwf3ConnectVersion.voiceLaunch)) {
      throw new VoiceRefusal(E.ERR_SCOPE_DENIED, "This pairing cannot request Full Access.");
    }
    const mergeCompatible = supportsVoiceMerge(session.profiles, tag !== "start");
    if (previous?.id === call) {
      if (previous.fullLaunch !== fullLaunch) throw new VoiceRefusal(E.ERR_SCOPE_DENIED, "Start a new call to change access.");
      // The reply to the first one was lost. Its events are all still here.
      if (previous.session !== session) previous.brain.reconnect();
      else if (previous.mergeCompatible && !mergeCompatible) previous.brain.cancelMerge();
      previous.mergeCompatible &&= mergeCompatible;
      previous.session = session;
      this.watch(previous, session);
      previous.usedAt = this.now();
      return;
    }
    if (previous) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.finish(previous, "replaced").over, new Promise(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); })]);
      clearTimeout(timer);
    }
    if (this.calls.has(device) || this.port.busy()) throw new VoiceRefusal(E.ERR_OVERLOADED_BUSY, this.inUse(device));
    if (session.signal.aborted) throw new VoiceRefusal(E.ERR_SCOPE_DENIED, "The phone disconnected.");
    const acts = (session.scopes & 15n) === 15n;
    const canEnd = tag !== "start" && (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= Pwf3ConnectVersion.voiceEnding;
    const live: Live = { id: call, device, owner: --owners, session, mergeCompatible, fullLaunch,
      line: 0, log: [], seq: 0, sent: 0, usedAt: this.now(), started: Promise.resolve(), texts: new PhoneTextReceipts(), watched: new WeakSet(), brain: undefined! };
    live.brain = new PhoneVoiceCall(this.reach(() => live.session, () => live.mergeCompatible), {
      emit: event => this.emit(live, event), speak: text => this.port.sessions.speak(live.owner, call, text),
      acts, canEnd, fullLaunch, approvals: approvals === true, device: createHash("sha256").update(device).digest("hex").slice(0, 8),
    });
    this.calls.set(device, live);
    this.watch(live, session);
    this.timer ??= setInterval(() => this.reap(), 1_000);
    this.timer.unref?.();
    log.info("phone voice call started", { device: live.brain.name, acts });
    // The answer comes as an event. A start can take longer than one call may.
    live.started = this.port.sessions.start(live.owner, { mode: "director", sessionId: call, sdp }, event => this.heard(live, event), {
      prompt: phoneVoicePrompt(acts, canEnd), acquire: emit => this.port.acquire(emit, live.brain.director()),
    }).catch((error: unknown) => {
      live.error ??= error instanceof Error ? error.message : undefined;
      this.finish(live, "service");
    });
  }

  private inUse(device: string) { return this.closing.has(device) ? CLOSING : IN_USE; }

  private watch(live: Live, session: Session) {
    if (live.watched.has(session)) return;
    live.watched.add(session);
    session.signal.addEventListener("abort", () => {
      if (live.session === session && !live.over) live.brain.reconnect();
    }, { once: true });
  }

  private heard(live: Live, event: NativeVoiceEvent) {
    switch (event.type) {
      case "sdp": return this.emit(live, { kind: "answer", sdp: event.sdp });
      case "started": return this.emit(live, { kind: "live" });
      case "turn": return live.brain.working(event.active);
      case "error":
        live.error ??= event.message;
        return;
      case "closed": return void this.finish(live, live.error ? "service" : "backend");
      case "transcript": {
        const role = event.role === "user" ? "user" as const : event.role === "assistant" ? "assistant" as const : undefined;
        if (!role) return;
        this.said(live, role, event.text, event.done);
        if (event.done && !live.over) {
          if (role === "user") live.brain.person(event.text, live.seq);
          else live.brain.assistant(event.text);
        }
      }
    }
  }

  /** Words come in small pieces. The ones the phone has not fetched yet travel together. */
  private said(live: Live, role: "user" | "assistant", text: string, done: boolean) {
    const last = live.log.at(-1);
    const joins = last?.event.kind === "said" && last.event.role === role && !last.event.done && last.seq > live.sent ? last.event : undefined;
    if (done || !joins || joins.text.length + text.length > 3_000) {
      const event: VoiceEvent = { kind: "said", role, text: boundedText(text, 3_900), ...(done ? { done: true as const } : {}) };
      // The finished sentence holds everything its pieces did.
      if (done && joins) live.log.pop();
      return this.emit(live, event);
    }
    live.log[live.log.length - 1] = { seq: last!.seq, event: wellFormed({ ...joins, text: joins.text + text }) };
  }

  private emit(live: Live, event: VoiceEvent) {
    if (live.over && event.kind !== "ended") return;
    const entry = { seq: live.seq + 1, event: wellFormed(event) };
    // One event that the wire refuses would hold back every later one.
    try { encodeVoiceReply("listen", { events: [entry] }); }
    catch (error) {
      log.warn("phone voice event dropped", { kind: event.kind, error: error instanceof Error ? error.message : "unknown" });
      return;
    }
    live.seq++;
    live.log.push(entry);
    live.wake?.();
    if (live.log.length > MAX_WAITING_EVENTS) this.finish(live, "lost-phone");
  }

  private async push(live: Live, { speaking, hearing, muted, visible, viewing, text, dismiss, approvals }: VoiceCall<"push">): Promise<void> {
    const { brain } = live;
    if (speaking !== undefined) brain.phone({ speaking });
    if (hearing !== undefined) brain.phone({ hearing });
    // A closed microphone hears nobody, whatever the phone said last.
    if (muted !== undefined) brain.mute(muted);
    if (muted) brain.phone({ hearing: false });
    if (visible !== undefined) brain.phone({ visible });
    if (viewing) brain.view(viewing.thread && { ...viewing.thread, ...(viewing.owner ? { owner: viewing.owner } : {}) });
    if (dismiss !== undefined) brain.dismiss(dismiss);
    if (approvals !== undefined) brain.allowSpoken(approvals);
    if (text !== undefined) {
      brain.cancelMerge();
      brain.interruptEnding();
      try { await this.port.sessions.text(live.owner, { sessionId: live.id, text }); }
      catch { throw new VoiceRefusal(E.ERR_INVALID_REQUEST, "The voice didn’t get that message. Try again."); }
    }
  }

  private async pull(live: Live, after: number, signal: AbortSignal, session: Session): Promise<VoiceReply<"listen">> {
    // A phone that asks again has given up on its previous question.
    live.wake?.();
    while (live.log.length && live.log[0]!.seq <= after) live.log.shift();
    // Once per reconnect, confirm a live call without waiting for a quiet
    // long poll. Return all replay batches first, including any terminal event.
    // Events arriving since the reconnect stay queued for the next pull.
    // Coalescing a transcript can remove the exact sequence at the boundary.
    const through = live.over ? undefined : live.resumeThrough;
    if (through !== undefined && (!live.log.length || live.log[0]!.seq > through)) {
      live.resumeThrough = undefined;
      return { events: [] };
    }
    if (!live.log.length) {
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          if (live.wake === done) live.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, this.pullWaitMs);
        signal.addEventListener("abort", done, { once: true });
        live.wake = done;
      });
      signal.throwIfAborted();
      // Access can end while the phone waits.
      this.authorize(session);
      live.usedAt = this.now();
    }
    const events: VoiceReply<"listen">["events"] = [];
    let room = REPLY_CHARS;
    for (const entry of live.log) {
      if (through !== undefined && entry.seq > through) break;
      room -= JSON.stringify(entry.event).length;
      if (events.length && (room < 0 || events.length === 64)) break;
      events.push(entry);
    }
    live.sent = Math.max(live.sent, events.at(-1)?.seq ?? 0);
    return { events };
  }

  /** End a call once. Its last events stay for the phone to fetch. */
  private finish(live: Live, reason: EndReason): { over: Promise<void> } {
    if (!live.over) {
      live.brain.end();
      live.over = { reason, at: this.now() };
      const detail = reason === "service" ? live.error : undefined;
      this.emit(live, { kind: "ended", reason, ...(detail ? { detail: boundedText(detail, 240) } : {}) });
      log.info("phone voice call ended", { device: live.brain.name, reason });
    }
    // The session keeps trying to stop by itself when the service does not answer.
    this.closing.set(live.device, live.owner);
    const over = this.port.sessions.stopOwner(live.owner, `phone-${reason}`).catch(() => undefined).finally(() => {
      if (this.closing.get(live.device) === live.owner) this.closing.delete(live.device);
    });
    if (reason === "replaced" && this.calls.get(live.device) === live) this.calls.delete(live.device);
    return { over };
  }

  private reap() {
    const now = this.now();
    for (const [device, live] of this.calls) {
      if (live.over) {
        if (now - live.over.at >= VOICE_GRACE_MS) this.calls.delete(device);
        continue;
      }
      // A phone always has a question waiting here, for eight seconds at a time.
      if (live.wake && !live.session.signal.aborted) {
        try { this.authorize(live.session); }
        catch { this.finish(live, "access"); }
      } else if (now - live.usedAt >= VOICE_GRACE_MS) this.finish(live, "lost-phone");
    }
    if (!this.calls.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose() {
    for (const live of this.calls.values()) if (!live.over) this.finish(live, "gateway");
    this.calls.clear();
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
