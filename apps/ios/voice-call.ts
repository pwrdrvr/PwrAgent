import { VoiceEnding } from "./voice-ending";
import type { ViewerInboxCall as InboxCall } from "../../packages/federation/src/pwf3-client/operator";
import type { InboxReply, VoiceAsk, VoiceCall, VoiceEvent, VoiceReply, VoiceThread } from "../../packages/shared/src/contracts/pwf3-registry";
import type { Way } from "./carriers";
import { VoiceRoute } from "./voice-route";

/** The encrypted line to the computer that holds the call. */
export type VoiceLine = {
  /** Whether that computer knows voice at all. */
  readonly voice: boolean;
  readonly canEnd?: boolean;
  readonly canLaunchFull?: boolean;
  readonly canText?: boolean;
  way?(): Way;
  call<K extends VoiceCall["tag"]>(call: Extract<VoiceCall, { tag: K }>): Promise<VoiceReply<K>>;
  /** The same reads and answers as the inbox on this phone. */
  inbox<K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>): Promise<InboxReply<K>>;
  close(): void;
};
/** A refusal with the computer's own sentence. Anything else that fails is a lost line. */
export class VoiceRefused extends Error {}
/** The line cannot open until the person does something. */
export class VoiceBlocked extends Error {}

export type VoicePlatform = {
  /** Opens a new line. `lost` runs once if it breaks later. */
  dial(signal: AbortSignal, lost: () => void): Promise<VoiceLine>;
  /** The app around this page. It lets the microphone open only between `begin` and `end`. */
  native(action: "begin" | "end" | "latency"): Promise<string>;
  peer(): RTCPeerConnection;
  microphone(): Promise<MediaStream>;
  audio(): HTMLAudioElement;
  tones?(notes: readonly number[]): void;
  /** How loud a stream is now, from 0 to 1. */
  meter(stream: MediaStream): { read(): number; close(): void } | undefined;
  hidden(): boolean;
  approvals(): boolean;
  alwaysLaunch?(): boolean;
  /** Whether it was saved. */
  rememberLaunch?(): Promise<boolean>;
  now(): number;
};

export type VoicePlace = { owner?: string; thread?: { backend: string; threadId: string } };
export type VoiceWords = { role: "user" | "assistant"; text: string; done: boolean; message?: string; delivery?: string };
export type VoiceMessage = { id: string; text: string; place: VoicePlace; state: "sending" | "pending" | "accepted" | "uncertain" | "unknown" | "missing" | "refused"; note: string };
export type VoiceState = "idle" | "connecting" | "listening" | "thinking" | "tool" | "speaking" | "muted" | "paused" | "lost" | "ended";
export type VoiceView = {
  state: VoiceState;
  /** What is true of the microphone, whatever the state says. */
  microphone: "off" | "on" | "muted";
  muted: boolean;
  words: readonly VoiceWords[];
  tool?: { name: string; target?: string; computer?: string };
  threads?: { title: string; rows: readonly VoiceThread[]; more: boolean };
  ask?: VoiceAsk;
  /** Why the call ended. Without one the person ended it. */
  reason?: string;
  /** The person must allow the microphone in Settings first. */
  denied?: boolean;
  /** The sound broke in a running call. A new call can carry on. */
  dropped?: boolean;
  acts?: boolean;
  /** Whether this call can ask for Full Access at all. */
  launches?: boolean;
  launch?: VoiceReply<"listenLaunch">["launch"];
  launchForCall?: boolean;
  /** What became of the last request for Full Access. */
  launchNote?: string;
  textSupported?: boolean;
  message?: VoiceMessage;
};
type Launch = NonNullable<VoiceView["launch"]>;
type LaunchAnswer = { launch: Launch; choice: "deny" | "closed" | "automatic" | "once" | "call" | "always"; turn: number };

const launchNote = ({ project, computer }: Launch, text: string) => project + " on " + computer + ": " + text;
const LAUNCH_CLOSED = "the request closed, so nothing was allowed.";

const ANSWER_MS = 25_000, ICE_MS = 1_500, SOUNDLESS_MS = 15_000, END_MS = 2_000, DIAL_MS = 6_000;
/** The computer keeps a call this long without its phone. */
export const LOST_MS = 20_000;
/** A muted call has nobody to hear. It ends when its last answer is over. */
export const MUTED_END_MS = 30_000;
/** Nobody spoke and nothing ran. A phone in a pocket must not listen all day. */
export const SILENT_END_MS = 5 * 60_000;
/** A pause in speech is shorter than the end of it. */
const SPEAKING_END_MS = 800, HEARING_END_MS = 300;
const SAMPLE_MS = 100, SOUND = 0.02, MAX_WORDS = 40;

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

type Change = Omit<Extract<VoiceCall, { tag: "push" }>, "tag" | "call" | "line">;

function revokesApproval(change: Change) {
  return change.visible === false || change.muted === true || change.approvals === false;
}

/**
 * One live voice call on this iPhone. Sound goes straight to the voice service.
 * Everything else goes through one encrypted line to the paired computer.
 *
 * `end` is the only way out, and every failure leads there. It closes the
 * microphone first and asks questions later.
 */
export class PhoneCall {
  view: VoiceView = { state: "connecting", microphone: "off", muted: false, words: [] };
  private readonly ending = new VoiceEnding();
  private playback = false;
  private launchCapable = false;
  /** A lock, interruption or revocation invalidates any outstanding request to remember a choice. */
  private launchTurn = 0;
  /** The gateway has one pending launch at a time. Its answer never moves to a new line. */
  private launchAnswer?: LaunchAnswer;
  private cueing = false;
  private resumeRequest?: number;
  private resuming?: VoiceLine;
  private micSamples = 0;
  private micRequest?: number;
  private readonly life = new AbortController();
  /** The line outlives the call by one message, which ends it on the computer. */
  private readonly wire = new AbortController();
  private readonly id = crypto.randomUUID();
  private line?: VoiceLine;
  private peer?: RTCPeerConnection;
  private sender?: RTCRtpSender;
  private stream?: MediaStream;
  private audio?: HTMLAudioElement;
  private readonly meters: { read(): number; close(): void }[] = [];
  private after = 0;
  private live = false;
  private connected = false;
  /** Startup is complete once the connected peer accepts the microphone, even if muted. */
  private attached = false;
  private soundless?: ReturnType<typeof setTimeout>;
  private readonly route: VoiceRoute;
  private lossTimer?: ReturnType<typeof setTimeout>;
  private sounded = false;
  private replacement = false;
  private lostAt?: number;
  private replaying = false;
  private confirmBy?: ReturnType<typeof setTimeout>;
  private readonly unconfirmed = new Set<string>();
  private opening?: Promise<void>;
  /** True facts about this phone, which the computer hears in order. */
  private readonly facts = { speaking: false, hearing: false, muted: false, visible: true, approvals: false };
  private place: VoicePlace = {};
  private readonly changes: Change[] = [];
  private sending = 0;
  private textQueue?: { message: VoiceMessage; check: boolean };
  private locksInFlight = 0;
  private thinking = false;
  private readonly tools = new Map<number, NonNullable<VoiceView["tool"]>>();
  private expiredOpens = new Set<number>();
  private viewingRevision = 0;
  /** Who holds the sound instead: a phone call, or whatever took the audio. */
  private readonly holders = new Set<string>();
  private quietSince: number;
  private readonly heardAt = { speaking: -Infinity, hearing: -Infinity };
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly platform: VoicePlatform, private readonly changed: (view: VoiceView) => void,
    private readonly open: (thread: VoiceThread) => void) {
    this.quietSince = platform.now();
    this.route = new VoiceRoute(this.quietSince);
  }

  private get interrupted() { return this.holders.size > 0; }
  get over() { return this.life.signal.aborted; }

  diagnostics() { return this.route.describe(this.platform.now(), this.line?.way?.()); }

  /** A tap starts the first call. Only a dropped live call can request a replacement. */
  async start(replacement = false): Promise<void> {
    this.replacement = replacement;
    try {
      this.facts.visible = !this.platform.hidden();
      this.facts.approvals = this.platform.approvals();
      // Ask for the microphone at once, while the line opens.
      const allowed = this.platform.native("begin");
      const offered = replacement ? undefined : this.offer();
      // Both are awaited below. A failure in the first must not leave these unhandled.
      offered?.catch(() => {});
      const dialed = replacement ? this.reconnect() : this.dial();
      dialed.catch(() => {});
      if (await allowed !== "granted") {
        this.finish("PwrAgent can’t use the microphone. Allow it in Settings, then try again.", { denied: true });
        return;
      }
      const line = await dialed;
      if (this.over) return;
      if (!line.voice) return this.finish("Update PwrAgent on your computer to use voice.");
      const status = await line.call({ tag: "status" });
      if (this.over) return;
      if (status.state !== "ready") return this.finish(status.detail ?? "Voice isn’t available on that computer.");
      this.launchCapable = !!line.canLaunchFull && status.acts === true;
      this.publish({ acts: status.acts === true, launches: this.launchCapable });
      // Gather fresh candidates after a replacement actually has a network.
      const sdp = await (offered ?? this.offer());
      if (this.over) return;
      this.playback = !!line.canEnd;
      await line.call({ tag: this.launchCapable ? "startLaunch" : this.playback ? "startPlayback" : "start", call: this.id, sdp, ...(this.facts.approvals ? { approvals: true as const } : {}) });
      if (this.over) return;
      this.timer(() => { if (!this.attached) this.finish("Voice didn’t connect. Check the phone’s connection and try again."); }, ANSWER_MS);
      this.sample();
      void this.listen(line);
      this.resend();
    } catch (error) {
      if (!this.over) this.finish(this.sentence(error));
    }
  }

  /** Retry only opening a transport. Never retry start, a tool or an answer. */
  private async reconnect(): Promise<VoiceLine> {
    const start = this.platform.now(), until = start + LOST_MS;
    // Space quick failures across a short outage. Slow ones already spent that time.
    for (const offset of [0, 2_000, 12_000]) {
      const delay = start + offset - this.platform.now();
      if (delay > 0) await pause(delay, this.life.signal);
      const left = until - this.platform.now();
      if (this.over || this.interrupted || this.platform.hidden() || left <= 0) break;
      const attempt = new AbortController();
      try {
        const line = await Promise.race([this.dial(attempt.signal), pause(Math.min(left, DIAL_MS), this.life.signal)]);
        if (line && !this.over && !this.interrupted && !this.platform.hidden() && this.platform.now() < until) return line;
      } catch (error) {
        if (error instanceof VoiceBlocked || error instanceof VoiceRefused) throw error;
      }
      attempt.abort();
      if (this.over || this.line) break;
    }
    throw new Error("Disconnected");
  }

  /** Settings calls this synchronously, even for a brief opt-out between audio samples. */
  approvalChanged() {
    if (this.over) return;
    const approvals = this.platform.approvals();
    if (approvals !== this.facts.approvals) this.push({ approvals: this.facts.approvals = approvals });
  }

  mute(muted: boolean) {
    if (this.over || this.facts.muted === muted) return;
    this.facts.muted = muted;
    this.quietSince = this.platform.now();
    this.applyMicrophone();
    this.push({ muted });
    this.publish({ muted });
  }

  /** Another app took the audio, such as a phone call or Siri. */
  interrupt(source: string, on: boolean) {
    if (this.over || this.holders.has(source) === on) return;
    const before = this.interrupted;
    if (on) this.holders.add(source);
    else this.holders.delete(source);
    if (this.interrupted === before) return;
    if (on && this.replacement) return this.finish("Another app used the sound, so the call ended.");
    this.quietSince = this.platform.now();
    this.applyMicrophone();
    if (on) {
      this.closeLaunch();
      this.cancelEnding();
      this.heardAt.hearing = this.heardAt.speaking = -Infinity;
      this.sound("hearing", false);
      // Its last words may not have been heard, so nothing here counts as read out.
      this.sound("speaking", false);
      const { ask } = this.view;
      if (ask && !settled(ask)) this.dismiss(ask.ask);
    } else void this.audio?.play().catch(() => {});
    this.publish({});
    if (!on) this.flush();
  }

  /** The phone locked, or another app is in front. The call goes on. */
  visible(visible: boolean) {
    if (this.over || this.facts.visible === visible) return;
    if (!visible && this.replacement) return this.finish("The call dropped. Tap to talk again.");
    this.facts.visible = visible;
    if (!visible) this.closeLaunch();
    this.push({ visible });
  }

  viewing(place: VoicePlace) {
    this.viewingRevision++;
    this.place = place;
    this.push({ viewing: place });
  }

  /** A suppressed automatic open stays available through later call updates. */
  deferOpen(thread: VoiceThread) {
    this.publish({ threads: { title: "Open thread", rows: [thread], more: false } });
  }

  /** Typing keeps a muted call alive, without changing the microphone. */
  typing() { if (!this.over) this.quietSince = this.platform.now(); }

  sendText(text: string): boolean {
    if (!text.trim() || new TextEncoder().encode(text).length > 8000 || !this.textReady || this.view.message && ["sending", "pending", "unknown", "missing"].includes(this.view.message.state)) return false;
    const message: VoiceMessage = { id: crypto.randomUUID(), text, place: this.place, state: "sending", note: "Sending…" };
    this.unconfirmed.add(message.id);
    this.cancelEnding();
    this.quietSince = this.platform.now();
    this.view.words = [...this.view.words, { role: "user", text, done: true, message: message.id, delivery: message.note }];
    this.publish({ message });
    void this.deliverText(message, false);
    return true;
  }

  get textReady() { return !!this.line?.canText && this.live && !this.over && !this.replaying && !this.interrupted && !this.platform.hidden(); }

  /** A lost reply is checked first. Only a missing receipt permits resubmission of the same ID. */
  retryText() {
    const message = this.view.message;
    if (!message || !this.textReady || !["unknown", "missing"].includes(message.state)) return;
    void this.deliverText(message, message.state !== "missing");
  }

  private deliverText(message: VoiceMessage, check: boolean) {
    if (this.over || this.view.message !== message) return;
    this.textQueue = { message, check };
    this.flush();
  }

  private async sendTextRequest(message: VoiceMessage, check: boolean) {
    const { line } = this;
    if (!line || !this.textReady || this.view.message !== message) return;
    this.textState(message, "sending", check && message.state !== "pending" ? "Checking delivery…" : "Sending…");
    try {
      const reply = await line.call(check
        ? { tag: "textStatus", call: this.id, line: this.dials, message: message.id }
        : { tag: "text", call: this.id, line: this.dials, message: message.id, text: message.text, viewing: message.place });
      if (this.over || this.view.message !== message || line !== this.line) return;
      const notes = { pending: "Sending…", accepted: "Sent to GPT Live", uncertain: "GPT Live may have some or all of this. Ask what it received before sending again; another copy may repeat actions.", missing: "No receipt yet. Retry uses this same message ID." };
      this.textState(message, reply.state, notes[reply.state]);
      if (reply.state === "accepted") this.unconfirmed.delete(message.id);
      if (reply.state === "pending") this.timer(() => { void this.deliverText(message, true); }, 2_000);
    } catch (error) {
      if (this.over || this.view.message !== message) return;
      // A refusal before first admission guarantees no append. Checks and
      // transport failures say nothing about a prior submission.
      if (!check && message.state === "sending" && error instanceof VoiceRefused && !this.unconfirmed.has("retry:" + message.id)) {
        this.unconfirmed.delete(message.id);
        this.textState(message, "refused", "Not sent: " + error.message);
      } else this.textState(message, "unknown", "Delivery is unconfirmed. Check after reconnecting; don’t send another copy.");
      if (!(error instanceof VoiceRefused) && line === this.line) this.lostLine(line);
    }
  }

  private textState(message: VoiceMessage, state: VoiceMessage["state"], note: string) {
    message.state = state;
    message.note = note;
    if (state === "unknown" || state === "missing") this.unconfirmed.add("retry:" + message.id);
    if (state === "accepted") this.unconfirmed.delete("retry:" + message.id);
    this.publish({ words: this.view.words.map(word => word.message === message.id ? { ...word, delivery: note } : word) });
  }

  dismiss(ask: number) { this.push({ dismiss: ask }); }

  /** One waiting request, over this call's own line. */
  async request<K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>): Promise<InboxReply<K>> {
    if (!this.line) throw new Error("Disconnected");
    // Dismissing the spoken question does not confirm a separate tap.
    const attempt = "attempt" in call ? call.attempt : undefined;
    if (attempt) this.unconfirmed.add(attempt.id);
    try {
      const result = await this.line.inbox(owner, call);
      if (attempt) this.unconfirmed.delete(attempt.id);
      return result;
    } catch (error) {
      if (attempt?.checking === false) this.unconfirmed.delete(attempt.id);
      throw error;
    }
  }

  end() { this.finish(); }

  private cancelEnding() {
    if (this.cueing) return;
    if (this.ending.interrupt() !== "cancel") return;
    const lost = this.ending.armed && !this.line;
    this.resumeRequest = this.ending.request;
    this.ending.cancel();
    if (lost) this.recoverLine();
    else this.flush();
  }

  private playEndCue() {
    // Let the short cue finish on the existing route with capture disabled.
    this.cueing = true;
    this.applyMicrophone();
    this.publish({});
    this.timer(() => this.finish(), 400);
    if (!this.interrupted) this.platform.tones?.([880]);
  }

  private finish(reason?: string, why: Pick<VoiceView, "denied" | "dropped"> = {}) {
    if (this.over) return;
    if (why.dropped && (this.ending.pending || this.cueing)) why = {};
    this.ending.cancel();
    const message = this.view.message;
    if (message && ["sending", "pending"].includes(message.state)) this.textState(message, "unknown", "Call ended before delivery was confirmed. Check the outcome before asking again.");
    // The microphone goes first. Nothing below can keep it open.
    this.closeSound();
    this.life.abort();
    this.textQueue = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    const { line } = this;
    this.route.remember(line?.way?.());
    this.line = undefined;
    this.launchAnswer = undefined;
    // The computer also ends a call whose phone stays away.
    void Promise.race([line?.call({ tag: "end", call: this.id }).catch(() => {}), pause(END_MS, this.wire.signal)]).finally(() => {
      line?.close();
      this.wire.abort();
    });
    void this.platform.native("end").catch(() => {});
    this.tools.clear();
    const { ask } = this.view;
    this.view = { ...this.view, microphone: "off", tool: undefined, launch: undefined, launchForCall: false, launchNote: undefined, ...(ask && !settled(ask) ? { ask: undefined } : {}),
      ...(reason ? { reason } : {}), ...why };
    this.publish({});
  }

  private closeSound() {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
    for (const meter of this.meters.splice(0)) meter.close();
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = undefined;
    }
    this.peer?.close();
    this.peer = this.sender = undefined;
  }

  private sentence(error: unknown) {
    return error instanceof VoiceRefused || error instanceof VoiceBlocked ? error.message
      : "Couldn’t reach your computer. Check the phone’s connection and try again.";
  }

  private cancel(timer: ReturnType<typeof setTimeout>) {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  private timer(run: () => void, ms: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.over) run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private state(): VoiceState {
    if (this.over) return "ended";
    if (this.replaying || this.soundless) return "lost";
    if (!this.live) return "connecting";
    if (this.interrupted) return "paused";
    if (!this.attached) return this.facts.muted ? "muted" : "connecting";
    if (this.facts.speaking) return "speaking";
    if (this.tools.size) return "tool";
    if (this.thinking) return "thinking";
    if (this.facts.muted) return "muted";
    return this.view.microphone === "on" ? "listening" : "connecting";
  }

  private publish(change: Partial<VoiceView>) {
    this.view = { ...this.view, ...change };
    this.view.tool = this.over ? undefined : [...this.tools.values()].at(-1);
    const [track] = this.stream?.getAudioTracks() ?? [];
    this.view.microphone = !track || track.readyState !== "live" ? "off" : track.enabled ? "on" : "muted";
    this.view.state = this.state();
    const lost = this.view.state === "lost";
    const ready = this.attached && !this.interrupted && this.view.microphone !== "off";
    this.route.observe(this.platform.now(), ready, lost, this.over);
    if (lost && !this.lossTimer && !this.sounded) {
      this.lossTimer = this.timer(() => {
        this.lossTimer = undefined;
        this.lossCue();
      }, 1_500);
    } else if (!lost) {
      if (this.lossTimer) this.cancel(this.lossTimer);
      this.lossTimer = undefined;
      if (ready && !this.over && !this.ending.pending && !this.cueing && (this.sounded || this.replacement)) {
        this.platform.tones?.(this.replacement ? [440, 550, 660] : [440, 660]);
        this.sounded = this.replacement = false;
      }
    }
    this.changed(this.view);
  }

  // Sound

  private async offer(): Promise<string> {
    const peer = this.peer = this.platform.peer();
    peer.ontrack = ({ streams, track }) => this.play(streams[0] ?? new MediaStream([track]));
    peer.onconnectionstatechange = () => this.peerChanged(peer);
    // Only playback evidence and interruption come from the data channel.
    // The gateway alone can authorize ending, over the paired line.
    const channel = peer.createDataChannel("oai-events");
    channel.onmessage = ({ data }) => {
      if (!this.playback || this.over || this.cueing || this.interrupted || typeof data !== "string" || data.length > 16_384) return;
      try {
        if (this.ending.event(JSON.parse(data), this.platform.now()) === "cancel") this.cancelEnding();
      }
      catch { /* Unknown service data supplies no playback evidence. */ }
    };
    this.sender = peer.addTransceiver("audio", { direction: "sendrecv" }).sender;
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== "complete") {
      await new Promise<void>(resolve => {
        const check = () => { if (peer.iceGatheringState === "complete") resolve(); };
        peer.addEventListener("icegatheringstatechange", check, { signal: this.life.signal });
        this.life.signal.addEventListener("abort", () => resolve(), { once: true });
        this.timer(resolve, ICE_MS);
      });
    }
    return peer.localDescription!.sdp;
  }

  private play(stream: MediaStream) {
    if (this.over || this.audio) return;
    const audio = this.audio = this.platform.audio();
    audio.srcObject = stream;
    void audio.play().catch(() => {});
    this.watch("speaking", stream);
  }

  private measure(peer: RTCPeerConnection) {
    void this.route.measure(peer, () => this.platform.now());
    this.timer(() => this.measure(peer), 5_000);
  }

  private peerChanged(peer: RTCPeerConnection) {
    if (this.over || peer !== this.peer) return;
    if (peer.connectionState === "connected") {
      if (!this.connected) this.measure(peer);
      this.connected = true;
      void this.openMicrophone();
      const back = this.soundless;
      if (back) this.cancel(back);
      this.soundless = undefined;
      if (back) this.publish({});
    } else if (peer.connectionState === "failed" || peer.connectionState === "closed") this.dropped();
    else if (peer.connectionState === "disconnected" && !this.soundless) {
      // Wi-Fi changed to cellular, or a short gap. The service offers no way to move a call.
      this.soundless = this.timer(() => this.dropped(), SOUNDLESS_MS);
      this.publish({});
    }
  }

  private lossCue() {
    if (!this.live || this.interrupted || this.sounded || this.ending.pending || this.cueing) return;
    this.sounded = true;
    this.platform.tones?.([660, 440]);
  }

  private disconnected(reason: string, replace = false) {
    this.route.observe(this.platform.now(), false, true, false);
    this.lossCue();
    if (this.unconfirmed.size || this.tools.size || (this.view.ask && !settled(this.view.ask))) {
      return this.finish("The call dropped. An action may have finished. Check before asking again.");
    }
    this.finish(reason, replace ? { dropped: true } : {});
  }

  private dropped() {
    // While another app has the sound, a new call would open the microphone into it.
    this.disconnected("The sound connection was lost. Tap to talk again.", this.attached && !this.interrupted);
  }

  /** Only once the voice can hear, so the light on the phone never runs ahead of it. */
  private openMicrophone(): Promise<void> {
    if (!this.live || !this.connected || this.over) return Promise.resolve();
    return this.opening ??= (async () => {
      let stream: MediaStream;
      try { stream = await this.platform.microphone(); }
      catch {
        this.finish("The microphone didn’t open. Another app may be using it.");
        return;
      }
      if (this.over) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      const [track] = stream.getAudioTracks();
      track!.onended = () => this.finish("The microphone stopped. Tap to talk again.");
      // iOS silences the track when Siri or another app takes the sound.
      track!.onmute = () => this.interrupt("track", true);
      track!.onunmute = () => this.interrupt("track", false);
      // Those only report changes. It may open silenced.
      if (track!.muted) this.interrupt("track", true);
      if (this.over) return;
      this.applyMicrophone();
      this.publish({});
      await this.sender!.replaceTrack(track!);
      if (this.over) return;
      if (track!.readyState !== "live") return this.finish("The microphone stopped. Tap to talk again.");
      this.attached = true;
      this.watch("hearing", stream);
      this.quietSince = this.platform.now();
      this.publish({});
    })().catch(() => this.finish("The microphone didn’t open. Try again."));
  }

  private applyMicrophone() {
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !this.facts.muted && !this.interrupted && !this.cueing;
  }

  private watch(name: "speaking" | "hearing", stream: MediaStream) {
    const meter = this.platform.meter(stream);
    if (!meter) return;
    this.meters.push({
      close: () => meter.close(),
      read: () => {
        const level = meter.read();
        if (name === "hearing") {
          this.micSamples = level >= SOUND && !this.facts.muted && !this.interrupted ? this.micSamples + 1 : 0;
          if (this.micSamples === 1) this.micRequest = this.ending.request;
        }
        if (level >= SOUND && !(name === "hearing" && (this.facts.muted || this.interrupted))) {
          const now = this.heardAt[name] = this.platform.now();
          // A live incoming stream can still be metered if play() failed.
          if (name === "speaking" && !this.interrupted && this.audio && !this.audio.paused && !this.audio.muted) this.ending.heard(now);
        }
        return level;
      },
    });
  }

  /** The computer trusts these edges when it decides whether a yes was spoken after the question. */
  private sample() {
    this.timer(() => {
      for (const meter of this.meters) meter.read();
      this.approvalChanged();
      const now = this.platform.now();
      this.sound("speaking", now - this.heardAt.speaking < SPEAKING_END_MS && !this.interrupted);
      this.sound("hearing", now - this.heardAt.hearing < HEARING_END_MS);
      // Ignore an isolated spike and the tail of the original request. A
      // fresh interval cancels even while the coordinator is still working.
      if (this.micSamples === 2 && this.micRequest === this.ending.request) this.cancelEnding();
      if (this.ending.ready(now) && (!this.facts.hearing || this.ending.expired(now))) return this.playEndCue();
      const busy = this.ending.armed || this.facts.speaking || this.facts.hearing || this.thinking || this.tools.size > 0;
      if (busy) this.quietSince = now;
      const silent = now - this.quietSince;
      if (this.live && this.lostAt === undefined) {
        if ((this.facts.muted || this.interrupted) && silent >= MUTED_END_MS) {
          return this.finish(this.interrupted ? "Another app used the sound, so the call ended." : "The call ended because the microphone was off.");
        }
        if (silent >= SILENT_END_MS) return this.finish("The call ended after five quiet minutes.");
      }
      this.sample();
    }, SAMPLE_MS);
  }

  private sound(name: "speaking" | "hearing", on: boolean) {
    if (this.facts[name] === on) return;
    this.facts[name] = on;
    this.push({ [name]: on });
    this.publish({});
  }

  // The line

  /** Numbers each connection, so that the computer can tell an old one's words from a new one's. */
  private dials = 0;
  private async dial(attempt?: AbortSignal): Promise<VoiceLine> {
    let line: VoiceLine | undefined;
    let broke = false;
    this.dials++;
    const lost = () => {
      broke = true;
      if (line && line === this.line) this.lostLine(line);
    };
    line = await this.platform.dial(attempt ? AbortSignal.any([this.wire.signal, attempt]) : this.wire.signal, lost);
    if (this.over || broke || attempt?.aborted) {
      line.close();
      throw new Error("Disconnected");
    }
    return this.line = line;
  }

  private lostLine(line: VoiceLine) {
    if (this.over || this.line !== line) return;
    const message = this.view.message;
    this.textQueue = undefined;
    if (message && ["sending", "pending"].includes(message.state)) this.textState(message, "unknown", "Delivery is unconfirmed. Check after reconnecting; don’t send another copy.");
    this.route.remember(line.way?.());
    this.line = undefined;
    this.launchAnswer = undefined;
    const { launch } = this.view;
    if (launch) this.publish({ launch: undefined, launchNote: launchNote(launch, LAUNCH_CLOSED) });
    line.close();
    if (this.ending.armed || this.cueing) {
      if (this.confirmBy) this.cancel(this.confirmBy);
      this.confirmBy = this.lostAt = undefined;
      // WebRTC is independent. Let the phone drain it without reconnecting
      // the control line. Only a subsequent interruption can resume recovery.
      return;
    }
    // Before the start was answered there is no call to return to.
    if (!this.listening) return this.finish(this.sentence(undefined));
    this.recoverLine();
  }

  private recoverLine() {
    const retry = this.lostAt !== undefined;
    this.lostAt ??= this.platform.now();
    this.replaying = true;
    if (this.confirmBy) this.cancel(this.confirmBy);
    this.confirmBy = undefined;
    this.publish({});
    void this.redial(retry);
  }

  /** The sound may go on meanwhile. The computer keeps the call for a while. */
  private async redial(retry: boolean) {
    for (let attempt = retry ? 1 : 0; !this.over; attempt++) {
      const left = () => LOST_MS - (this.platform.now() - this.lostAt!);
      await pause(Math.min(3_000, attempt * 500, left()), this.life.signal);
      if (this.over) return;
      if (left() <= 0) break;
      const tried = new AbortController();
      try {
        const line = await Promise.race([this.dial(tried.signal), pause(Math.min(DIAL_MS, left()), this.life.signal)]);
        if (this.over) return;
        if (!line) {
          // It may hang on the network that the phone just left.
          tried.abort();
          continue;
        }
        if (line !== this.line) return;
        if (left() <= 0) break;
        // Older gateways can hold a quiet pull for eight seconds. Allow that
        // plus a round trip on this line, without extending the dial window.
        this.confirmBy = this.timer(() => this.disconnected("The connection to your computer was lost. Tap to talk again."),
          Math.max(left(), 8_000 + DIAL_MS));
        // The computer may have missed any of these while the line was down.
        this.resend();
        void this.listen(line);
        return;
      } catch (error) {
        if (error instanceof VoiceBlocked) return this.disconnected(error.message);
      }
    }
    this.disconnected("The connection to your computer was lost. Tap to talk again.");
  }

  private listening = false;
  private async listen(line: VoiceLine) {
    this.publish({ textSupported: !!line.canText });
    this.listening = true;
    while (!this.over && line === this.line) {
      let events: VoiceReply<"listen">["events"];
      let launch: VoiceView["launch"];
      try {
        const tag = this.launchCapable && line.canLaunchFull ? "listenLaunch" : line.canEnd ? "listen" : "pull";
        const response = await line.call({ tag, call: this.id, line: this.dials, after: this.after });
        events = response.events;
        if ("launch" in response) launch = response.launch;
      } catch (error) {
        if (this.over || line !== this.line) return;
        if (error instanceof VoiceRefused) {
          if (this.replaying) return this.disconnected(error.message);
          return this.finish(error.message);
        }
        return this.lostLine(line);
      }
      // A timed-out open may share a replay batch with its failure. Inspect
      // the whole batch once before allowing navigation from its prefix.
      this.expiredOpens = new Set(events.flatMap(({ event }) => event.kind === "tool" && event.tool === "open_thread" && event.state !== "running" ? [event.use] : []));
      for (const { seq, event } of events) {
        if (this.over || line !== this.line) return;
        // A line that broke can deliver an event again.
        if (seq <= this.after) continue;
        this.after = seq;
        await this.apply(event);
        if (launch && event.kind === "tool" && event.tool === "create_instance_thread" && event.state === "running"
          && event.use === launch.use && !this.over && line === this.line && !this.replaying) {
          this.view.launch = launch;
          if (!this.canAnswerLaunch()) this.decideLaunch(launch, "closed");
          else if (this.view.launchForCall || this.platform.alwaysLaunch?.()) this.decideLaunch(launch, "automatic");
          else this.publish({ launch, launchNote: undefined });
        }
      }
      // Any reply confirms the line. Only an empty pull confirms that no
      // later replay batch holds the end of this call.
      if (!this.over && line === this.line && this.replaying) {
        if (this.confirmBy) this.cancel(this.confirmBy);
        this.confirmBy = this.lostAt = undefined;
        if (!events.length) {
          this.replaying = false;
          this.publish({});
        }
      }
    }
  }

  private canAnswerLaunch() {
    return this.facts.visible && !this.platform.hidden() && !this.interrupted && !this.soundless && !this.replaying;
  }

  private closeLaunch() {
    this.launchTurn++;
    if (this.view.launch) this.decideLaunch(this.view.launch, "closed");
  }

  /** The person wants to be asked again. The caller deletes a permission that was saved. */
  askLaunch() {
    this.launchTurn++;
    if (!this.over) this.publish({ launchForCall: false, launchNote: undefined });
  }

  /**
   * Send only a one-use answer. Neither the gateway nor the model stores the
   * preference. `closed` and `automatic` are answers that nobody tapped.
   */
  decideLaunch(launch: Launch, choice: LaunchAnswer["choice"]) {
    if (this.over || !this.line || this.view.launch !== launch) return;
    // A delayed prompt can arrive after unlock but before we have sent the lock.
    if (!this.canAnswerLaunch() || this.locksInFlight || this.changes.some(change => change.visible === false)) choice = "closed";
    this.launchAnswer = { launch, choice, turn: this.launchTurn };
    const message = choice === "deny" ? "not allowed." : choice === "closed" ? LAUNCH_CLOSED : undefined;
    this.publish({ launch: undefined, launchNote: message && launchNote(launch, message) });
    this.flush();
  }

  private sendLaunch(line: VoiceLine, { launch, choice, turn }: LaunchAnswer) {
    const note = (text: string) => { if (!this.over) this.publish({ launchNote: launchNote(launch, text) }); };
    const positive = choice !== "deny" && choice !== "closed";
    const allow = positive && turn === this.launchTurn && this.canAnswerLaunch();
    if (positive && !allow) note(LAUNCH_CLOSED);
    return line.call({ tag: "decideLaunch", call: this.id, line: this.dials, request: launch.request, allow }).then(async ({ accepted }) => {
      if (!allow || this.over) return;
      if (!accepted) return note(LAUNCH_CLOSED);
      if (choice === "automatic") return note("Full Access allowed without asking.");
      if (choice === "once") return note("allowed once.");
      // A lock, a new line or a change in Settings since the tap leaves only this launch.
      const once = "allowed once. The longer choice wasn’t kept.";
      if (line !== this.line || turn !== this.launchTurn || !this.canAnswerLaunch()) return note(once);
      if (choice === "call") {
        this.publish({ launchForCall: true });
        return note("allowed, and for the rest of this call.");
      }
      const saved = await this.platform.rememberLaunch?.();
      note(saved ? "allowed. Always is on for all computers this iPhone can manage."
        : turn !== this.launchTurn ? once : "allowed once. This iPhone couldn’t save Always, so voice asks again.");
    }).catch(() => {
      // Never send a decision twice. An unanswered request expires at the gateway.
      if (allow) note("the computer didn’t confirm your answer. Check before asking again.");
      if (!this.over && line === this.line) this.lostLine(line);
    });
  }

  private async apply(event: VoiceEvent) {
    if (this.cueing) return;
    switch (event.kind) {
      case "answer":
        try { await this.peer!.setRemoteDescription({ type: "answer", sdp: event.sdp }); }
        catch { if (!this.over) this.finish("Voice didn’t connect. Try again."); }
        return;
      case "live":
        this.live = true;
        this.quietSince = this.platform.now();
        void this.openMicrophone();
        return this.publish({});
      case "said":
        if (this.playback && event.done && event.role === "assistant") this.ending.assistant(event.text, this.platform.now());
        if (this.playback && this.line?.canEnd && event.role === "user") {
          if (event.done) {
            this.ending.person(this.after, event.text);
            if (this.interrupted) this.cancelEnding();
          } else if (this.ending.pending) this.cancelEnding();
        }
        return this.said(event);
      case "closing":
        if (this.ending.arm(event.request, event.summary, this.platform.now()) === "cancel") return this.cancelEnding();
        if (this.ending.armed) {
          void this.platform.native("latency").then(value => this.ending.outputLatency(Number(value))).catch(() => {});
        }
        return;
      case "thinking":
        this.thinking = event.active;
        return this.publish({});
      case "tool":
        if (event.state === "running") this.tools.set(event.use, { name: event.tool, ...(event.target ? { target: event.target } : {}), ...(event.computer ? { computer: event.computer } : {}) });
        else {
          this.tools.delete(event.use);
          const { launch } = this.view;
          if (this.launchAnswer?.launch.use === event.use) {
            this.view.launchNote = launchNote(this.launchAnswer.launch, LAUNCH_CLOSED);
            this.launchAnswer = undefined;
          }
          if (launch?.use === event.use) {
            this.view.launch = undefined;
            this.view.launchNote = launchNote(launch, LAUNCH_CLOSED);
          }
        }
        return this.publish({});
      case "threads": return this.publish({ threads: { title: event.title, rows: event.threads, more: event.more === true } });
      case "open": {
        if (!this.replaying && !this.platform.hidden() && this.place.owner === event.thread.owner
          && this.place.thread?.backend === event.thread.backend && this.place.thread.threadId === event.thread.threadId) {
          this.open(event.thread);
          return;
        }
        // Verify this exact still-pending command, even if its expiration is
        // in the next replay batch. Older gateways retain a tappable route.
        const pending = [...this.tools.entries()].findLast(([use, tool]) => tool.name === "open_thread" && !this.expiredOpens.has(use));
        const line = this.line, revision = this.viewingRevision;
        if (line?.canText && pending && !this.replaying && !this.platform.hidden()) {
          try {
            const { owner, backend, threadId } = event.thread;
            const reply = await line.call({ tag: "openStatus", call: this.id, line: this.dials, use: pending[0], target: { ...(owner && { owner }), backend, threadId } });
            if (reply.current && line === this.line && !this.over && revision === this.viewingRevision && !this.platform.hidden()) {
              this.open(event.thread);
              return;
            }
          } catch { /* A failed read never authorizes navigation. */ }
        }
        this.publish({ threads: { title: "Open thread", rows: [event.thread], more: false } });
        return;
      }
      case "ask": return this.publish({ ask: event.ask });
      case "ended": return this.finish(ENDED[event.reason](event.detail));
    }
  }

  private said({ role, text, done }: Extract<VoiceEvent, { kind: "said" }>) {
    this.quietSince = this.platform.now();
    const words = [...this.view.words];
    // The person and the voice can talk at once, so each has its own open line.
    const open = words.findLastIndex(entry => entry.role === role && !entry.done);
    if (open < 0) words.push({ role, text, done: done === true });
    // A finished sentence repeats all of its pieces.
    else words[open] = { role, text: done ? text : words[open]!.text + text, done: done === true };
    const message = this.view.message;
    const unresolved = message && message.state !== "accepted" ? words.filter(word => word.message === message.id) : [];
    const recent = words.slice(-MAX_WORDS);
    this.publish({ words: [...unresolved.filter(word => !recent.includes(word)), ...recent] });
  }

  // What the computer must know about this phone, in the order it happened

  private push(change: Change) {
    if (this.over) return;
    // Keep one pending revocation per setting ahead of ordinary updates.
    // A restore can replace another restore but never erase a brief lock,
    // mute or opt-out. Preserve the order of sound edges and dismissals.
    const key = (["visible", "muted", "approvals", "viewing"] as const).find(name => name in change);
    if (key) {
      const same = this.changes.findIndex(waiting => key in waiting && !revokesApproval(waiting));
      if (same >= 0) this.changes.splice(same, 1);
      if (revokesApproval(change)) {
        if (this.changes.some(waiting => key in waiting)) return;
        const first = this.changes.findIndex(waiting => !revokesApproval(waiting));
        this.changes.splice(first < 0 ? this.changes.length : first, 0, change);
        return this.flush();
      }
    }
    this.changes.push(change);
    this.flush();
  }

  private resend() {
    // A dismissed question is the person's own act, so it waits. The rest is repeated whole.
    const own = this.changes.filter(change => change.dismiss !== undefined);
    const { speaking, hearing, muted, visible, approvals } = this.facts;
    this.changes.splice(0, Infinity, { approvals }, { visible }, { muted }, { speaking }, { hearing }, { viewing: this.place }, ...own);
    this.flush();
  }

  private flush() {
    const { line } = this;
    if (!line || !this.listening) return;
    // Reserve one slot each for listen and end. Pushes, launch answers and
    // cancellation share the other two slots. Launch answers never retry.
    const slots = 2;
    if (line.canEnd && this.sending < slots && this.resumeRequest && this.resuming !== line) {
      const request = this.resumeRequest;
      this.resuming = line;
      this.sending++;
      void line.call({ tag: "resume", call: this.id, line: this.dials, request }).then(() => {
        if (line === this.line && this.resumeRequest === request) this.resumeRequest = undefined;
      }, (error: unknown) => {
        if (this.over || line !== this.line) return;
        if (error instanceof VoiceRefused) return this.finish(this.sentence(error));
        this.lostLine(line);
      }).finally(() => {
        if (this.resuming === line) this.resuming = undefined;
        this.sending--;
        this.flush();
      });
    }
    while (line === this.line && this.sending < slots && this.changes.length) {
      const change = this.changes.shift()!;
      if (change.visible === false) this.locksInFlight++;
      this.sending++;
      void line.call({ tag: "push", call: this.id, line: this.dials, ...change }).catch((error: unknown) => {
        if (this.over || error instanceof VoiceRefused) return;
        // The computer may still listen for a yes to this question.
        if (change.dismiss !== undefined) this.changes.push(change);
        if (line === this.line) this.lostLine(line);
      }).finally(() => {
        if (change.visible === false) this.locksInFlight--;
        this.sending--;
        this.flush();
      });
    }
    if (line === this.line && this.sending < slots && !this.locksInFlight && this.launchAnswer) {
      const answer = this.launchAnswer;
      this.launchAnswer = undefined;
      this.sending++;
      void this.sendLaunch(line, answer).finally(() => {
        this.sending--;
        this.flush();
      });
    }
    if (line === this.line && this.sending < slots && this.textQueue && this.textReady) {
      const { message, check } = this.textQueue;
      this.textQueue = undefined;
      this.sending++;
      void this.sendTextRequest(message, check).finally(() => {
        this.sending--;
        this.flush();
      });
    }
  }
}

export const settled = ({ state }: VoiceAsk) => state === "allowed" || state === "declined" || state === "closed";

const ENDED: Record<Extract<VoiceEvent, { kind: "ended" }>["reason"], (detail?: string) => string | undefined> = {
  ended: () => undefined,
  replaced: () => "Voice moved to another call from this iPhone.",
  "lost-phone": () => "The computer lost this iPhone for too long. Tap to talk again.",
  service: detail => detail ? "Voice stopped: " + detail : "The voice service stopped. Tap to talk again.",
  backend: detail => detail ?? "The voice service ended the call. Tap to talk again.",
  muted: () => "The call ended because the microphone was off.",
  access: () => "This iPhone’s access to that computer changed, so the call ended.",
  gateway: () => "PwrAgent closed on the computer, so the call ended.",
};
