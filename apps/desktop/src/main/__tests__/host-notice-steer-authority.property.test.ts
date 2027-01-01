import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import type { AppServerPendingRequestNotification, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  AUTO_COMPACTION_ORIGIN, HANDOFF_ORIGIN, MONITOR_JOB_SUGGESTION_ORIGIN,
} from "../app-server/host-notice-steer-origins";
import * as federationMessagingTools from "../federation/federation-messaging-tools";
import { DesktopMessagingRuntime } from "../messaging/messaging-runtime";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";
import { emitStartedTurn, MockBackendClient } from "./helpers/backend-registry-fixture";

/**
 * Rule: a turn acts for one messaging contact until somebody else adds to it.
 * A notice PwrAgent writes itself adds nobody, so the contact's tools keep
 * working. Anything else without that contact makes the turn ambiguous, and it
 * stays refused. Metadata that merely looks like a notice is not one.
 */
const text = (value: string) => [{ type: "text" as const, text: value }];
const REFUSAL = "cannot resolve a single authorization source";

let root: string;
let messaging: Awaited<ReturnType<typeof messagingAccessHarness>>;
let overlay: SqliteOverlayStore;
let codexClient: MockBackendClient;
let registry: DesktopBackendRegistry;
let checkouts: DesktopResourceCheckoutService;
let call = 0;

beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "pwragent-notice-authority-"));
  messaging = await messagingAccessHarness("telegram", true);
  messaging.policy.named = new Set(["tools.thread_orchestration"]);
  messaging.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
  messaging.controllerOptions.adapter.authorizeRetainedSource = async () => true;
  overlay = new SqliteOverlayStore(messaging.db);
  codexClient = new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } });
  registry = createDesktopBackendRegistry({ codexClient, overlayStore: overlay });
  vi.spyOn(federationMessagingTools, "setFederationMessagingDestinationHandler").mockImplementation(() => {});
  const runtime = new DesktopMessagingRuntime({ config: {}, backendBridge: messaging.backend, adapterFactory: () => [] });
  runtime["controllers"].push(messaging.controller);
  registry.setMessagingAgentToolService(runtime);
  // A disposable four-CPU pool. Nothing here reaches the machine's own broker.
  checkouts = new DesktopResourceCheckoutService({
    viewer: { instanceId: "owner", instanceLabel: "Owner", profile: "default", machineId: "host" },
    machineStore: openResourceCheckoutStore(path.join(root, "machine.db"), "host"),
    machineCpuCount: 4, bindings: [],
    requestPeer: async () => { throw new Error("No peers"); },
    warn: () => {},
  });
  registry.setResourceCheckoutHandler(createResourceCheckoutToolHandler(checkouts), undefined, () => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await registry.close();
  await checkouts.close();
  await messaging.close();
  rmSync(root, { recursive: true, force: true });
});

const contact = (): AppServerThreadMessageOrigin => ({ kind: "agent", causalMessagingSource: messaging.source.ref });
const wake = (): AppServerThreadMessageOrigin => ({
  kind: "pwragent", dependencyId: "checkout:fixture", causalMessagingSource: messaging.source.ref,
});
const otherContact = (): AppServerThreadMessageOrigin => ({
  kind: "messaging",
  causalMessagingSource: { ...messaging.source.ref, requestId: "other-request", surfaceSelector: "other-topic" },
});

async function startTurn(threadId: string) {
  const started = await registry.submitTurn({ backend: "codex", threadId, input: text("Run the suite"), messageOrigin: contact() });
  if (started.status !== "started") throw new Error(`Expected a started turn, got ${started.status}`);
  await emitStartedTurn(registry, "codex", threadId, started.turnId);
  return { backend: "codex" as const, threadId, turnId: started.turnId };
}
type Turn = Awaited<ReturnType<typeof startTurn>>;

const steer = (turn: Turn, origin: AppServerThreadMessageOrigin) => registry.steerTurn({
  backend: turn.backend, threadId: turn.threadId, expectedTurnId: turn.turnId, requestId: `steer-${call++}`, input: text("Update"),
}, origin);

async function tool(turn: Turn, name: string, args: Record<string, unknown> = {}) {
  const callId = `call-${call++}`;
  const response = await codexClient.emitRequest({
    method: "item/tool/call",
    params: { threadId: turn.threadId, turnId: turn.turnId, callId, requestId: callId, namespace: "pwragent", tool: name, arguments: args },
  } as AppServerPendingRequestNotification) as { success: boolean; contentItems: { text: string }[] };
  return { success: response.success, text: response.contentItems.map((item) => item.text).join("\n") };
}

/** A granted reservation whose wake has steered the turn, as in the incident. */
async function reservedTurn() {
  const turn = await startTurn("builder");
  const resourceId = checkouts.localMachineResourceId();
  const granted = await tool(turn, "resource_checkout_action", { action: {
    kind: "request", resourceId, idempotencyKey: "suite-cpu", purpose: "Suite", expectedDurationMs: 600_000, units: 4,
  } });
  expect(granted.success, granted.text).toBe(true);
  const { allocationId, generation } = JSON.parse(granted.text) as { allocationId: string; generation: number };
  await steer(turn, wake());
  const release = { action: { kind: "release", resourceId, idempotencyKey: "suite-release", allocationId, generation } };
  const receipt = { resourceId, idempotencyKey: "suite-cpu" };
  return { turn, release, receipt, state: async () => (await checkouts.status(checkouts.threadActor("codex", "builder"), resourceId, "suite-cpu"))?.state };
}

/** Polls one CI run until PwrAgent's own detector steers its suggestion. */
async function pollUntilMonitorSuggestion(turn: Turn) {
  const steers = vi.spyOn(registry, "steerTurn");
  const start = Date.now();
  const clock = vi.spyOn(Date, "now");
  for (let index = 0; index < 3; index++) {
    clock.mockReturnValue(start + index * 120_000);
    await codexClient.emit({ method: "item/completed", params: { threadId: turn.threadId, turnId: turn.turnId, item: {
      id: `poll-${index}`, type: "commandExecution", command: "gh run view 123 --repo owner/repo --json status", status: "completed",
      aggregatedOutput: "queued",
    } } } as never);
  }
  clock.mockRestore();
  await vi.waitFor(() => expect(steers).toHaveBeenCalledOnce());
  // The turn's origin is settled before the steer resolves.
  await steers.mock.results[0]!.value;
  expect(JSON.stringify(codexClient.lastSteerTurnParams)).toContain("Monitor Job Suggestion");
}

it("lets the grant's owner release it and read the receipt after a Job Monitor suggestion joins the turn", async () => {
  const { turn, release, receipt, state } = await reservedTurn();
  expect((await tool(turn, "resource_checkout_status", receipt)).success).toBe(true);

  await pollUntilMonitorSuggestion(turn);

  const released = await tool(turn, "resource_checkout_action", release);
  expect(released.success, released.text).toBe(true);
  expect(await state()).toBe("ended");
  const status = await tool(turn, "resource_checkout_status", receipt);
  expect(status.success, status.text).toBe(true);
  const discovered = await tool(turn, "resource_checkout_discover");
  expect(discovered.success, discovered.text).toBe(true);
});

it.each([
  ["another contact", () => otherContact()],
  ["a wake no contact registered", (): AppServerThreadMessageOrigin => ({ kind: "pwragent", dependencyId: "operator-wait" })],
  ["metadata copied from a notice", (): AppServerThreadMessageOrigin => ({ ...MONITOR_JOB_SUGGESTION_ORIGIN })],
])("still refuses cleanup once the turn also carries %s", async (_name, origin) => {
  const { turn, release, receipt, state } = await reservedTurn();
  await steer(turn, origin());
  // A later notice must not restore the contact's authority.
  await steer(turn, MONITOR_JOB_SUGGESTION_ORIGIN);
  for (const [name, args] of [
    ["resource_checkout_action", release], ["resource_checkout_status", receipt], ["resource_checkout_discover", {}],
  ] as const) {
    const refused = await tool(turn, name, args);
    expect(refused.success).toBe(false);
    expect(refused.text).toContain(REFUSAL);
  }
  expect(await state()).toBe("granted");
});

it("never lets another thread, or a contact whose grant is gone, release the reservation", async () => {
  const { turn, release, state } = await reservedTurn();
  const stranger = await startTurn("stranger");
  await steer(stranger, MONITOR_JOB_SUGGESTION_ORIGIN);
  const attempt = await tool(stranger, "resource_checkout_action", release);
  expect(attempt.text).not.toContain(REFUSAL);
  expect(attempt.text).not.toContain('"accepted"');
  expect(await state()).toBe("granted");

  await steer(turn, MONITOR_JOB_SUGGESTION_ORIGIN);
  messaging.policy.named = new Set();
  expect(await tool(turn, "resource_checkout_action", release)).toMatchObject({
    success: false, text: expect.stringContaining("tools.thread_orchestration"),
  });
  expect(await state()).toBe("granted");
});

// Model: the turn keeps its contact while every non-notice input shares it.
it("matches the single-contact model after every steer (generated)", async () => {
  const notices = { monitor: MONITOR_JOB_SUGGESTION_ORIGIN, compaction: AUTO_COMPACTION_ORIGIN, handoff: HANDOFF_ORIGIN };
  const inputs = {
    wake, otherContact,
    uncontacted: (): AppServerThreadMessageOrigin => ({ kind: "agent" }),
    forged: (): AppServerThreadMessageOrigin => structuredClone(MONITOR_JOB_SUGGESTION_ORIGIN),
  };
  let run = 0;
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(
    "monitor", "compaction", "handoff", "wake", "otherContact", "uncontacted", "forged",
  ), { minLength: 1, maxLength: 8 }), async (steps) => {
    const turn = await startTurn(`model-${run++}`);
    let single = true;
    for (const step of steps) {
      await steer(turn, step in notices ? notices[step as keyof typeof notices] : inputs[step as keyof typeof inputs]());
      if (!(step in notices) && step !== "wake") single = false;
      expect(await registry.readCausalMessagingContext(turn)).toEqual(single
        ? { causalMessagingSource: messaging.source.ref } : { causalMessagingAmbiguous: true });
    }
  }), { numRuns: 5, examples: [[["wake", "monitor", "wake"]], [["handoff"]], [["compaction"]], [["forged", "monitor", "wake"]]] });
});
