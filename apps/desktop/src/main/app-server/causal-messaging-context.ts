import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";

export { downstreamCausalMessagingContext, mergeCausalMessagingContext } from "@pwragent/shared/messaging-causal-context";

/**
 * The newest turn in a transcript page that did requested work. Codex runs a
 * compaction between turns as its own turn, which nobody's request started.
 */
export function latestRequestedTurnId(entries: readonly AppServerThreadEntry[]): string | undefined {
  return entries.findLast((entry) => entry.turn && !entry.id.startsWith("context-compaction-"))?.turn?.id;
}
