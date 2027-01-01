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
    const verified = setup.ownership;
    const denied = "Factory ownership inventory from M2 was denied (ERR_SCOPE_DENIED).";
    setup.ownership = { complete: false, warnings: [denied] };
    expect(await call("test", { context, threadRef, projectKey })).toMatchObject({
      isError: true, structuredContent: { code: "invalid_arguments", message: expect.stringContaining(denied) },
    });
    expect(registry.factoryUsageWindows).not.toHaveBeenCalled();
    setup.ownership = verified;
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

    // A Claude thread: its session closes after an ordinary turn, or Claude's own work keeps it open.
    const accountId = "c".repeat(64);
    const claudeThread = "pwragent://thread/implementer?backend=claude";
    setup.eligibleThreadRefs.push(claudeThread);
    setup.automation.models = { investigation: "opus", review: "opus", fallback: "gpt-6.2-sol" };
    const { backends } = await registry.listBackends();
    const claude = { kind: "claude", available: true, capabilities: { startTurn: true }, account: { accountId, planType: "max" },
      launchpadOptions: { models: [{ id: "opus" }] } };
    vi.mocked(registry.listBackends).mockResolvedValue({ ...providers, backends: [
      {
        ...backends[0]!, capabilities: { ...backends[0]!.capabilities, reviewRunner: true },
        launchpadOptions: { models: ["gpt-6.1-terra", "gpt-6.3-astra", "gpt-6.2-sol"].map(id => ({
          id, supportsReasoning: true, reasoningEfforts: ["high"],
        })) },
      }, claude as never,
    ] });
    const session = vi.spyOn(registry, "factoryClaudeAccount").mockReturnValue(accountId);
    const active = vi.spyOn(registry, "stackThreadActive").mockReturnValue(false);
    const startTurn = vi.spyOn(registry, "startTurn");
    const testClaude = (role: string, stepKind: string) => call("test", {
      projectKey, threadRef: claudeThread, context: { backend: "claude", role, stepKind },
    });
    expect(await testClaude("investigation", "prompt")).toMatchObject({ structuredContent: { effective: { backend: "claude", model: "opus" } } });
    const review = await testClaude("review", "review");
    expect(review).toMatchObject({ structuredContent: { dispatchHold: {
      model: "opus", reason: expect.stringMatching(/independent managed review/),
      alternatives: [{ backend: "codex", model: "gpt-6.2-sol", approval: "approved_fallback" },
        { backend: "codex", model: "gpt-6.3-astra", approval: "operator" }],
    } } });
    expect(review).not.toHaveProperty("structuredContent.effective.model");
    active.mockReturnValue(true);
    expect(await testClaude("investigation", "prompt")).toMatchObject({ structuredContent: { diagnostics: [expect.stringMatching(/background work/)] } });
    active.mockReturnValue(false);
    session.mockReturnValue(undefined);
    setup.plan.holds.push("No live Claude session verifies the account.");
    const closed = await testClaude("investigation", "prompt");
    expect(closed).toMatchObject({ structuredContent: { dispatchHold: {
      model: "opus", reason: expect.stringMatching(/ordinary completed turn/), alternatives: [], alternativeCount: 0,
    } } });
    expect(closed).not.toHaveProperty("structuredContent.effective.model");
    expect(JSON.stringify([review, closed])).not.toContain(accountId);
    expect(startTurn).not.toHaveBeenCalled();
    expect(setup.automation.models).toEqual({ investigation: "opus", review: "opus", fallback: "gpt-6.2-sol" });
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

it("answers for many threads from one snapshot of running work, as each thread alone would be answered", async () => {
  const db = openInMemoryStateDb();
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({}), overlayStore: new SqliteOverlayStore(db), isBootstrapMode: () => false,
  });
  try {
    const { claudeBackend } = registry as unknown as { claudeBackend: { backgroundTaskThreadIds(): string[] } };
    vi.spyOn(claudeBackend, "backgroundTaskThreadIds").mockReturnValue(["t-1"]);
    registryModules(registry).turnState.reserveStart("t-2", "turn");
    const threads = Array.from({ length: 200 }, (_, i) => ({ backend: i % 2 ? "claude" as const : "codex" as const, threadId: `t-${i}` }));
    const alone = threads.map((thread) => registry.stackThreadActive(thread));
    expect(threads.filter((_, i) => alone[i]).map((thread) => thread.threadId)).toEqual(["t-1", "t-2"]);
    const snapshot = vi.spyOn(registry as unknown as { getInProgressThreadSnapshot(): object }, "getInProgressThreadSnapshot");
    const active = registry.stackThreadActivity();
    expect(threads.map(active)).toEqual(alone);
    expect(snapshot).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await registry.close();
    db.close();
  }
});
