import {
  THREAD_DEPENDENCY_CI_RUN_OUTCOMES, THREAD_DEPENDENCY_CONDITION_PHRASES, threadDependencyCiRunPhrase,
} from "./thread-dependencies";
import { parseThreadUrl, type ThreadLinkRef } from "./thread-link";

export const THREAD_STACK_NOTICE_INTRO = "PwrAgent moved a stack layer";

export type StackNotice = {
  opId: string;
  kind: "restack" | "sync" | "add_branch" | "adopt" | "remove" | "undo";
  stack: string;
  by: { threadId: string; actor: "agent" | "operator" | "automation" };
  branch: string;
  from: string | null;
  to: string | null;
  parent?: string;
  position?: [number, number];
  changedFiles: string[];
  proof?: { patchIdsMatch: true; dropped: string[] };
  below?: { branch: string; added: number; removed: number; files: string[] }[];
  staleReads?: string[];
  worktree?: { followed: "reset --keep" | "not checked out"; keptDirty?: string[] };
  interruptedBy?: "operator";
  completion?: { child?: string; provisioningAbandoned?: boolean; provisioningIssue?: string };
  undo: string;
};

export function formatStackNotice(notice: StackNotice): string {
  const short = (sha: string | null) => sha?.slice(0, 12) ?? "absent";
  if (notice.completion?.provisioningIssue) return notice.completion.provisioningIssue;
  if (notice.completion) return [
    `PwrAgent completed a stack operation: ${notice.kind} (${notice.opId}).`,
    ...(notice.completion.child ? [`Created layer thread ${notice.completion.child}.`] : []),
    ...(notice.completion.provisioningAbandoned ? ["Child provisioning was abandoned. The Git changes remain applied."] : []),
    ...(notice.kind !== "undo" ? [`Undo receipt: ${notice.undo}.`] : []),
  ].join("\n");
  return [
    `${THREAD_STACK_NOTICE_INTRO}: ${notice.branch} (${notice.stack})`,
    `${notice.kind}: ${short(notice.from)} → ${short(notice.to)}${notice.parent ? ` on ${notice.parent}` : ""}.`,
    ...(notice.changedFiles.length ? [`Files touched: ${notice.changedFiles.map((file) => JSON.stringify(file)).join(", ")}.`] : []),
    ...(notice.below ?? []).map(({ branch, added, removed, files }) =>
      `Lower layer ${branch}: +${added} / −${removed}. ${files.map((file) => JSON.stringify(file)).join(", ")}`),
    ...(notice.proof ? [`Patch IDs match. Dropped commits: ${notice.proof.dropped.map(short).join(", ") || "none"}.`] : []),
    ...(notice.worktree ? [`Worktree: ${notice.worktree.followed}. Retained edits: ${notice.worktree.keptDirty?.map((file) => JSON.stringify(file)).join(", ") || (notice.worktree.keptDirty ? "none" : "unavailable")}.`] : []),
    ...(notice.interruptedBy ? ["The operator interrupted the layer's active turn."] : []),
    `Undo receipt: ${notice.undo}.`,
    "Call plan_stack_operation instead of rebasing this branch by hand.",
    notice.staleReads?.length
      ? `Reread ${notice.staleReads.map((file) => JSON.stringify(file)).join(", ")} before relying on earlier reads.`
      : "Reread any changed files you previously inspected before relying on earlier reads.",
  ].join("\n");
}

export const THREAD_DEPENDENCY_NOTICE_INTRO = "PwrAgent: another thread waits until this thread's work is marked done. A finished turn does not count.";

/** One `marked_done` wait that names the notified thread. */
export type DependencyPrerequisiteNoticeWait = {
  /** The waiting thread. */
  backend: string;
  threadId: string;
  title?: string;
  dependencyId: string;
  /** Its `marked_done` conditions naming the notified thread. */
  conditionIndexes: number[];
  /** The waiting thread's owner, when it is a connected peer. */
  instanceId?: string;
};

/**
 * The one notice a `marked_done` prerequisite thread receives when it goes
 * idle without marking done a wait that names it. Its own context then says
 * the wait exists, so it does not depend on the thread loading the
 * dependency tool's description. Every line costs the thread a replay, so
 * the notice is short, names the exact call, asks for the brief answer, and
 * asks for a one-sentence reply.
 */
export function buildDependencyPrerequisiteNotice(waits: readonly DependencyPrerequisiteNoticeWait[]): string {
  const lines = waits.flatMap((wait) => wait.conditionIndexes.map((conditionIndex) => {
    const call = {
      action: "mark_done", backend: wait.backend, threadId: wait.threadId, dependencyId: wait.dependencyId, conditionIndex,
      ...wait.instanceId ? { federationTarget: { scope: "remote", instanceId: wait.instanceId } } : {},
      brief: true, note: "<what finished>",
    };
    const name = wait.title ? `${JSON.stringify(wait.title)} (${wait.backend} thread ${wait.threadId})` : `${wait.backend} thread ${wait.threadId}`;
    return `- ${name}: manage_thread_dependencies ${JSON.stringify(call)}`;
  }));
  return [
    THREAD_DEPENDENCY_NOTICE_INTRO,
    ...lines,
    "If that work is finished, make the call with a short note, then end your turn with one sentence."
      + " If it is not, keep working and make the call when it is. Do not call it only to acknowledge this notice.",
    "Waiting on something first? Use the same call with action \"hold\" and a note on what you wait for,"
      + " plus blockedOn \"operator\" if only the operator can act. A turn ending with neither call leaves the waiting thread blind.",
  ].join("\n");
}

/*
 * PwrAgent writes two transcript messages for another model to read: the
 * Continue-after prompt that resumes a thread when its dependency fires, and
 * the Thread-delivery breadcrumb a sender keeps for a message it sent to
 * another thread. The transcript collapses both to a one-line summary, so the
 * main process builds them from the constants here and the renderer parses
 * them with the functions here. Parsing the text, rather than adding origin
 * fields, also summarizes messages written before this existed and messages
 * served by an older federated owner.
 */

export const THREAD_DEPENDENCY_PROMPT_INTRO = "PwrAgent resumed this thread because ";
export const THREAD_DEPENDENCY_PROMPT_ANY_MET = "one of its prerequisites was met";
export const THREAD_DEPENDENCY_PROMPT_FAILED = "a prerequisite failed";
export const THREAD_DEPENDENCY_PROMPT_COALESCED_SUFFIX =
  " dependencies were ready together (coalesced into one turn)";
export const THREAD_DEPENDENCY_PROMPT_PLAN_LEAD =
  "Do what was planned when this dependency was registered:";
export const THREAD_DEPENDENCY_PROMPT_UNSTARTED_PLAN_LEAD =
  "The work planned for success, not to start now:";

const RESOURCE_VERIFICATION = "Before using the resource, verify the current grant with resource_checkout_status for resource ";
const REQUEST_KEY_SEPARATOR = " and request key ";

export function buildResourceCheckoutVerification(checkout: { resourceId: string; requestKey: string }): string {
  return `${RESOURCE_VERIFICATION}${JSON.stringify(checkout.resourceId)}${REQUEST_KEY_SEPARATOR}${JSON.stringify(checkout.requestKey)}.`;
}

export type TranscriptResourceCheckout = {
  resourceId?: string;
  requestKey?: string;
  name: string;
  detail: string;
  allocation?: { id: string; generation: number; epoch: number };
};

function parseResourceCheckout(lines: string[], evidence: string[]): TranscriptResourceCheckout | undefined {
  // The owner appends this pair AFTER the free-form continuation. A plan
  // can itself quote another grant, including its entire verification line.
  if (evidence.length !== 1) return undefined;
  let end = lines.length - 1;
  while (end > 0 && !lines[end]?.trim()) end--;
  const footer = lines[end];
  if (footer?.startsWith("Dependency ") && !footer.endsWith(" (resource_checkout).")) return undefined;
  const grant = /^("(?:[^"\\]|\\.)*") is granted: (.*)$/.exec(evidence[0]!);
  if (!grant) return undefined;
  // Only the owner's final instruction can identify a resource. When it
  // is missing, the evidence still identifies an older checkout message.
  const verification = lines[end - 1];
  const fields = footer?.endsWith(" (resource_checkout).") && verification?.startsWith(RESOURCE_VERIFICATION)
    ? /^("(?:[^"\\]|\\.)*") and request key ("(?:[^"\\]|\\.)*")\.$/.exec(verification.slice(RESOURCE_VERIFICATION.length))
    : undefined;
  try {
    const resourceId: string | undefined = fields ? JSON.parse(fields[1]!) : undefined;
    const requestKey: string | undefined = fields ? JSON.parse(fields[2]!) : undefined;
    const identified = resourceId && resourceId.length <= 160 && requestKey && requestKey.length <= 160;
    const name = JSON.parse(grant[1]!) as string;
    const detail = grant[2]!;
    const allocation = /^Allocation ([^,]+), generation (\d+), authority epoch (\d+)\.(?: |$)/.exec(detail);
    return {
      ...(identified ? { resourceId, requestKey } : {}),
      detail,
      name: name && name !== "Resource checkout" ? name : identified ? resourceId : "Resource checkout",
      ...(allocation ? { allocation: {
        id: allocation[1]!, generation: Number(allocation[2]), epoch: Number(allocation[3]),
      } } : {}),
    };
  } catch {
    return undefined;
  }
}

export type ThreadDependencyPromptSummary = {
  outcome: "success" | "failure";
  /** `"Foundation" passes CI`, or a count when several prerequisites are listed. */
  summary: string;
  resourceCheckout?: TranscriptResourceCheckout;
  /** First line of the registered continuation, when there is one. */
  plan?: string;
};

export function summarizeThreadDependencyPrompt(
  text: string,
): ThreadDependencyPromptSummary | undefined {
  const lines = text.split(/\r?\n/);
  const intro = lines[0] ?? "";
  if (!intro.startsWith(THREAD_DEPENDENCY_PROMPT_INTRO)) return undefined;
  const reason = intro.slice(THREAD_DEPENDENCY_PROMPT_INTRO.length);
  const coalescedMatch = /^(\d+) dependencies were ready together/.exec(reason);
  if (coalescedMatch) {
    const count = Number(coalescedMatch[1]);
    const failedHeaderSuffix = `. [failed] ${THREAD_DEPENDENCY_PROMPT_FAILED}:`;
    const failedIndices = new Set<number>();
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index - 1] !== "") continue;
      const line = lines[index]!;
      if (!line.endsWith(failedHeaderSuffix)) continue;
      const prefix = line.slice(0, line.length - failedHeaderSuffix.length);
      if (!/^\d+$/.test(prefix)) continue;
      const sectionIndex = Number(prefix);
      if (sectionIndex >= 1 && sectionIndex <= count) failedIndices.add(sectionIndex);
    }
    const failedCount = failedIndices.size;
    const outcome = failedCount > 0 ? "failure" : "success";
    const planIndex = lines.findIndex(
      (line) => line === THREAD_DEPENDENCY_PROMPT_PLAN_LEAD || line === THREAD_DEPENDENCY_PROMPT_UNSTARTED_PLAN_LEAD,
    );
    const plan = planIndex >= 0 ? lines[planIndex + 1]?.trim() : undefined;
    return {
      outcome,
      summary: failedCount > 0
        ? `${count} dependencies ready (${failedCount} failed)`
        : `${count} dependencies ready together`,
      ...(plan ? { plan } : {}),
    };
  }
  const outcome = reason.startsWith(THREAD_DEPENDENCY_PROMPT_FAILED)
    ? "failure"
    : "success";
  const evidence: string[] = [];
  for (let index = 1; lines[index]?.startsWith("- "); index += 1) {
    evidence.push(lines[index]!.slice(2));
  }
  const planLead = outcome === "success"
    ? THREAD_DEPENDENCY_PROMPT_PLAN_LEAD
    : THREAD_DEPENDENCY_PROMPT_UNSTARTED_PLAN_LEAD;
  const planIndex = lines.indexOf(planLead);
  const plan = planIndex >= 0 ? lines[planIndex + 1]?.trim() : undefined;
  const resourceCheckout = parseResourceCheckout(lines, evidence);
  return {
    outcome,
    ...(resourceCheckout ? { resourceCheckout } : {}),
    summary: dependencySummary(outcome, evidence, reason.startsWith(THREAD_DEPENDENCY_PROMPT_ANY_MET)),
    ...(plan ? { plan } : {}),
  };
}

function dependencySummary(
  outcome: ThreadDependencyPromptSummary["outcome"],
  evidence: string[],
  anyMode: boolean,
): string {
  if (evidence.length === 1) {
    const entry = splitEvidence(evidence[0]!);
    if (!entry) return evidence[0]!;
    return outcome === "success"
      ? entry.condition
      : `${entry.condition} — ${entry.reason}`;
  }
  if (outcome === "failure") return "A prerequisite failed";
  if (evidence.length === 0) return "Prerequisites met";
  return anyMode
    ? `One of ${evidence.length} prerequisites met`
    : `${evidence.length} prerequisites met`;
}

/**
 * Every phrase a prompt's evidence line can carry: each condition's, plus a
 * CI run's for each choice of outcomes. Longest first, so a CI run's full
 * phrase wins over one of its parts.
 */
const DEPENDENCY_PROMPT_PHRASES: readonly string[] = [
  ...new Set([
    ...Object.values(THREAD_DEPENDENCY_CONDITION_PHRASES),
    ...Array.from({ length: (1 << THREAD_DEPENDENCY_CI_RUN_OUTCOMES.length) - 1 }, (_, mask) =>
      threadDependencyCiRunPhrase({ on: THREAD_DEPENDENCY_CI_RUN_OUTCOMES.filter((_, bit) => ((mask + 1) >> bit) & 1) })),
  ]),
].sort((left, right) => right.length - left.length);

/** `"Name" passes CI: CI failed; PR: …` → condition and reason. */
function splitEvidence(line: string): { condition: string; reason: string } | undefined {
  // The name is a quoted title or `Thread <id>`. Find where it ends before
  // looking for the phrase, so a title that contains a phrase cannot match.
  const nameEnd = line.startsWith("\"")
    ? line.indexOf("\" ", 1) + 1
    : line.startsWith("Thread ") ? line.indexOf(" ", "Thread ".length) : -1;
  if (nameEnd <= 0) return undefined;
  for (const phrase of DEPENDENCY_PROMPT_PHRASES) {
    const marker = ` ${phrase}: `;
    const index = line.indexOf(marker, nameEnd);
    if (index === nameEnd) {
      const rest = line.slice(index + marker.length);
      return {
        condition: line.slice(0, index + marker.length - 2),
        reason: rest.split("; ")[0]!,
      };
    }
  }
  return undefined;
}

export const THREAD_CORRESPONDENCE_STATES = [
  "sending", "queued", "started", "failed", "cancelled", "held",
] as const;
export type ThreadCorrespondenceState = (typeof THREAD_CORRESPONDENCE_STATES)[number];

export const THREAD_CORRESPONDENCE_STATE_LABELS: Readonly<Record<ThreadCorrespondenceState, string>> = {
  sending: "Send outcome unknown",
  queued: "Queued (last confirmed)",
  started: "Receiving thread started work",
  failed: "Failed to send",
  cancelled: "Cancelled",
  held: "Held for retry",
};

/** First line of a delivery breadcrumb. `destinationLink` is a thread Markdown link. */
export function buildThreadCorrespondenceHeading(
  destinationLink: string,
  state: ThreadCorrespondenceState,
): string {
  return `**Message to ${destinationLink}** · ${THREAD_CORRESPONDENCE_STATE_LABELS[state]}`;
}

export type ParsedThreadCorrespondenceMessage = {
  destination?: ThreadLinkRef & { title?: string };
  state?: ThreadCorrespondenceState;
  heading: string;
  /** The message as sent, without the heading. */
  body: string;
};

const CORRESPONDENCE_HEADING = /^\*\*Message to (.*)\*\* · (.+)$/;
const MARKDOWN_LINK = /^\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)$/;

export function parseThreadCorrespondenceMessage(
  text: string,
): ParsedThreadCorrespondenceMessage | undefined {
  const newline = text.indexOf("\n");
  const heading = newline < 0 ? text : text.slice(0, newline);
  const match = CORRESPONDENCE_HEADING.exec(heading);
  if (!match) return undefined;
  const link = MARKDOWN_LINK.exec(match[1]!);
  const ref = link ? parseThreadUrl(link[2]!) : undefined;
  const title = link?.[1]!.replace(/\\(.)/g, "$1").trim();
  const state = THREAD_CORRESPONDENCE_STATES.find(
    (candidate) => THREAD_CORRESPONDENCE_STATE_LABELS[candidate] === match[2],
  );
  return {
    heading,
    body: newline < 0 ? "" : text.slice(newline + 1).replace(/^\n/, ""),
    ...(ref ? { destination: { ...ref, ...(title ? { title } : {}) } } : {}),
    ...(state ? { state } : {}),
  };
}

/** One display line, bounded by Unicode code points without cutting a surrogate pair. */
export function threadNotificationSnippet(text: string, limit = 240): string {
  const points = Array.from(text.replace(/\s+/gu, " ").trim());
  return points.length <= limit ? points.join("") : `${points.slice(0, limit - 1).join("")}…`;
}
