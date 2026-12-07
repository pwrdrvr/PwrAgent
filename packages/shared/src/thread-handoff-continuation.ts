import type { AppServerThreadMessage } from "./contracts/normalized-app-server";
import type { ThreadHandoffSummaryMode } from "./contracts/thread-instance-handoff";

/** Longest summary a continuation carries, in UTF-16 code units. */
export const THREAD_HANDOFF_SUMMARY_MAX_LENGTH = 64_000;
/** Longest transcript digest, in UTF-16 code units. */
export const THREAD_HANDOFF_DIGEST_MAX_LENGTH = 24_000;
/** Longest operator note for the next agent. */
export const THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH = 2_000;

const SUMMARY_HEADINGS = [
  "## Goal",
  "## Current state",
  "## Done so far",
  "## Next steps",
  "## Open questions and risks",
  "## Key files and commands",
] as const;

const SUMMARY_SECTIONS = SUMMARY_HEADINGS.join("\n");

/**
 * Whether a steered turn's final message actually contains a structured
 * handoff summary, rather than a normal reply that finished before the steer
 * took effect.
 */
export function looksLikeThreadHandoffSummary(text: string): boolean {
  for (const heading of SUMMARY_HEADINGS) {
    const pattern = new RegExp(`^#{1,3}\\s+${heading.slice(3).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "im");
    if (pattern.test(text)) return true;
  }
  return false;
}

/** The turn PwrAgent sends an idle source thread to get its handoff summary. */
export const THREAD_HANDOFF_SUMMARY_PROMPT = [
  "PwrAgent is moving this thread to another machine, where a fresh agent will continue it.",
  "Do not start new work and do not commit anything.",
  "Reply with a handoff summary in exactly these Markdown sections:",
  "",
  SUMMARY_SECTIONS,
  "",
  "Be specific: name files, branches, commands, and test results. Uncommitted changes travel with the thread, so describe them.",
].join("\n");

/** The steer PwrAgent sends a running source turn before it moves. */
export const THREAD_HANDOFF_WRAP_UP_STEER_TEXT = [
  "PwrAgent is moving this thread to another machine. Finish the step you are on, start nothing new, and do not commit.",
  "Then end your turn with a handoff summary in exactly these Markdown sections:",
  "",
  SUMMARY_SECTIONS,
].join("\n");

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, Math.max(0, max));
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Trims a summary and caps its length. Blank becomes undefined. */
export function boundThreadHandoffSummary(summary: string | undefined): string | undefined {
  const trimmed = summary?.trim();
  return trimmed ? clip(trimmed, THREAD_HANDOFF_SUMMARY_MAX_LENGTH) : undefined;
}

/** Trims an operator note and caps its length. Blank becomes undefined. */
export function boundThreadHandoffInstructions(instructions: string | undefined): string | undefined {
  const trimmed = instructions?.trim();
  return trimmed ? clip(trimmed, THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH) : undefined;
}

type DigestMessage = Pick<AppServerThreadMessage, "role" | "text">;

/** How much of the transcript a digest keeps, before the length budget. */
export const THREAD_HANDOFF_DIGEST_LIMITS = {
  /** The first request, which usually states the task. */
  firstRequestLength: 4_000,
  recentUserMessages: 6,
  recentAssistantMessages: 3,
  messageLength: 4_000,
} as const;

/**
 * A summary built without a model: the first request, then the latest user
 * and assistant messages in transcript order. Older recent messages go first
 * when the budget runs out, so the newest state always survives. Never longer
 * than `maxLength`.
 */
export function distillThreadTranscript(
  messages: readonly DigestMessage[],
  maxLength: number = THREAD_HANDOFF_DIGEST_MAX_LENGTH,
): string {
  const limits = THREAD_HANDOFF_DIGEST_LIMITS;
  let first: { index: number; role: "user"; text: string } | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "user") continue;
    const text = message.text.trim();
    if (text.length > 0) {
      first = { index, role: "user", text };
      break;
    }
  }
  const recentUser: { index: number; role: "user"; text: string }[] = [];
  const recentAssistant: { index: number; role: "assistant"; text: string }[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (recentUser.length >= limits.recentUserMessages && recentAssistant.length >= limits.recentAssistantMessages) {
      break;
    }
    const message = messages[index]!;
    if (message.role === "user") {
      if (recentUser.length >= limits.recentUserMessages || (first && index === first.index)) continue;
      const text = message.text.trim();
      if (text.length > 0) recentUser.push({ index, role: "user", text });
    } else if (message.role === "assistant") {
      if (recentAssistant.length >= limits.recentAssistantMessages) continue;
      const text = message.text.trim();
      if (text.length > 0) recentAssistant.push({ index, role: "assistant", text });
    }
  }
  if (!first && recentUser.length === 0 && recentAssistant.length === 0) {
    return clip("The source thread has no messages.", maxLength);
  }
  const recent = [...recentUser, ...recentAssistant].sort((a, b) => a.index - b.index);
  const header = "Transcript digest (PwrAgent condensed the source thread; no agent summary was written).";
  const firstBlock = first
    ? `## First request\n\n${clip(first.text, limits.firstRequestLength)}`
    : undefined;
  const blocks = recent.map((message) =>
    `### ${message.role === "user" ? "User" : "Agent"}\n\n${clip(message.text, limits.messageLength)}`);
  const assemble = (kept: readonly string[]): string => [
    header,
    ...(firstBlock ? [firstBlock] : []),
    ...(kept.length ? ["## Latest messages", ...kept] : []),
  ].join("\n\n");
  let kept = blocks;
  let text = assemble(kept);
  while (text.length > maxLength && kept.length > 1) {
    kept = kept.slice(1);
    text = assemble(kept);
  }
  return clip(text, maxLength);
}

/**
 * The continuation's first prompt: what happened, the operator's note, and
 * the summary. The receiver sends it as the new thread's first turn.
 */
export function buildThreadHandoffContinuationPrompt(params: {
  sourceMachine: string;
  sourceBackendLabel: string;
  summary: string;
  summarySource: ThreadHandoffSummaryMode;
  branch?: string;
  carriesWorkspace: boolean;
  instructions?: string;
}): string {
  const branch = params.branch ? ` on branch ${params.branch}` : "";
  const workspace = params.carriesWorkspace
    ? `Its uncommitted and unpushed work is already in this workspace${branch}. `
    : "";
  const instructions = boundThreadHandoffInstructions(params.instructions);
  return [
    `This thread was moved here from ${params.sourceMachine} by PwrAgent. ${workspace}Take it over: read the handoff summary below, check the workspace state yourself, then continue with the next steps. Do not redo finished work.`,
    ...(instructions ? [`Instructions from the operator:\n\n${instructions}`] : []),
    `<handoff-summary source="${params.summarySource}" from="${params.sourceBackendLabel}">\n${params.summary}\n</handoff-summary>`,
  ].join("\n\n");
}

/** The note a moved thread's lock shows, also in its refusal message. */
export function buildMovedThreadLockNote(machine: string, title: string | undefined): string {
  return title?.trim()
    ? `Moved to ${machine}. Continue in “${title.trim()}” there.`
    : `Moved to ${machine}. Continue there.`;
}
