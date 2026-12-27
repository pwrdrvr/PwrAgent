import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const input = [{ type: "text" as const, text: "Continue" }];
const modes = ["default", "auto", "full-access"] as const;
const sends = ["start", "steer", "schedule", "reschedule", "environment"] as const;
type Send = typeof sends[number];
type Step = { owner: ThreadExecutionMode } | "refresh" | Send;

/**
 * An owner that stores a turn's explicit mode on the thread, as the backend
 * registry does, and a viewer that echoes the mode of its last-read row.
 */
async function remoteThread(routed: boolean, initial: ThreadExecutionMode) {
  const graph = await network(routed);
  for (const node of [graph.viewer, graph.owner, graph.gateway]) node?.caps.push("scheduled_actions", "environment_actions");
  const { backend, owner, submitTurn } = graph;
  let access = initial;
  let row = initial;
  let ran: ThreadExecutionMode | undefined;
  let sent = 0;
  // Use the owner's current access even when the viewer has a stale row.
  owner.desktop.registry.assertAgentMessageWithinThreadAccess = async request => {
    const refusal = checkAgentAccessRequest(access, request, "target");
    if (refusal) throw new Error(refusal.message);
  };
  const run = (request: { executionMode?: ThreadExecutionMode } | undefined) => {
    access = request?.executionMode ?? access;
    ran = access;
  };
  submitTurn.mockImplementation(async request => {
    run(request as { executionMode?: ThreadExecutionMode });
    return { status: "started", turnId: "next" } as never;
  });
  const action = { ...thread, id: "action", kind: "turn", status: "scheduled", origin: "desktop",
    scheduledFor: Date.now() + 60_000, createdAt: 1, updatedAt: 1, displayText: "Continue", turn: { input } };
  Object.assign(owner.desktop.backend, {
    steerTurn: async (request: { fallback?: { turn: { executionMode?: ThreadExecutionMode } } }) => {
      run(request.fallback?.turn);
      return { ...thread, turnId: "active", disposition: "steered" };
    },
    continueThreadEnvironmentStartup: async (request: { fallbackTurn?: { executionMode?: ThreadExecutionMode } }) => {
      run(request.fallbackTurn);
      return { ...thread, turnId: "next" };
    },
    createScheduledThreadAction: async (request: { turn?: { executionMode?: ThreadExecutionMode } }) => {
      run(request.turn);
      return { action };
    },
    updateScheduledThreadAction: async (request: { turn?: { executionMode?: ThreadExecutionMode } }) => {
      run(request.turn);
      return { action };
    },
    listScheduledThreadActions: async () => ({ actions: [action] }),
  });
  Object.assign(owner.desktop, { scheduledAction: async () => action });
  // A window sends every setting, including the ones a provider does not have.
  const turn = () => ({ input, executionMode: row, model: undefined, fastMode: undefined });
  const send: Record<Send, () => Promise<unknown>> = {
    start: () => backend.startTurn({ ...thread, ...turn() }),
    steer: () => backend.steerTurn({ ...thread, expectedTurnId: "active", requestId: "steer-" + ++sent, input, fallback: { displayText: "Continue", turn: turn() } }),
    schedule: () => backend.createScheduledThreadAction({ ...thread, kind: "turn", displayText: "Continue",
      scheduledFor: action.scheduledFor, turn: turn() }),
    reschedule: () => backend.updateScheduledThreadAction({ id: action.id, turn: turn() }),
    environment: () => backend.continueThreadEnvironmentStartup({ ...thread, fallbackTurn: turn() }),
  };
  return {
    ...graph,
    change: (mode: ThreadExecutionMode) => { access = mode; },
    refresh: () => { row = access; },
    async reply(kind: Send) {
      ran = undefined;
      await send[kind]();
      return { access, ran };
    },
  };
}

async function replay(routed: boolean, initial: ThreadExecutionMode, steps: readonly Step[]) {
  const remote = await remoteThread(routed, initial);
  let expected = initial;
  for (const [index, step] of steps.entries()) {
    if (step === "refresh") remote.refresh();
    else if (typeof step === "object") {
      expected = step.owner;
      remote.change(step.owner);
    } else {
      const outcome = await remote.reply(step).catch((error: unknown) => String(error));
      expect({ index, step, outcome }).toEqual({ index, step, outcome: { access: expected, ran: expected } });
    }
  }
  expect(remote.legacy).not.toHaveBeenCalled();
}

const every: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ owner: fc.constantFrom(...modes) }), fc.constant("refresh" as const), fc.constantFrom(...sends),
);

it.each([false, true])("runs a reply to a Full Access thread at the access it already has (routed %s)", routed =>
  replay(routed, "full-access", sends));

it("never raises a thread the owner lowered after the viewer read it", () =>
  replay(false, "auto", [{ owner: "default" }, ...sends]));

it("never lowers a thread the owner raised after the viewer read it", () =>
  replay(false, "default", [{ owner: "full-access" }, ...sends]));

it.each([false, true])("runs every reply at the owner's current access and leaves it alone (routed %s)", async routed => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(...modes), fc.array(every, { minLength: 1, maxLength: 12, size: "max" }),
    (initial, steps) => replay(routed, initial, steps),
  ), { numRuns: Number(process.env.MBT_RUNS ?? 3) });
}, process.env.MBT_RUNS ? 600_000 : undefined);

it.each([false, true])("checks an agent's Full Access request against the current target and refuses unattributed raw policies (routed %s)", async routed => {
  const { backend, submitTurn, change } = await remoteThread(routed, "default");
  const messageOrigin = { kind: "agent" as const, sourceThread: { backend: "codex" as const, threadId: "source" } };
  const request = { ...thread, input, executionMode: "full-access" as const, messageOrigin };
  const refused = { code: E.ERR_SCOPE_DENIED };
  await expect(backend.startTurn(request)).rejects.toMatchObject(refused);
  await expect(backend.startTurn({ ...thread, input, sandbox: "danger-full-access" })).rejects.toMatchObject(refused);
  await expect(backend.startTurn({ ...thread, input, approvalPolicy: "never" })).rejects.toMatchObject(refused);
  expect(submitTurn).not.toHaveBeenCalled();
  change("full-access");
  await expect(backend.startTurn(request)).resolves.toMatchObject({ queueStatus: "started" });
  expect(submitTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executionMode: "full-access" }), "agent");
});
