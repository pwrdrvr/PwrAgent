import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";

/** Where a fork's copy of the transcript ends, as `ForkThreadRequest` names it. */
export type ClaudeForkBoundary = {
  /** Keep this turn and every earlier one. */
  lastTurnId?: string;
  /** Keep every turn before this one. */
  beforeTurnId?: string;
};

/**
 * Where a fork that ends at a turn cuts its source's transcript: `index` is
 * the first entry the fork leaves out, and `prompt` is the first prompt it
 * leaves out, whose turn Claude's session resumes before. Undefined when the
 * fork keeps everything: no boundary, or `lastTurnId` is the last turn.
 *
 * A steer is a user message inside its turn, so it never starts a cut; the
 * cut after `lastTurnId` is the first user message past that turn's last
 * entry.
 */
export function claudeForkCut(
  entries: readonly AppServerThreadEntry[],
  boundary: ClaudeForkBoundary,
): { index: number; prompt: AppServerThreadMessageEntry } | undefined {
  const lastTurnId = boundary.lastTurnId?.trim();
  const beforeTurnId = boundary.beforeTurnId?.trim();
  if (lastTurnId && beforeTurnId) {
    throw new Error("A fork cannot end both at a turn and before one.");
  }
  if (lastTurnId) {
    const last = entries.findLastIndex((entry) => entry.turn?.id === lastTurnId);
    if (last < 0) {
      throw new Error("This thread does not have the turn to fork from.");
    }
    for (let index = last + 1; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (isUserMessage(entry)) {
        return { index, prompt: entry };
      }
    }
    return undefined;
  }
  if (beforeTurnId) {
    const index = entries.findIndex((entry) => entry.turn?.id === beforeTurnId);
    const prompt = entries.find(
      (entry): entry is AppServerThreadMessageEntry =>
        isUserMessage(entry) && entry.turn?.id === beforeTurnId,
    );
    if (index < 0 || !prompt) {
      throw new Error("This thread does not have the turn to fork before.");
    }
    return { index, prompt };
  }
  return undefined;
}

function isUserMessage(entry: AppServerThreadEntry): entry is AppServerThreadMessageEntry {
  return entry.type === "message" && entry.role === "user";
}
