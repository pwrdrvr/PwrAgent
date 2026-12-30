import { expect, it, onTestFinished } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";

const sessionId = "atlas";
async function fixture() {
  const finish = Promise.withResolvers<{ stopReason: string }>();
  const settled = Promise.withResolvers<void>();
  const transport = new FakeAcpAgentTransport({
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } },
    "session/new": { sessionId }, "session/prompt": finish.promise,
  });
  let metadata: AcpSessionMetadata | undefined;
  let timers: string[] = [];
  const client = new AcpAgentClient({
    backendId: "acp:antigravity", transport,
    store: {
      getSession: () => metadata, listSessions: () => metadata ? [metadata] : [],
      upsertSession: row => { metadata = row; },
    },
    onAntigravitySchedules: (_, view) => { timers = view.wakes.map(wake => wake.id); },
    onSessionUpdate: event => { if (event.update.kind === "turn_finished") settled.resolve(); },
  });
  onTestFinished(async () => { await client.dispose(); });
  await client.initialize();
  await client.startSession({ cwd: "/repo", executionMode: "default" });
  return {
    client, transport, finish, settled: settled.promise, timers: () => timers,
    start: (toolCallId: string, name = "schedule") => transport.emitSessionUpdate(sessionId, {
      sessionUpdate: "tool_call", toolCallId, name, status: "in_progress", rawInput: { DurationSeconds: 60 },
    }),
    end: (toolCallId: string) => transport.emitSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId, status: "completed",
    }),
  };
}

it("only confirmed Settle releases a timer, and still waits for commands and busy threads", async () => {
  const { client, start, end, timers } = await fixture();
  const close = (settled: boolean, busy = false) => client.closeIdleSessions({
    sessionId, idleMs: 0, isStillSettled: async () => settled, isSessionBusy: () => busy,
  });
  start("timer");
  expect(await client.closeIdleSessions({ idleMs: 0, sessionId })).toEqual([]);
  expect(await close(false)).toEqual([]);
  expect(await close(true, true)).toEqual([]);
  start("build", "run_command");
  expect(await close(true)).toEqual([]);
  end("build");
  expect(timers()).toEqual(["timer"]);
  expect(await close(true)).toEqual([sessionId]);
  expect(timers()).toEqual([]);
  expect(client.hasActiveSessionWork(sessionId)).toBe(false);
});

it.each(["transfer", "archive"])("rejects late frames from the former owner after %s", async reason => {
  const { client, start, timers } = await fixture();
  if (reason === "transfer") await client.closeSessionForTransfer(sessionId);
  else expect(await client.closeSessionForArchive(sessionId)).toBe(true);
  expect(client.ownsSession(sessionId)).toBe(false);
  start("late");
  expect(timers()).toEqual([]);
  expect(client.hasActiveSessionWork(sessionId)).toBe(false);
});

it.each(["end_turn", "cancelled"])("preserves timer ownership between Stop and %s", async stopReason => {
  const { client, transport, start, timers, finish, settled, end } = await fixture();
  start("prior");
  await client.startPrompt({ sessionId, prompt: "check again" });
  start("current");
  transport.emitSessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Scheduled." },
  });
  await client.cancelSession(sessionId);
  const sent = timers();
  expect(client.readReplay(sessionId).threadStatus).toBe("idle");
  finish.resolve({ stopReason });
  await settled;
  expect({ sent, confirmed: timers() }).toEqual({
    sent: ["prior", "current"],
    confirmed: stopReason === "cancelled" ? ["prior"] : ["prior", "current"],
  });
  expect(await client.closeIdleSessions({ idleMs: 0 })).toEqual([]);
  end("prior");
  end("current");
  expect(timers()).toEqual([]);
});
