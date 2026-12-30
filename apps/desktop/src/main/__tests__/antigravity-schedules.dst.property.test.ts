import fc from "fast-check";
import { expect, it } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient } from "../acp/acp-client";
import { AntigravitySchedules } from "../acp/antigravity-schedules";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const sessionId = "build";
const start = {
  sessionUpdate: "tool_call", toolCallId: "one", name: "schedule", status: "in_progress",
  rawInput: { DurationSeconds: 960, Prompt: "Check build" },
};

class Transport extends FakeAcpAgentTransport {
  disconnected = false;
  disconnect?: () => void;
  onDisconnect(listener: () => void) {
    this.disconnect = () => {
      this.disconnected = true;
      listener();
    };
    return () => { this.disconnect = undefined; };
  }
}

// Model a provider frame already in flight at close. Only an acknowledged
// close or a lost transport ends ownership. A refused close leaves it live.
async function replay(
  outcome: "closed" | "refused" | "disconnected", scheduler: fc.Scheduler, jump: number, command = false,
) {
  const clock = createSimulatedClock();
  const close = Promise.withResolvers<void>();
  const transport = new Transport({
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } },
    "session/new": { sessionId },
    "session/close": close.promise,
  });
  let metadata: AcpSessionMetadata | undefined;
  let due: number | undefined;
  const client = new AcpAgentClient({
    backendId: "acp:antigravity", transport, now: clock.now,
    store: {
      getSession: () => metadata, listSessions: () => metadata ? [metadata] : [],
      upsertSession: row => { metadata = row; },
    },
    onAntigravitySchedules: (_, state) => { due = state.summary?.at; },
  });
  try {
    await client.initialize();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    const closing = client.closeIdleSessions({ idleMs: 0 });
    expect(transport.requests.at(-1)?.method).toBe("session/close");
    let startedAt = 0;
    const work = command ? { ...start, name: "run_command" } : start;
    const frame = scheduler.schedule(Promise.resolve(), work.name).then(() => {
      startedAt = clock.advance(3);
      transport.emitSessionUpdate(sessionId, work);
    });
    const response = scheduler.schedule(Promise.resolve(), "close").then(() => {
      clock.jump(jump);
      if (outcome === "disconnected") transport.disconnect!();
      if (outcome === "closed") close.resolve();
      else close.reject(new Error("session/close failed"));
    });
    let done = false;
    const all = Promise.all([frame, response, closing]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [, , closed] = await all;
    if (outcome === "closed") expect(due).toBeUndefined();
    // A duplicate after settlement cannot reacquire a closed session or
    // reset the original receipt time on one still owned by this process.
    transport.emitSessionUpdate(sessionId, work);
    expect({ closed, due, active: client.hasActiveSessionWork(sessionId) }).toEqual({
      closed: outcome === "closed" ? [sessionId] : [],
      due: !command && outcome === "refused" ? startedAt + 960_000 : undefined,
      active: outcome === "refused",
    });
  } finally {
    await client.dispose();
    clock.restore();
  }
}

it("releases a background command that raced a successful idle close", () =>
  replay("closed", fc.schedulerFor([1, 2]), 0, true));
it("drops a timer delivered during a successful idle close", () =>
  replay("closed", fc.schedulerFor([1, 2]), -50));
it("ignores buffered timer frames after disconnect", () =>
  replay("disconnected", fc.schedulerFor([2, 1]), 50));
it("keeps a racing timer only if the provider still owns the session", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("closed" as const, "refused" as const, "disconnected" as const),
    fc.scheduler(), fc.integer({ min: -1000, max: 1000 }), fc.boolean(), replay,
  ), { numRuns: dstRunCount(5) });
});

// Compare the sidebar and the on-demand detail list with a full sort.
// Calls can be enriched, redelivered or completed out of order.
it("agrees with live deadlines and only invalidates navigation when the first deadline changes", () => {
  const command = fc.record({
    id: fc.integer({ min: 1, max: 16 }).map(String),
    seconds: fc.integer({ min: 1, max: 20 }),
    action: fc.constantFrom("start", "update", "finish", "read"),
  });
  fc.assert(fc.property(fc.array(command, { minLength: 5, maxLength: 64, size: "max" }), steps => {
    const active = new Map<string, { start: number; at: number }>();
    const ended = new Set<string>();
    let refreshes = 0;
    let expected = 0;
    let earliest: number | undefined;
    const tracker = new AntigravitySchedules((_, changed) => { if (changed) refreshes++; });
    for (const [now, step] of steps.entries()) {
      const { id, action, seconds } = step;
      if (action === "finish") {
        ended.add(id);
        active.delete(id);
        tracker.observe("tool_call_update", { toolCallId: id, status: "completed" }, now);
      } else if (action !== "read") {
        const since = active.get(id)?.start ?? now;
        if (!ended.has(id)) active.set(id, { start: since, at: since + seconds * 1000 });
        tracker.observe(action === "start" ? "tool_call" : "tool_call_update",
          { ...start, toolCallId: id, rawInput: { DurationSeconds: seconds } }, now);
      }
      const ordered = [...active.entries()].sort((a, b) => a[1].at - b[1].at);
      const due = ordered[0]?.[1].at;
      if (due !== earliest) expected++;
      earliest = due;
      expect([tracker.summary?.at, refreshes]).toEqual([due, expected]);
      if (action === "read") expect(tracker.wakes.map(wake => wake.id)).toEqual(ordered.map(([key]) => key));
    }
  }), { numRuns: dstRunCount(8) });
});
