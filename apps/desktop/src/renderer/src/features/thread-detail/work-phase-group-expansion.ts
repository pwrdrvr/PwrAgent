import type { TranscriptRenderItem } from "./transcript-render-items";

export type WorkPhaseGroupToggleDescriptor = {
  id: string;
  defaultExpanded?: boolean;
  turnSlotKey?: string;
};

const COMPLETED_GROUP_KIND_RE = /^(work|commentary):.+:complete(?::\d+)?$/;

/**
 * Computes stable toggle descriptors for rendered `workPhaseGroup` items.
 *
 * Completed turn groups receive a turn-relative `turnSlotKey`
 * (`<kind>:<turnId>:slot:<ordinal>`) so toggling a group right after
 * `turn/completed` survives post-turn replay replacing optimistic `live-*`
 * entry IDs with durable entry IDs.
 */
export function buildWorkPhaseGroupToggleDescriptors(
  items: readonly TranscriptRenderItem[],
): Map<string, WorkPhaseGroupToggleDescriptor> {
  const descriptors = new Map<string, WorkPhaseGroupToggleDescriptor>();
  const completedTurnGroupCounts = new Map<string, number>();

  for (const item of items) {
    if (item.type !== "workPhaseGroup") {
      continue;
    }
    const turnId = item.entries[0]?.turn?.id;
    const kindMatch = turnId ? COMPLETED_GROUP_KIND_RE.exec(item.id) : null;
    let turnSlotKey: string | undefined;
    if (turnId && kindMatch) {
      const slotBase = `${kindMatch[1]}:${turnId}`;
      const ordinal = completedTurnGroupCounts.get(slotBase) ?? 0;
      completedTurnGroupCounts.set(slotBase, ordinal + 1);
      turnSlotKey = `${slotBase}:slot:${ordinal}`;
    }
    descriptors.set(item.id, {
      id: item.id,
      defaultExpanded: item.defaultExpanded,
      turnSlotKey,
    });
  }

  return descriptors;
}

/**
 * The canonical key toggled in the expanded-group set.
 *
 * A group that starts open records a fold under `:collapsed`, so the set keeps
 * meaning "open" for every other group.
 */
export function workPhaseGroupToggleKey(
  group: WorkPhaseGroupToggleDescriptor,
): string {
  const base = group.turnSlotKey ?? group.id;
  return group.defaultExpanded ? `${base}:collapsed` : base;
}

/**
 * Legacy per-entry-ID key accepted for callers that seed
 * `expandedWorkPhaseGroupIds` with `group.id` directly.
 */
export function workPhaseGroupLegacyToggleKey(
  group: WorkPhaseGroupToggleDescriptor,
): string {
  return group.defaultExpanded ? `${group.id}:collapsed` : group.id;
}

export function isWorkPhaseGroupExpanded(
  group: WorkPhaseGroupToggleDescriptor,
  toggledKeys: ReadonlySet<string>,
): boolean {
  const toggled = toggledKeys.has(workPhaseGroupToggleKey(group))
    || (group.turnSlotKey !== undefined
      && toggledKeys.has(workPhaseGroupLegacyToggleKey(group)));
  return toggled !== Boolean(group.defaultExpanded);
}

export function toggleWorkPhaseGroupKey(
  current: ReadonlySet<string>,
  group: WorkPhaseGroupToggleDescriptor,
): Set<string> {
  const next = new Set(current);
  const primaryKey = workPhaseGroupToggleKey(group);
  const legacyKey = workPhaseGroupLegacyToggleKey(group);
  const wasToggled = next.has(primaryKey)
    || (group.turnSlotKey !== undefined && next.has(legacyKey));
  next.delete(primaryKey);
  if (group.turnSlotKey !== undefined) {
    next.delete(legacyKey);
  }
  if (!wasToggled) {
    next.add(primaryKey);
  }
  return next;
}
