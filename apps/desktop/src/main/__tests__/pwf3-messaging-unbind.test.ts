import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import {
  MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE as FORBIDDEN,
  MESSAGING_BINDING_REVOKE_OFFLINE_MESSAGE as OFFLINE,
  MESSAGING_BINDING_REVOKE_UNCONFIRMED_MESSAGE as UNCONFIRMED,
  MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE as UNSUPPORTED,
  type FederationRevokeThreadMessagingBindingResultV1,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch } from "@pwragent/shared/contracts/pwf3-registry";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { expect, it, onTestFinished, vi } from "vitest";
import * as authority from "../federation/pwf3-thread-authority";
import { unbindRemoteThreadMessagingBinding } from "../messaging/thread-binding-revoke-federation";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const chip = { ...thread, bindingId: "binding:telegram:chat:codex:t" };
const target = { scope: "remote", instanceId: "owner" } as const;
const REVOKE = "messaging_binding_revoke_v1";

async function setup(routed: boolean, published?: Parameters<typeof network>[7]) {
  const graph = await network(routed, false, undefined, undefined, undefined, false, false, published);
  const { owner, viewer, gateway, backend } = graph;
  for (const node of [owner, viewer, gateway]) node?.caps.push(REVOKE);
  const revoke = vi.fn(async (_request: object, _options?: object): Promise<FederationRevokeThreadMessagingBindingResultV1> =>
    ({ outcome: "revoked", notifiedPlatform: true }));
  Object.assign(owner.desktop.backend, { revokeThreadMessagingBindingV1: revoke });
  // The viewer believes the owner takes Unbind, as after a stale directory.
  const unbind = (request: typeof chip & { connectionId?: string } = chip) =>
    unbindRemoteThreadMessagingBinding({ ...request, federationTarget: target }, target, {
      connectedPeerTargets: () => [{ target, capabilities: [REVOKE, "turn_control"] }],
      remoteBackend: () => backend,
    });
  return { ...graph, revoke, unbind };
}

function drop(caps: FederationCapability[], capability: FederationCapability) {
  caps.splice(caps.indexOf(capability), 1);
}

function command(input: Partial<Dispatch> = {}) {
  return {
    tag: "messaging.unbind", owner: "owner", requestId: "click", target: thread, typedInput: { bindingId: chip.bindingId },
    createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), ...input,
  } as Dispatch;
}

it.each([false, true])("sends each forwarded field and the authenticated viewer to the owner (routed %s)", async routed => {
  const { revoke, unbind, legacy, methods } = await setup(routed);
  expect(await unbind()).toEqual({ revoked: true, bindingId: chip.bindingId });
  expect(revoke).toHaveBeenLastCalledWith(chip, { requesterInstanceId: "viewer" });
  revoke.mockResolvedValueOnce({ outcome: "not_found", notifiedPlatform: false });
  expect(await unbind({ ...chip, connectionId: "work" })).toEqual({ revoked: false, bindingId: chip.bindingId });
  expect(revoke).toHaveBeenLastCalledWith({ ...chip, connectionId: "work" }, { requesterInstanceId: "viewer" });
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(methods).toContain("command.dispatch");
  expect(legacy).not.toHaveBeenCalled();
});

it("writes one durable receipt per Unbind, besides the revoke itself", async () => {
  const { unbind } = await setup(false);
  const { result, writes } = await measureSqliteWrites(unbind);
  expect(result.revoked).toBe(true);
  expectSqliteWriteBudget({
    scenario: "native-messaging-unbind",
    note: "Durable acceptance, dispatch and terminal receipt for one peer's Unbind, excluding the revoke.",
    writes,
  });
});

// The owner decides on its own live capabilities, whatever the viewer shows.
it.each(["turn_control", "messaging_route", REVOKE] as const)("refuses without %s and says why", async withheld => {
  const { owner, revoke, unbind, legacy } = await setup(false);
  drop(owner.caps, withheld);
  await expect(unbind()).rejects.toThrow(FORBIDDEN);
  expect(revoke).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([
  { name: "operate threads", scope: Pwf3GrantScope.SCOPE_THREAD_OPERATE },
  { name: "manage messaging", scope: Pwf3GrantScope.SCOPE_MESSAGING_MANAGE },
])("refuses a session that may not $name", async ({ scope }) => {
  const { last, revoke, unbind } = await setup(false);
  last.pin.scopes = last.server.receiveScopes & ~scope;
  last.server.refresh();
  await expect(unbind()).rejects.toThrow(FORBIDDEN);
  expect(revoke).not.toHaveBeenCalled();
});

it("refuses an authenticated phone and an unknown backend", async () => {
  const { client, revoke } = await setup(false);
  const callerScope = "phone:device-1";
  const phone = vi.spyOn(authority, "deviceCallerNamespace").mockReturnValue(callerScope);
  onTestFinished(() => { phone.mockRestore(); });
  await expect(client.command(command({ callerScope }))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  phone.mockRestore();
  await expect(client.command(command({ target: { backend: "nope", threadId: "t" } as never }))).rejects.toMatchObject({
    code: E.ERR_SCOPE_DENIED,
  });
  expect(revoke).not.toHaveBeenCalled();
});

it("tells the operator to update an owner whose session or host predates the command", async () => {
  const older = await setup(false, { side: "owner", connect: 1 });
  await expect(older.unbind()).rejects.toThrow(UNSUPPORTED);
  expect(older.revoke).not.toHaveBeenCalled();
  const unbound = await setup(false);
  Object.assign(unbound.owner.desktop.backend, { revokeThreadMessagingBindingV1: undefined });
  await expect(unbound.unbind()).rejects.toThrow(UNSUPPORTED);
});

it("reports an owner that failed part way as unconfirmed, and lets the operator ask again", async () => {
  const { revoke, unbind } = await setup(false);
  revoke.mockRejectedValueOnce(new Error("store closed"));
  await expect(unbind()).rejects.toThrow(UNCONFIRMED);
  expect(await unbind()).toEqual({ revoked: true, bindingId: chip.bindingId });
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("reports an owner that drops mid-request as offline", async () => {
  const { first, revoke, unbind } = await setup(false);
  const finish = Promise.withResolvers<{ outcome: "revoked"; notifiedPlatform: boolean }>();
  revoke.mockReturnValueOnce(finish.promise);
  const result = unbind();
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledOnce());
  first.disconnect();
  await expect(result).rejects.toThrow(OFFLINE);
  finish.resolve({ outcome: "revoked", notifiedPlatform: true });
});

it.each([false, true])("recovers an answer lost with the connection without a second revoke (routed %s)", async routed => {
  const { first, reconnect, revoke, unbind } = await setup(routed);
  const held = first.holdReply();
  const result = unbind();
  await held;
  expect(revoke).toHaveBeenCalledOnce();
  await reconnect();
  first.disconnect();
  expect(await result).toEqual({ revoked: true, bindingId: chip.bindingId });
  expect(revoke).toHaveBeenCalledOnce();
});
