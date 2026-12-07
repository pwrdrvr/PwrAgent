import { formatByteCount } from "../../lib/format-bytes";
import type { ThreadHandoffGitStats } from "@pwragent/shared/contracts/thread-instance-handoff";
import { formatElapsedMs } from "../../lib/format-duration";
import {
  threadHandoffBytesSent,
  threadHandoffPercent,
  threadHandoffRate,
  threadHandoffSecondsLeft,
  type ThreadHandoffTransfer,
} from "./thread-handoff-transfer";

export type ThreadHandoffStepState = "done" | "now" | "held" | "pending";

export type ThreadHandoffStep = {
  key: "summarize" | "package" | "send" | "import" | "finish";
  label: string;
  state: ThreadHandoffStepState;
  /** Mono figure at the row's end: a percent while sending, the size once sent. */
  value?: string;
};

/** A continuation handoff: a summary, then a fresh thread on the receiver. */
function isContinuation(transfer: ThreadHandoffTransfer): boolean {
  return transfer.choice.continuation !== undefined;
}

function stepLabel(transfer: ThreadHandoffTransfer, key: ThreadHandoffStep["key"]): string {
  const label = transfer.targetLabel;
  const continuation = isContinuation(transfer);
  switch (key) {
    case "summarize":
      return "Write the handoff summary";
    case "package":
      return continuation ? "Package history and changes" : "Package history";
    case "send":
      return `Send to ${label}`;
    case "import":
      return `Open the thread on ${label}`;
    case "finish":
      return continuation ? "Lock and settle here" : "Verify and archive here";
  }
}

/**
 * The rows the dialog lists. A continuation starts with the summary the
 * source's agent writes. Copy ends when the receiver has created and checked
 * the thread; Move adds the source-side check and the lock (or, on the legacy
 * history fork, the archive) as one row, since the operator sees one outcome
 * from them.
 */
export function threadHandoffSteps(transfer: ThreadHandoffTransfer): ThreadHandoffStep[] {
  const keys: ThreadHandoffStep["key"][] = isContinuation(transfer)
    ? ["summarize", "package", "send", "import"]
    : ["package", "send", "import"];
  if (transfer.choice.operation === "move") keys.push("finish");
  const current = transfer.phase === "verify" || transfer.phase === "archive" || transfer.phase === "lock"
    ? "finish"
    : transfer.phase;
  const currentIndex = keys.indexOf(current);
  const percent = threadHandoffPercent(transfer);
  const done = transfer.status === "succeeded";
  return keys.map((key, index): ThreadHandoffStep => {
    const state: ThreadHandoffStepState = done || index < currentIndex
      ? "done"
      : index === currentIndex
        ? key === "send" && transfer.link === "waiting" ? "held" : "now"
        : "pending";
    const step: ThreadHandoffStep = { key, state, label: stepLabel(transfer, key) };
    if (key === "send") {
      if (state === "done" && transfer.bytesTotal) {
        step.value = formatByteCount(transfer.bytesTotal);
      } else if ((state === "now" || state === "held") && percent !== undefined) {
        step.value = `${percent}%`;
      }
    }
    return step;
  });
}

/** How long a send waits on a running turn before it offers Stop Now. */
export const THREAD_HANDOFF_STOP_WAIT_AFTER_MS = 120_000;

/** Whether a send waiting on a running turn now offers Stop Now. */
export function threadHandoffStopWaitDue(transfer: ThreadHandoffTransfer, wallNow: number): boolean {
  return transfer.status === "running" && transfer.phase === "summarize" && transfer.summarize === "wait"
    && transfer.waitingSince !== undefined && !transfer.cancelRequested
    && wallNow - transfer.waitingSince >= THREAD_HANDOFF_STOP_WAIT_AFTER_MS;
}

function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "Bundling 2 commits and 6 changed files": what the Git bundle carries. */
export function threadHandoffBundleMeter(stats: ThreadHandoffGitStats): string {
  const files = stats.stagedFiles + stats.unstagedFiles + stats.untrackedFiles;
  const parts = [
    ...(stats.unpushedCommits ? [countOf(stats.unpushedCommits, "commit", "commits")] : []),
    ...(files ? [countOf(files, "changed file", "changed files")] : []),
  ];
  return parts.length ? `Bundling ${parts.join(" and ")}` : "Packaging the handoff summary";
}

/** What the summarize step is doing, as its meter line. */
function summarizeMeter(transfer: ThreadHandoffTransfer): string {
  const agent = transfer.agentLabel ?? "The agent";
  const state = transfer.summarize
    ?? (transfer.choice.continuation?.summaryMode === "digest" ? "digest" : "agent");
  switch (state) {
    case "wrap_up":
      return "Asking the agent to wrap up";
    case "wait":
      return "Waiting for the current turn";
    case "agent":
      return `${agent} is writing the handoff summary`;
    case "digest":
      return "Building a transcript digest";
  }
}

/** The mono line under the steps and on the card, as the update banner's meter. */
export function threadHandoffMeter(
  transfer: ThreadHandoffTransfer,
  now: { monotonic: number; wall: number },
): string {
  const label = transfer.targetLabel;
  switch (transfer.phase) {
    case "summarize":
      return summarizeMeter(transfer);
    case "package":
      if (transfer.packageStats) return threadHandoffBundleMeter(transfer.packageStats);
      return isContinuation(transfer)
        ? "Packaging the handoff summary and changes"
        : "Reading the thread's history";
    case "import":
      return transfer.choice.targetRepositoryPath
        ? `${label} is creating the thread in a new worktree`
        : `${label} is creating the thread`;
    case "verify":
    case "lock":
      if (isContinuation(transfer)) return "Checking this thread before locking it";
      return "Checking this thread's history before archiving it";
    case "archive":
      return "Checking this thread's history before archiving it";
    case "send":
      break;
  }
  if (!transfer.bytesTotal) return `Connecting to ${label}`;
  const sent = `${formatByteCount(threadHandoffBytesSent(transfer))} of ${formatByteCount(transfer.bytesTotal)}`;
  if (transfer.link === "waiting") {
    const lostAt = transfer.disconnectedAt ? Date.parse(transfer.disconnectedAt) : Number.NaN;
    return Number.isFinite(lostAt)
      ? `${sent} on ${label} · lost ${formatElapsedMs(now.wall - lostAt)} ago`
      : `${sent} on ${label}`;
  }
  const parts = [sent];
  if (transfer.resumedFromBytes) parts.push(`resumed at ${formatByteCount(transfer.resumedFromBytes)}`);
  const rate = threadHandoffRate(transfer, now.monotonic);
  if (rate && rate.bytesPerSecond > 0) parts.push(`${formatByteCount(Math.round(rate.bytesPerSecond))}/s`);
  const left = threadHandoffSecondsLeft(transfer, now.monotonic);
  if (left !== undefined && !transfer.resumedFromBytes) {
    parts.push(left < 60 ? `about ${Math.max(1, left)} s left` : `about ${Math.ceil(left / 60)} min left`);
  }
  return parts.join(" · ");
}

/** "Copying" / "Moving", for titles and the composer band. */
export function threadHandoffVerb(transfer: ThreadHandoffTransfer): string {
  return transfer.choice.operation === "move" ? "Moving" : "Copying";
}

/**
 * The card's uppercase eyebrow: the step alone. The card is a polite live
 * region and announces each step change; the percent beside it ticks and
 * stays out of the announcement.
 */
export function threadHandoffEyebrow(transfer: ThreadHandoffTransfer): string {
  if (transfer.cancelRequested) return "Cancelling";
  if (transfer.link === "waiting") return `Waiting for ${transfer.targetLabel}`;
  switch (transfer.phase) {
    case "summarize":
      return "Summarizing";
    case "package":
      return "Packaging";
    case "send":
      return "Sending";
    case "import":
      return `Opening on ${transfer.targetLabel}`;
    case "verify":
      return isContinuation(transfer) ? "Locking here" : "Archiving here";
    case "archive":
      return "Archiving here";
    case "lock":
      return "Locking here";
  }
}

/** Why Cancel is off, for its tooltip. */
export function threadHandoffCancelBlockedReason(transfer: ThreadHandoffTransfer): string | undefined {
  if (transfer.cancelable) return undefined;
  return `${transfer.targetLabel} is creating the thread. Cancelling now could leave a copy there.`;
}
