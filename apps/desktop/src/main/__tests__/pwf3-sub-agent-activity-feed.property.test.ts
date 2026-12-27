import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ownerEvent, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { applySubAgentActivityChanges, type SubAgentActivityChanges } from "@pwragent/shared/sub-agent-activity-lines";
import { SUB_AGENT_ACTIVITY_WINDOW_MS, SubAgentActivityFeed, subAgentActivityNotice } from "../federation/pwf3-sub-agent-activity-feed";

type Marker = Extract<OwnerEvent, { interest: "sub_agent_activity" }>;
type Lines = Map<string, ReadonlyMap<string, string>>;
const activity = (threadId: string, changes: SubAgentActivityChanges, backend = "codex") =>
  ({ backend, notification: { method: "thread/subAgentActivity/updated", params: { threadId, ...changes } } }) as AgentEvent;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function feed(wanted = () => true) {
  const markers: { at: number; marker: Marker }[] = [];
  const start = Date.now();
  return { markers, feed: new SubAgentActivityFeed(marker => markers.push({
    at: Date.now() - start, marker: decodeValue(ownerEvent, encodeValue(ownerEvent, marker)) as Marker,
  }), wanted) };
}

/** What a window's store shows after these events. */
function shown(events: readonly AgentEvent[]): Lines {
  const lines: Lines = new Map();
  for (const { backend, notification } of events) {
    const { threadId, ...changes } = notification.params as { threadId: string } & SubAgentActivityChanges;
    const key = `${backend}:${threadId}`;
    const next = applySubAgentActivityChanges(lines.get(key) ?? new Map(), changes);
    if (next.size) lines.set(key, new Map([...next].sort()));
    else lines.delete(key);
  }
  return new Map([...lines].sort());
}
const received = (markers: readonly { marker: Marker }[]) =>
  markers.flatMap(({ marker }) => (marker.threads ?? []).map(thread => subAgentActivityNotice("owner", thread)!));

// Oracle: a window that got every event as the owner published it.
it("ends on the lines a legacy link shows, in one bounded marker per window", () => {
  const step = fc.record({
    wait: fc.constantFrom(0, 0, 0, 1, SUB_AGENT_ACTIVITY_WINDOW_MS, SUB_AGENT_ACTIVITY_WINDOW_MS * 3),
    // A burst of threads or of cards reaches each cap of one marker.
    threads: fc.constantFrom(1, 1, 2, 70), first: fc.nat(2), cards: fc.constantFrom(1, 1, 3, 70),
    ended: fc.boolean(), line: fc.oneof(fc.constantFrom("a", "b"), fc.constant("x".repeat(4096)), fc.constant("漢".repeat(1_365))),
  });
  fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 8, size: "max" }), steps => {
    const { feed: activities, markers } = feed();
    const published: AgentEvent[] = [];
    for (const { wait, threads, first, cards, ended, line } of steps) {
      vi.advanceTimersByTime(wait);
      for (let t = first; t < first + threads; t++) {
        const ids = Array.from({ length: threads > 2 ? 1 : cards }, (_, card) => `m${card}`);
        const local = activity(`T${t}`, ended ? { activities: [], cleared: ids } : { activities: ids.map(monitorId => ({ monitorId, activity: line })) },
          t % 2 ? "acp:grok" : "codex");
        published.push(local);
        activities.push(local);
      }
    }
    // 210 cards of 4 KiB lines are the most that can wait.
    vi.advanceTimersByTime(SUB_AGENT_ACTIVITY_WINDOW_MS * 40);
    expect(shown(received(markers))).toEqual(shown(published));
    markers.forEach(({ at, marker }, i) => {
      // A stream frame holds 64 KiB. A larger one ends the feed for good.
      expect(encodeCbor(encodeValue(ownerEvent, marker)).length).toBeLessThan(48 * 1024);
      if (i) expect(at - markers[i - 1]!.at).toBeGreaterThanOrEqual(SUB_AGENT_ACTIVITY_WINDOW_MS);
    });
    expect(vi.getTimerCount()).toBe(0);
    activities.dispose();
  }), { numRuns: 60 });
});

it("keeps nothing while no viewer watches, and nothing after disposal", () => {
  let watched = false;
  const { feed: activities, markers } = feed(() => watched);
  activities.push(activity("T", { activities: [{ monitorId: "m", activity: "before" }] }));
  watched = true;
  activities.push(activity("T", { activities: [{ monitorId: "n", activity: "now" }] }));
  activities.push(activity("T", { activities: [{ monitorId: "n", activity: "later" }] }));
  activities.dispose();
  vi.advanceTimersByTime(SUB_AGENT_ACTIVITY_WINDOW_MS * 2);
  expect(received(markers).map(({ notification }) => notification.params)).toEqual([{ threadId: "T", activities: [{ monitorId: "n", activity: "now" }] }]);
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves out a line the wire cannot carry, and keeps the others", () => {
  const { feed: activities, markers } = feed();
  activities.push(activity("T", { activities: [{ monitorId: "long", activity: "x".repeat(5_000) }, { monitorId: "m", activity: "fine" }] }));
  expect(received(markers).map(({ notification }) => notification.params)).toEqual([{ threadId: "T", activities: [{ monitorId: "m", activity: "fine" }] }]);
});
