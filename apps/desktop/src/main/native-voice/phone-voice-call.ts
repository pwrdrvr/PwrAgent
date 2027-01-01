import { randomInt, randomUUID } from "node:crypto";
import { requestsCallEnd } from "@pwragent/shared/voice-end-request";
import type { ViewerInboxCall as InboxCall } from "@pwragent/federation/pwf3-client/operator";
import type { PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import type { FederationInstanceDescriptor } from "@pwragent/shared/contracts/federation-tools";
import type { InboxReply, InboxWireItem, VoiceAsk, VoiceEvent, VoiceReply, VoiceThread } from "@pwragent/shared/contracts/pwf3-registry";
import { getMainLogger } from "../log";
import { phoneDirectorInstructions, phoneDirectorSpec, phoneDirectorTools, PHONE_LAUNCH_FIELDS, PHONE_VOICE_LABEL, type PhoneDirector, type PhoneToolCall } from "./phone-director";
import { SpokenConsent, type ConsentEffect, type PhoneSound } from "./spoken-consent";
import { isVoiceApproval, planVoiceRequest } from "./voice-request";
import { mergeCard, mergeQuestion, sameMergeCard, type MergeTarget, type VoiceMerge } from "./voice-merge";
import { PhonePlacement } from "./phone-placement";
import { PhoneFactory, type PhoneBoard } from "./phone-factory";
import { phoneReadScope, phoneReads } from "./phone-reads";

const log = getMainLogger("pwragent:phone-voice");

const READ = 3, SEND = 7, MANAGE = 15;
const TICK_MS = 200;
/** How often a request on screen is read again, for an answer given elsewhere. */
const RECHECK_MS = 4_000;
const OPEN_WAIT_MS = 6_000;
const MAX_SHOWN = 20;
const MAX_WAITING = 40;
const MAX_TEXT = 6_000;
const PARKED = "I’ll leave this in your inbox until you’re parked. Let’s move on.";

export type PlacementReading = (() => PlacementReport | "refused" | undefined) & {
  /** A transit must ask the destination again once all readings are in. */
  confirm?(remainingMs: number): Promise<void>;
};
export type PhoneComputer = { owner?: string; label: string };
/** What this phone may reach right now. Each call checks again. */
export type PhoneReach = {
  /** The gateway's own instance ID. */
  local(): string | undefined;
  placement?(owner: string | undefined, signal: AbortSignal): Promise<PlacementReading | undefined>;
  startDestination?(owner: string | undefined, card: NonNullable<Detail["todo"]>): string | undefined;
  supportsStart?(destination: string): boolean;
  canStart?(destination: string): Promise<boolean>;
  prepareStart?(id: string, owner: string | undefined, operation: string, live: () => void, fullLaunch?: boolean): {
    start: import("../federation/connect-start-admission").PhoneStart;
    close(): void;
  };
  /** Establish the live owner grant before using its name, data or tools. */
  discover?(owner: string, incomplete?: () => void): Promise<boolean>;
  pin?(owner: string): (() => boolean) | undefined;
  /** Raw IDs and labels stay private until the bounded scan verifies the owner. */
  candidates?(): PhoneComputer[];
  sendSibling?(owner: string, target: { backend: string; threadId: string }, prompt: string,
    join: boolean, requestId: string | undefined, current: () => boolean): Promise<string>;
  /** This computer first, then computers visible to this phone. */
  computers(): PhoneComputer[];
  /** The phone's live grant on a computer. */
  access(owner: string | undefined): number | "offline";
  /** Whether another computer itself lets this phone read its threads. Asks it, and fails closed. */
  shares(owner: string, discovered?: boolean): Promise<boolean>;
  /** Same read-only board as Inbox, only on a capable phone link. */
  factory?(owner: string | undefined, signal: AbortSignal): Promise<PhoneBoard>;
  /** Pin a read or confirmation to the phone and the original owner route. */
  inboxCurrent?(owner: string | undefined): () => boolean;
  inbox<K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>, signal?: AbortSignal): Promise<InboxReply<K>>;
  /** Runs one action of a to-do card, exactly as its button on the phone does. */
  todo(owner: string | undefined, item: InboxReply<"item">, action: "done" | "run", as: ActionId, phoneStart?: import("../federation/connect-start-admission").PhoneStart): Promise<void>;
  prepareMerge?(owner: string | undefined, target: MergeTarget, signal: AbortSignal,
    card: { key: string; digest: Uint8Array }): Promise<VoiceMerge | undefined>;
};

type Detail = InboxReply<"item">;
type Asked = {
  ask: number; owner?: string; computer: string; key: string; digest: Uint8Array; item: InboxWireItem;
  consent?: SpokenConsent; question: string; reply?: string; checkedAt: number;
  act(choice: "allow" | "decline"): Promise<void>;
  what: "request" | "todo" | "merge";
};
const MAYBE = "This may have gone through, but its computer didn’t say. Check the inbox when parked.";
type Place = { owner?: string; backend: string; threadId: string };

/** The arguments each ordinary tool may get from a phone. A file path is never one. */
const ARGUMENTS: Record<string, readonly string[]> = {
  list_attention_threads: ["instanceId", "limit"],
  search_threads: ["query", "backend", "instanceId", "includeRemote", "includeArchived", "updatedAfter", "updatedBefore", "contentMode", "limit"],
  get_thread_status: ["backend", "threadId", "instanceId"],
  mutate_thread: ["backend", "threadId", "instanceId", "settled"],
  read_thread: ["backend", "threadId", "instanceId", "before", "verbatim", "itemId", "textOffset", "textCursor", "limit"],
  list_federation_instances: ["query", "limit", "cursor", "includeLoad"],
  list_instance_projects: ["instanceId", "projectKey", "cursor", "limit"],
  send_message_to_thread: ["backend", "threadId", "instanceId", "prompt", "delivery"],
  steer_thread: ["backend", "threadId", "instanceId", "prompt", "requestId"],
  create_instance_thread: PHONE_LAUNCH_FIELDS,
};
const THREAD_TOOLS = new Set(["get_thread_status", "read_thread", "send_message_to_thread", "steer_thread", "mutate_thread"]);
const NEEDS: Record<string, number> = { send_message_to_thread: SEND, steer_thread: SEND, create_instance_thread: MANAGE, mutate_thread: MANAGE };
const HIDDEN_FIELDS = new Set(["path", "checkoutPaths", "cwd", "worktreePath", "hostname"]);

class Refusal extends Error {}
/** The request may have reached its computer, which never said what came of it. */
export class UnansweredError extends Error {}
/** Names one action, so that asking again never runs it twice. */
export type ActionId = { id: string; at: number };

const units = (text: string, max: number) => text.length <= max ? text : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const reply = (ok: boolean, value: unknown) => ({ success: ok, contentItems: [{ type: "inputText", text: JSON.stringify(ok ? value : { message: value }) }] });
const placeKey = ({ owner, backend, threadId }: Place) => JSON.stringify([owner ?? null, backend, threadId]);
const reason = (error: unknown) => units(error instanceof Error && error.message ? error.message : "That computer didn’t answer.", 200);

// Each page gets four outstanding owner calls and one shared scheduling
// deadline. A slow peer cannot start another round after a call has ended.
async function visitOwners<T>(owners: Iterable<T>, active: () => boolean, inspect: (owner: T) => Promise<void>) {
  const candidates = owners[Symbol.iterator]();
  const until = performance.now() + 5_000;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (active() && performance.now() < until) {
      const next = candidates.next();
      if (next.done) return;
      await inspect(next.value);
    }
  }));
  return candidates.next().done === true;
}

/**
 * One phone's voice call: what its tools may do, what it shows, and whose
 * word approves something. It knows nothing of the wire or of the service.
 */
export class PhoneVoiceCall {
  readonly sound: PhoneSound = { speaking: false, hearing: false, visible: true, working: false };
  private asked?: Asked;
  private asks = 0;
  private uses = 0;
  private timer?: ReturnType<typeof setInterval>;
  private ended = false;
  private startEpoch = 0;
  private uncertainStart = false;
  private endRequest?: { seq: number; openDecision: boolean };
  private closing = false;
  private running = 0;
  private viewing?: Place;
  private viewConfirmed = false;
  private requestView?: { place?: Place; confirmed: boolean };
  private speechView?: { place?: Place; confirmed: boolean };
  private withdrawnQuestion = false;
  private openGeneration = 0;
  private opening?: { use: number; place: Place; generation: number };
  private spoken: boolean;
  private visibleConfirmed = false;
  private approvalsConfirmed = true;
  private reconnected = false;
  private muted = true;
  private mergeLife = new AbortController();
  private inboxLife = new AbortController();
  // The code distinguishes late transcripts, including across a reconnect.
  // It is not authentication. Never issue the same code twice in a call.
  private readonly firstCode = randomInt(9000);
  private mergeCount = 0;
  private readonly watchers = new Set<() => void>();
  /** Only successful owner results and opens confirmed by the phone identify a thread for settlement. */
  private readonly titles = new Map<string, VoiceThread>();
  private readonly placement = new PhonePlacement();
  private placementLine = new AbortController();
  private readonly factory = new PhoneFactory();
  private shown: { title: string; threads: Map<string, VoiceThread> } | undefined;
  private readonly read = new Map<string, { detail: Detail; current?: () => boolean }>();

  constructor(private readonly reach: PhoneReach, private readonly port: {
    emit(event: VoiceEvent): void;
    /** Has the live voice say a sentence. */
    speak(text: string): Promise<void>;
    /** Whether this pairing may act at all. */
    acts: boolean;
    fullLaunch?: boolean;
    /** Both ends negotiated the playback-aware event stream. */
    canEnd?: boolean;
    /** The person's own switch for spoken approvals, as the call starts. */
    approvals: boolean;
    /** Names the phone in the log without its key. */
    device: string;
  }) { this.spoken = port.approvals; }

  get name() { return this.port.device; }

  director(): PhoneDirector {
    const { acts, canEnd } = this.port;
    const board = !!this.reach.factory;
    const full = acts && this.port.fullLaunch === true;
    return { fullLaunch: full, instructions: phoneDirectorInstructions(acts, canEnd, board, full), tools: phoneDirectorTools(acts), spec: phoneDirectorSpec(acts, canEnd, board),
      label: PHONE_VOICE_LABEL, call: (call, forward) => this.tool(call, forward) };
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.launch?.resolve(false);
    this.read.clear();
    this.placementLine.abort();
    this.factory.cancel();
    this.inboxLife.abort();
    this.mergeLife.abort();
    this.finish(this.asked?.consent?.withdraw() ?? []);
    this.asked = undefined;
    clearInterval(this.timer);
    for (const watcher of [...this.watchers]) watcher();
  }

  // What was heard. Only these two reach consent as words.
  assistant(text: string) { this.finish(this.asked?.consent?.assistant(text, performance.now()) ?? []); }
  person(text: string, seq?: number) {
    if (this.withdrawnQuestion && /^(yes|no|approve|decline)[.!\s]*$/i.test(text.trim())) {
      this.withdrawnQuestion = false;
      this.say("The phone connection changed. Your answer did not go through. Check the inbox before trying again.");
      return;
    }
    this.requestView = this.speechView ?? { place: this.viewing, confirmed: this.viewConfirmed };
    this.speechView = undefined;
    this.interruptEnding();
    if (this.port.canEnd && seq && requestsCallEnd(text)) {
      // Keep only the fact that a spoken card decision was open. Its
      // question and any one-use confirmation must never reach the summary.
      const openDecision = (this.asked?.what === "merge" || this.asked?.what === "todo") && this.asked.consent?.open === true;
      this.launch?.resolve(false);
      this.endRequest = { seq, openDecision };
      // Even “yes, end the call” isn't a reply to a pending approval.
      // Retire only the spoken prompt. Its Inbox item remains unanswered.
      if (this.asked) this.dismiss(this.asked.ask);
      return;
    }
    this.finish(this.asked?.consent?.user(text, performance.now()) ?? []);
  }

  interruptEnding(request?: number) {
    if (request !== undefined && request !== this.endRequest?.seq) return;
    this.endRequest = undefined;
    this.closing = false;
  }

  /** What the phone says about itself. */
  phone(change: Partial<PhoneSound>) {
    const before = { ...this.sound };
    if (change.hearing === true && !before.hearing) this.speechView = { place: this.viewing, confirmed: this.viewConfirmed };
    Object.assign(this.sound, change);
    if (change.visible === true) this.withdrawnQuestion = false;
    if (change.visible !== undefined) this.visibleConfirmed = change.visible;
    this.finish(this.asked?.consent?.changed(before, performance.now()) ?? []);
    if (change.visible === false) { this.launch?.resolve(false); this.startEpoch++; this.cancelMerge(); }
  }

  mute(muted: boolean) {
    this.muted = muted;
    if (muted) this.cancelMerge();
  }

  /** New lines must report their own visibility and mic. No pending read or answer transfers. */
  reconnect() {
    this.withdrawnQuestion ||= !!this.asked?.consent?.open;
    this.openGeneration++;
    this.viewing = undefined;
    this.viewConfirmed = false;
    this.launch?.resolve(false);
    this.startEpoch++;
    this.placementLine.abort();
    this.factory.cancel();
    this.placementLine = new AbortController();
    this.inboxLife.abort();
    this.inboxLife = new AbortController();
    this.reconnected = true;
    this.visibleConfirmed = false;
    this.approvalsConfirmed = false;
    this.muted = true;
    this.read.clear();
    this.cancelMerge();
    // The audio service can finish an old transcript after control recovers.
    // Leave the Inbox item alone and let any submitted decision settle.
    if (this.asked) this.withdraw(this.asked, "The phone reconnected. Ask again for a fresh confirmation.");
  }

  cancelMerge() {
    this.mergeLife.abort();
    this.mergeLife = new AbortController();
    if (this.asked?.what === "merge" && this.asked.consent?.open) this.withdraw(this.asked, "Ask again for a fresh merge confirmation.");
  }

  /** Typed words are conversation, never evidence for a spoken yes. */
  typed(place: Place | undefined) {
    this.requestView = { place, confirmed: true };
    this.cancelMerge();
    this.interruptEnding();
    if (this.asked?.consent && this.asked.consent.state !== "deciding") {
      this.asked.consent.requireTap("Use the buttons to answer this request after typing.");
      this.report(this.asked, "tap", "Use the buttons to answer this request after typing.");
    }
  }

  /** The person's switch can move during a call. Off also ends a question that waits for a spoken yes. */
  allowSpoken(on: boolean) {
    this.spoken = on;
    this.approvalsConfirmed = true;
    if (!on && this.asked?.consent && this.asked.consent.state !== "deciding") {
      this.withdraw(this.asked, PARKED);
      this.say(PARKED);
    }
    if (!on) this.cancelMerge();
  }

  working(active: boolean) {
    // Each request starts its own list. Its tools add to it.
    if (active && !this.sound.working) this.shown = undefined;
    this.phone({ working: active });
    this.port.emit({ kind: "thinking", active });
  }

  view(place: Place | undefined) {
    this.viewing = place;
    this.viewConfirmed = true;
    for (const watcher of [...this.watchers]) watcher();
  }

  dismiss(ask: number) {
    // An answer that is on its way is reported when its computer replies.
    if (this.asked?.ask !== ask || this.asked.consent?.state === "deciding") return;
    this.finish(this.asked.consent?.withdraw() ?? []);
    if (this.asked?.ask === ask) this.close(this.asked, "closed");
  }

  // Tools

  private async tool({ own, tool, operation, arguments: raw }: PhoneToolCall, forward: Parameters<PhoneDirector["call"]>[1]): Promise<unknown> {
    let args: Record<string, unknown>;
    try { args = record(typeof raw === "string" ? JSON.parse(raw) : raw); }
    catch { return reply(false, "The arguments are not valid JSON."); }
    if (this.ended || this.closing) return reply(false, "The call is ending. Do not repeat the summary.");
    if (own && tool === "end_call") return this.endAfterSummary(args.summary);
    const opening = tool === "open_thread" ? ++this.openGeneration : undefined;
    this.running++;
    const use = ++this.uses;
    const owner = this.owner(args.instanceId);
    // Bind the allow to the exclusion and hardware observed before any discovery.
    const applyAllow = own && tool === "set_computer_use" && args.use === "allow" && typeof args.instanceId === "string"
      ? this.placement.prepareAllow(args.instanceId.trim()) : undefined;
    // Only the phone's current board read can introduce a computer's name.
    const board = tool === "factory_status";
    // Excluding an ID must stay synchronous even when it is offline.
    if (owner && !board && this.reach.discover && !(tool === "set_computer_use" && args.use === "exclude")) {
      const epoch = this.startEpoch;
      let found = false;
      try { found = await this.reach.discover(owner); } catch { /* unknown is offline */ }
      if (!found || this.ended || epoch !== this.startEpoch || opening !== undefined && opening !== this.openGeneration) {
        this.running--;
        return reply(false, "This phone can’t reach that computer now.");
      }
    }
    const computer = owner === undefined || tool === "set_computer_use" || board ? undefined : units(this.label(owner), 100);
    const event = { kind: "tool" as const, use, tool: units(tool, 80), target: board ? undefined : this.target(owner, args), computer };
    this.port.emit({ ...event, state: "running" });
    let ok = false;
    try {
      if (this.ended) throw new Refusal("The call ended.");
      if (own) return { ...reply(true, await this.own(tool, args, owner, applyAllow)), ...(ok = true, {}) };
      if (tool === "open_thread") return { ...reply(true, await this.open(args, owner, use)), ...(ok = true, {}) };
      if (tool === "read_operator_focus") return { ...reply(true, this.focus()), ...(ok = true, {}) };
      const result = await this.ordinary(tool, args, owner, forward, use, operation);
      ok = record(result).success === true;
      return result;
    } catch (error) {
      if (!(error instanceof Refusal)) log.warn("phone voice tool failed", { tool, error: reason(error) });
      return reply(false, reason(error));
    } finally {
      this.running--;
      this.port.emit({ ...event, state: ok ? "done" : "failed" });
      const changes = own ? tool !== "list_waiting" && tool !== "read_waiting" && tool !== "factory_status" : NEEDS[tool] !== undefined;
      if (changes) log.info("phone voice action", { source: "phone-voice", device: this.port.device, tool, ok, owner: owner ?? "gateway",
        threadId: typeof args.threadId === "string" ? args.threadId : undefined, key: typeof args.key === "string" ? args.key : undefined });
    }
  }

  // This is a request for the phone to hang up after playback. The tool
  // reply is the sole source of speech, just like a read-back question.
  private async endAfterSummary(raw: unknown) {
    const request = this.endRequest;
    if (!request) return reply(false, "Stay on the line. Ask the person to say ‘end the call’ if they want to hang up.");
    if (this.running || this.asked?.consent?.state === "deciding") {
      return reply(false, "Work is still in progress. Wait for its result before calling end_call.");
    }
    if (typeof raw !== "string" || !raw.trim() || raw.length > 320 || raw.trim().split(/\s+/u).length > 35) {
      return reply(false, "Give a brief summary of at most 35 words and 320 characters.");
    }
    this.closing = true;
    const note = request.openDecision ? "Check your inbox for the decision we left open." : await this.approvalReminder();
    if (this.ended || this.endRequest !== request) return reply(false, "The person interrupted. Stay on the line.");
    if (this.asked) this.dismiss(this.asked.ask);
    const summary = [raw.trim(), note].filter(Boolean).join(" ");
    this.port.emit({ kind: "closing", request: request.seq, summary });
    return reply(true, { say: summary });
  }

  private async approvalReminder() {
    const pending = "An approval is still in your inbox.";
    if (this.asked && isVoiceApproval(this.asked.item.kind)) return pending;
    const unknown = "Check your inbox for any pending approvals.";
    try {
      const { pages, partial } = await this.waitingPages(2_000);
      if (pages.some(({ page }) => page?.items.some(item => isVoiceApproval(item.kind) && !item.answered))) return pending;
      return partial ? unknown : "";
    } catch {
      return unknown;
    }
  }

  /** The gateway's own ID and no ID are the same computer. */
  private owner(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() && value.trim() !== this.reach.local() ? value.trim() : undefined;
  }

  private label(owner: string | undefined): string {
    return this.labels()(owner);
  }

  /** Reads the computers once, for an answer with many rows. */
  private labels() {
    const names = new Map(this.reach.computers().map(({ owner, label }) => [owner, label]));
    return (owner: string | undefined) => names.get(owner) ?? (owner ? "Another computer" : "This computer");
  }

  private allow(owner: string | undefined, mask: number) {
    const access = this.reach.access(owner);
    if (access === "offline") throw new Refusal("This phone can’t reach that computer now.");
    if ((access & mask) !== mask) {
      throw new Refusal(mask === READ ? `This phone can’t read threads on ${this.label(owner)}.` : `This phone may only read on ${this.label(owner)}. It can’t do that.`);
    }
  }

  // Only a decision from the paired phone can release this exact tool call.
  // A transcript, a prior tap and a replayed tool event carry no authority.
  private launch?: {
    prompt: NonNullable<VoiceReply<"listenLaunch">["launch"]>;
    resolve(allow: boolean): void;
  };

  get launchPrompt() { return this.launch?.prompt; }

  decideLaunch(request: string, allow: boolean) {
    if (!this.launch || this.launch.prompt.request !== request) return false;
    this.launch.resolve(allow);
    return true;
  }

  private requestLaunch(use: number, owner: string | undefined, project: unknown) {
    if (this.launch || this.endRequest) throw new Refusal("Another decision is pending. Don’t retry.");
    const prompt = { use, request: randomUUID(), computer: units(this.label(owner), 100),
      project: units(typeof project === "string" && project.trim() ? project.trim() : "New thread", 160) };
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.decideLaunch(prompt.request, false), 30_000);
      this.launch = { prompt, resolve: allow => {
        clearTimeout(timer);
        this.launch = undefined;
        resolve(allow);
      } };
    });
  }

  /** An ordinary tool uses this computer's own link, which may see more than a phone may. */
  private async shared(owner: string | undefined) {
    if (owner !== undefined && !await this.reach.shares(owner)) throw new Refusal(`${this.label(owner)} doesn’t share its threads with this phone.`);
  }

  private async ordinary(tool: string, args: Record<string, unknown>, owner: string | undefined, forward: Parameters<PhoneDirector["call"]>[1], use: number, operation?: string) {
    const line = this.placementLine.signal;
    const known = ARGUMENTS[tool];
    if (!known || !phoneDirectorTools(this.port.acts).includes(tool)) throw new Refusal("This tool is unavailable to a phone’s voice call.");
    const full = tool === "create_instance_thread" && this.port.fullLaunch === true && args.executionMode === "full-access";
    if (full && !this.visibleConfirmed) throw new Refusal("The phone hasn’t confirmed it’s unlocked. This can wait until parked.");
    if (!full && args.executionMode !== undefined && args.executionMode !== "default") {
      throw new Refusal("More access needs a tap, so it can wait until you’re parked.");
    }
    if (args.attachments !== undefined) throw new Refusal("A voice call can’t attach files.");
    const instanceId = typeof args.instanceId === "string" ? args.instanceId.trim() : undefined;
    if (!instanceId && (args.instanceId !== undefined || tool === "create_instance_thread" || tool === "list_instance_projects")) {
      throw new Refusal("Use an exact computer ID from list_federation_instances.");
    }
    if (owner && args.includeRemote === false) throw new Refusal("A local-only request cannot name another computer.");
    const need = NEEDS[tool] ?? READ;
    this.allow(owner, need);
    const epoch = this.startEpoch;
    if (tool === "mutate_thread") {
      const { backend, threadId, settled } = args;
      if (!instanceId || typeof settled !== "boolean" || typeof backend !== "string" || typeof threadId !== "string"
        || Object.keys(args).some(name => !known.includes(name))
        || !this.titles.has(placeKey({ owner, backend, threadId }))) {
        throw new Refusal("Look up the exact computer and thread first. Only settle and unsettle are available.");
      }
      const current = this.reach.inboxCurrent?.(owner);
      if (!current || !this.visibleConfirmed || !await this.reach.canStart?.(instanceId)
        || !current() || this.startEpoch !== epoch || this.ended || !this.sound.visible) {
        throw new Refusal("I couldn’t verify access to that thread.");
      }
    }
    if (tool === "create_instance_thread" && this.uncertainStart) throw new Refusal("I didn’t start this one. An earlier start is still unconfirmed.");
    const current = owner && this.reach.pin?.(owner);
    const guard = tool === "create_instance_thread" && instanceId
      ? this.reach.prepareStart?.(instanceId, undefined, operation ?? randomUUID(), () => this.checkStart(instanceId, epoch), full) : undefined;
    let result: Record<string, unknown>;
    try {
      if (full && instanceId) {
        // Pin the original route before showing its name. Redeem only after the tap.
        if (guard?.start.mode !== "full-access") throw new Refusal("Full Access isn’t available for this destination.");
        guard.start.check();
        if (!await this.requestLaunch(use, owner, args.projectKey)) {
          throw new Refusal("Full Access wasn’t authorized. Don’t retry or substitute another access level.");
        }
        guard.start.check();
      }
      if (tool !== "mutate_thread") await this.shared(owner);
      if (owner && need === SEND && current) {
        const { backend, threadId, prompt, requestId, delivery } = args;
        const steer = tool === "steer_thread";
        if (typeof backend !== "string" || !backend.trim() || typeof threadId !== "string" || !threadId.trim()
          || typeof prompt !== "string" || !prompt.trim() || delivery !== undefined && delivery !== "new_turn"
          || steer && (typeof requestId !== "string" || !requestId.trim())) throw new Refusal("Check the thread and message.");
        if (!current() || !this.reach.sendSibling) throw new Refusal("This phone can’t reach that computer now.");
        const status = await this.reach.sendSibling(owner, { backend, threadId }, prompt, steer || delivery !== "new_turn",
          steer ? String(requestId) : undefined, () => !this.ended && current());
        result = reply(true, { instanceId: owner, backend, threadId, status });
      } else {
        if (owner && need === SEND && this.reach.pin?.(owner)) throw new Refusal("The computer changed. Check again.");
        result = await this.forwardOrdinary(tool, args, owner, forward, known, instanceId, need, guard?.start);
      }
    } finally {
      guard?.close();
    }
    if (tool === "create_instance_thread" && instanceId && result.success === true) this.placement.started(instanceId);
    if (tool === "create_instance_thread" && !result.success && Array.isArray(result.contentItems)) {
      const text = record(result.contentItems[0]).text;
      let code: unknown;
      try { if (typeof text === "string") code = record(JSON.parse(text)).code; } catch { /* ordinary refusal */ }
      if (code === "outcome_unknown") {
        this.uncertainStart = true;
        return { success: false, contentItems: [{ type: "inputText", text: JSON.stringify({
          code, message: "I don’t know whether that started. Check when parked. I won’t start it again.",
        }) }] };
      }
    }
    try {
      this.allow(owner, need);
      const answer = await this.present(tool, result, owner, args, line);
      if (current && !current()) throw new Refusal("This phone can’t reach that computer now.");
      return answer;
    } catch (error) {
      if (result.success === true && NEEDS[tool] && error instanceof Refusal) {
        return reply(true, { detailsWithheld: true, note: "The action was accepted. Do not repeat it." });
      }
      throw error;
    }
  }

  private checkStart(id: string, epoch: number) {
    if (this.uncertainStart) throw new Refusal("I didn’t start this one. An earlier start is still unconfirmed.");
    if (this.ended || !this.sound.visible || this.startEpoch !== epoch) throw new Refusal("The phone is locked or the call changed.");
    this.allow(this.owner(id), MANAGE);
    if (this.placement.excludes(id)) throw new Refusal("That computer is excluded from new work for this call.");
    if (this.placement.needsMachineIdentity(id)) throw new Refusal("List the computers again first so I can check exclusions.");
  }

  private async forwardOrdinary(tool: string, args: Record<string, unknown>, owner: string | undefined,
    forward: Parameters<PhoneDirector["call"]>[1], known: readonly string[], instanceId: string | undefined, need: number,
    start?: import("../federation/connect-start-admission").PhoneStart) {
    const passed: Record<string, unknown> = Object.fromEntries(known.filter(name => args[name] !== undefined).map(name => [name, args[name]]));
    // An omitted mode inherits the project's preset, which may be Full Access.
    // Pin the authorized mode even if the model left it out.
    if (tool === "create_instance_thread") passed.executionMode = start?.mode ?? "default";
    if (THREAD_TOOLS.has(tool)) {
      // Without an owner the tool may find the thread on a computer that this phone may not reach.
      if (owner === undefined) {
        delete passed.instanceId;
        passed.includeRemote = false;
      } else passed.instanceId = owner;
    } else if (tool === "search_threads" && instanceId && !owner) {
      // Search interprets an explicit ID as remote-only, even for this gateway.
      delete passed.instanceId;
      passed.includeRemote = false;
    }
    if (this.ended) throw new Refusal("The call ended.");
    this.allow(owner, need);
    if (tool === "create_instance_thread" && instanceId) {
      if (this.placement.excludes(instanceId)) throw new Refusal("That computer is excluded from new work for this call.");
      passed.instanceId = instanceId;
    }
    start?.check();
    return record(await (start ? forward(passed, start) : forward(passed)));
  }

  /** Ask only once on the final page, with one deadline for the whole
   * listing. A slow owner cannot block a choice or grow the probe fan-out. */
  private async placementReports(ids: Set<string>, line: AbortSignal) {
    const reports = new Map<string, PlacementReading>();
    if (!this.port.acts || !this.reach.placement || !ids.size || line.aborted) return reports;
    const deadline = performance.now() + 2_500;
    const signal = AbortSignal.any([line, AbortSignal.timeout(2_500)]);
    const expired = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    const visit = async <T>(pending: IterableIterator<T>, inspect: (item: T) => Promise<void>) => {
      const worker = async () => {
        for (const item of pending) {
          if (signal.aborted || this.ended) return;
          try { await inspect(item); }
          catch { /* Optional read. No retry or fallback to another owner. */ }
        }
      };
      await Promise.race([expired, Promise.all(Array.from({ length: Math.min(6, ids.size) }, worker))]);
    };
    await visit(ids.values(), async id => {
      const owner = this.owner(id);
      const access = this.reach.access(owner);
      if (access === "offline" || (access & MANAGE) !== MANAGE || this.placement.excludes(id)) return;
      const report = await this.reach.placement!(owner, signal);
      if (report && !signal.aborted) reports.set(id, report);
    });
    // A fast transit may have lost its destination grant during the first
    // pass. Confirm on the same route, sharing the original time and fan-out.
    await visit(reports.values(), async report => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining > 0) await report.confirm?.(remaining);
    });
    if (line.aborted) reports.clear();
    return reports;
  }

  /** Leave out the computers this phone may not read, and keep the threads that are named. */
  private async present(tool: string, result: Record<string, unknown>, owner: string | undefined, args: Record<string, unknown>, line: AbortSignal) {
    const items = Array.isArray(result.contentItems) ? result.contentItems : [];
    const texts = items.map(item => record(item)).filter(({ type, text }) => type === "inputText" && typeof text === "string");
    const values: unknown[] = [];
    for (const { text } of texts) {
      try { values.push(JSON.parse(text as string)); }
      catch {
        // Prose cannot be checked row by row, so it passes only when it is about one computer.
        if (THREAD_TOOLS.has(tool) || result.success !== true) values.push(text);
        else throw new Refusal("That computer’s answer could not be read.");
      }
    }
    const ids = new Set<string>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") {
        const { instanceId } = value as Record<string, unknown>;
        if (typeof instanceId === "string") ids.add(instanceId);
        Object.values(value).forEach(collect);
      }
    };
    collect(values);
    if (owner && this.reach.pin?.(owner)) ids.add(owner);
    const listing = tool === "list_federation_instances" && result.success === true;
    let previous = listing && !line.aborted ? this.placement.resume(args.cursor, Date.now(), args.includeLoad === true) : undefined;
    const cursor = record(values[0]).nextCursor;
    // Earlier pages may have lost access. Recheck them once at the end,
    // before any of their identities or readings affect the recommendation.
    if (previous && !cursor) for (const row of previous.rows) ids.add(row.instanceId);
    const shared = new Set<string>();
    const pins = new Map<string, () => boolean>();
    const incomplete = () => { previous = undefined; };
    const complete = await visitOwners(ids, () => !this.ended, async id => {
      const from = this.owner(id);
      if (!id.trim()) return;
      if (from === undefined) shared.add(id);
      else {
        if (this.reach.discover && !await this.reach.discover(from, incomplete).catch(incomplete)) return;
        const current = this.reach.pin?.(from);
        if (current) pins.set(id, current);
        const access = this.reach.access(from);
        if (access !== "offline" && (access & READ) === READ && await this.reach.shares(from, !!this.reach.discover)) shared.add(id);
      }
    });
    if (!complete || line.aborted) previous = undefined;
    const instances = record(values[0]).instances;
    let observations;
    if (listing && previous?.includeLoad && !cursor && Array.isArray(instances)) {
      const candidates = new Set<string>();
      for (const row of [...previous.rows, ...instances]) {
        if (row?.status === "connected" && Array.isArray(row.capabilities) && shared.has(row.instanceId)) candidates.add(row.instanceId);
      }
      observations = await this.placementReports(candidates, line);
      if (line.aborted) {
        previous = undefined;
        observations = undefined;
      }
    }
    // Nothing below waits, so one look at each computer holds for all of its rows.
    const readable = new Set([...shared].filter(id => {
      if (pins.get(id)?.() === false) return false;
      const access = this.reach.access(this.owner(id));
      return access !== "offline" && (access & READ) === READ;
    }));
    const clean = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.filter(row => typeof record(row).instanceId !== "string" || readable.has(record(row).instanceId as string)).map(clean);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value)
        .filter(([name]) => !HIDDEN_FIELDS.has(name) && !(listing && name === "notes"))
        .map(([name, entry]) => [name, clean(entry)]));
    };
    if (this.ended) throw new Refusal("The call ended.");
    this.allow(owner, NEEDS[tool] ?? READ);
    if (owner && ids.has(owner) && !readable.has(owner)) throw new Refusal("This computer is no longer shared.");
    const cleaned = values.map(clean);
    if (result.success === true) {
      const data = record(cleaned[0]);
      if (tool === "list_federation_instances" && Array.isArray(data.instances)) {
        const connected = data.instances.filter((row): row is FederationInstanceDescriptor =>
          typeof row?.instanceId === "string" && readable.has(row.instanceId) && row.status === "connected"
          && Array.isArray(row.capabilities));
        const candidates = previous && !cursor ? previous.rows.filter(row => readable.has(row.instanceId)).concat(connected) : connected;
        const refused = new Set<string>();
        const reports = new Map<string, PlacementReport>();
        for (const [id, read] of observations ?? []) {
          if (!readable.has(id)) continue;
          const report = read();
          if (report === "refused") refused.add(id);
          else if (report) reports.set(id, report);
        }
        const page = this.placement.page(candidates, id => {
          const access = this.reach.access(this.owner(id));
          return this.port.acts && !refused.has(id) && access !== "offline" && (access & MANAGE) === MANAGE
            && this.reach.supportsStart?.(id) !== false;
        }, Date.now(), reports);
        if (observations && this.port.acts) data.placements = page.placements;
        else delete data.placements;
        if (previous && typeof cursor === "string") {
          previous.rows.push(...connected);
          this.placement.remember(cursor, previous, Date.now());
        }
        data.instances = page.instances.slice(candidates.length - connected.length);
        if (cursor || !previous) delete data.totalCount;
        else data.totalCount = candidates.length;
        data.suggestedInstanceIds = previous && !cursor ? page.suggestedInstanceIds : [];
        if (!previous) data.placementIncomplete = true;
      }
      if (tool === "search_threads" && Array.isArray(data.threads) && owner === undefined && args.instanceId === undefined
        && args.includeRemote !== false && readable.size < ids.size) {
        // The merged count precedes pagination. Hidden owners may have matches
        // beyond this page, even when every row on the page was readable.
        const original = record(values[0]).threads;
        if (data.truncated || (typeof data.totalCount === "number" && Array.isArray(original) && data.totalCount > original.length)) {
          delete data.totalCount;
        } else data.totalCount = data.threads.length;
      }
      this.keep(tool, data, owner, args);
    }
    return { success: result.success === true, contentItems: cleaned.map(value => ({ type: "inputText", text: typeof value === "string" ? value : JSON.stringify(value) })) };
  }

  private keep(tool: string, data: Record<string, unknown>, owner: string | undefined, args: Record<string, unknown>) {
    const rows = tool === "list_attention_threads" ? data.threads : tool === "search_threads" ? data.threads ?? data.results : undefined;
    if (Array.isArray(rows)) {
      const label = this.labels();
      this.show(tool === "search_threads" ? "Found" : "Needs attention", rows.flatMap(value => this.row(record(value), label)));
      return;
    }
    if (!THREAD_TOOLS.has(tool) && tool !== "create_instance_thread") return;
    const row = this.row({ ...data, ...record(data.thread), instanceId: owner ?? data.instanceId, backend: data.backend ?? args.backend, threadId: data.threadId ?? args.threadId,
      title: data.title ?? record(data.thread).title ?? (tool === "create_instance_thread" ? units(String(args.input ?? "New thread"), 80) : undefined) });
    if (tool === "create_instance_thread" && row.length) this.show("Started", row);
  }

  private row(value: Record<string, unknown>, label = this.labels()): VoiceThread[] {
    const { backend, threadId, title } = value;
    if (typeof backend !== "string" || !backend || typeof threadId !== "string" || !threadId) return [];
    const owner = this.owner(value.instanceId);
    const place = { ...(owner ? { owner } : {}), backend, threadId };
    const known = this.titles.get(placeKey(place));
    const thread: VoiceThread = {
      ...place, computer: units(label(owner), 100), title: units(typeof title === "string" && title.trim() ? title.trim() : known?.title ?? "Untitled thread", 200),
      ...(value.running === true ? { running: true as const } : {}), ...(value.unread === true ? { unread: true as const } : {}),
      ...(value.needsInput === true || (value.needsInput === undefined && known?.waiting) ? { waiting: true as const } : {}),
    };
    this.remember(thread);
    return [thread];
  }

  private remember(thread: VoiceThread) {
    const key = placeKey(thread);
    this.titles.delete(key);
    this.titles.set(key, thread);
    if (this.titles.size > 400) this.titles.delete(this.titles.keys().next().value!);
  }

  /** The list on the phone holds everything this one answer is about. */
  private show(title: string, threads: VoiceThread[], replace = false) {
    if ((!threads.length && !replace) || this.ended) return;
    if (replace) this.shown = undefined;
    this.shown ??= { title, threads: new Map() };
    for (const thread of threads) this.shown.threads.set(placeKey(thread), thread);
    const all = [...this.shown.threads.values()].sort((left, right) => Number(!!right.waiting) - Number(!!left.waiting));
    this.port.emit({ kind: "threads", title: this.shown.title, threads: all.slice(0, MAX_SHOWN), ...(all.length > MAX_SHOWN ? { more: true as const } : {}) });
  }

  private target(owner: string | undefined, args: Record<string, unknown>): string | undefined {
    if (typeof args.threadId !== "string" || typeof args.backend !== "string") return undefined;
    const title = this.titles.get(placeKey({ ...(owner ? { owner } : {}), backend: args.backend, threadId: args.threadId }))?.title;
    return title && units(title, 160);
  }

  openCurrent(use: number, place: Place): boolean {
    const pending = this.opening;
    if (this.ended || !this.sound.visible || !pending || pending.use !== use
      || pending.generation !== this.openGeneration || placeKey(pending.place) !== placeKey(place)) return false;
    try { this.allow(place.owner, READ); return true; } catch { return false; }
  }

  private async open(args: Record<string, unknown>, owner: string | undefined, use: number) {
    const { backend, threadId } = args;
    if (typeof backend !== "string" || typeof threadId !== "string") throw new Refusal("open_thread needs a backend and a threadId.");
    this.allow(owner, READ);
    if (!this.sound.visible) throw new Refusal("The phone is locked or shows another app, so it can’t open a thread now.");
    const place = { ...(owner ? { owner } : {}), backend, threadId };
    const key = placeKey(place);
    // A requested destination is not evidence that the phone found it.
    const thread = this.titles.get(key) ?? { ...place, computer: units(this.label(owner), 100), title: "Untitled thread" };
    const pending = this.opening = { use, place, generation: this.openGeneration };
    this.port.emit({ kind: "open", thread });
    const shows = () => !!this.viewing && placeKey(this.viewing) === key;
    if (!shows()) await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.watchers.delete(check);
        resolve();
      };
      const check = () => { if (shows() || this.ended) done(); };
      const timer = setTimeout(done, OPEN_WAIT_MS);
      this.watchers.add(check);
    });
    if (this.opening === pending) this.opening = undefined;
    if (!shows()) throw new Refusal("The phone did not open that thread. Do not say that it is open.");
    this.requestView = { place: this.viewing, confirmed: this.viewConfirmed };
    // A parallel lookup may have learned the title while we waited.
    if (!this.titles.has(key)) this.remember(thread);
    return { opened: true, title: thread.title, computer: thread.computer };
  }

  private focus() {
    if (!this.sound.visible) return { visible: false, message: "The phone is locked or shows another app." };
    if (!this.viewConfirmed) return { visible: false, message: "The phone’s current view is not confirmed. Wait for it to reconnect." };
    if (this.requestView && (!this.requestView.confirmed || (this.requestView.place ? placeKey(this.requestView.place) : "") !== (this.viewing ? placeKey(this.viewing) : ""))) {
      return { visible: true, view: "changed", message: "The phone view changed since this request. Ask which thread; do not substitute the new thread." };
    }
    if (!this.viewing) return { visible: true, view: "list", message: "No thread is open on the phone." };
    const known = this.titles.get(placeKey(this.viewing));
    return { visible: true, view: "thread", thread: { backend: this.viewing.backend, threadId: this.viewing.threadId,
      instanceId: this.viewing.owner ?? this.reach.local(), computer: this.label(this.viewing.owner), ...(known ? { title: known.title } : {}) } };
  }

  private async own(tool: string, args: Record<string, unknown>, owner: string | undefined, applyAllow?: () => boolean): Promise<unknown> {
    if (tool === "factory_status") {
      const result = await this.factory.read(this.reach, args);
      if (this.ended) throw new Refusal("The call ended.");
      // Keep the most urgent row for each exact owner/thread, and remove
      // previous answers even when the refreshed board is now empty.
      const threads = new Map<string, VoiceThread>();
      for (const item of result.items) {
        if (!item.backend || !item.threadId) continue;
        const key = placeKey({ owner: this.owner(item.instanceId), backend: item.backend, threadId: item.threadId });
        if (threads.has(key)) continue;
        const [thread] = this.row({ ...item, running: item.state === "working", needsInput: item.state === "needs_you" },
          () => item.computer);
        if (thread) threads.set(key, thread);
      }
      this.show("Factory", [...threads.values()], true);
      return result;
    }
    if (tool === "list_waiting") return await this.waiting();
    if (tool === "set_computer_use") {
      if (!this.port.acts) throw new Refusal("This phone was paired to read only.");
      if (typeof args.instanceId !== "string" || !args.instanceId.trim() || (args.use !== "exclude" && args.use !== "allow")) {
        throw new Refusal("Choose an exact computer and either exclude or allow.");
      }
      // Exclusion only narrows this call's choices. Record it synchronously,
      // even if the computer has already disconnected. Reveal no owner data.
      if (args.use === "exclude") {
        this.allow(undefined, READ);
        this.placement.exclude(args.instanceId.trim());
        return { use: "exclude" };
      }
      this.allow(owner, READ);
      await this.shared(owner);
      if (this.ended) throw new Refusal("The call ended.");
      this.allow(owner, READ);
      if (!applyAllow?.()) throw new Refusal("The computer or its exclusion changed while checking access. This request was cancelled.");
      return { computer: this.label(owner), use: args.use };
    }
    if (typeof args.key !== "string" || !args.key) throw new Refusal("Pass the item’s key from list_waiting.");
    const { key } = args;
    const slot = JSON.stringify([owner ?? null, key]);
    if (tool === "read_waiting") {
      this.allow(owner, READ);
      const { signal } = this.inboxLife;
      const current = this.reach.inboxCurrent?.(owner);
      const detail = await this.reach.inbox(owner, { tag: "item", key }, signal);
      if (signal.aborted || current?.() === false) throw new Refusal("The connection changed. Read this item again.");
      this.allow(owner, READ);
      const description = await this.describe(detail, owner);
      if (signal.aborted || current?.() === false) throw new Refusal("The connection changed. Read this item again.");
      this.allow(owner, READ);
      // Each pin retains its original route. Keep at most one page per call.
      this.read.delete(slot);
      this.read.set(slot, { detail, current });
      if (this.read.size > MAX_WAITING) this.read.delete(this.read.keys().next().value!);
      return description;
    }
    if (!this.port.acts) throw new Refusal("This phone was paired to read only.");
    this.allow(owner, MANAGE);
    if (tool === "ask_for_approval") return await this.askFor(owner, key);
    const cached = this.currentRead(slot);
    if (!cached) throw new Refusal("Read this item with read_waiting first, and read it to the person.");
    const { detail: seen, current } = cached;
    if (tool === "mark_todo_done") {
      if (!seen.todo) throw new Refusal("This is not a to-do card.");
      this.read.delete(slot);
      await this.surely(as => this.reach.todo(owner, seen, "done", as), current);
      return { done: true, title: seen.item.title };
    }
    if (tool === "answer_question") {
      if (owner && this.reach.pin?.(owner)) throw new Refusal(PARKED);
      if (planVoiceRequest(seen, this.placeOf(seen.item, owner)).by !== "answer") throw new Refusal("This is not a question that words can answer. Ask for an approval instead.");
      const answers = (Array.isArray(args.answers) ? args.answers : []).map(value => {
        const { id, values, text } = record(value);
        return { id: String(id ?? ""), values: Array.isArray(values) ? values.map(String) : [], ...(typeof text === "string" && text.trim() ? { text } : {}) };
      });
      if (!answers.length) throw new Refusal("Pass the person’s answer.");
      this.read.delete(slot);
      const { outcome } = await this.surely(attempt => this.reach.inbox(owner, {
        tag: "decide", attempt, item: seen.item, answer: { key, digest: seen.digest, choice: "submit", answers },
      }), current);
      return { outcome, thread: seen.item.threadTitle ?? "Untitled thread" };
    }
    throw new Refusal("This tool is unavailable to a phone’s voice call.");
  }

  private currentRead(slot: string) {
    const saved = this.read.get(slot);
    if (saved?.current?.() !== false) return saved;
    this.read.delete(slot);
  }

  /** Reuse the same action ID only while the original connection is intact. */
  private async surely<T>(act: (as: ActionId) => Promise<T>, current?: () => boolean, retry = true): Promise<T> {
    const line = this.inboxLife.signal;
    if (current?.() === false) throw new Refusal("The connection changed. Ask again.");
    const as = { id: randomUUID(), at: Date.now() };
    try { return await act(as); }
    catch (error) {
      if (!retry || !(error instanceof UnansweredError)) throw error;
    }
    try {
      if (!this.ended && !line.aborted && current?.() !== false) return await act(as);
    } catch { /* A refusal now says nothing of the first time. */ }
    throw new UnansweredError(MAYBE);
  }

  private placeOf(item: InboxWireItem, owner: string | undefined) {
    return { computer: this.label(owner), title: item.threadTitle ?? "Untitled thread" };
  }

  private async waitingPages(budgetMs?: number) {
    const { signal } = this.inboxLife;
    this.allow(undefined, READ);
    const computers = this.reach.candidates?.() ?? this.reach.computers().filter(({ owner }) => {
      const access = this.reach.access(owner);
      return access === "offline" || (access & READ) === READ;
    });
    const visited = new Map<PhoneComputer, (() => boolean) | undefined>();
    const hidden = new Set<PhoneComputer>();
    const answers = await phoneReads(computers, signal, async (computer, abort) => {
      const { owner } = computer;
      if (owner && this.reach.discover) {
        let incomplete = false;
        const unknown = () => { incomplete = true; };
        const granted = await this.reach.discover(owner, unknown).catch(unknown);
        if (abort.aborted) return;
        if (!granted) {
          // A refused candidate is outside this phone's scope. An unfinished
          // check still rules out a total, without naming the candidate.
          if (!incomplete) hidden.add(computer);
          return;
        }
      }
      const access = this.reach.access(owner);
      if (access === "offline" || (access & READ) !== READ) return;
      visited.set(computer, owner ? this.reach.pin?.(owner) : undefined);
      const current = this.reach.inboxCurrent?.(owner);
      return { current, page: await this.reach.inbox(owner, { tag: "list" }, abort) };
    }, budgetMs);
    if (signal.aborted) throw new Refusal("The phone connection changed. Ask again.");
    this.allow(undefined, READ);
    const pages = answers.flatMap((answer, i) => {
      const computer = computers[i]!;
      if (!visited.has(computer) || visited.get(computer)?.() === false) return [];
      const access = this.reach.access(computer.owner);
      if (access !== "offline" && (access & READ) !== READ) return [];
      const page = access === "offline" || answer?.current?.() === false ? undefined : answer?.page;
      return [{ ...computer, page }];
    });
    const complete = pages.length > 0 && pages.length + hidden.size === computers.length && pages.every(({ page }) => !!page && !page.hidden);
    const partial = !complete || pages.some(({ page }) => !page || page.withheld || page.total > page.items.length);
    return { pages, complete, partial };
  }

  private async waiting() {
    const { pages, complete, partial } = await this.waitingPages();
    const items = pages.flatMap(({ owner, label, page }) => (page?.items ?? []).map(item => ({ owner, label, item })))
      .sort((left, right) => Number(!!right.item.blocking) - Number(!!left.item.blocking) || right.item.openedAtMs - left.item.openedAtMs);
    const name = this.labels();
    this.show("Waiting on you", items.flatMap(({ owner, item }) => this.row({ backend: item.backend, threadId: item.threadId, title: item.threadTitle, instanceId: owner, needsInput: true }, name)),
      this.shown?.title === "Waiting on you");
    return {
      scope: phoneReadScope, partial: partial || items.length > MAX_WAITING,
      ...(complete ? { total: pages.reduce((sum, { page }) => sum + (page?.total ?? 0), 0) } : { incomplete: true }),
      items: items.slice(0, MAX_WAITING).map(({ owner, label, item }) => ({
        key: item.key, ...(owner ? { instanceId: owner } : {}), computer: label, kind: item.kind, label: item.label, title: item.title, detail: item.detail,
        thread: item.threadTitle, threadId: item.threadId, backend: item.backend, minutesWaiting: Math.max(0, Math.round((Date.now() - item.openedAtMs) / 60_000)),
        pausesItsThread: item.blocking, alreadyAnswered: item.answered,
      })),
      computers: pages.map(({ label, page }) => {
        if (!page) return { computer: label, error: "No current Inbox answer." };
        if (page.hidden) return { computer: label, note: "Some waiting items are unavailable on this phone." };
        return { computer: label, waiting: page.total, ...(page.withheld ? { note: "This link may not show its approvals." } : {}) };
      }),
    };
  }

  private async describe(detail: Detail, owner: string | undefined) {
    const { item, request, todo } = detail;
    let left = MAX_TEXT;
    const cut = (text: string) => {
      const part = units(text, Math.max(1, Math.min(left, 3_000)));
      left -= part.length;
      return part;
    };
    const plan = await this.plan(detail, owner);
    const destination = "destinationLabel" in plan ? plan.destinationLabel : undefined;
    const merge = owner && this.reach.pin?.(owner) ? undefined : mergeCard(detail);
    return {
      key: item.key, kind: item.kind, title: item.title, thread: item.threadTitle, computer: this.label(owner),
      ...(merge ? { merge: { url: merge.target.url, method: "squash" } } : {}),
      parts: [...(request?.sections ?? []), ...(todo?.sections ?? [])].filter(() => left > 0).map(({ kind, label, text }) => ({
        kind, label, text: cut(kind === "fact" && label === "Computer" && destination ? destination : text),
      })),
      ...(todo?.prompt ? { prompt: cut(todo.prompt) } : {}),
      ...(request ? { questions: request.fields.map(({ id, label, description, kind, options, other }) => ({ id, label, description, kind, other,
        options: options?.map(({ value, label: name, description: about }) => ({ value, label: name, description: about })) })) } : {}),
      note: request?.note,
      how: plan.by === "answer" ? "Send the person’s answer with answer_question." : plan.by === "voice" || merge
        ? "Call ask_for_approval when the person wants to decide." : PARKED,
    };
  }

  private spokenDestination(id: string) {
    const label = this.label(this.owner(id));
    const key = label.trim().toLowerCase();
    if (!key || this.reach.computers().filter(computer => computer.label.trim().toLowerCase() === key).length !== 1) {
      throw new Refusal(PARKED);
    }
    return label;
  }

  /** The card's own action, in the same terms as a request. */
  private async plan(detail: Detail, owner: string | undefined) {
    const place = this.placeOf(detail.item, owner);
    const action = detail.todo?.todo.action?.type;
    if (owner && this.reach.pin?.(owner) && (!detail.todo || action === "start_review" || action === "merge_pull_request")) {
      return { by: "tap" as const, question: detail.item.title, why: PARKED };
    }
    if (!detail.todo) return planVoiceRequest(detail, place);
    if (detail.todo.todo.action?.type !== "start_thread") return planTodo(detail, place);
    try {
      const id = this.reach.startDestination?.(owner, detail.todo);
      if (!id || !this.reach.canStart || !this.reach.prepareStart) throw new Refusal(PARKED);
      const epoch = this.startEpoch;
      this.allow(owner, MANAGE);
      this.checkStart(id, epoch);
      const label = this.spokenDestination(id);
      if (!await this.reach.canStart(id)) throw new Refusal(PARKED);
      this.allow(owner, MANAGE);
      this.checkStart(id, epoch);
      return { ...planTodo(detail, place, label), destination: id, destinationLabel: label };
    } catch {
      return { by: "tap" as const, question: detail.item.title, why: PARKED };
    }
  }

  // Approvals

  private async askFor(owner: string | undefined, key: string) {
    const { signal } = this.mergeLife;
    const line = this.inboxLife.signal;
    const sameRoute = this.reach.inboxCurrent?.(owner);
    const before = this.currentRead(JSON.stringify([owner ?? null, key]))?.detail;
    // Revalidation cannot stand in for an explicit read of the current card.
    const detail = await this.reach.inbox(owner, { tag: "item", key }, line);
    if (this.ended) throw new Refusal("The call ended.");
    if (line.aborted || sameRoute?.() === false) throw new Refusal("The connection changed. Ask again.");
    this.allow(owner, MANAGE);
    // A card's title says little about its prompt, which an agent wrote.
    if (detail.todo && !(before && Buffer.from(before.digest).equals(detail.digest))) {
      throw new Refusal("Read this card with read_waiting first, and tell the person what it will do. Then ask.");
    }
    let plan = await this.plan(detail, owner);
    if (this.ended) throw new Refusal("The call ended.");
    if (line.aborted || sameRoute?.() === false) throw new Refusal("The connection changed. Ask again.");
    this.allow(owner, MANAGE);
    const startId = "destination" in plan ? plan.destination : undefined;
    const startLabel = "destinationLabel" in plan ? plan.destinationLabel : undefined;
    const epoch = this.startEpoch;
    const card = owner && this.reach.pin?.(owner) ? undefined : mergeCard(detail);
    let merge: VoiceMerge | undefined;
    if (card && before && sameMergeCard(before, detail) && this.spoken && this.approvalsConfirmed && this.visibleConfirmed && !this.muted
      && !signal.aborted && this.asked?.consent?.state !== "deciding") {
      const offer = await this.reach.prepareMerge?.(owner, card.target, signal, { key, digest: detail.digest }).catch(() => undefined);
      if (signal.aborted || line.aborted || sameRoute?.() === false) throw new Refusal("Ask again for a fresh merge confirmation.");
      this.allow(owner, MANAGE);
      const code = 1000 + (this.firstCode + this.mergeCount) % 9000;
      const spoken = offer && this.mergeCount < 9000 && mergeQuestion(card, offer, code);
      if (spoken) {
        this.mergeCount++;
        merge = offer;
        plan = { by: "voice", spoken, allow: "squash" };
      }
    }
    if (plan.by === "answer") throw new Refusal("This is a question. Read it with read_waiting, then send the person’s answer with answer_question.");
    const { item, digest } = detail;
    const voice = plan.by === "voice" && this.spoken && this.sound.visible
      && (!this.reconnected || this.approvalsConfirmed && this.visibleConfirmed && !this.muted);
    const why = !this.spoken ? "Approving by voice is off. " + PARKED : PARKED;
    if (this.asked?.consent?.state === "deciding") throw new Refusal("The app is still sending the last answer. Ask again when it said what happened.");
    if (this.asked) this.close(this.asked, "closed", "Another request took its place.");
    const now = performance.now();
    const question = plan.by === "voice" ? plan.spoken.question : plan.question;
    const asked: Asked = {
      ask: ++this.asks, ...(owner ? { owner } : {}), computer: this.label(owner), key, digest, item, question, checkedAt: now, what: merge ? "merge" : detail.todo ? "todo" : "request",
      ...(voice && plan.by === "voice" ? { consent: new SpokenConsent(plan.spoken, this.sound, now), reply: plan.spoken.reply } : {}),
      act: merge ? async choice => {
        if (choice !== "allow") return;
        this.allow(owner, MANAGE);
        const current = await this.reach.inbox(owner, { tag: "item", key }).catch(() => {
          throw new Refusal("I couldn’t verify the merge request.");
        });
        this.allow(owner, MANAGE);
        if (signal.aborted || this.asked !== asked || !this.spoken || !this.visibleConfirmed || this.muted
          || !sameMergeCard(detail, current)) throw new Refusal("That merge request changed or expired.");
        await merge!.submit();
      } : choice => this.surely(async as => {
        this.allow(owner, MANAGE);
        if (detail.todo) {
          if (choice !== "allow") return;
          const card = detail.todo.todo;
          if (card.action?.type === "merge_pull_request") throw new Refusal(PARKED);
          if (card.action?.type === "start_thread") {
            if (!startId || !this.reach.prepareStart) throw new Refusal(PARKED);
            const guard = this.reach.prepareStart(startId, owner, as.id, () => {
              if (!this.spoken || signal.aborted || this.spokenDestination(startId) !== startLabel) throw new Refusal(PARKED);
              this.checkStart(startId, epoch);
              this.allow(owner, MANAGE);
            });
            try {
              guard.start.check();
              const current = await this.reach.inbox(owner, { tag: "item", key });
              if (!current.todo || !Buffer.from(digest).equals(current.digest)
                || this.reach.startDestination?.(owner, current.todo) !== startId || !await this.reach.canStart?.(startId)) {
                throw new Refusal("This card or its destination changed.");
              }
              guard.start.check();
              await this.reach.todo(owner, detail, "run", as, guard.start);
              this.placement.started(startId);
            } catch (error) {
              if (error instanceof UnansweredError) this.uncertainStart = true;
              throw error;
            } finally {
              guard.close();
            }
          } else await this.reach.todo(owner, detail, "run", as);
          return;
        }
        const id = plan.by !== "voice" ? undefined : choice === "allow" ? plan.allow : plan.decline;
        if (!id) throw new Refusal(PARKED);
        await this.reach.inbox(owner, { tag: "decide", attempt: as, item, answer: { key, digest, choice: id } });
      }, sameRoute, !startId),
    };
    this.asked = asked;
    this.row({ backend: item.backend, threadId: item.threadId, title: item.threadTitle, instanceId: owner, needsInput: true });
    this.report(asked, voice ? "reading" : "tap", voice ? undefined : why);
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    log.info("phone voice request read", { source: "phone-voice", device: this.port.device, owner: owner ?? "gateway", key, by: voice ? "voice" : "tap" });
    if (!voice) return { needsTap: true, say: why, note: "Say this exactly, then move on. Do not ask for screen interaction." };
    if (merge) return { say: question, note: "Make `say` your whole final answer, word for word. Only the app can hear the confirmation." };
    return { say: question, note: "Make `say` your whole final answer, word for word. The app listens for the yes or no." };
  }

  private report(asked: Asked, state: VoiceAsk["state"], note?: string) {
    const { ask, owner, computer, key, item, question } = asked;
    if (asked.reply && (state === "reading" || state === "listening")) {
      note = state === "reading" ? "Listen to the full question first." : `To approve, say “${asked.reply}”.`;
    }
    this.port.emit({ kind: "ask", ask: { ask, ...(owner ? { owner } : {}), computer: units(computer, 100), backend: item.backend, threadId: item.threadId,
      title: units(item.threadTitle ?? "Untitled thread", 200), key, question: units(question, 2000), state, ...(note ? { note: units(note, 240) } : {}) } });
  }

  private close(asked: Asked, state: VoiceAsk["state"], note?: string) {
    if (this.asked !== asked) return;
    this.asked = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.report(asked, state, note);
  }

  private say(text: string) { void this.port.speak(text).catch(() => undefined); }

  private finish(effects: ConsentEffect[]) {
    const { asked } = this;
    if (!asked) return;
    for (const effect of effects) {
      if (effect.kind === "speak") this.say(effect.text);
      else if (effect.kind === "decide") void this.decide(asked, effect.choice);
      else if (effect.state === "closed" || effect.state === "allowed" || effect.state === "declined") this.close(asked, effect.state, effect.note);
      else if (effect.state === "tap") {
        this.report(asked, "tap", PARKED);
        this.say(PARKED);
      } else this.report(asked, effect.state, effect.note);
    }
  }

  private async decide(asked: Asked, choice: "allow" | "decline") {
    let failure: string | undefined, unknown = false;
    try { await asked.act(choice); }
    catch (error) {
      failure = reason(error);
      unknown = error instanceof UnansweredError;
    }
    log.info("phone voice decision", { source: "phone-voice", device: this.port.device, owner: asked.owner ?? "gateway", key: asked.key,
      backend: asked.item.backend, threadId: asked.item.threadId, what: asked.what, choice, outcome: unknown ? "unknown" : failure ? "refused" : "done" });
    if (this.asked !== asked) return;
    this.finish(asked.consent!.decided(!failure, choice, failure));
    if (asked.what === "merge") {
      this.say(unknown ? "I don’t know whether it merged. Verify the pull request when parked."
        : failure ? "The merge was refused. I’ll leave it for when you’re parked." : "The pull request is merged.");
      return;
    }
    this.say(unknown ? "I don’t know whether that went through. Check it when parked." : failure ? `That did not go through. ${failure}` : choice === "allow" ? "Approved." : asked.what === "todo" ? "Left as it is." : "Declined.");
  }

  private tick() {
    const { asked } = this;
    if (!asked) return;
    const now = performance.now();
    this.finish(asked.consent?.tick(now) ?? []);
    if (this.asked !== asked || asked.consent?.state === "deciding" || now - asked.checkedAt < RECHECK_MS) return;
    asked.checkedAt = Infinity;
    void this.reach.inbox(asked.owner, { tag: "item", key: asked.key }).then(({ digest }) => {
      if (!Buffer.from(digest).equals(asked.digest)) this.withdraw(asked, "This request changed. Ask me to read it again.");
    }, error => {
      // A computer that does not answer has not said that the request is gone.
      if (/already answered|stopped waiting/u.test(reason(error))) this.withdraw(asked, "This was answered, or its thread stopped waiting.");
    }).finally(() => { asked.checkedAt = performance.now(); });
  }

  private withdraw(asked: Asked, note: string) {
    if (this.asked !== asked || asked.consent?.state === "deciding") return;
    const effects = asked.consent?.withdraw(note) ?? [];
    if (effects.length) this.finish(effects);
    else this.close(asked, "closed", note);
  }
}

function planTodo({ item, todo }: Detail, place: { computer: string; title: string }, destination?: string): ReturnType<typeof planVoiceRequest> {
  const { computer, title } = place;
  const question = `On ${computer}, the to-do ${item.title}`;
  const tap = (why: string) => ({ by: "tap" as const, question, why });
  const { action } = todo!.todo;
  const kind = action?.type;
  const what = kind === "start_thread" ? "start its new thread" + (destination ? " on " + destination : "") : kind === "send_message" ? "send its message" : kind === "start_review" ? "start its code review" : undefined;
  if (!what) return tap(PARKED);
  if (todo!.sections.some(({ kind: section }) => section === "warning")) return tap("This card has a warning to read, so it needs a tap.");
  // `inherit` can mean the Full Access of the thread that raised the card.
  if (kind === "start_thread" && (action!.executionMode !== "default" || (action!.nativeAccessMode ?? "none") !== "none")) return tap("This card starts with more access than usual, so it needs a tap.");
  const exact = `${item.title} ${what}`;
  return { by: "voice", allow: "run", spoken: {
    question: `On ${computer}, in the thread ${title}, the to-do ${item.title} wants to ${what}. Should I approve it, yes or no?`,
    exact, again: `Approve the to-do ${item.title}, to ${what}, yes or no?`,
  } };
}
