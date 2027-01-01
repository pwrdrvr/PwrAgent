import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { threadSettingsRequest, threadSettingsSnapshot } from "@pwragent/shared/contracts/pwf3-thread-settings";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { prepareCommand } from "@pwragent/federation/pwf3-client/commands";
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
    const command = await prepareCommand({ tag: "thread.model" as const, owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
      typedInput: { backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision } } });
    const [first, duplicate] = await Promise.all([client.command(command), client.command(command)]);
    expect(first).toMatchObject({ state: "completed", outcome: "completed", owner: command.owner, target });
    expect(duplicate.result).toEqual(first.result);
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
    await expect(client.command(await prepareCommand({ tag: "thread.model", owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
      typedInput: { backend: "codex", model: "fixture-b", modelOptions: { model: "fixture-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: snapshot.model.revision } } }))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect((await g.stores.get(client.peer)!.getThreadOverlayState(target))?.model).toBe("fixture-a");
  } finally { await g.close(); }
});

it.each([false, true])("rejects Full Access without informed confirmation before admitting the command (routed %s)", async routed => {
  const g = await graph();
  try {
    const remote = routed ? g.owner.id : undefined;
    const snapshot = await g.read(remote);
    const client = g.phone.viewer.operations(remote);
    await expect(client.command(await prepareCommand({ tag: "execution.set", owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
      typedInput: { mode: "full-access", modeDetails: true, phoneSettings: { expectedRevision: snapshot.access!.revision } } })))
      .rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
    expect((await g.stores.get(client.peer)!.getThreadOverlayState(target))?.executionMode).not.toBe("full-access");
  } finally { await g.close(); }
});

it("keeps read-only phones read-only and still connects to an older computer", async () => {
  const g = await graph({ scopes: 3n, version: 28 });
  try {
    expect(g.phone.viewer.connect).toBe(29);
    expect((await g.read()).writable).toBe(false);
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
    const command = await prepareCommand({ tag: "thread.model" as const, owner: client.peer, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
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
