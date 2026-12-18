import type { AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";

// Only the delta assembler can vouch for an immutable source prefix. A
// snapshot with the same message ID or a longer body proves nothing.
export type AssistantTextStream = {
  source: string;
  lineage: { tip: number };
  revision: number;
};

const streams = new WeakMap<AppServerThreadMessageEntry, AssistantTextStream>();

export function assistantTextStream(message: AppServerThreadMessageEntry) {
  return streams.get(message);
}

export function appendAssistantText(
  entry: Omit<AppServerThreadMessageEntry, "text">,
  previous: AppServerThreadMessageEntry | undefined,
  delta: string,
): AppServerThreadMessageEntry {
  const prefix = previous?.text ?? "";
  const prior = previous && streams.get(previous);
  const source = prefix + delta;
  // A restarted or forked producer cannot certify a sibling snapshot.
  const lineage = prior && prior.lineage.tip === prior.revision ? prior.lineage : { tip: 0 };
  const next = { ...entry, text: source };
  streams.set(next, { source, lineage, revision: ++lineage.tip });
  return next;
}
