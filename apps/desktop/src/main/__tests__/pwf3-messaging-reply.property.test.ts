import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadMessageOrigin, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const input = [{ type: "text" as const, text: "Continue" }];
const messaging = {
  platform: "telegram" as const,
  surface: { id: "chat", kind: "dm" as const, title: "Release" },
  actor: { platformUserId: "42", displayName: "Alice", username: "alice" },
};
const source = { ownerId: "profile", requestId: "request", connectionId: "bot", surfaceSelector: "surface" };
const received: AppServerThreadMessageOrigin = {
  kind: "messaging", messaging, causalMessagingSource: { ...source, instanceId: "viewer" },
};
const modes = ["default", "auto", "full-access"] as const;

type Network = Awaited<ReturnType<typeof network>>;

function start(backend: Network["backend"], messageOrigin = received, executionMode?: ThreadExecutionMode) {
  return backend.startTurn({ ...thread, input, messageOrigin, executionMode });
}

function steer(backend: Network["backend"], requestId: string, messageOrigin = received) {
  return backend.steerTurn({ ...thread, input, expectedTurnId: "active", requestId, messageOrigin });
}

function ownerSteer({ owner }: Network) {
  const steerTurn = vi.fn(async () => ({ ...thread, turnId: "active", disposition: "steered" as const }));
  Object.assign(owner.desktop.registry, { steerTurn });
  return steerTurn;
}

function ownerAccess({ owner }: Network, mode: ThreadExecutionMode) {
  vi.mocked(owner.desktop.registry.resolveNextTurnExecutionMode).mockResolvedValue(mode);
}

it.each([false, true])("starts a contact's reply as a messaging turn from the authenticated peer (routed %s)", async routed => {
  const { backend, submitTurn, legacy } = await network(routed);
  await expect(start(backend, received, "default")).resolves.toMatchObject({ turnId: "next" });
  expect(submitTurn.mock.calls).toEqual([[
    expect.objectContaining({ ...thread, input, origin: "messaging", messageOrigin: received }), "messaging",
  ]]);
  // The thread's own access applies. An explicit mode would change the thread.
  expect(submitTurn.mock.calls[0]![0]).not.toHaveProperty("executionMode");
  expect(submitTurn.mock.calls[0]![0]).not.toHaveProperty("messagingOrigin");
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("steers with the contact's origin, never as the operator (routed %s)", async routed => {
  const graph = await network(routed);
  const steerTurn = ownerSteer(graph);
  await steer(graph.backend, "steer");
  expect(steerTurn.mock.calls).toEqual([[expect.objectContaining({ ...thread, input }), received, "messaging"]]);
});

it("marks a contact without a retained source ambiguous, so no tool runs as the operator", async () => {
  const graph = await network(false);
  const steerTurn = ownerSteer(graph);
  const ambiguous = { kind: "messaging", causalMessagingAmbiguous: true };
  await start(graph.backend, { kind: "messaging" });
  await start(graph.backend, { ...received, causalMessagingAmbiguous: true });
  await steer(graph.backend, "steer", { kind: "messaging" });
  expect(graph.submitTurn.mock.calls.map(([request]) => (request as { messageOrigin?: unknown }).messageOrigin))
    .toEqual([ambiguous, { ...ambiguous, messaging }]);
  expect(steerTurn.mock.calls).toEqual([[expect.anything(), ambiguous, "messaging"]]);
});

// The model is one rule: the contact runs on a Full Access thread only if
// the sender cleared it for Full Access, whatever the sender last read.
it.each([false, true])("runs a contact at Full Access only when the sender cleared it (routed %s)", async routed => {
  const graph = await network(routed);
  await fc.assert(fc.asyncProperty(fc.constantFrom(...modes), fc.constantFrom(undefined, ...modes), fc.boolean(), async (access, seen, cleared) => {
    graph.submitTurn.mockClear();
    ownerAccess(graph, access);
    const outcome = await start(graph.backend, { ...received, ...(cleared && { fullAccessCleared: true as const }) }, seen).then(() => "ran", (error: Error) => error.message);
    const allowed = access !== "full-access" || cleared;
    expect(outcome).toEqual(allowed ? "ran" : expect.stringContaining("has Full Access"));
    expect(graph.submitTurn).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(graph.submitTurn.mock.calls[0]![0]).not.toHaveProperty("executionMode");
  }), { numRuns: 5, examples: [["full-access", "default", false], ["full-access", "full-access", false], ["full-access", "default", true]] });
});

it("tells the contact when access changes while the owner admits the reply", async () => {
  const graph = await network(false);
  vi.mocked(graph.owner.desktop.registry.resolveNextTurnExecutionMode).mockResolvedValueOnce("default").mockResolvedValueOnce("full-access");
  await expect(start(graph.backend)).rejects.toThrow("Check the thread's access there");
  expect(graph.submitTurn).not.toHaveBeenCalled();
});

it.each([false, true])("refuses a source that names another machine (routed %s)", async routed => {
  const graph = await network(routed);
  const steerTurn = ownerSteer(graph);
  for (const instanceId of ["owner", "gateway", "someone"]) {
    const forged = { ...received, causalMessagingSource: { ...source, instanceId } };
    await expect(start(graph.backend, forged)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    await expect(steer(graph.backend, "steer", forged)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(graph.submitTurn).not.toHaveBeenCalled();
  expect(steerTurn).not.toHaveBeenCalled();
});

// A modified peer skips the viewer's own checks and writes the wire itself.
it.each([false, true])("gives a peer that writes its own wire no way to forge a contact (routed %s)", async routed => {
  const { client, submitTurn } = await network(routed);
  const send = (typedInput: object) => client.command({
    tag: "turn.start", owner: "owner", requestId: crypto.randomUUID(), payloadHash: new Uint8Array(32),
    createdAtMs: BigInt(Date.now()), target: thread, typedInput: { input: "Continue", queuePolicy: "queue", ...typedInput },
  } as Parameters<typeof client.command>[0]);
  for (const typedInput of [
    { messagingOrigin: { source: { ...source, instanceId: "owner" } } },
    { messageOrigin: { kind: "messaging" } },
    { messagingOrigin: { source }, messageOrigin: { kind: "automation" } },
    { messagingOrigin: { source, fullAccess: true }, executionMode: "full-access" },
    { messagingOrigin: { source }, sandbox: "danger-full-access" },
  ]) await expect(send(typedInput)).rejects.toThrow();
  expect(submitTurn).not.toHaveBeenCalled();
  await send({ messagingOrigin: { source } });
  expect(submitTurn.mock.calls).toEqual([[expect.objectContaining({
    messageOrigin: { kind: "messaging", causalMessagingSource: { ...source, instanceId: "viewer" } },
  }), "messaging"]]);
});

// A fallback starts a turn, which needs the Full Access check of turn.start.
it.each([[false, "queue"], [true, "queue"], [false, "start"], [true, "start"]] as const)("never lets a contact's steer start a turn (routed %s, fallback %s)", async (routed, fallback) => {
  const graph = await network(routed);
  ownerAccess(graph, "full-access");
  const submitTurnIfIdle = vi.fn(async () => ({ status: "started" as const, turnId: "next" }));
  Object.assign(graph.owner.desktop.registry, {
    steerTurn: vi.fn(async () => { throw new Error("no active turn to steer"); }), submitTurnIfIdle,
  });
  const send = (mode: "none" | "queue" | "start") => graph.client.command({
    tag: "turn.steer", owner: "owner", requestId: crypto.randomUUID(), payloadHash: new Uint8Array(32),
    createdAtMs: BigInt(Date.now()), target: thread,
    typedInput: { input: "Continue", expectedTurnId: "ended", fallback: mode, messagingOrigin: { source } },
  });
  await send(fallback).catch(() => undefined);
  expect(graph.submitTurn).not.toHaveBeenCalled();
  expect(submitTurnIfIdle).not.toHaveBeenCalled();
  expect(graph.methods).not.toContain("command.dispatch");
  await send("none").catch(() => undefined);
  expect(graph.methods).toContain("command.dispatch");
  expect(graph.submitTurn).not.toHaveBeenCalled();
});

it.each([false, true])("needs the messaging route that the owner grants (routed %s)", async routed => {
  const graph = await network(routed);
  const steerTurn = ownerSteer(graph);
  graph.owner.caps.splice(graph.owner.caps.indexOf("messaging_route"), 1);
  await expect(start(graph.backend)).rejects.toMatchObject({
    code: E.ERR_SCOPE_DENIED, message: expect.stringContaining("does not accept messages from a messaging app"),
  });
  await expect(steer(graph.backend, "steer")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(graph.submitTurn).not.toHaveBeenCalled();
  expect(steerTurn).not.toHaveBeenCalled();
});

// v1.6.39 offers THREADS_CORE v5. It has no field for a contact.
it.each([[false, 5], [true, 5], [false, 6], [true, 6]])("asks to update an older owner and sends nothing (routed %s, v%i)", async (routed, version) => {
  const graph = await network(routed, false, undefined, undefined, version);
  const steerTurn = ownerSteer(graph);
  const refusal = { code: E.ERR_PROFILE_UNSUPPORTED, message: expect.stringContaining("Update PwrAgent there") };
  await expect(start(graph.backend)).rejects.toMatchObject(refusal);
  await expect(steer(graph.backend, "steer")).rejects.toMatchObject(refusal);
  expect(graph.methods).not.toContain("command.dispatch");
  expect(graph.submitTurn).not.toHaveBeenCalled();
  expect(steerTurn).not.toHaveBeenCalled();
  expect(graph.legacy).not.toHaveBeenCalled();
  // The operator's own reply still works there.
  await expect(graph.backend.startTurn({ ...thread, input })).resolves.toMatchObject({ turnId: "next" });
});
