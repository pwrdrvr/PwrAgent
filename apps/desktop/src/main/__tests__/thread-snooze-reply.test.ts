import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { afterEach, expect, it, vi } from "vitest";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";
import { startDesktopOwnerFixture } from "./helpers/desktop-owner-fixture";

const owner = vi.hoisted(() => ({ registry: undefined as unknown }));
vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => owner.registry,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

/**
 * Only an operator reply un-snoozes a thread early. Agent turns, approvals,
 * automations, and inbound messaging replies must NOT clear `snoozedUntil`.
 * When an operator replies, both the thread and any snoozed ancestors wake
 * in one commit while keeping their `pinnedRank` intact.
 */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  owner.registry = undefined;
});

it("does not un-snooze on agent turns, automations, or messaging replies; un-snoozes on operator reply keeping pin", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-snooze-reply",
    runtimeInstanceId: "snooze-reply-desktop",
  });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const events: AgentEvent[] = [];
  registry.onEvent((event) => {
    events.push(event);
  });

  const parentId = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  const childId = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  await overlayStore.setThreadParent({
    backend: "codex",
    threadId: childId,
    parentThreadId: parentId,
    parentThreadBackend: "codex",
  });

  const pinOverlay = await overlayStore.setThreadPin({ backend: "codex", threadId: parentId, pinned: true });
  const futureWake = Date.now() + 3_600_000;
  overlayStore.setThreadsSnoozed({
    threads: [
      { backend: "codex", threadId: parentId },
      { backend: "codex", threadId: childId },
    ],
    snoozedUntil: futureWake,
    at: Date.now(),
  });

  // 1) An agent-reported turn/started does NOT un-snooze (unlike Settle).
  ScriptedCodexTransport.notify(childId, "turn/started", {
    threadId: childId,
    turn: { id: "turn-agent-1", status: "inProgress", items: [], error: null },
  });
  await delay(60);
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: childId }))?.snoozedUntil).toBe(futureWake);
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: parentId }))?.snoozedUntil).toBe(futureWake);

  // 2) An automation turn submission does NOT un-snooze.
  await registry.submitTurn(
    { backend: "codex", threadId: childId, input: [{ type: "text", text: "automation check" }] },
    "automation",
  );
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: childId }))?.snoozedUntil).toBe(futureWake);

  // 3) An inbound messaging reply (messageOrigin present) does NOT un-snooze.
  await registry.submitTurn(
    {
      backend: "codex",
      threadId: childId,
      input: [{ type: "text", text: "from slack" }],
      messageOrigin: { kind: "messaging" },
    },
    "messaging",
  );
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: childId }))?.snoozedUntil).toBe(futureWake);

  // 4) An interactive operator reply from desktop DOES un-snooze child AND snoozed ancestor, keeping pin!
  await registry.submitThreadReply(
    { backend: "codex", threadId: childId, input: [{ type: "text", text: "operator follow-up" }] },
    "desktop",
  );
  const childAfter = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: childId });
  const parentAfter = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: parentId });
  expect(childAfter?.snoozedUntil).toBeUndefined();
  expect(parentAfter?.snoozedUntil).toBeUndefined();
  expect(parentAfter?.pinnedRank).toBe(pinOverlay.pinnedRank);
  expect(events.some((event) => event.notification.method === "thread/snooze/updated")).toBe(true);
});

it("refuses snooze timestamps in the past without writing", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-snooze-past",
    runtimeInstanceId: "snooze-past-desktop",
  });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSnooze } = await import("../app-server/thread-snooze-service");

  const threadId = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  const refused = await setLocalThreadSnooze({
    backend: "codex",
    threadId,
    snoozedUntil: Date.now() - 10_000,
  });
  expect(refused.refusal).toBe("in-past");
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.snoozedUntil).toBeUndefined();
});
