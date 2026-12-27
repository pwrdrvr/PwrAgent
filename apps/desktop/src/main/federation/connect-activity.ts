import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type {
  AppServerItemTimes, AppServerThreadActivityStatus, AppServerThreadEntry, AppServerThreadMessage, AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { firstPartId, type HistoryMarks, type StepCount } from "./connect-history";
import { boundedText } from "./connect-inventory";
import type { LiveStep, LiveText } from "./connect-live";

type Step = AppServerItemTimes & {
  id: string;
  kind: "thinking" | "read" | "write" | "command";
  status?: AppServerThreadActivityStatus;
  label: () => string;
  text: () => string | undefined;
};
/** How a page and a push name the author of a live row. */
export const liveAuthor = {
  message: { role: "assistant", origin: "local" }, thinking: { role: "tool", origin: "thinking" },
} as const;

const maxRows = 200, maxLatest = 5, listBytes = 48 * 1024;

/** When a person sent a message, or when its author finished writing it. */
function writtenAt(message: AppServerThreadMessage) {
  const at = message.role === "user" ? message.createdAt ?? message.startedAtMs
    : message.completedAtMs ?? message.createdAt ?? message.startedAtMs;
  return moment(at);
}

function moment(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(Math.round(value)) && value > 0 ? Math.round(value) : undefined;
}

/** One entry's steps, oldest first. A notice or a usage line is not a step. */
function stepsOf(entry: AppServerThreadEntry): Step[] {
  if (entry.type === "reasoning") {
    const text = () => [...entry.summary, ...entry.content].join("\n\n").trim();
    return [{
      id: entry.id, kind: "thinking", status: entry.status ?? "completed",
      startedAtMs: entry.startedAtMs ?? entry.createdAt, completedAtMs: entry.completedAtMs ?? entry.completedAt,
      label: () => "Thinking", text,
    }];
  }
  if (entry.type !== "activity" || entry.hookPrompt) return [];
  return entry.details.map(detail => ({
    id: detail.id, kind: detail.kind, status: detail.status ?? entry.status,
    startedAtMs: detail.startedAtMs ?? (entry.details.length === 1 ? entry.startedAtMs ?? entry.createdAt : undefined),
    completedAtMs: detail.completedAtMs ?? (entry.details.length === 1 ? entry.completedAtMs : undefined),
    label: () => detail.label,
    text: () => detail.command
      ? [detail.command.displayCommand, detail.command.output].filter(Boolean).join("\n\n") || undefined
      : detail.markdown,
  }));
}

function count(steps: readonly Step[]): StepCount | undefined {
  if (!steps.length) return;
  let failed = 0, start: number | undefined, end: number | undefined, running = false;
  for (const step of steps) {
    if (step.status === "failed") failed++;
    if (step.status === "in_progress") running = true;
    const began = moment(step.startedAtMs), ended = moment(step.completedAtMs);
    if (began !== undefined) start = Math.min(start ?? began, began);
    if (ended !== undefined) end = Math.max(end ?? ended, ended);
  }
  return { count: steps.length, failed: failed || undefined, start, end: running ? undefined : end };
}

/** Visit each message with the steps between it and the one before it. */
function visit(entries: readonly AppServerThreadEntry[], message: (id: string, before: Step[]) => void) {
  let steps: Step[] = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      message(entry.id, steps);
      steps = [];
    } else for (const step of stepsOf(entry)) steps.push(step);
  }
  return steps;
}

const wireStepCount = (steps: StepCount) => tuple(steps.count, steps.failed, steps.start, steps.end);
function wireStep(step: Step, full: boolean) {
  const text = full ? step.text()?.trim() : undefined;
  return tuple(step.kind, boundedText(step.label().replace(/\s+/g, " ").trim(), 160), step.status,
    moment(step.startedAtMs), moment(step.completedAtMs), text ? boundedText(text, 2000) : undefined);
}

/**
 * The newest page of a thread as its running turn has it now. The provider's
 * history can hold any part of the text that is still being written. The
 * phone gets the rest pushed, so the page must hold exactly what was sent.
 * A message that history does not list goes before the text that follows it.
 */
export function withLive(replay: AppServerThreadReplay, live: LiveText | undefined, before?: LiveText): AppServerThreadReplay {
  if (live?.kind !== "message") return replay;
  const known = replay.messages.findLastIndex(({ id }) => id === live.item);
  // A longer text means that the message is complete, and its end is on the way.
  if (known >= 0 && replay.messages[known]!.text.length > live.text.length) return replay;
  const message: AppServerThreadMessage = { ...replay.messages[known], id: live.item, role: "assistant", text: live.text };
  if (known >= 0) return { ...replay, messages: replay.messages.with(known, message) };
  const insert = <T extends { id: string }>(rows: readonly T[], row: T) => {
    const next = before ? rows.findLastIndex(({ id }) => id === before.item) : -1;
    return rows.toSpliced(next < 0 ? rows.length : next, 0, row);
  };
  return { ...replay, messages: insert(replay.messages, message), entries: insert(replay.entries, { ...message, type: "message" }) };
}

/** What a page says about its messages, and what follows the newest one. */
export function threadActivity(replay: AppServerThreadReplay, live: LiveText | undefined, running: readonly LiveStep[], working: boolean) {
  const steps = new Map<string, StepCount>();
  const tail = visit(replay.entries, (id, before) => {
    const counted = count(before);
    if (counted) steps.set(id, counted);
  }).filter(step => step.kind !== "thinking" || step.status !== "in_progress" || live?.kind !== "thinking");
  // Some providers list a call only once it ends. Its start was announced.
  const known = new Set(tail.map(({ id }) => id));
  if (working && !tail.some(({ kind, status }) => kind !== "thinking" && status === "in_progress")) {
    for (const { id, label, start } of running) {
      if (!known.has(id)) tail.push({ id, kind: "command", status: "in_progress", startedAtMs: start, label: () => label, text: () => undefined });
    }
  }
  const marks: HistoryMarks = { at: writtenAt, steps: id => steps.get(id) };
  const turn = replay.entries.findLast(entry => entry.type !== "plan" && entry.type !== "review" && entry.turn?.status === "in_progress");
  const since = !working ? undefined
    : moment(turn && "turn" in turn ? turn.turn?.startedAt : undefined)
      ?? moment(replay.messages.findLast(({ role }) => role === "user")?.createdAt);
  return {
    marks,
    /** The messages whose steps a phone can ask for. */
    ids: [...steps.keys()].map(firstPartId),
    /** The page's own field, cut to the bytes that its messages left. */
    wire(bytes: number): Map<number, DetCbor> | undefined {
      const counted = count(tail);
      if (!counted && since === undefined) return;
      const latest: Map<number, DetCbor>[] = [];
      if (working) for (const step of tail.slice(-maxLatest).reverse()) {
        const row = wireStep(step, false);
        bytes -= encodeCbor(row).length;
        if (bytes < 0) break;
        latest.unshift(row);
      }
      return tuple(since, counted && wireStepCount(counted), latest.length ? latest : undefined);
    },
  };
}

/** The steps before one message, newest kept first when they are too many for a reply. */
export function stepsBefore(replay: AppServerThreadReplay, part: string) {
  let found: Step[] | undefined;
  visit(replay.entries, (id, before) => { if (firstPartId(id) === part) found = before; });
  if (!found) return;
  const rows: Map<number, DetCbor>[] = [];
  let left = listBytes;
  for (const step of found.slice(-maxRows).reverse()) {
    const row = wireStep(step, true);
    left -= encodeCbor(row).length;
    if (left < 0) break;
    rows.unshift(row);
  }
  return tuple(rows, found.length - rows.length || undefined);
}
