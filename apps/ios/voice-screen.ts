import type { InboxChoice } from "../../packages/shared/src/action-inbox";
import type { DecisionAttempt } from "../../packages/federation/src/pwf3-client/operator";
import type { InboxReply, VoiceAsk, VoiceThread } from "../../packages/shared/src/contracts/pwf3-registry";
import type { Computer } from "./dashboard";
import { grow } from "./composer";
import { section } from "./inbox";
import { PhoneCall, settled, VoiceRefused, type VoiceLine, type VoicePlace, type VoicePlatform, type VoiceState, type VoiceView } from "./voice-call";

export type VoiceScreenPort = {
  /** The computer to talk through, or why there is none. */
  computer(): Computer | string;
  hostChanged?(): void;
  name(host: Computer): string;
  /** The ID that other computers know it by. */
  instance(host: Computer): string;
  dial(host: Computer, signal: AbortSignal, lost: () => void): Promise<VoiceLine>;
  /** Whether the thread opened. It says why when it did not. */
  openThread(host: Computer, thread: VoiceThread): string | undefined;
  openTodo(host: Computer, ask: VoiceAsk, item: InboxReply<"item">["item"]): void;
  approvals(): boolean;
  alwaysLaunch?(): boolean;
  rememberLaunch?(): Promise<boolean>;
  /** The call may start Full Access threads for longer, or no longer. */
  launchChanged?(): void;
  returnSends?(field: HTMLTextAreaElement, run: () => void): void;
};
type Native = (action: "begin" | "end" | "latency" | "settings") => Promise<string>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function press(text: string, run: () => void, className = "") {
  const node = el("button", text, className);
  node.type = "button";
  node.onclick = run;
  return node;
}

const STATES: Record<VoiceState, string> = {
  idle: "", connecting: "Connecting…", listening: "Listening", thinking: "Thinking…", tool: "Working…", speaking: "Speaking",
  muted: "Muted", paused: "Paused by another app", lost: "Reconnecting…", ended: "Call ended",
};
/** What a tool does, in the person's words. A name that is missing here still says that work goes on. */
const TOOLS: Record<string, string> = {
  factory_status: "Checking Factory",
  list_waiting: "Checking what waits on you", read_waiting: "Reading a request", ask_for_approval: "Preparing a question", answer_question: "Sending your answer",
  mark_todo_done: "Closing a to-do", list_attention_threads: "Checking your threads", search_threads: "Looking for a thread", search_federation_threads: "Looking for a thread",
  read_thread: "Reading the thread", get_thread_status: "Checking the thread", open_thread: "Opening the thread", send_message_to_thread: "Sending your message",
  mutate_thread: "Updating the thread",
  steer_thread: "Guiding the thread", create_instance_thread: "Starting a thread", list_instance_projects: "Checking projects", list_federation_instances: "Checking your computers",
};
/** A second drop this soon means that the network cannot hold a call. */
const REDIAL_MS = 60_000;
const PROBLEM_MS = 6_000;

function defaultPlatform(native: Native): Omit<VoicePlatform, "dial" | "approvals"> {
  let context: AudioContext | undefined, meters = 0, audibleUntil = 0;
  return {
    native,
    peer: () => new RTCPeerConnection(),
    microphone: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }),
    audio: () => new Audio(),
    meter(stream) {
      if (typeof AudioContext !== "function") return;
      context ??= new AudioContext();
      meters++;
      void context.resume().catch(() => {});
      const analyser = context.createAnalyser(), source = context.createMediaStreamSource(stream);
      analyser.fftSize = 512;
      // It only measures. Nothing is connected to the speaker.
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      return {
        read() {
          analyser.getByteTimeDomainData(samples);
          let sum = 0;
          for (const value of samples) sum += ((value - 128) / 128) ** 2;
          return Math.sqrt(sum / samples.length);
        },
        close() {
          source.disconnect();
          // Left running, it would keep the phone's audio awake after the call.
          if (!--meters) {
            const lastCue = audibleUntil;
            const suspend = () => { if (!meters && lastCue === audibleUntil) void context!.suspend().catch(() => {}); };
            const left = (audibleUntil - context!.currentTime) * 1000;
            if (left > 0) setTimeout(suspend, left);
            else suspend();
          }
        },
      };
    },
    tones(notes) {
      if (!context || context.state === "suspended" || !meters) return;
      try {
        const start = Math.max(context.currentTime, audibleUntil);
        for (const [index, frequency] of notes.slice(0, 3).entries()) {
          const at = start + index * .16;
          const oscillator = context.createOscillator(), gain = context.createGain();
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0, at);
          gain.gain.linearRampToValueAtTime(.07, at + .01);
          gain.gain.linearRampToValueAtTime(0, at + .12);
          oscillator.connect(gain);
          gain.connect(context.destination);
          oscillator.start(at);
          oscillator.stop(at + .12);
          audibleUntil = at + .16;
        }
      } catch { /* Audio cues must never hold up a call. */ }
    },
    hidden: () => document.hidden,
    now: () => performance.now(),
  };
}

/** The call's own page, and the strip that stays on every other page while it runs. */
export class VoiceScreen {
  private readonly page = document.getElementById("voice") as HTMLDialogElement;
  private readonly strip = document.getElementById("voice-strip")!;
  private readonly starters = [...document.querySelectorAll<HTMLButtonElement>("[data-talk]")];
  private readonly heading = this.part("state");
  private readonly detail = this.part("detail");
  private readonly microphone = this.part("microphone");
  private readonly feed = this.part("feed");
  private readonly controls = this.part("controls");
  private readonly composer = this.part("compose") as HTMLFormElement;
  private readonly input = this.part("text") as HTMLTextAreaElement;
  private readonly textNote = this.part("text-note");
  private readonly textCheck = this.part("text-check") as HTMLButtonElement;
  private readonly focusLabel = el("p", "No thread open", "voice-place");
  private placeLabel = "No thread open";
  private typingAt = -Infinity;
  private restored?: string;
  private followWords = true;
  private endedNotice = false;
  private sizedText?: string;
  private readonly platform: Omit<VoicePlatform, "dial" | "approvals">;
  private call?: PhoneCall;
  private host?: Computer;
  private view?: VoiceView;
  private place?: { host: Computer; owner?: string; thread: { backend: string; threadId: string } };
  private redialed = -Infinity;
  private previous?: string;
  /** `sent` is the person's own tap. After it, nothing that the voice says about this request counts. */
  private request?: { ask: number; element: HTMLElement; busy: boolean; sent?: DecisionAttempt & { choice: string } };
  private drawn: { threads?: unknown; words?: unknown; state?: string; access?: string } = {};
  private readonly threads = el("section", "", "voice-threads");
  private readonly words = el("section", "", "voice-words");
  private readonly launches = el("section", "", "voice-asks");
  private launch?: VoiceView["launch"];
  private readonly access = el("p", "", "voice-access");
  private readonly launchNote = el("p", "", "voice-launch-note");
  private readonly asks = el("section", "", "voice-asks");
  private readonly hints = el("section", "", "voice-hints");
  private returnFocus?: HTMLElement;
  /** Why a thread did not open. It stays long enough to read. */
  private problem?: string;

  constructor(private readonly port: VoiceScreenPort, private readonly native: Native, platform?: Partial<VoicePlatform>) {
    this.platform = { ...defaultPlatform(native), ...platform };
    this.words.setAttribute("role", "log");
    this.words.setAttribute("aria-label", "What was said");
    this.hints.append(el("h2", "Try saying"), ...["What needs my attention?", "Open the checkout thread.", "Tell it to run the tests again.", "Start a thread on my laptop."].map(text => el("p", "“" + text + "”")));
    this.launchNote.setAttribute("role", "status");
    this.microphone.after(this.access);
    this.access.after(this.focusLabel);
    this.feed.append(this.launches, this.launchNote, this.asks, this.threads, this.hints, this.words);
    this.part("hide").onclick = () => this.hide();
    this.page.addEventListener("cancel", event => { event.preventDefault(); this.hide(); });
    this.bindMinimize();
    this.composer.onsubmit = event => {
      event.preventDefault();
      if (this.call?.sendText(this.input.value)) {
        this.input.value = "";
        this.paintText();
        this.followWords = true;
        this.feed.scrollTop = this.feed.scrollHeight;
      }
    };
    this.input.oninput = () => {
      this.typingAt = this.platform.now();
      this.call?.typing();
      this.paintText();
    };
    document.addEventListener("input", event => {
      if ((event.target as HTMLElement)?.matches("input, textarea, [contenteditable=true]")) this.typingAt = this.platform.now();
    });
    this.feed.addEventListener("scroll", () => { this.followWords = this.feed.scrollHeight - this.feed.scrollTop - this.feed.clientHeight < 40; });
    window.visualViewport?.addEventListener("resize", () => {
      if (this.page.open && this.followWords) requestAnimationFrame(() => { this.feed.scrollTop = this.feed.scrollHeight; });
    });
    this.input.onfocus = () => this.page.setAttribute("data-typing", "");
    this.input.onblur = () => this.page.removeAttribute("data-typing");
    this.textCheck.onclick = () => this.call?.retryText();
    this.composer.querySelector("div")!.append(this.textCheck);
    this.port.returnSends?.(this.input, () => {
      if (!this.composer.querySelector<HTMLButtonElement>("[type=submit]")!.disabled) this.composer.requestSubmit();
    });
    for (const button of this.starters) button.onclick = () => { this.returnFocus = button; this.start(); };
    document.addEventListener("visibilitychange", () => this.call?.visible(!document.hidden));
    window.addEventListener("pwragent-audio", event => {
      const { source, interrupted } = (event as CustomEvent<{ source: string; interrupted: boolean }>).detail;
      this.call?.interrupt(source, interrupted);
    });
    window.addEventListener("pagehide", () => this.call?.end());
  }

  private part(name: string) { return this.page.querySelector<HTMLElement>(`[data-part=${name}]`)!; }
  diagnostics() {
    const current = this.call?.diagnostics();
    return current && this.previous ? "Before the drop (snapshot at disconnect)\n" + this.previous + "\nAutomatic replacement\n" + current : current;
  }
  get running() { return !!this.call && !this.call.over; }
  get currentHost() { return this.running ? this.host : undefined; }
  private shownHost?: Computer;

  approvalChanged() { this.call?.approvalChanged(); }
  get launchForCall() { return this.running && !!this.call!.view.launchForCall; }
  askLaunch() { this.call?.askLaunch(); }
  launchChanged() { if (this.view) this.paint(this.view); }

  /** Whether the buttons that start a call are there. */
  offer(on: boolean) {
    for (const button of this.starters) button.hidden = !on || this.running;
    this.offered = on;
  }
  private offered = false;

  /** What the person looks at, for “this thread”. */
  viewing(host: Computer, thread: { id: string; backend: string; remote?: string; title?: string; machine?: string }, signal: AbortSignal) {
    const place = this.place = { host, ...(thread.remote ? { owner: thread.remote } : {}), thread: { backend: thread.backend, threadId: thread.id } };
    this.call?.viewing(this.placeNow());
    this.focusLabel.textContent = this.placeLabel = "This thread: " + (thread.title || "Untitled thread") + " · " + (thread.machine || (thread.remote ? "Remote computer" : this.port.name(host)));
    signal.addEventListener("abort", () => {
      if (this.place !== place) return;
      this.place = undefined;
      this.focusLabel.textContent = this.placeLabel = "No thread open";
      this.call?.viewing({});
    }, { once: true });
  }

  /** The gateway names a paired computer that it also reaches by its own ID. */
  private placeNow(): VoicePlace {
    const { place, host } = this;
    if (!place || !host) return {};
    const owner = place.owner ?? this.port.instance(place.host);
    return { ...(owner !== this.port.instance(host) ? { owner } : {}), thread: place.thread };
  }

  /** End the call of a computer that this iPhone no longer knows. */
  leave(host: Computer) {
    if (this.host?.id === host.id) this.call?.end();
  }

  private start(earlier?: Pick<VoiceView, "words" | "muted">) {
    if (this.running) return this.show();
    this.followWords = true;
    this.previous = earlier ? this.call?.diagnostics() : undefined;
    const host = earlier && this.host ? this.host : this.port.computer();
    this.request = this.problem = undefined;
    this.drawn = {};
    this.asks.replaceChildren();
    if (typeof host === "string") {
      this.host = undefined;
      this.call = undefined;
      this.show();
      return this.paint({ state: "ended", microphone: "off", muted: false, words: [], reason: host });
    }
    this.host = host;
    const call: PhoneCall = this.call = new PhoneCall({ ...this.platform, dial: (signal, lost) => this.port.dial(host, signal, lost), approvals: this.port.approvals,
      alwaysLaunch: this.port.alwaysLaunch, rememberLaunch: this.port.rememberLaunch },
      view => { if (this.call === call) this.changed(view); }, thread => this.open(thread, true));
    if (earlier) call.view.words = earlier.words.map(word => ({ ...word, done: true }));
    else this.show();
    // Only the person turns the microphone on again.
    if (earlier?.muted) call.mute(true);
    this.paint(call.view);
    call.viewing(this.placeNow());
    void call.start(!!earlier);
  }

  private changed(view: VoiceView) {
    if (view.dropped && !this.platform.hidden() && performance.now() - this.redialed > REDIAL_MS) {
      this.redialed = performance.now();
      const note = { role: "assistant" as const, text: "The network changed. A new call won’t remember earlier words. An action may have finished. Check before asking again.", done: true };
      return this.start({ words: [...view.words, note], muted: view.muted });
    }
    // An end that the person did not ask for must be seen, not only stop.
    const active = document.activeElement as HTMLElement | null;
    const editingElsewhere = active && !this.page.contains(active) && active.matches("input, textarea, [contenteditable=true]");
    if (view.state === "ended" && view.reason && editingElsewhere) this.endedNotice = true;
    if (view.state === "ended" && view.reason && !this.page.open && !editingElsewhere) this.show();
    this.paint(view);
  }

  private show() {
    this.endedNotice = false;
    grow(this.input, 96);
    this.port.returnSends?.(this.input, () => {
      if (!this.composer.querySelector<HTMLButtonElement>("[type=submit]")!.disabled) this.composer.requestSubmit();
    });
    if (!this.page.open) this.page.showModal();
    this.strip.hidden = true;
    document.body.classList.remove("has-voice-strip");
    this.heading.focus({ preventScroll: true });
  }

  private hide() {
    this.endedNotice = false;
    this.input.blur();
    this.page.close();
    if (this.view) this.paint(this.view);
    if (this.returnFocus?.isConnected && !this.returnFocus.hidden) this.returnFocus.focus({ preventScroll: true });
  }

  private bindMinimize() {
    let drag: { id: number; x: number; y: number; down: boolean } | undefined;
    this.page.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary || (event.target as HTMLElement).closest("button, input, textarea, a")) return;
      const down = !!(event.target as HTMLElement).closest(".voice-top, .voice-now");
      if (!down && event.clientX >= 24) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, down };
      this.page.setPointerCapture?.(event.pointerId);
    });
    this.page.addEventListener("pointerup", event => {
      const start = drag;
      drag = undefined;
      if (!start || start.id !== event.pointerId || !this.page.open) return;
      const dx = event.clientX - start.x, dy = event.clientY - start.y;
      if (start.down && dy > 60 && dy > Math.abs(dx) * 1.5 || start.x < 24 && dx > 80 && dx > Math.abs(dy) * 1.5) this.hide();
    });
    this.page.addEventListener("pointercancel", () => { drag = undefined; });
  }

  private paintText() {
    const { call, view } = this;
    const message = view?.message;
    if (message?.state === "refused" && this.restored !== message.id) {
      this.restored = message.id;
      this.input.value = message.text + (this.input.value ? "\n" + this.input.value : "");
    }
    const busy = !!message && ["sending", "pending", "unknown", "missing"].includes(message.state);
    const send = this.composer.querySelector<HTMLButtonElement>("[type=submit]")!;
    const tooLong = new TextEncoder().encode(this.input.value).length > 8000;
    send.disabled = !call?.textReady || busy || !this.input.value.trim() || tooLong;
    const note = tooLong ? "Keep this message under 8,000 UTF-8 bytes. Your draft stays here."
      : view?.state === "ended" ? "Draft kept here. A new call has a new conversation."
      : view?.textSupported === false ? "Update PwrAgent on " + (this.host ? this.port.name(this.host) : "the computer") + " to type here."
      : !call?.textReady ? "Your text stays here while the call connects or is interrupted." : "Text goes to this GPT Live call. Your microphone setting stays the same.";
    if (this.textNote.textContent !== note) this.textNote.textContent = note;
    this.textNote.dataset.default = String(!!call?.textReady && !tooLong);
    if (this.sizedText !== this.input.value) {
      this.sizedText = this.input.value;
      grow(this.input, 96);
    }
    this.textCheck.hidden = view?.state === "ended" || !message || !["unknown", "missing"].includes(message.state);
    send.hidden = !this.textCheck.hidden;
    this.textCheck.disabled = !call?.textReady;
    this.textCheck.textContent = message?.state === "missing" ? "Retry this message" : "Check delivery";
  }

  private open(thread: VoiceThread, automatic = false) {
    const { host } = this;
    if (!host) return;
    if (this.platform.hidden() || automatic && this.platform.now() - this.typingAt < 2_000
      || [...document.querySelectorAll("dialog[open]")].some(dialog => dialog !== this.page)) {
      this.call?.deferOpen(thread);
      return;
    }
    const current = this.placeNow();
    if (current.owner === thread.owner && current.thread?.backend === thread.backend && current.thread.threadId === thread.threadId) return this.hide();
    const problem = this.port.openThread(host, thread);
    if (!problem) return this.hide();
    this.problem = problem;
    if (!this.page.open) this.show();
    if (this.view) this.paint(this.view);
    setTimeout(() => {
      if (this.problem !== problem) return;
      this.problem = undefined;
      if (this.view) this.paint(this.view);
    }, PROBLEM_MS);
  }

  private paint(view: VoiceView) {
    this.view = view;
    const { state, tool } = view, over = state === "ended";
    this.focusLabel.textContent = state === "lost" || state === "connecting" ? "This thread: not confirmed" : this.placeLabel;
    const name = this.host ? this.port.name(this.host) : "";
    this.part("computer").textContent = name && "Through " + name;
    const label = view.launch ? "Waiting for permission" : state === "tool" && tool ? TOOLS[tool.name] ?? STATES.tool : STATES[state];
    if (this.drawn.state !== label) this.heading.textContent = this.drawn.state = label;
    this.page.dataset.state = this.strip.dataset.state = state;
    const about = over ? view.reason ?? "" : state === "tool" ? [tool?.target, tool?.computer].filter(Boolean).join(" · ")
      : view.acts === false && state === "listening" ? "This iPhone may only read, so it can’t act for you." : "";
    const shown = this.problem ?? about;
    if (this.detail.textContent !== shown) this.detail.textContent = shown;
    // The one line that must never be wrong.
    this.microphone.textContent = view.microphone === "on" ? "Microphone is on" : view.microphone === "muted" ? "Microphone is off. The call ends after 30 quiet seconds." : over ? "Microphone is off" : "Microphone is off until the call starts";
    this.microphone.dataset.on = String(view.microphone === "on");
    const lasts = over || !view.launches ? "" : this.port.alwaysLaunch?.() ? "always" : view.launchForCall ? "this call" : "";
    if (this.drawn.access !== lasts) {
      this.drawn.access = lasts;
      this.access.textContent = lasts && "Full Access: " + lasts + ". Change in Settings → Voice.";
      this.port.launchChanged?.();
    }
    const note = view.launch ? "" : view.launchNote ?? "";
    if (this.launchNote.textContent !== note) this.launchNote.textContent = note;
    this.hints.hidden = over || state === "connecting" || view.words.length > 0 || !!view.ask || !!view.launch;
    this.page.toggleAttribute("data-asks", !!view.launch || !!view.ask && !settled(view.ask));
    this.paintLaunch(view.launch);
    this.paintAsk(view.ask);
    this.paintThreads(view.threads);
    this.paintWords(view.words);
    this.paintControls(view);
    this.paintText();
    this.paintStrip(view, label);
    for (const button of this.starters) button.hidden = !this.offered || this.running;
    if (this.shownHost !== this.currentHost) {
      this.shownHost = this.currentHost;
      this.port.hostChanged?.();
    }
  }

  private paintControls(view: VoiceView) {
    const over = view.state === "ended";
    const key = over ? "over" + String(view.denied) : "live" + String(view.muted);
    if (this.controls.dataset.key === key) return;
    const had = this.controls.contains(document.activeElement);
    this.controls.dataset.key = key;
    const mute = press(view.muted ? "Unmute" : "Mute", () => this.call?.mute(!this.view?.muted), "voice-mute");
    mute.setAttribute("aria-pressed", String(view.muted));
    this.controls.replaceChildren(...over
      ? [press("Close", () => this.hide()), view.denied ? press("Open Settings", () => void this.native("settings"), "primary") : press("Talk again", () => this.start(), "primary")]
      : [mute, press("End call", () => { this.call?.end(); this.hide(); }, "voice-end")]);
    if (had) this.controls.querySelector("button")?.focus({ preventScroll: true });
  }

  private paintStrip(view: VoiceView, label: string) {
    const shown = (this.running || this.endedNotice) && !this.page.open;
    this.strip.hidden = !shown;
    document.body.classList.toggle("has-voice-strip", shown);
    if (!shown) return;
    const key = label + view.microphone + view.muted + (view.launch?.request ?? "") + (view.ask && !settled(view.ask) ? view.ask.ask : "");
    if (this.strip.dataset.key === key) return;
    this.strip.dataset.key = key;
    const waits = view.launch || view.ask && !settled(view.ask);
    const back = press("", () => this.show(), "voice-back");
    back.append(el("b", waits ? "Needs your answer" : label), el("small", view.microphone === "on" ? "Microphone on" : "Microphone off"));
    back.setAttribute("aria-label", (waits ? "Needs your answer. " : label + ". ") + (view.microphone === "on" ? "Microphone on." : "Microphone off.") + " Show the call");
    const mute = press(view.muted ? "Unmute" : "Mute", () => this.call?.mute(!this.view?.muted), "voice-strip-mute");
    mute.setAttribute("aria-pressed", String(view.muted));
    const focused = this.strip.contains(document.activeElement) ? (document.activeElement as HTMLElement).className : undefined;
    const end = view.state === "ended" ? press("Dismiss", () => { this.endedNotice = false; this.paint(view); }, "voice-end")
      : press("End call", () => { this.call?.end(); this.hide(); }, "voice-end");
    this.strip.replaceChildren(back, ...view.state === "ended" ? [] : [mute], end);
    if (focused) [...this.strip.querySelectorAll("button")].find(button => button.className === focused)?.focus({ preventScroll: true });
  }

  private paintWords(words: VoiceView["words"]) {
    if (this.drawn.words === words) return;
    this.drawn.words = words;
    const bottom = this.followWords;
    words.forEach((entry, at) => {
      const node = (this.words.children[at] ?? this.words.appendChild(el("p"))) as HTMLElement;
      node.className = entry.role;
      const text = entry.text.trim();
      const shown = text + (entry.delivery ? "\n" + entry.delivery : "");
      if (node.textContent !== shown) node.textContent = shown;
    });
    while (this.words.children.length > words.length) this.words.lastElementChild!.remove();
    // A request that waits stays in sight.
    if (bottom && !this.page.hasAttribute("data-asks")) this.feed.scrollTop = this.feed.scrollHeight;
  }

  private paintThreads(threads: VoiceView["threads"]) {
    if (this.drawn.threads === threads) return;
    this.drawn.threads = threads;
    this.threads.replaceChildren(...!threads ? [] : [el("h2", threads.title), ...threads.rows.map(thread => {
      const row = press("", () => this.open(thread), "voice-thread");
      const state = thread.waiting ? "Waits on you" : thread.running ? "Running" : thread.unread ? "New" : "";
      row.append(el("span", thread.title, "row-title"), el("small", [state, thread.computer].filter(Boolean).join(" · ")));
      if (thread.waiting) row.dataset.waiting = "";
      return row;
    }), ...threads.more ? [el("p", "More are in the list.", "voice-more")] : []]);
  }

  private paintLaunch(launch: VoiceView["launch"]) {
    if (this.launch === launch) return;
    this.launch = launch;
    const had = this.launches.contains(document.activeElement);
    this.launches.replaceChildren();
    if (!launch) {
      if (had && this.page.open) this.heading.focus({ preventScroll: true });
      return;
    }
    const call = this.call!;
    const card = el("article", "", "voice-ask voice-launch");
    const heading = el("strong", "Allow Full Access?");
    const parked = el("p", "Answer only when parked. Without an answer, nothing starts.", "voice-launch-parked");
    const about = el("p", "Voice can mishear you. This thread can run commands and change files anywhere on that computer without asking, even after the call.", "voice-ask-body");
    const later = el("p", "The choices below start more threads without this question. Always covers later calls, on every computer this iPhone can manage, including ones you pair later. Undo either in Settings → Voice.", "voice-ask-body");
    heading.id = "voice-launch-title";
    parked.id = "voice-launch-parked";
    about.id = "voice-launch-about";
    later.id = "voice-launch-later";
    heading.tabIndex = -1;
    heading.setAttribute("role", "heading");
    heading.setAttribute("aria-level", "2");
    heading.setAttribute("aria-describedby", parked.id);
    card.setAttribute("role", "group");
    card.setAttribute("aria-labelledby", heading.id);
    card.setAttribute("aria-describedby", parked.id + " " + about.id);
    // What lasts comes after its own words, and never beside the refusal.
    const now = el("div", "", "voice-ask-choices"), lasting = el("div", "", "voice-ask-choices voice-launch-lasting");
    now.append(press("Don’t allow", () => call.decideLaunch(launch, "deny"), "voice-launch-deny"),
      press("Allow once", () => call.decideLaunch(launch, "once")));
    lasting.append(press("Allow for this call", () => call.decideLaunch(launch, "call")),
      press("Always allow", () => call.decideLaunch(launch, "always")));
    for (const button of lasting.children) button.setAttribute("aria-describedby", later.id);
    card.append(heading, el("small", launch.computer + " · " + launch.project), parked, about, now, later, lasting);
    this.launches.append(card);
    const typing = document.activeElement instanceof window.HTMLInputElement || document.activeElement instanceof window.HTMLTextAreaElement;
    if (!typing) {
      if (!this.page.open) this.show();
      this.feed.scrollTop = 0;
      heading.focus({ preventScroll: true });
    }
  }

  // A request, with the same words and buttons as in the inbox
  private paintAsk(ask: VoiceAsk | undefined) {
    if (!ask) {
      if (this.request) this.asks.replaceChildren();
      this.request = undefined;
      return;
    }
    if (this.request?.ask !== ask.ask) {
      const element = el("article", "", "voice-ask");
      const status = el("p", "", "voice-ask-state");
      status.setAttribute("role", "status");
      element.append(el("small", ask.computer), el("strong", ask.title), el("div", ask.question, "voice-ask-body"), el("div", "", "voice-ask-choices"), status);
      this.request = { ask: ask.ask, element, busy: false };
      this.asks.replaceChildren(element);
      if (document.activeElement !== this.input) this.feed.scrollTop = 0;
      void this.readAsk(ask, this.request);
    }
    const { element, sent } = this.request;
    if (sent) return;
    element.dataset.state = ask.state;
    const status = element.querySelector<HTMLElement>(".voice-ask-state")!;
    const text = ask.note ?? { reading: "Reading it out. Then say yes or no.", listening: "Say yes or no, or tap.", tap: "Tap to answer.", deciding: "Sending your answer…",
      allowed: "Approved.", declined: "Declined.", closed: "Not answered here. It may still wait on you." }[ask.state];
    if (status.textContent !== text) status.textContent = text;
    if (settled(ask)) element.querySelector(".voice-ask-choices")!.replaceChildren();
  }

  private async readAsk(ask: VoiceAsk, shown: NonNullable<VoiceScreen["request"]>) {
    const { call } = this;
    const current = () => this.request === shown && !!this.view?.ask && !settled(this.view.ask);
    const body = shown.element.querySelector(".voice-ask-body")!, choices = shown.element.querySelector(".voice-ask-choices")!;
    let detail: InboxReply<"item">;
    try { detail = await call!.request(ask.owner, { tag: "item", key: ask.key }); }
    catch {
      if (current()) choices.replaceChildren(press("Show it again", () => void this.readAsk(ask, shown)));
      return;
    }
    if (!current()) return;
    const { request, item } = detail;
    if (request?.sections.length) body.replaceChildren(el("p", request.title), ...request.sections.map(section), ...request.note ? [el("p", request.note, "inbox-note")] : []);
    const host = this.host!;
    // A card and a question have more than buttons. They open where they are answered.
    if (!request || request.fields.length || !request.choices.length) {
      return choices.replaceChildren(press("Open it", () => { this.hide(); this.port.openTodo(host, ask, item); }, "primary"));
    }
    const order: InboxChoice["role"][] = ["decline", "primary", "other"];
    choices.replaceChildren(...order.flatMap(role => request.choices.filter(choice => choice.role === role)).map(choice =>
      press(choice.label, () => void this.decide(ask, shown, detail, choice), choice.role === "primary" ? "primary" : "")));
  }

  private async decide(ask: VoiceAsk, shown: NonNullable<VoiceScreen["request"]>, { digest, item }: Pick<InboxReply<"item">, "digest" | "item">, choice: InboxChoice) {
    const { call } = this;
    if (shown.busy || !call || !this.view?.ask || (!shown.sent && settled(this.view.ask))) return;
    shown.busy = true;
    if (shown.sent?.checking && shown.sent.choice !== choice.id) { shown.busy = false; return; }
    if (shown.sent?.choice !== choice.id) shown.sent = { id: crypto.randomUUID(), at: Date.now(), choice: choice.id };
    const status = shown.element.querySelector<HTMLElement>(".voice-ask-state")!;
    const buttons = [...shown.element.querySelectorAll<HTMLButtonElement>(".voice-ask-choices button")];
    for (const button of buttons) button.setAttribute("aria-disabled", "true");
    status.textContent = shown.sent.checking ? "Checking answer…" : "Sending your answer…";
    // The tap is the answer now. Nothing that is said after it counts.
    if (!shown.sent.checking) call.dismiss(ask.ask);
    let text: string;
    try {
      await call.request(ask.owner, { tag: "decide", attempt: shown.sent, item, answer: { key: ask.key, digest, choice: choice.id } });
      text = choice.label + ". " + ask.computer + " has your answer.";
      shown.element.querySelector(".voice-ask-choices")!.replaceChildren();
    } catch (error) {
      const refused = error instanceof VoiceRefused, host = this.host!;
      text = refused ? error.message : "Couldn’t send your answer to " + ask.computer + ". Check it in the inbox.";
      // The same answer would be refused again. The inbox has what is true now.
      if (shown.sent.checking) {
        text = ask.computer + " didn’t confirm your answer.";
        shown.element.querySelector(".voice-ask-choices")!.replaceChildren(press("Check answer",
          () => void this.decide(ask, shown, { digest, item }, choice), "primary"));
      } else if (refused || shown.sent.checking === false) shown.element.querySelector(".voice-ask-choices")!.replaceChildren(press("Open it", () => { this.hide(); this.port.openTodo(host, ask, item); }, "primary"));
      for (const button of buttons) button.removeAttribute("aria-disabled");
      shown.busy = false;
    }
    status.textContent = text;
  }
}
