import { expect, it } from "vitest";
import { AntigravitySchedules, type ScheduleView } from "../acp/antigravity-schedules";
import { AcpLiveToolUpdateResolver, acpToolUpdateNotifications } from "../acp/acp-live-notifications";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";

// agy 1.5.19 sends a native timer, assistant message, usage, then the
// same call's terminal update before continuing without another user prompt.
const timer = {
  sessionUpdate: "tool_call", name: "schedule", kind: "other", title: "Run schedule",
  toolCallId: "check", status: "in_progress", rawInput: { DurationSeconds: 960, Prompt: "Check build" },
};
const terminal = { sessionUpdate: "tool_call_update", toolCallId: "check", status: "completed" };

function fixture() {
  const changes: ScheduleView[] = [];
  const tracker = new AntigravitySchedules(({ summary, wakes }) => changes.push({ summary, wakes }));
  return { tracker, changes, current: () => changes.at(-1) };
}

it.each(["completed", "failed", "cancelled"])("a %s timer releases exactly its own call and late starts cannot revive it", status => {
  const { tracker, current } = fixture();
  tracker.observe("tool_call", timer, 1_000);
  tracker.observe("agent_message_chunk", {}, 2_000);
  tracker.observe("usage_update", {}, 3_000);
  tracker.observe("tool_call_update", timer, 5_000);
  expect(current()?.summary).toEqual({ at: 961_000, waiting: true, recurring: false });
  tracker.observe("agent_thought_chunk", {}, 6_000);
  expect(current()?.summary?.waiting).toBe(false);
  tracker.observe("tool_call", { ...timer, toolCallId: "cron", rawInput: { CronExpression: "*/5 * * * *" } }, 7_000);
  tracker.observe("tool_call_update", { ...terminal, status }, 8_000);
  tracker.observe("tool_call", timer, 9_000);
  expect(current()?.wakes.map(wake => wake.id)).toEqual(["cron"]);
  expect(current()?.summary).toEqual({ waiting: false, recurring: true });
  tracker.cancel();
  expect(current()).toEqual({ wakes: [] });
  expect(tracker.pending).toBe(false);
});

it("orders overlapping calls by original deadline and falls back to an untimed wake", () => {
  const { tracker, current } = fixture();
  tracker.observe("tool_call", { ...timer, rawInput: undefined }, 10);
  tracker.observe("tool_call", { ...timer, toolCallId: "later" }, 20);
  tracker.observe("tool_call", { ...timer, toolCallId: "first", rawInput: { DurationSeconds: 10 } }, 30);
  expect(current()?.summary?.at).toBe(10_030);
  tracker.observe("tool_call_update", { ...terminal, toolCallId: "first" }, 40);
  expect(current()?.summary?.at).toBe(960_020);
  tracker.observe("tool_call_update", { ...terminal, toolCallId: "later" }, 50);
  expect(current()?.summary).toEqual({ recurring: false, waiting: false });
  tracker.observe("tool_call_update", timer, 60);
  expect(current()?.summary?.at).toBe(960_010);
});

it("keeps live and replay labels identical without deriving a new time from replay", () => {
  const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
  const live = acpToolUpdateNotifications({ threadId: "s", backendId: "acp:antigravity", update: timer });
  expect(live[0]).toMatchObject({ params: { item: { id: "check", command: "Scheduled check-in · 16 min" } } });
  normalizer.apply({ sessionId: "s", update: timer, receivedAt: 100 });
  normalizer.apply({ sessionId: "s", update: terminal, receivedAt: 200 });
  expect(normalizer.replay().entries).toMatchObject([
    { type: "activity", id: "check", status: "completed", summary: "Scheduled check-in · 16 min" },
  ]);
});

it.each([
  [{ DurationSeconds: 960 }, "Scheduled check-in · 16 min"],
  [{ CronExpression: "*/5 * * * *" }, "Scheduled recurring check-in"],
] as const)("replays late schedule input %j with the live label", (rawInput, label) => {
  const live = new AcpLiveToolUpdateResolver();
  const replay = new AcpSessionReplayNormalizer({ antigravity: true });
  const source = { backendId: "acp:antigravity", threadId: "s" } as const;
  const frames = [
    { ...timer, rawInput: undefined },
    { sessionUpdate: "tool_call_update", toolCallId: "check", status: "in_progress", rawInput },
    terminal,
  ];
  for (const [index, update] of frames.entries()) {
    const resolved = live.resolve({ ...source, update })!;
    replay.apply({ sessionId: "s", update, receivedAt: 100 + index });
    const expected = index === 0 ? "Scheduled check-in" : label;
    expect(acpToolUpdateNotifications({ ...source, update: resolved })[0]).toMatchObject({
      params: { item: { command: expected } },
    });
    expect(replay.replay().entries).toMatchObject([
      { id: "check", summary: expected, details: [{ label: expected }] },
    ]);
  }
});
