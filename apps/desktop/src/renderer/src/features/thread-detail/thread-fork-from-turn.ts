import type { BackendCapabilities } from "@pwragent/shared/contracts/backend";
import type {
  AppServerBackendKind,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { segmentedTranscriptDisplay } from "../../lib/segmented-transcript";
import type { ThreadForkTurnTarget } from "../../lib/subthread-launchpads";

export const FORK_FROM_HERE_LABEL = "Fork from here";
export const FORK_FROM_HERE_TOOLTIP =
  "Fork from here\nThe new thread keeps this reply and everything before it.";
export const FORK_WAIT_FOR_TURN_REASON = "Wait for the active turn to finish before forking";
export const FORK_REPLY_WITHOUT_TURN_REASON = "This reply has no turn to fork from";
export const FORK_IN_PROGRESS_REASON = "Wait for the current fork to finish";

/** Whether, and how far back, the selected thread's owner can fork. */
export type TurnForkAvailability = {
  scope: "any-turn" | "latest-turn";
  /** Why an earlier reply cannot fork when only the latest one can. */
  earlierReplyReason: string;
  /** Why no reply can fork right now. */
  busyReason?: string;
};

/**
 * Reads the owner's capabilities. A backend that cannot fork shows no
 * control, as `/fork` does. An owner that can fork but predates
 * `threadForkFromTurn` still forks at its tip, so its latest reply forks
 * and earlier ones say what to update.
 */
export function resolveTurnForkAvailability(params: {
  capabilities: Pick<BackendCapabilities, "forkThread" | "threadForkFromTurn"> | undefined;
  backend: AppServerBackendKind;
  providerLabel: string;
  /** The peer that owns the thread, when it is not this window's owner. */
  peerOwnerLabel?: string;
  threadBusy: boolean;
}): TurnForkAvailability | undefined {
  const { capabilities } = params;
  if (!capabilities?.forkThread) {
    return undefined;
  }
  const support = capabilities.threadForkFromTurn;
  const earlierReplyReason = !support
    ? params.peerOwnerLabel
      ? `Update PwrAgent on ${params.peerOwnerLabel} to fork from an earlier reply`
      : "Update PwrAgent to fork from an earlier reply"
    : params.backend === "codex"
      ? "Update Codex to fork from an earlier reply"
      : `${params.providerLabel} can fork only from its latest reply`;
  return {
    scope: support?.scope ?? "latest-turn",
    earlierReplyReason,
    ...(params.threadBusy ? { busyReason: FORK_WAIT_FOR_TURN_REASON } : {}),
  };
}

/**
 * What Fork from here does on one reply. Undefined: no control (not a plain
 * answer, or the answer of the turn still running). `disabledReason`: the
 * control shows dimmed and says why. Otherwise it forks, ending at
 * `target`'s turn, or at the tip when `target` is absent.
 */
export type TurnForkControl =
  | { disabledReason: string; target?: undefined }
  | { disabledReason?: undefined; target?: ThreadForkTurnTarget };

export function turnForkControlFor(
  message: AppServerThreadMessageEntry,
  availability: TurnForkAvailability | undefined,
  context: { latestAnswerId?: string; activeTurnId?: string },
): TurnForkControl | undefined {
  if (!availability || message.role !== "assistant" || message.origin) {
    return undefined;
  }
  const turnId = message.turn?.id;
  if (context.activeTurnId && turnId === context.activeTurnId) {
    return undefined;
  }
  if (availability.busyReason) {
    return { disabledReason: availability.busyReason };
  }
  // The latest reply forks the whole thread: the same history, and the one
  // fork every owner that can fork accepts.
  if (message.id === context.latestAnswerId) {
    return {};
  }
  if (availability.scope === "latest-turn") {
    return { disabledReason: availability.earlierReplyReason };
  }
  return turnId
    ? { target: { lastTurnId: turnId } }
    : { disabledReason: FORK_REPLY_WITHOUT_TURN_REASON };
}

/**
 * The reply a fork at the tip ends with: the last plain assistant answer
 * with no prompt after it. Undefined when the latest turn has no answer yet.
 * Reads newest first and stops at the latest prompt, so a paged transcript
 * is never materialized.
 */
export function latestAnswerId(entries: readonly AppServerThreadEntry[]): string | undefined {
  for (const entry of entriesNewestFirst(entries)) {
    if (entry.type !== "message") {
      continue;
    }
    if (entry.role === "user") {
      return undefined;
    }
    if (entry.role === "assistant" && !entry.origin) {
      return entry.id;
    }
  }
  return undefined;
}

function* entriesNewestFirst(
  entries: readonly AppServerThreadEntry[],
): Generator<AppServerThreadEntry> {
  const segments = segmentedTranscriptDisplay(entries);
  if (!segments) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      yield entries[index]!;
    }
    return;
  }
  for (let index = segments.tail.length - 1; index >= 0; index -= 1) {
    yield segments.tail[index]!;
  }
  const { history } = segments;
  for (let page = history.newestPage; page; page = page.olderPage) {
    const pageEntries = [...segments.entriesForPage(page)];
    for (let index = pageEntries.length - 1; index >= 0; index -= 1) {
      yield pageEntries[index]!;
    }
    if (page === history.oldestPage) {
      return;
    }
  }
}
