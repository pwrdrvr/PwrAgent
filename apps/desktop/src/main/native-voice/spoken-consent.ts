/**
 * Whether a person said yes to one request, out loud, after it was read to
 * them. This module decides that and nothing else does: the voice model and
 * its worker can only ask for a request to be read.
 *
 * Only three things count, and each has its own source. The words the voice
 * said come from the service's assistant transcript. The person's words come
 * from its user transcript. What the phone's speaker and microphone were doing
 * comes from the phone. Thread text, tool output and typed text reach none of
 * them, so none of them can consent.
 */

export type ConsentState = "reading" | "listening" | "tap" | "deciding" | "allowed" | "declined" | "closed";
export type ConsentEffect =
  | { kind: "state"; state: ConsentState; note?: string }
  | { kind: "speak"; text: string }
  | { kind: "decide"; choice: "allow" | "decline" };

export type SpokenRequest = {
  /** What must be said, whole, before an answer counts. */
  question: string;
  /** The words that name what is allowed. Hardly any of these may be missing. */
  exact: string;
  /** A shorter question, once the whole one was heard. */
  again: string;
  /** High-impact actions require this whole answer, never a general yes. */
  reply?: string;
};

/** What the phone last reported. It outlives any one request. */
export type PhoneSound = { speaking: boolean; hearing: boolean; visible: boolean; working: boolean };

/** Speech this fast is not speech, so the sound cannot have been the question. */
const MIN_WORD_MS = 160;
/** How long the service may take to turn an early word into a transcript. */
const LATE_TRANSCRIPT_MS = 3_000;
/** How long a transcript may be ahead of the phone's word that it heard speech. */
const LATE_SOUND_MS = 1_200;
const LISTEN_MS = 20_000;
/** Silence after which the app asks for the question itself. */
const PROMPT_MS = 2_500;
const READ_MS = 60_000;
const MAX_ROUNDS = 3;
const EXTRA_WORDS = 10;

export type Answer = "yes" | "no" | "decline" | "unclear" | "other";

const plain = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[’']/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const YES = "(?:yes|yeah|yep|yup)";
const ACT = "(?:approve|allow|accept)";
const IT = "(?: (?:it|that|this|this one|that one|the request|the command))?";
const yes = new RegExp(`^(?:(?:um|uh|oh|ok|okay|alright) )?(?:${YES}(?: ${YES})*(?: please)?(?: (?:please )?(?:i )?(?:${ACT}${IT}|go ahead(?: and ${ACT}${IT})?|do it))?(?: please)?|(?:please )?${ACT}${IT}(?: please)?|go ahead and ${ACT}${IT})$`, "u");
const decline = /^(?:(?:no|yes|please|um|uh) )?(?:decline|deny|reject|refuse)(?: (?:it|that|this|this one|that one|the request|the command))?(?: please)?$/u;
const no = /^(?:um |uh |oh )?(?:no|nope|nah|dont|do not|stop|cancel|never ?mind|not|wait|hold on|hang on|leave it)\b/u;
const maybe = /\b(?:yes|yeah|yep|yup|ok|okay|sure|fine|approved?|allow|accept|go ahead|do it|right|correct|good|uh huh|mm ?hmm|mhm|si|oui|ja|hai|da|sim)\b/u;

/** The whole utterance has to be the answer. A yes inside a sentence is not one. */
export function readAnswer(text: string): Answer {
  const words = plain(text);
  if (!words) return "other";
  if (decline.test(words)) return "decline";
  if (yes.test(words)) return "yes";
  if (no.test(words)) return "no";
  return maybe.test(words) ? "unclear" : "other";
}

function share(wanted: string, heard: string): number {
  const said = new Map<string, number>();
  for (const word of plain(heard).split(" ")) said.set(word, (said.get(word) ?? 0) + 1);
  const words = plain(wanted).split(" ").filter(Boolean);
  let found = 0;
  for (const word of words) {
    const left = said.get(word) ?? 0;
    if (left) {
      said.set(word, left - 1);
      found++;
    }
  }
  return words.length ? found / words.length : 1;
}

/**
 * Whether the question is the last thing that was said. The voice may add a
 * few words or drop a small one, but it has to name what is allowed. Anything
 * longer after it may have asked something else.
 */
export function wasReadOut(request: Pick<SpokenRequest, "question" | "exact">, heard: string): boolean {
  const last = plain(heard).split(" ").slice(-(plain(request.question).split(" ").length + EXTRA_WORDS)).join(" ");
  return share(request.question, last) >= 0.8 && share(request.exact, last) >= 0.95;
}

/** No fuzzy word overlap, question marks, alternative targets or unfinished replies. */
function matchesReply(expected: string, heard: string) {
  const normalize = (text: string) => text.trim().toLowerCase()
    .replace(/(?<=\d),(?=\d{3}\b)/gu, "")
    .replace(/\bpr #(?=\d)/gu, "pr ")
    .replace(/\bsquash-merge\b/gu, "squash merge")
    .replace(/\b(code(?: is)?) (\d) ?(\d) ?(\d) ?(\d)\b/gu, "$1 $2$3$4$5")
    .replace(/[.,!]$/u, "").replace(/[.,]?\s+/gu, " ");
  return normalize(expected) === normalize(heard);
}

export class SpokenConsent {
  state: ConsentState = "reading";
  private wanted: { question: string; exact: string };
  private heard = "";
  private spokenMs = 0;
  private quietSince: number;
  private readonly startedAt: number;
  private listeningSince = 0;
  private prompted = false;
  private rounds = 1;
  /** The person began to speak after the question ended. */
  private fresh = false;
  /** They were heard before that, and the service has not said what it was. */
  private early?: number;
  /** The voice went on after a fresh answer, whose transcript has yet to come. */
  private sealed?: number;
  /** An answer that came before the phone said it heard anything. */
  private held?: { answer: "yes" | "decline"; at: number };

  constructor(private readonly request: SpokenRequest, private readonly sound: PhoneSound, private at: number) {
    this.wanted = request;
    this.startedAt = this.quietSince = at;
    if (sound.hearing) this.early = at;
  }

  get open(): boolean { return this.state === "reading" || this.state === "listening"; }

  private to(state: ConsentState, note?: string): ConsentEffect[] {
    this.state = state;
    return [{ kind: "state", state, ...(note ? { note } : {}) }];
  }

  /** Move time on before anything that happened at it. */
  private pass(at: number) {
    if (this.sound.speaking) this.spokenMs += Math.max(0, at - this.at);
    this.at = Math.max(at, this.at);
  }

  private read(wanted: { question: string; exact: string }, note?: string): ConsentEffect[] {
    if (++this.rounds > MAX_ROUNDS) return this.to("tap", "Use the buttons for this one.");
    this.wanted = wanted;
    this.heard = "";
    this.spokenMs = 0;
    this.prompted = true;
    this.fresh = false;
    this.sealed = this.held = undefined;
    this.quietSince = this.at;
    return [...this.to("reading", note), { kind: "speak", text: wanted.question }];
  }

  /** A finished sentence of the voice's own transcript. */
  assistant(text: string, at: number): ConsentEffect[] {
    if (!this.open) return [];
    this.pass(at);
    if (this.request.reply && (this.state === "listening" || this.heard.length + text.length > 2000)) return this.to("tap");
    this.heard += " " + text;
    // The words can come before their sound. They may ask something else.
    if (this.state === "listening" && !wasReadOut(this.wanted, this.heard)) {
      if (!this.fresh) return this.reopen();
      this.sealed ??= this.at;
    }
    return this.settle();
  }

  /** A finished sentence of the person's transcript. */
  user(text: string, at: number): ConsentEffect[] {
    if (!this.open) return [];
    this.pass(at);
    if (this.request.reply) {
      if (readAnswer(text) === "no") return this.to("closed", "Left waiting.");
      if (!this.fresh || this.state !== "listening" || this.at - this.startedAt >= READ_MS || this.at - this.listeningSince >= LISTEN_MS
        || !matchesReply(this.request.reply, text)) return this.to("tap");
      return this.decide("yes");
    }
    const answer = readAnswer(text);
    const listening = this.state === "listening";
    this.early = this.sound.hearing && !this.fresh ? this.at : undefined;
    if (answer === "no") return this.to("closed", "Left waiting.");
    if (answer === "other") {
      return this.to("tap", "Use the buttons, or ask me to read it again.");
    }
    if (!listening) return this.read(this.request, "Let me finish, then answer.");
    if (answer === "unclear") {
      return this.read({ question: this.request.again, exact: this.request.again }, "Say “yes” or “no”.");
    }
    if (this.fresh) return this.decide(answer);
    this.held = { answer, at: this.at };
    return [];
  }

  private decide(answer: "yes" | "decline"): ConsentEffect[] {
    if (!this.sound.visible) return this.to("tap");
    return [...this.to("deciding"), { kind: "decide", choice: answer === "yes" ? "allow" : "decline" }];
  }

  /** Call after the shared `sound` changed, with what it was before. */
  changed(before: PhoneSound, at: number): ConsentEffect[] {
    if (!this.open) return [];
    const { speaking, hearing, visible, working } = this.sound;
    if (before.speaking) this.spokenMs += Math.max(0, at - this.at);
    this.at = Math.max(at, this.at);
    if (!visible) return this.to("tap");
    // The transcript can finish before the last burst of audio. Reopen
    // until quiet, but never carry a possible answer across new speech.
    if (this.request.reply && speaking && this.state === "listening" && this.fresh) return this.to("tap");
    if (before.speaking !== speaking || before.working !== working) this.quietSince = this.at;
    const effects: ConsentEffect[] = [];
    if (this.state === "listening" && speaking && !before.speaking) {
      // The service often replies before it sends the words it replies to.
      if (this.fresh) this.sealed ??= this.at;
      // An answer after this may be to whatever the voice says now.
      else effects.push(...this.reopen());
    }
    if (hearing && !before.hearing) {
      if (this.sealed !== undefined) effects.push(...this.reopen());
      if (this.state !== "listening") this.early = this.at;
      else {
        this.fresh = true;
        if (this.held) return [...effects, ...this.decide(this.held.answer)];
      }
    } else if (!hearing && before.hearing && this.early !== undefined) this.early = this.at;
    return [...effects, ...this.settle()];
  }

  private reopen(): ConsentEffect[] {
    this.fresh = false;
    this.sealed = this.held = undefined;
    this.prompted = false;
    return this.to("reading");
  }

  tick(at: number): ConsentEffect[] {
    if (!this.open) return [];
    this.pass(at);
    return this.settle();
  }

  private settle(): ConsentEffect[] {
    const { speaking, hearing, visible, working } = this.sound;
    // An overlapping answer can be transcribed long after the mic goes
    // quiet. A later noise must never make that answer fresh.
    if (this.request.reply && this.early !== undefined) return this.to("tap");
    if (this.request.reply && (this.at - this.startedAt >= READ_MS
      || (this.state === "listening" && this.at - this.listeningSince >= LISTEN_MS))) return this.to("tap");
    if (this.state === "listening") {
      if (this.held && this.at - this.held.at >= LATE_SOUND_MS) return this.read(this.request, "Let me finish, then answer.");
      if (this.sealed !== undefined && this.at - this.sealed >= LATE_TRANSCRIPT_MS) return [...this.reopen(), ...this.settle()];
      return this.at - this.listeningSince >= LISTEN_MS && !hearing
        ? this.to("tap", "I didn’t hear an answer.") : [];
    }
    if (this.early !== undefined && !hearing && this.at - this.early >= LATE_TRANSCRIPT_MS) this.early = undefined;
    const words = plain(this.wanted.question).split(" ").length;
    if (!speaking && visible && !hearing && this.early === undefined
      && this.spokenMs >= words * MIN_WORD_MS
      && (this.request.reply ? matchesReply(this.request.question, this.heard) : wasReadOut(this.wanted, this.heard))) {
      this.fresh = false;
      this.sealed = this.held = undefined;
      this.listeningSince = this.at;
      return this.to("listening");
    }
    if (this.at - this.startedAt >= READ_MS * this.rounds) return this.to("tap", "I couldn’t read this one out. Use the buttons.");
    if (!this.prompted && !speaking && !working && this.at - this.quietSince >= PROMPT_MS) {
      this.prompted = true;
      this.heard = "";
      this.spokenMs = 0;
      return [{ kind: "speak", text: this.wanted.question }];
    }
    return [];
  }

  decided(ok: boolean, choice: "allow" | "decline", note?: string): ConsentEffect[] {
    if (this.state !== "deciding") return [];
    return this.to(!ok ? "closed" : choice === "allow" ? "allowed" : "declined", note);
  }

  /** Keep the exact request visible while retiring spoken confirmation. */
  requireTap(note: string): ConsentEffect[] {
    return this.open ? this.to("tap", note) : [];
  }

  /** The request changed, was answered elsewhere, or its call ended. */
  withdraw(note?: string): ConsentEffect[] {
    return this.open || this.state === "tap" ? this.to("closed", note) : [];
  }
}
