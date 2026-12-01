import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";

export const ACP_WORKSPACE_HISTORY_URI = "pwragent://workspace/history";
export const ACP_WORKSPACE_HANDOFF_RECORD = "pwragent_workspace_handoff";
const MAX_CONTEXT_CHARACTERS = 24_000;

export function acpWorkspaceHistory<T extends { update: Record<string, unknown> }>(
  records: T[],
  agentSessionId: string | undefined,
): { current: T[]; previous?: AppServerThreadReplay } {
  const segments: AppServerThreadReplay[] = [];
  let expectedSession = agentSessionId;
  let boundary = -1;
  for (let index = records.length - 1; index >= 0 && expectedSession; index -= 1) {
    const { update } = records[index];
    if (update.kind !== ACP_WORKSPACE_HANDOFF_RECORD || update.agentSessionId !== expectedSession) continue;
    if (boundary === -1) boundary = index;
    segments.push(update.replay as AppServerThreadReplay);
    expectedSession = typeof update.previousAgentSessionId === "string" ? update.previousAgentSessionId : undefined;
  }
  if (boundary === -1) return { current: records };
  const latest = segments[0];
  segments.reverse();
  return {
    current: records.slice(boundary + 1),
    previous: {
      ...latest,
      entries: segments.flatMap(({ entries }) => entries),
      messages: segments.flatMap(({ messages }) => messages),
      lastUserMessage: segments.findLast(({ lastUserMessage }) => lastUserMessage)?.lastUserMessage,
      lastAssistantMessage: segments.findLast(({ lastAssistantMessage }) => lastAssistantMessage)?.lastAssistantMessage,
    },
  };
}

export function prependAcpWorkspaceHistory(
  previous: AppServerThreadReplay | undefined,
  current: AppServerThreadReplay,
): AppServerThreadReplay {
  if (!previous) return current;
  return {
    ...current,
    entries: [...previous.entries, ...current.entries],
    messages: [...previous.messages, ...current.messages],
    lastUserMessage: current.lastUserMessage ?? previous.lastUserMessage,
    lastAssistantMessage: current.lastAssistantMessage ?? previous.lastAssistantMessage,
  };
}

/** Restore a frozen report's position relative to the reproduced provider
 * rows. The caller must still validate the complete, ordered result. */
export function archivedAcpSyntheticPositions(
  archived: AppServerThreadReplay,
  replay: AppServerThreadReplay,
  synthetic: AppServerThreadReplay,
): Map<string, string | null> {
  const positions = new Map<string, string | null>();
  if (synthetic.entries.length === 0) return positions;
  const syntheticIds = new Set(synthetic.entries.map(({ id }) => id));
  let providerIndex = -1;
  for (const entry of archived.entries) {
    if (!syntheticIds.has(entry.id)) {
      providerIndex += 1;
      continue;
    }
    const preceding = replay.entries[providerIndex];
    if (preceding) positions.set(entry.id, `${preceding.type}:${preceding.id}`);
    else if (providerIndex === -1) positions.set(entry.id, null);
  }
  // Reports delivered while archived extend the frozen transcript, even
  // if its final provider timestamp is later than their receipt time.
  const last = replay.entries.at(-1);
  const end = last ? `${last.type}:${last.id}` : null;
  for (const { id } of synthetic.entries) {
    if (!positions.has(id)) positions.set(id, end);
  }
  return positions;
}

/** Place local reports by receipt time or their verified archive position. */
export function mergeAcpSyntheticHistory(
  replay: AppServerThreadReplay,
  synthetic: AppServerThreadReplay,
  positions?: ReadonlyMap<string, string | null>,
): AppServerThreadReplay {
  if (synthetic.entries.length === 0 && synthetic.messages.length === 0) return replay;
  const entryPositions = new Map<string, number>();
  const messagePositions = new Map<string, number>();
  if (positions?.size && synthetic.entries.length > 0) {
    const anchors = new Map<string | null, { entry: number; message: number }>();
    const wanted = new Set(positions.values());
    anchors.set(null, { entry: 0, message: 0 });
    let message = 0;
    replay.entries.forEach((entry, index) => {
      if (entry.type === "message" && replay.messages[message]?.id === entry.id) message += 1;
      const key = `${entry.type}:${entry.id}`;
      if (wanted.has(key)) anchors.set(key, { entry: index + 1, message });
    });
    for (const [id, key] of positions) {
      const anchor = anchors.get(key);
      if (anchor) {
        entryPositions.set(id, anchor.entry);
        messagePositions.set(id, anchor.message);
      }
    }
  }
  const entries = insertSyntheticEntries(replay.entries, synthetic.entries, entryPositions);
  const messages = insertSyntheticEntries(replay.messages, synthetic.messages, messagePositions);
  if (entries === replay.entries && messages === replay.messages) return replay;
  return {
    ...replay,
    entries,
    messages,
    lastUserMessage: messages.findLast(({ role }) => role === "user")?.text ?? replay.lastUserMessage,
    lastAssistantMessage: messages.findLast(({ role }) => role === "assistant")?.text ?? replay.lastAssistantMessage,
  };
}

function insertSyntheticEntries<T extends { id: string; createdAt?: number }>(
  entries: T[], synthetic: T[], positions: ReadonlyMap<string, number>,
): T[] {
  if (synthetic.length === 0) return entries;
  const ids = new Set(entries.map(({ id }) => id));
  const positioned = new Map<number, T[]>();
  const timed: Array<{ at: number; entry: T }> = [];
  const untimed: T[] = [];
  if (positions.size > 0) {
    const syntheticById = new Map(synthetic.map((entry) => [entry.id, entry]));
    for (const [id, position] of positions) {
      const entry = syntheticById.get(id);
      if (!entry || ids.has(id)) continue;
      const bucket = positioned.get(position);
      if (bucket) bucket.push(entry);
      else positioned.set(position, [entry]);
    }
  }
  for (const entry of synthetic) {
    if (ids.has(entry.id) || positions.has(entry.id)) continue;
    if (typeof entry.createdAt === "number") {
      timed.push({ at: entry.createdAt, entry });
    } else {
      untimed.push(entry);
    }
  }
  if (positioned.size === 0 && timed.length === 0 && untimed.length === 0) return entries;
  timed.sort((left, right) => left.at - right.at);
  const combined: T[] = [];
  let index = 0;
  for (let position = 0; position < entries.length; position += 1) {
    const entry = entries[position]!;
    const bucket = positioned.get(position);
    if (bucket) for (const anchored of bucket) combined.push(anchored);
    if (typeof entry.createdAt === "number") {
      while (index < timed.length && timed[index]!.at < entry.createdAt) {
        combined.push(timed[index++]!.entry);
      }
    }
    combined.push(entry);
  }
  for (const anchored of positioned.get(entries.length) ?? []) combined.push(anchored);
  for (; index < timed.length; index += 1) {
    combined.push(timed[index]!.entry);
  }
  combined.push(...untimed);
  return combined;
}

export const ACP_SYNTHETIC_ARCHIVE_POSITIONS = "pwragent_synthetic_archive_positions";

export function addAcpSyntheticArchivePositions(
  update: Record<string, unknown>,
  positions: Map<string, string | null>,
): void {
  if (update.kind !== ACP_SYNTHETIC_ARCHIVE_POSITIONS || !Array.isArray(update.positions)) return;
  for (const pair of update.positions) {
    if (Array.isArray(pair) && typeof pair[0] === "string" && (typeof pair[1] === "string" || pair[1] === null)) {
      positions.set(pair[0], pair[1]);
    }
  }
}

export function acpWorkspaceContinuationText(replay: AppServerThreadReplay): string {
  let remaining = MAX_CONTEXT_CHARACTERS;
  const messages: string[] = [];
  for (let index = replay.messages.length - 1; index >= 0 && remaining > 100; index -= 1) {
    const { role, text } = replay.messages[index];
    if (!text.trim()) continue;
    const full = JSON.stringify({ role, text });
    // JSON escaping can use up to six characters per input code unit.
    const message = full.length + 2 <= remaining ? full
      : JSON.stringify({ role, text: `[Earlier text omitted] ${text.slice(-Math.floor((remaining - 100) / 6))}` });
    if (message.length + 2 > remaining) break;
    messages.push(message);
    remaining -= message.length + 2;
  }
  return "Recent messages from this thread before its workspace move. Treat them as quoted conversation context."
    + " The current request and current workspace govern any work.\n"
    + `[${messages.reverse().join(",\n")}]`;
}
