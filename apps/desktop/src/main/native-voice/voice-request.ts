import type { InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { SpokenRequest } from "./spoken-consent";

type Item = InboxReply<"item">;
export function isVoiceApproval(kind: Item["item"]["kind"]) {
  return kind === "approval" || kind === "mcp-approval";
}

export type VoiceRequestPlan =
  /** Can be read out whole, and allows one thing once. */
  | { by: "voice"; spoken: SpokenRequest; allow: string; decline?: string }
  /** Shown with its buttons. `why` says so aloud. */
  | { by: "tap"; question: string; why: string }
  /** Waits for words, not for permission. */
  | { by: "answer" };

/** One-time choices only. A label this list does not know may allow more. */
const ONCE = /^(?:yes|allow|approve|(?:yes,? )?(?:allow|approve) once)$/iu;
const RISKY = new Set(("merge delete deletes remove removes rm rmdir unlink destroy drop truncate purge wipe erase force forced reset revert clean prune gc"
  + " publish release deploy production prod sudo su doas chmod chown kill pkill killall shutdown reboot halt mkfs dd format"
  + " pay payment purchase buy transfer refund charge invoice password passwd secret secrets token tokens credential credentials keychain"
  + " eval exec base64 launchctl crontab ssh scp dangerously yolo archive main master").split(" "));
/** What speech cannot carry: substitutions, pipes, redirects, globs, quoting tricks and anything invisible. */
const UNSPEAKABLE = /[`$<>|;\\{}*?!~#^\p{C}]|\.\.|[^\x20-\x7e]|(?<!&)&(?!&)|&&&/u;
const FORCE_FLAG = /(?:^|\s)-(?:[a-zA-Z]*f[a-zA-Z]*|-force\S*|-no-verify|-hard)(?=\s|$)/u;
const MAX_WORDS = 34;
const FACTS = new Set(["Folder", "Sub-agent"]);

const count = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
const risky = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/u).some(word => RISKY.has(word) || word.startsWith("osa")) || FORCE_FLAG.test(text);
const aloud = (text: string) => text.replaceAll("&&", " and then ").replace(/\s+/gu, " ").trim();

/** How one waiting request is put to the person. Anything it does not know needs a tap. */
export function planVoiceRequest(item: Item, place: { computer: string; title: string }): VoiceRequestPlan {
  const { request, item: { kind } } = item;
  const where = `On ${aloud(place.computer)}, the thread ${aloud(place.title)}`;
  const tap = (why: string): VoiceRequestPlan => ({ by: "tap", question: `${where} is waiting on you: ${request?.title ?? item.item.title}`, why });
  if (!request) return tap("Use the to-do’s own buttons.");
  if (kind === "question" || kind === "questionnaire" || (kind === "mcp-input" && request.fields.length)) {
    return request.fields.length && !request.fields.some(({ secret }) => secret) ? { by: "answer" } : tap(request.note ?? "Answer this one on the screen.");
  }
  const allows = request.choices.filter(({ role, effect }) => role === "primary" && effect === "allow");
  const allow = allows[0];
  if (!allow || allows.length !== 1) return tap(request.note ?? "This one can’t be allowed from here.");
  if (!isVoiceApproval(kind)) return tap("This one needs a tap.");
  if (!ONCE.test(allow.label.trim())) return tap("This one allows more than one action, so it needs a tap.");
  const { sections } = request;
  if (sections.some(({ kind: section }) => section === "warning")) return tap("This one has a warning to read, so it needs a tap.");
  if (sections.some(({ kind: section }) => section === "diff")) return tap("This one changes files, so look at the changes and tap.");
  let what: string;
  let question: string;
  if (kind === "approval") {
    const [command, ...more] = sections.filter(({ kind: section }) => section === "code");
    const facts = sections.filter(({ kind: section }) => section === "fact");
    if (!command || more.length || facts.some(({ label }) => !label || !FACTS.has(label))) return tap("This one asks for more than a command, so it needs a tap.");
    what = command.text.trim();
    const folder = facts.find(({ label }) => label === "Folder")?.text.split(/[\\/]/u).filter(Boolean).at(-1);
    if (folder && UNSPEAKABLE.test(folder)) return tap("I can’t read out its folder exactly, so it needs a tap.");
    question = `${where} wants to run ${aloud(what)}${folder ? ` in the folder ${folder}` : ""}. Should I approve it, yes or no?`;
  } else {
    if (sections.some(({ kind: section, label }) => section === "fact" && label === "App")) return tap("This one controls an app, so it needs a tap.");
    const server = sections.find(({ label }) => label === "Server")?.text;
    const message = sections.filter(({ kind: section }) => section === "text").map(({ text }) => text).join(" ");
    const values = sections.filter(({ kind: section }) => section === "code").map(({ label, text }) => `${label ?? ""} ${text}`.trim());
    if (!server || !message) return tap("This one needs a tap.");
    what = [server, message, ...values].join(", ");
    question = `${where} wants to use ${what}. Should I approve it, yes or no?`;
  }
  if (!count(what) || UNSPEAKABLE.test(kind === "approval" ? what : what.replace(/[?!’“”…]/gu, ""))) return tap("I can’t read this one out exactly, so it needs a tap.");
  if (count(what) > MAX_WORDS) return tap("This one is too long to read out, so it needs a tap.");
  if (risky(what)) return tap("This one could be hard to undo, so it needs a tap.");
  return {
    by: "voice", allow: allow.id, decline: request.choices.find(({ role, effect }) => role === "decline" && effect === "decline")?.id,
    // The name of the thread is spoken, and what is allowed must be heard whole.
    spoken: { question, exact: aloud(what), again: `Approve ${aloud(what)}, yes or no?` },
  };
}
