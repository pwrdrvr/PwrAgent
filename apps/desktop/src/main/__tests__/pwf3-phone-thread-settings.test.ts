import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commandSchemas } from "@pwragent/shared/contracts/pwf3-registry";
import { threadSettingsRequest, threadSettingsSnapshot } from "@pwragent/shared/contracts/pwf3-thread-settings";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { commandIdentity, prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import { fields } from "../../../../../packages/federation/relay/viewer";
import { describeThreadSettings } from "../federation/connect-thread-settings";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createTestDesktopBackendRegistry, discoverCodexBackendForTest, MockBackendClient } from "./helpers/backend-registry-fixture";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

vi.mock("../app-server/backend-registry", async load => ({ ...await load(), getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const target = { backend: "codex" as const, threadId: "same" };
const models = ["fixture-a", "fixture-b"].map((id, index) => ({ id, current: !index,
  supportsReasoning: true, defaultReasoningEffort: "low", reasoningEfforts: ["low", "high"] }));

async function graph({ scopes = 15n, consent = true, version = 29 } = {}) {
  const registries = new Map<string, ReturnType<typeof createTestDesktopBackendRegistry>>();
  const policy = { consent };
  const t = await topology(gatewayId, [ownerIds[0]], id => ({
    settings: (thread, wireOwner) => describeThreadSettings(registries.get(id)!, wireOwner, thread),
  }), { settingsAllowed: () => policy.consent }, undefined, true);
  const stores = new Map<string, SqliteOverlayStore>();
  for (const host of [t.gateway, ...t.owners]) {
    const overlay = new SqliteOverlayStore(host.db!);
    await overlay.setThreadModelSettings({ ...target, model: "fixture-a", reasoningEffort: "low" });
    const registry = createTestDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [], models }), overlayStore: overlay,
    });
    await discoverCodexBackendForTest(registry);
    registries.set(host.id, registry); stores.set(host.id, overlay);
    for (const method of ["setThreadModelSettings", "setThreadExecutionMode", "validateThreadSettingsChange",
      "getActiveTurnForThread", "isThreadLocked"] as const) {
      Object.assign(host.registry, { [method]: registry[method].bind(registry) });
    }
    t.gateway.grants.set(host.id, 7); host.grants.set(t.gateway.id, 7);
  }
  const owner = t.owners[0]!;
  const hop = await link(t.gateway, owner, version);
  const phone = await connectPhone(t.gateway, t.reads, scopes);
  return { ...t, owner, phone, policy, registries, stores,
    async read(remote?: string) {
      const wireOwner = remote ?? gatewayId;
      // Diagnose the actual owner projection before crossing the encrypted boundary.
      await describeThreadSettings(registries.get(wireOwner)!, wireOwner, target);
      try {
        return decodeValue(threadSettingsSnapshot, await phone.viewer.read("connect.settings", fields(encodeValue(threadSettingsRequest,
          { owner: wireOwner, thread: target })), remote));
      } catch (error) {
        throw new Error("Settings read: " + JSON.stringify(error, Object.getOwnPropertyNames(error)), { cause: error });
      }
    },
    async close() { phone.close(); hop.close(); for (const registry of registries.values()) await registry.close(); },
  };
}

it.each([false, true])("changes the exact owner's model with native receipts, preserving the other owner (routed %s)", async routed => {
  const g = await graph();
  try {
    const remote = routed ? g.owner.id : undefined;
    const snapshot = await g.read(remote);
    expect(snapshot.writable).toBe(true);
    const client = g.phone.viewer.operations(remote);
    const command = await prepareCommand({ tag: "thread.model" as const, owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
      typedInput: { backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision } } });
    const [first, duplicate] = await Promise.all([client.command(command), client.command(command)]);
    expect(first).toMatchObject({ state: "completed", outcome: "completed", owner: command.owner, target });
    expect(duplicate.result).toEqual(first.result);
    expect(commandIdentity(command)).toHaveProperty("phoneSettings", true);
    expect(await client.receipt(commandIdentity(command))).toEqual(first);
    expect(await g.stores.get(client.peer)!.getThreadOverlayState(target)).toMatchObject({ model: "fixture-b", reasoningEffort: "high" });
    expect(await g.stores.get(routed ? gatewayId : g.owner.id)!.getThreadOverlayState(target)).toMatchObject({ model: "fixture-a", reasoningEffort: "low" });
    await expect(client.command(await prepareCommand({ ...command, typedInput: { ...command.typedInput, model: "fixture-a" } })))
      .rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect((await g.read(remote)).model.saved).toEqual({ model: "fixture-b", effort: "high" });
  } finally { await g.close(); }
});

it.each([false, true])("requires explicit settings consent in addition to sending (routed %s)", async routed => {
  const g = await graph({ consent: false });
  try {
    const remote = routed ? g.owner.id : undefined;
    const snapshot = await g.read(remote);
    expect(snapshot.writable).toBe(false);
    const client = g.phone.viewer.operations(remote);
    await expect(client.command(await prepareCommand({ tag: "thread.model", owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
      typedInput: { backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision } } }))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect((await g.stores.get(client.peer)!.getThreadOverlayState(target))?.model).toBe("fixture-a");
  } finally { await g.close(); }
});

it.each([false, true])("fences an admitted settings change when its phone loses consent (routed %s)", async routed => {
  const g = await graph();
  const remote = routed ? g.owner.id : undefined, registry = g.registries.get(remote ?? gatewayId)!;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const abort = new AbortController();
  try {
    const snapshot = await g.read(remote), original = registry.readThreadSettingsState.bind(registry);
    let reads = 0;
    vi.spyOn(registry, "readThreadSettingsState").mockImplementation(async ref => {
      const state = await original(ref);
      if (++reads === 2) { entered.resolve(); await release.promise; }
      return state;
    });
    const host = routed ? g.owner : g.gateway;
    const setter = registry.setThreadModelSettings.bind(registry);
    Object.assign(host.registry, { async setThreadModelSettings(...args: Parameters<typeof setter>) {
      try { return await setter(...args); } finally { done.resolve(); }
    } });
    const client = g.phone.viewer.operations(remote);
    const command = await prepareCommand({ tag: "thread.model", owner: client.peer, target,
      requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: {
        backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision },
      } });
    const result = client.command(command, abort.signal).catch(() => undefined);
    await entered.promise;
    g.policy.consent = false; g.reads.refreshSettingsPolicy(); abort.abort(); release.resolve();
    await done.promise; await result;
    expect((await g.stores.get(client.peer)!.getThreadOverlayState(target))?.model).toBe("fixture-a");
  } finally { release.resolve(); abort.abort(); await g.close(); }
});

it.each([false, true])("rejects Full Access without informed confirmation before admitting the command (routed %s)", async routed => {
  const g = await graph();
  try {
    const remote = routed ? g.owner.id : undefined;
    const snapshot = await g.read(remote);
    const client = g.phone.viewer.operations(remote);
    await expect(client.command(await prepareCommand({ tag: "execution.set", owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
      typedInput: { mode: "full-access", modeDetails: true, phoneSettings: { expectedRevision: snapshot.access!.revision } } })))
      .rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
    expect((await g.stores.get(client.peer)!.getThreadOverlayState(target))?.executionMode).not.toBe("full-access");
  } finally { await g.close(); }
});

it("keeps read-only phones read-only and still connects to an older computer", async () => {
  const g = await graph({ scopes: 3n, version: 28 });
  try {
    expect(g.phone.viewer.connect).toBe(29);
    const current = await g.read();
    expect(current.writable).toBe(false);
    const command = await prepareCommand({ tag: "thread.model", owner: gatewayId, target,
      requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: {
        backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: current.model.revision },
      } });
    // The shipped viewer refuses this before sending. Also exercise the
    // decoded owner ingress with the authenticated read-only session.
    await expect(g.phone.viewer.operations().command(command)).rejects.toThrow();
    const replies: Parameters<typeof g.phone.session.send>[0][] = [];
    const capture = vi.spyOn(g.phone.session, "send").mockImplementation(frame => { replies.push(frame); });
    await g.reads.handle({ lane: 2, streamId: 99, flags: 0, frameType: 1,
      payload: encodeCbor(new Map<number, import("@pwragent/shared/contracts/pwf3").DetCbor>([[1, "command.dispatch"], [3, encodeValue(commandSchemas(command.tag).dispatch, command)]])),
    }, new AbortController().signal, g.phone.session);
    capture.mockRestore();
    const refused = replies.find(frame => frame.frameType === 3);
    expect(refused).toBeDefined();
    expect(body(refused!.payload).get(1)).toBe(E.ERR_SCOPE_DENIED);
    await expect(g.read(g.owner.id)).rejects.toThrow();
    expect([...g.stores.values()].length).toBe(2);
    for (const store of g.stores.values()) expect((await store.getThreadOverlayState(target))?.model).toBe("fixture-a");
  } finally { await g.close(); }
});

it("budgets one real owner model save, duplicate submission and read-only refreshes", async () => {
  const g = await graph();
  try {
    const snapshot = await g.read();
    const client = g.phone.viewer.operations();
    const command = await prepareCommand({ tag: "thread.model" as const, owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
      typedInput: { backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision } } });
    const { writes } = await measureSqliteWrites(async () => {
      expect((await client.command(command)).outcome).toBe("completed");
      expect((await client.command(command)).outcome).toBe("completed");
      await g.read(); await g.read();
    });
    expectSqliteWriteBudget({ scenario: "phone-thread-model-save", note: "One owner model save plus a duplicate and two settings reads", writes });
  } finally { await g.close(); }
});

it("budgets one confirmed native access save and its duplicate without touching another owner", async () => {
  const g = await graph();
  try {
    const snapshot = await g.read();
    const client = g.phone.viewer.operations();
    const command = await prepareCommand({ tag: "execution.set", owner: client.peer, target,
      requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { mode: "full-access", modeDetails: true,
        phoneSettings: { expectedRevision: snapshot.access!.revision, confirmFullAccess: true } } });
    const { writes } = await measureSqliteWrites(async () => {
      expect((await client.command(command)).outcome).toBe("completed");
      expect((await client.command(command)).outcome).toBe("completed");
      expect((await g.read()).access?.applied).toBe("full-access");
      await g.read();
    });
    expect(await g.stores.get(gatewayId)!.getThreadOverlayState(target)).toMatchObject({ executionMode: "full-access" });
    expect((await g.stores.get(g.owner.id)!.getThreadOverlayState(target))?.executionMode).not.toBe("full-access");
    expectSqliteWriteBudget({ scenario: "phone-thread-access-save", note: "One confirmed native access save plus a duplicate and two settings reads", writes });
  } finally { await g.close(); }
});
