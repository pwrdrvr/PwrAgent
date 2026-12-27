import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { STAR_MAP_PAGE_ENTRIES, starMapEntry, starMapIntake, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { StarMapArrangementEntry } from "@pwragent/shared/contracts/star-map";
import { omitUndefinedFields, truncateUtf8 } from "./pwf3-desktop-domain-adapter";

type StarMapEvent = Extract<OwnerEvent, { interest: "star_map" }>;

/** Offsets are pixels, which the wire carries whole. An entry it cannot carry stays on the owner. */
export function starMapWireEntries(entries: readonly StarMapArrangementEntry[]): NonNullable<StarMapEvent["entries"]> {
  return entries.flatMap(({ instanceId, threadKey, dx, dy, updatedAt, by }) => {
    // Adding zero turns a rounded -0 into 0.
    const entry = { instanceId, threadKey, dx: dx === null ? null : Math.round(dx) + 0, dy: dy === null ? null : Math.round(dy) + 0, updatedAt, by };
    try {
      encodeValue(starMapEntry, entry);
      return [entry];
    } catch {
      return [];
    }
  });
}

/** One marker per page of moved cards. */
export function starMapEntryEvents(entries: readonly StarMapArrangementEntry[]): StarMapEvent[] {
  const moved = starMapWireEntries(entries);
  return Array.from({ length: Math.ceil(moved.length / STAR_MAP_PAGE_ENTRIES) }, (_, page) => ({
    interest: "star_map", entries: moved.slice(page * STAR_MAP_PAGE_ENTRIES, (page + 1) * STAR_MAP_PAGE_ENTRIES),
  }));
}

/** The progress of an intake, for the dialog on the machine that asked. */
export function starMapIntakeEvent({ notification }: AgentEvent): StarMapEvent | undefined {
  if (notification.method !== "starMap/intake/status") return undefined;
  const { requestId, phase, message, backend, threadId, directoryLabel } = notification.params as
    NonNullable<StarMapEvent["intake"]>;
  const intake = omitUndefinedFields({ requestId, phase, message: message && truncateUtf8(message, 1024), backend, threadId,
    directoryLabel: directoryLabel && truncateUtf8(directoryLabel, 1024) });
  try {
    encodeValue(starMapIntake, intake);
    return { interest: "star_map", intake };
  } catch {
    return undefined;
  }
}
