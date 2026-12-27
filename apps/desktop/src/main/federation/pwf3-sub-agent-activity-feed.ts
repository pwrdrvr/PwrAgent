import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { subAgentActivity, type OwnerEvent, type SubAgentActivity } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { SubAgentActivityChanges } from "@pwragent/shared/sub-agent-activity-lines";

const METHOD = "thread/subAgentActivity/updated";

type ActivityParams = { threadId: string } & SubAgentActivityChanges;
type Marker = Extract<OwnerEvent, { interest: "sub_agent_activity" }>;

export const SUB_AGENT_ACTIVITY_WINDOW_MS = 1_000;
const MAX_THREADS = 64;
const MAX_LINES = 64;
// In UTF-8, as the wire counts. A stream frame holds 64 KiB.
const MAX_MARKER_BYTES = 32 * 1024;

/** The viewer's side: the event the owner published. */
export function subAgentActivityNotice(owner: string, { backend, ...params }: SubAgentActivity): AgentEvent | undefined {
  if (!isAppServerBackendKind(backend)) return undefined;
  return {
    backend,
    federationTarget: { scope: "remote", instanceId: owner },
    notification: { method: METHOD, params },
  };
}

/**
 * A line changes with every tool call of every running sub-agent. This keeps
 * the newest line per card and sends what changed at most once a window, so
 * the traffic follows the cards that run and not their calls. What does not
 * fit in one marker waits for the next.
 */
export class SubAgentActivityFeed {
  /** By thread, then card: its newest line, or null once it ended. */
  private threads = new Map<string, { backend: string; threadId: string; cards: Map<string, string | null> }>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly publish: (marker: Marker) => void, private readonly wanted: () => boolean,
    private readonly windowMs = SUB_AGENT_ACTIVITY_WINDOW_MS) {}

  push({ backend, notification }: AgentEvent): void {
    if (notification.method !== METHOD) return;
    // Lines kept for a viewer that left describe the past.
    if (!this.wanted()) return this.threads.clear();
    const { threadId, activities, cleared } = notification.params as ActivityParams;
    const key = JSON.stringify([backend, threadId]);
    const thread = this.threads.get(key) ?? { backend, threadId, cards: new Map<string, string | null>() };
    // A line that the wire cannot carry stays on the owner.
    for (const { monitorId, activity } of activities) {
      if (sendable(thread, monitorId, activity)) thread.cards.set(monitorId, activity);
    }
    for (const monitorId of cleared ?? []) if (sendable(thread, monitorId, null)) thread.cards.set(monitorId, null);
    if (!thread.cards.size) return;
    this.threads.set(key, thread);
    if (this.timer === undefined) this.flush();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.threads.clear();
  }

  private flush(): void {
    this.timer = undefined;
    const threads = this.take();
    if (!threads.length) return;
    this.timer = setTimeout(() => this.flush(), this.windowMs);
    this.timer.unref?.();
    this.publish({ interest: "sub_agent_activity", threads });
  }

  private take(): SubAgentActivity[] {
    const taken: SubAgentActivity[] = [];
    let bytes = 0;
    for (const [key, { backend, threadId, cards }] of this.threads) {
      if (taken.length === MAX_THREADS || bytes >= MAX_MARKER_BYTES) break;
      const activities: SubAgentActivity["activities"] = [];
      const cleared: string[] = [];
      bytes += Buffer.byteLength(threadId);
      for (const [monitorId, activity] of cards) {
        if (activities.length + cleared.length === MAX_LINES || bytes >= MAX_MARKER_BYTES) break;
        if (activity === null) cleared.push(monitorId);
        else activities.push({ monitorId, activity });
        bytes += Buffer.byteLength(monitorId) + Buffer.byteLength(activity ?? "");
        cards.delete(monitorId);
      }
      taken.push({ backend, threadId, activities, ...(cleared.length && { cleared }) });
      if (!cards.size) this.threads.delete(key);
    }
    return taken;
  }
}

function sendable({ backend, threadId }: { backend: string; threadId: string }, monitorId: string, activity: string | null): boolean {
  try {
    encodeValue(subAgentActivity, { backend, threadId, activities: activity === null ? [] : [{ monitorId, activity }],
      ...(activity === null && { cleared: [monitorId] }) });
    return true;
  } catch {
    return false;
  }
}
