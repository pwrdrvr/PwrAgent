import type {
  AppServerBackendKind,
  AppServerThreadActivityDetail,
} from "@pwragent/shared/contracts/normalized-app-server";

// The normalized shell command shape is shared with Codex. Keep the provider's
// identity rule with the detail as it moves through optimistic and replay rows.
const opaqueCommandId = Symbol("opaqueCommandId");
type CommandIdentity = { [opaqueCommandId]?: true };

export function hasOpaqueCommandId(detail: AppServerThreadActivityDetail & CommandIdentity): boolean {
  return detail[opaqueCommandId] === true;
}

export function normalizeCommandDetailIds(
  backend: AppServerBackendKind,
  details: AppServerThreadActivityDetail[],
  replayEntryId?: string,
): AppServerThreadActivityDetail[] {
  if (!backend.startsWith("acp:")) return details;
  const isAntigravity = backend === "acp:antigravity";
  let marked: AppServerThreadActivityDetail[] | undefined;
  for (const [index, detail] of details.entries()) {
    const isAcpTerminal = detail.kind === "command" && detail.id.startsWith("acp-terminal:");
    if (detail.kind === "write" || (!isAntigravity && !isAcpTerminal)) continue;
    // Older owners can still send the synthetic detail suffix on replay.
    const id = isAcpTerminal && replayEntryId && detail.id === `${replayEntryId}:detail`
      ? replayEntryId : detail.id;
    if (id === detail.id && hasOpaqueCommandId(detail)) continue;
    marked ??= details.slice();
    const next: AppServerThreadActivityDetail & CommandIdentity = { ...detail, id, [opaqueCommandId]: true };
    marked[index] = next;
  }
  return marked ?? details;
}

/** Codex expands shell command actions into numbered replay details. Native tool IDs are opaque. */
export function canHaveCommandActions(detail: AppServerThreadActivityDetail): boolean {
  return !hasOpaqueCommandId(detail)
    && (detail.kind === "command" || detail.kind === "read")
    && (detail.command?.source === undefined || detail.command.source === "shell");
}

export function firstReplayDetailId(detail: AppServerThreadActivityDetail): string {
  return canHaveCommandActions(detail) ? `${detail.id}-1` : detail.id;
}

type DetailIndex = {
  ids: Set<string>;
  labels: Set<string>;
  commands: Set<string>;
  diffs: Set<string>;
};

// Renderer detail arrays are immutable. Reuse the hydrated side of the join
// across output chunks; replacing a replay array naturally builds a new index.
// Weak keys keep evicted thread history from being retained by this cache.
const indexes = new WeakMap<readonly AppServerThreadActivityDetail[], DetailIndex>();

function indexDetails(details: readonly AppServerThreadActivityDetail[]): DetailIndex {
  const cached = indexes.get(details);
  if (cached) {
    return cached;
  }
  const index: DetailIndex = {
    ids: new Set(), labels: new Set(), commands: new Set(), diffs: new Set(),
  };
  for (const detail of details) {
    index.ids.add(detail.id);
    index.labels.add(detail.label);
    if (detail.command?.displayCommand && !hasOpaqueCommandId(detail)) {
      index.commands.add(detail.command.displayCommand);
    }
    if (detail.fileDiff?.diff) {
      index.diffs.add(detail.fileDiff.diff);
    }
  }
  indexes.set(details, index);
  return index;
}

/** Match replay details against live details without considering output text. */
export function activityDetailsMatch(
  candidate: readonly AppServerThreadActivityDetail[],
  optimistic: readonly AppServerThreadActivityDetail[],
  matchLabels: boolean,
): boolean {
  const index = indexDetails(candidate);
  return optimistic.every((detail) => {
    // Codex replays commandExecution items with commandActions as `${itemId}-1`,
    // while live streaming keeps the bare `itemId`.
    if (
      index.ids.has(detail.id)
      || index.ids.has(firstReplayDetailId(detail))
      || (matchLabels && index.labels.has(detail.label))
    ) {
      return true;
    }
    // Preserve the original preference: a command detail cannot fall back to
    // its file diff when the command itself does not match.
    if (detail.command?.displayCommand) {
      return !hasOpaqueCommandId(detail)
        && detail.command.source !== "tool"
        && index.commands.has(detail.command.displayCommand);
    }
    return Boolean(detail.fileDiff?.diff && index.diffs.has(detail.fileDiff.diff));
  });
}
