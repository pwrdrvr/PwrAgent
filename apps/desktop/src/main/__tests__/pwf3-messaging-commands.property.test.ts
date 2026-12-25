import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadMessageOrigin, MessagingCausalSourceRef } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { CreateScheduledThreadActionRequest, ScheduledThreadAction, UpdateScheduledThreadActionRequest } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const input = [{ type: "text" as const, text: "Continue" }];
const messaging = {
  platform: "telegram" as const,
  surface: { id: "chat", kind: "dm" as const, title: "Release" },
  actor: { platformUserId: "42", displayName: "Alice", username: "alice" },
};
const source = { ownerId: "profile", requestId: "request", connectionId: "bot", surfaceSelector: "surface" };
const contact: AppServerThreadMessageOrigin = { kind: "messaging", messaging, causalMessagingSource: { ...source, instanceId: "viewer" } };
const routes = [false, true];

type Network = Awaited<ReturnType<typeof network>>;

/** An owner that stores schedules as the scheduled action service does. */
async function scheduling(routed: boolean, version?: number) {
  const graph = await network(routed, false, undefined, undefined, version);
  for (const node of [graph.viewer, graph.owner, graph.gateway]) node?.caps.push("scheduled_actions");
  const stored = new Map<string, ScheduledThreadAction>();
  const create = vi.fn(async (request: CreateScheduledThreadActionRequest) => {
    const action = { status: "scheduled", createdAt: 1, updatedAt: 1, origin: "desktop", ...request, id: "action-" + stored.size } as ScheduledThreadAction;
    stored.set(action.id, action);
    return { action };
  });
  const update = vi.fn(async (request: UpdateScheduledThreadActionRequest) => {
    const action = { ...stored.get(request.id)!, ...request, updatedAt: 2 } as ScheduledThreadAction;
    stored.set(action.id, action);
    return { action };
  });
  Object.assign(graph.owner.desktop.backend, {
    createScheduledThreadAction: create, updateScheduledThreadAction: update,
    listScheduledThreadActions: async () => ({ actions: [...stored.values()] }),
  });
  Object.assign(graph.owner.desktop, { scheduledAction: async (id: string) => stored.get(id) });
  const schedule = (messageOrigin?: AppServerThreadMessageOrigin) => graph.backend.createScheduledThreadAction({
    ...thread, kind: "turn", origin: messageOrigin ? "messaging" : "desktop", displayText: "Continue",
    scheduledFor: Date.now() + 60_000, turn: { input, messageOrigin },
  });
  return { ...graph, create, update, stored, schedule };
}

function launch({ owner, viewer, gateway }: Network) {
  for (const node of [viewer, owner, gateway]) node?.caps.push("launchpad_metadata");
  const materialize = vi.fn(async (..._args: unknown[]): Promise<object> => ({ backend: "codex", threadId: "launched", executionMode: "default", workMode: "local" }));
  Object.assign(owner.desktop.backend, { materializeDirectoryLaunchpad: materialize });
  return materialize;
}

const send = (graph: Network, tag: string, typedInput: object, target: object = thread) => graph.client.command({
  tag, owner: "owner", requestId: crypto.randomUUID(), payloadHash: new Uint8Array(32),
  createdAtMs: BigInt(Date.now()), target, typedInput,
} as Parameters<typeof graph.client.command>[0]);

it.each(routes)("creates a contact's thread empty, and never takes its text as the operator's (routed %s)", async routed => {
  const graph = await network(routed);
  const materialize = launch(graph);
  await expect(graph.backend.materializeDirectoryLaunchpad({ directoryKey: "dir", input }, { messageOrigin: contact }))
    .rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  expect(materialize).not.toHaveBeenCalled();
  await expect(graph.backend.materializeDirectoryLaunchpad({ directoryKey: "dir" }, { messageOrigin: contact }))
    .resolves.toMatchObject({ threadId: "launched" });
  expect(materialize).toHaveBeenCalledTimes(1);
  expect(materialize.mock.calls[0]).toEqual([expect.objectContaining({ input: undefined }), expect.anything()]);
});

// The contact could never send its first message, so leave no empty thread.
it.each(routes)("creates no thread on an owner that cannot take the contact's message (routed %s)", async routed => {
  const older = await network(routed, false, undefined, undefined, 6);
  const materialize = launch(older);
  await expect(older.backend.materializeDirectoryLaunchpad({ directoryKey: "dir" }, { messageOrigin: contact }))
    .rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED, message: expect.stringContaining("Update PwrAgent there") });
  expect(older.methods).not.toContain("command.dispatch");
  expect(materialize).not.toHaveBeenCalled();
});

it.each(routes)("schedules and edits as the contact, and reads the contact back (routed %s)", async routed => {
  const { backend, schedule, create, update, legacy } = await scheduling(routed);
  const { action } = await schedule({ ...contact, fullAccessCleared: true });
  expect(create.mock.calls[0]![0].turn).toEqual({ input, messageOrigin: { ...contact, fullAccessCleared: true } });
  // A viewer learns who sent it, not the source that proves it.
  expect(action.turn).toEqual({ input, messageOrigin: { kind: "messaging", messaging, fullAccessCleared: true } });
  const { actions } = await backend.listScheduledThreadActions({ ...thread });
  expect(actions).toEqual([action]);
  const editor = { ...contact, messaging: { ...messaging, actor: { platformUserId: "7", displayName: "Bob" } } };
  await backend.updateScheduledThreadAction({ id: action.id, displayText: "Stop", turn: { input, messageOrigin: editor } });
  expect(update.mock.calls[0]![0].turn).toEqual({ input, messageOrigin: editor });
  expect(legacy).not.toHaveBeenCalled();
});

// The access on a message is its author's. Only messaging clears a contact.
it.each(routes)("does not read a named access as clearance for the contact (routed %s)", async routed => {
  const { backend, schedule, update, submitTurn } = await scheduling(routed);
  const { action } = await schedule();
  await backend.updateScheduledThreadAction({ id: action.id, turn: { input, executionMode: "full-access", messageOrigin: contact } });
  expect(update.mock.calls[0]![0].turn).toEqual({ input, messageOrigin: contact });
  await backend.startTurn({ ...thread, input, executionMode: "full-access", messageOrigin: contact }).catch(() => undefined);
  for (const [request] of submitTurn.mock.calls) expect(request).not.toHaveProperty("messageOrigin.fullAccessCleared");
});

// The list would fail as a whole if a row had a field that the viewer lacks.
it("still lists a contact's schedule for an older viewer, without the contact", async () => {
  const graph = await scheduling(false, 7);
  graph.stored.set("action", { ...thread, id: "action", kind: "turn", status: "scheduled", origin: "messaging", displayText: "Continue",
    scheduledFor: 1, createdAt: 1, updatedAt: 1, turn: { input, messageOrigin: contact } });
  const { actions } = await graph.backend.listScheduledThreadActions({ ...thread });
  expect(actions).toEqual([expect.objectContaining({ id: "action", origin: "messaging", turn: { input } })]);
});

it.each(routes.flatMap(routed => [[routed, 5], [routed, 7]] as const))("asks to update an owner that cannot schedule for a contact (routed %s, v%i)", async (routed, version) => {
  const { schedule, create, methods } = await scheduling(routed, version);
  await expect(schedule(contact)).rejects.toMatchObject({
    code: E.ERR_PROFILE_UNSUPPORTED, message: expect.stringContaining("Update PwrAgent there"),
  });
  expect(methods).not.toContain("command.dispatch");
  await schedule();
  expect(create).toHaveBeenCalledTimes(1);
});

// A modified peer skips the viewer's own checks and writes the wire itself.
it.each(routes)("gives a peer no way to forge the contact of a schedule (routed %s)", async routed => {
  const graph = await scheduling(routed);
  const { create, owner } = graph;
  const write = (turn: object, origin = "messaging") => send(graph, "schedule.upsert", {
    scheduledAt: BigInt(Date.now() + 60_000), target: { kind: "thread", input: "" },
    scheduleWrite: { operation: "create", kind: "turn", origin, displayText: "Continue", turn: { input, ...turn } },
  });
  await expect(graph.schedule({ ...contact, causalMessagingSource: { ...source, instanceId: "owner" } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  for (const turn of [
    { messagingOrigin: { source: { ...source, instanceId: "owner" } } },
    { messagingOrigin: { source }, messageOrigin: { kind: "automation" } },
    { messagingOrigin: { source, fullAccess: true }, executionMode: "full-access" },
    { messagingOrigin: { source }, sandbox: "danger-full-access" },
    { messageOrigin: { kind: "messaging" } },
  ]) await expect(write(turn)).rejects.toThrow();
  await expect(write({ messagingOrigin: { source } }, "desktop")).rejects.toThrow();
  expect(create).not.toHaveBeenCalled();
  await write({ messagingOrigin: { source } });
  expect(create.mock.calls[0]![0].turn!.messageOrigin).toEqual({ kind: "messaging", causalMessagingSource: { ...source, instanceId: "viewer" } });
  owner.caps.splice(owner.caps.indexOf("messaging_route"), 1);
  await expect(write({ messagingOrigin: { source } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(create).toHaveBeenCalledTimes(1);
});

const sourceThread = { ...thread, threadId: "sender" };
type Causal = Pick<AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous">;

/** Every way that an agent's text reaches a peer's thread. */
function agentPaths(graph: Network) {
  const seen: (AppServerThreadMessageOrigin | undefined)[] = [];
  const take = (request: { messageOrigin?: AppServerThreadMessageOrigin }) => { seen.push(request.messageOrigin); };
  graph.submitTurn.mockImplementation(async request => {
    take(request as { messageOrigin?: AppServerThreadMessageOrigin });
    return { status: "started", turnId: "next", entry: { ...thread, id: undefined } };
  });
  launch(graph).mockImplementation(async (...args: unknown[]) => {
    take(args[1] as { messageOrigin?: AppServerThreadMessageOrigin });
    return { backend: "codex", threadId: "launched", executionMode: "default", workMode: "local" };
  });
  Object.assign(graph.owner.desktop.backend, {
    replaceQueuedMessage: async (request: object) => { take(request); return { ...thread, queueStatus: "queued", queueEntryId: "new", turnId: "new" }; },
    controlActiveTurn: async (request: { requestId: string; messageOrigin?: AppServerThreadMessageOrigin }) => {
      take(request);
      return { ...thread, ok: true, requestId: request.requestId, turnId: "active", disposition: "steered" };
    },
  });
  const { backend } = graph;
  const run = {
    send: (messageOrigin: AppServerThreadMessageOrigin) => backend.startTurn({ ...thread, input, messageOrigin }),
    launch: (messageOrigin: AppServerThreadMessageOrigin) => backend.materializeDirectoryLaunchpad({ directoryKey: "dir", input }, { messageOrigin }),
    replace: (messageOrigin: AppServerThreadMessageOrigin) => backend.replaceQueuedMessage({ ...thread, input, queueEntryId: "old", messageOrigin }),
    steer: (messageOrigin: AppServerThreadMessageOrigin) => backend.controlActiveTurn({
      ...thread, operation: "steer", requestId: crypto.randomUUID(), expectedTurnId: "active", input, messageOrigin,
    }),
  };
  return { run, seen };
}

// The model: the owner receives the contact that the sender's turn had. The
// source names the machine that can verify it, which the sender may not be.
it.each(routes)("keeps the contact behind an agent's message, whoever can verify it (routed %s)", async routed => {
  const graph = await network(routed);
  const { run, seen } = agentPaths(graph);
  const machine = fc.constantFrom(undefined, "viewer", "owner", "third");
  const causal = fc.oneof(
    fc.constant<Causal>({}), fc.constant<Causal>({ causalMessagingAmbiguous: true }),
    machine.map((instanceId): Causal => ({ causalMessagingSource: { ...source, ...(instanceId && { instanceId }) } })),
  );
  await fc.assert(fc.asyncProperty(fc.constantFrom("send", "launch", "replace", "steer"), causal, async (path, cause) => {
    seen.length = 0;
    await run[path]({ kind: "agent", sourceThread, ...cause });
    const named: MessagingCausalSourceRef | undefined = cause.causalMessagingSource;
    expect(seen).toEqual([{ kind: "agent", sourceThread: { ...sourceThread, instanceId: "viewer" },
      ...(cause.causalMessagingAmbiguous && { causalMessagingAmbiguous: true }),
      ...(named && { causalMessagingSource: { ...named, instanceId: named.instanceId ?? "viewer" } }) }]);
  }), { numRuns: 5, examples: [["send", { causalMessagingSource: source }], ["launch", { causalMessagingSource: source }], ["replace", { causalMessagingAmbiguous: true }], ["steer", { causalMessagingSource: source }]] });
});

it.each(routes)("sends nothing to an owner that would lose the contact behind an agent's message (routed %s)", async routed => {
  const graph = await network(routed, false, undefined, undefined, 7);
  const { run, seen } = agentPaths(graph);
  for (const path of ["send", "launch", "replace", "steer"] as const) {
    for (const cause of [{ causalMessagingSource: source }, { causalMessagingAmbiguous: true }]) {
      await expect(run[path]({ kind: "agent", sourceThread, ...cause })).rejects.toMatchObject({
        code: E.ERR_PROFILE_UNSUPPORTED, message: expect.stringContaining("Update PwrAgent there"),
      });
    }
  }
  expect(graph.methods).not.toContain("command.dispatch");
  // An agent that no contact caused still reaches that owner.
  for (const path of ["send", "launch", "replace", "steer"] as const) await run[path]({ kind: "agent", sourceThread });
  expect(seen).toHaveLength(4);
});

it.each(routes)("needs the messaging route for a contact behind an agent's message (routed %s)", async routed => {
  const graph = await network(routed);
  const { run, seen } = agentPaths(graph);
  await expect(send(graph, "turn.start", { input: "Continue", queuePolicy: "queue",
    messageOrigin: { kind: "agent", causalMessagingSource: source, causalMessagingAmbiguous: true } })).rejects.toThrow();
  graph.owner.caps.splice(graph.owner.caps.indexOf("messaging_route"), 1);
  await expect(run.send({ kind: "agent", sourceThread, causalMessagingSource: source })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(seen).toEqual([]);
  await run.send({ kind: "agent", sourceThread });
  expect(seen).toHaveLength(1);
});

// A steer joins the running turn, whatever access the next turn will have.
it.each(routes)("lets a contact steer a peer's Full Access turn only when cleared (routed %s)", async routed => {
  const graph = await network(routed);
  const steerTurn = vi.fn(async () => ({ ...thread, turnId: "active", disposition: "steered" as const }));
  Object.assign(graph.owner.desktop.registry, { steerTurn });
  const mode = fc.constantFrom("default", "auto", "full-access");
  let requests = 0;
  await fc.assert(fc.asyncProperty(mode, mode, fc.boolean(), async (running, next, cleared) => {
    steerTurn.mockClear();
    const registry = vi.mocked(graph.owner.desktop.registry);
    registry.resolveTurnExecutionMode.mockResolvedValue(running);
    registry.resolveNextTurnExecutionMode.mockResolvedValue(next);
    const outcome = await graph.backend.steerTurn({ ...thread, input, expectedTurnId: "active", requestId: "steer-" + ++requests,
      messageOrigin: { ...contact, ...(cleared && { fullAccessCleared: true as const }) } } as Parameters<typeof graph.backend.steerTurn>[0])
      .then(() => "steered", (error: Error) => error.message);
    const allowed = cleared || running !== "full-access";
    expect(outcome).toEqual(allowed ? "steered" : expect.stringContaining("The current turn has Full Access"));
    expect(steerTurn.mock.calls).toEqual(allowed ? [[expect.anything(), { ...contact, ...(cleared && { fullAccessCleared: true }) }, "messaging"]] : []);
  }), { numRuns: 5, examples: [["full-access", "default", false], ["default", "full-access", false], ["full-access", "full-access", true]] });
});
