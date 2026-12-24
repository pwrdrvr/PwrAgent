import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { usageAccountKey } from "../usage-account-identity";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("uses a live full-access Factory Agent over MCP without granting profile or cross-project authority", async () => {
  const db = openInMemoryStateDb();
  const storage = new TurnRoutingStore(db);
  const routing = new TurnRoutingService(storage, undefined, async () => undefined, () => false);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({}), overlayStore: new SqliteOverlayStore(db),
    turnRouting: routing, isBootstrapMode: () => false,
  });
  const { setup, projectKey, identity } = automaticFixture();
  const threadRef = setup.eligibleThreadRefs[0]!;
  setup.automation.models = { investigation: "primary", fallback: "backup" };
  const context = { backend: identity.backend, role: "investigation", stepKind: "prompt" };
  const rule = { id: "hour", match: { projectKey }, set: {}, group: [{ backend: "codex", model: "backup" }],
    factory: { durationMs: 3_600_000 } };
  const actor = { backend: identity.backend, threadId: "manager", turnId: "live" };
  const client = new Client({ name: "factory-routing-fixture", version: "1" });
  let now = 1_000_000;
  const call = async (name: string, args: Record<string, unknown>) =>
    client.callTool({ name: "routing_rule_" + name, arguments: args, _meta: { threadId: actor.threadId } });
  try {
    registryModules(registry).turnState.registerTurn("codex:manager:live");
    const access = vi.spyOn(registry, "resolveAgentCallerExecutionMode").mockResolvedValue("full-access");
    vi.spyOn(registry, "getThreadAgentMetadata").mockResolvedValue({ name: "Manager" } as never);
    registry.assignedAgents = { store: { tools: () => undefined } } as never;
    const providers = await registry.listBackends();
    vi.spyOn(registry, "listBackends").mockResolvedValue({ ...providers, backends: [{
      kind: "codex", available: true, capabilities: { startTurn: true }, account: { accountId: "a", planType: "plan" },
      launchpadOptions: { models: [{ id: "primary" }, { id: "backup" }] },
    } as never] });
    routing.factory = { registry, readSetup: async key => ({ ...setup, projectKey: key }), now: () => now };
    vi.spyOn(registry, "factoryUsageWindows").mockImplementation(() => [{
      backend: "codex", account: usageAccountKey({ accountId: "a" })!, plan: "plan", observedAt: now,
      limit: { name: "rolling", resetAt: now + 10_000, usedPercent: 1 },
    }]);
    const registration = await registry["agentToolMcpServer"]!.registerClient(actor);
    await client.connect(new StreamableHTTPClientTransport(new URL(registration.server.url), {
      requestInit: { headers: Object.fromEntries(registration.server.headers.map(({ name, value }) => [name, value])) },
    }));
    expect(await call("test", { context })).toMatchObject({ isError: true, structuredContent: { code: "forbidden" } });
    const listed = (await call("list", { projectKey })).structuredContent as { usage: { window: string; resetAt: number }[] };
    const { window, resetAt } = listed.usage[0]!;
    const forged = { ...rule, enabled: false, factory: { durationMs: 100_000,
      usage: { window, resetAt: now - 1, condition: "after_reset" } } };
    expect(await call("upsert", { projectKey, rule: forged })).toMatchObject({ isError: true });
    const conditional = { ...forged, enabled: true, factory: { ...forged.factory, usage: { ...forged.factory.usage, resetAt } } };
    expect(await call("upsert", { projectKey, rule: conditional })).toMatchObject({ structuredContent: { rule: { id: rule.id } } });
    const test = () => call("test", { context, threadRef, projectKey });
    expect(await test()).toMatchObject({ structuredContent: { effective: { model: "primary" } } });
    now = resetAt;
    expect(await test()).toMatchObject({ structuredContent: { effective: { model: "backup" } } });
    expect(await call("upsert", { rule, projectKey })).toMatchObject({ structuredContent: { rule: { id: rule.id } } });
    expect(await test()).toMatchObject({ structuredContent: { effective: { model: "backup" }, until: now + 3_600_000 } });
    expect(await call("delete", { projectKey: "directory:/other", id: rule.id })).toMatchObject({ isError: true });
    expect(await call("upsert", { projectKey, rule: { ...rule, set: { apiKeyId: "ak_12345678" } } })).toMatchObject({ isError: true });
    access.mockResolvedValue("default");
    expect(await call("delete", { projectKey, id: rule.id })).toMatchObject({ isError: true });
    access.mockResolvedValue("full-access");
    expect(new TurnRoutingStore(db).get(rule.id)?.factory?.startsAt).toBe(now);
    now += 3_600_000;
    expect(await test()).toMatchObject({ structuredContent: { effective: { model: "primary" } } });
    expect(await call("delete", { projectKey, id: rule.id })).toMatchObject({ structuredContent: { deleted: true } });
    registryModules(registry).turnState.unregisterTurn("codex:manager:live");
    expect(await test()).toMatchObject({ isError: true });
  } finally {
    await client.close();
    vi.restoreAllMocks();
    registry.assignedAgents = undefined;
    await registry.close();
    db.close();
  }
});
