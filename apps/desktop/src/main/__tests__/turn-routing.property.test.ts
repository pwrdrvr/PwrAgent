import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import { parseTurnRoutingRule } from "@pwragent/shared/turn-routing";
import fc from "fast-check";
import { rmSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { factoryRouting } from "../factory-routing";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildTurnRoutingTools } from "../agent-tools/pwragent-turn-routing-agent-tools";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { CodexRuntimeSupervisor } from "../app-server/codex-runtime-supervisor";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const key: ApiKeyRecord = {
  id: "ak_12345678", name: "claude-expiring-credits", provider: "anthropic", allowedFeatures: ["claude_turn"],
  createdAt: "", updatedAt: "", valueSha256Prefix: "00000000", fingerprint: "masked",
};
const secret = "sk-ant-fixture-do-not-log";
const rule = { id: "credits", match: { backend: "claude" }, set: { apiKeyId: key.name } };
const context = { backend: "claude" as const, model: "opus", reasoningEffort: "high" };
function fixture(db: StateDb) {
  const store = new TurnRoutingStore(db);
  const resolveNamedApiKeyById = vi.fn(async () => secret);
  const service = new TurnRoutingService(store, { readApiKeyRecords: () => [key], resolveNamedApiKeyById },
    async () => ({ models: ["opus", "sonnet"].map((id) => ({ id, supportsReasoning: true, reasoningEfforts: ["low", "high"] })) }),
    () => true);
  function caller(mode?: "auto" | "default" | "full-access") {
    const router = new AgentToolRouter(buildTurnRoutingTools({ service, access: async () => mode }));
    return (tool: string, args: unknown = {}) => router.handleMcpToolCall({
      backend: "claude", threadId: "agent", turnId: "active", tool, args,
    });
  }
  return { store, service, caller, resolveNamedApiKeyById };
}

it("routes MCP rules through registry admission to Claude without persisting the SDK key", async () => {
  const { tempDir, dbPath } = createTempStateDb("routing-");
  const db = StateDb.open(dbPath);
  const { caller, service, store, resolveNamedApiKeyById } = fixture(db);
  const call = caller("full-access");
  const launches: unknown[] = [];
  const registry = createDesktopBackendRegistry({
    turnRouting: service, codexClient: new MockBackendClient({}), overlayStore: new SqliteOverlayStore(db),
    agentToolMcpServer: null, pdfToolMcpServer: null, messagingStore: null, threadTitleGenerationService: null,
    claudeBackendOptions: {
      store: new ClaudeSessionStore(path.join(tempDir, "claude")),
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      getSessionInfo: async () => undefined, discoverModels: async () => [], resolveEnv: async () => ({}),
      query: ({ options, prompt }) => {
        launches.push(options);
        async function* run(): AsyncGenerator<SDKMessage> {
          yield { type: "system", subtype: "init", session_id: "fixture" } as SDKMessage;
          for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
            yield { type: "result", subtype: "success", result: "OK", is_error: false } as SDKMessage;
          }
        }
        return Object.assign(run(), { close: vi.fn() }) as unknown as Query;
      },
    },
  });
  try {
    expect((await call("routing_rule_upsert", { rule })).structuredContent).toMatchObject({ rule: { set: { apiKeyId: key.id } } });
    const set = { model: "sonnet", reasoningEffort: "low" };
    expect((await call("routing_rule_upsert", { rule: { ...rule, id: "down", set } })).isError).toBeFalsy();
    const dry = await call("routing_rule_test", { context });
    expect(dry.structuredContent).toMatchObject({ effective: { ...set, apiKeyId: key.id }, matchedRuleIds: ["credits", "down"] });
    expect(store.recent()).toEqual([]);
    expect(resolveNamedApiKeyById).not.toHaveBeenCalled();
    const { threadId } = await registry.startThread({ backend: "claude", cwd: tempDir });
    await registry.startTurn({ ...context, threadId, input: [{ type: "text", text: "fixture prompt" }] });
    expect(launches[0]).toMatchObject({
      model: "sonnet", effort: "low", env: { ANTHROPIC_API_KEY: secret, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" },
    });
    expect(resolveNamedApiKeyById).toHaveBeenCalledWith(key.id, "claude_turn", "https://api.anthropic.com");
    expect(store.recent()[0]).toMatchObject({ effective: dry.structuredContent?.effective });
    expect(JSON.stringify([dry, await call("routing_rule_list"), store.recent()])).not.toContain(secret);
    expect(JSON.stringify(store.recent())).not.toContain("fixture prompt");
  } finally {
    await registry.close();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

it.each([
  { collaboration: "sonnet", route: undefined },
  { collaboration: "opus", route: "sonnet" },
  { collaboration: "gpt-daybreak-blue-latest", route: undefined },
] as const)("checks Cyber access on the final Codex dispatch %j", async ({ collaboration, route }) => {
  const db = openInMemoryStateDb();
  const { service, store } = fixture(db);
  const overlayStore = new SqliteOverlayStore(db);
  const codexClient = new MockBackendClient({ models: [
    { id: "opus", current: true, availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue"] } },
    { id: "sonnet", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
  ] });
  const registry = createDesktopBackendRegistry({ turnRouting: service, codexClient, overlayStore });
  try {
    const identity = { backend: "codex" as const, threadId: "routed-access" };
    const routing = { callerKind: "factory", role: "verifier" };
    if (route) store.upsert(parseTurnRoutingRule({ id: "verify", match: routing, set: { model: route, reasoningEffort: "low" } }));
    await overlayStore.setThreadModelSettings({ ...identity, model: "opus", cyberAccessProgram: "daybreakBlue" });
    await expect(registry.startTurn({
      ...identity, routing, collaborationMode: { mode: "plan", settings: { model: collaboration } },
      input: [{ type: "text", text: "Check" }],
    })).rejects.toThrow(/Cyber|Daybreak/);
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally {
    await registry.close();
    db.close();
  }
});

it("dispatches the routed Codex model but retains preferences and original retry predicates", async () => {
  const db = openInMemoryStateDb();
  const { service, store } = fixture(db);
  const overlayStore = new SqliteOverlayStore(db);
  const codexClient = new MockBackendClient({
    models: ["opus", "sonnet"].map((id) => ({ id, supportsReasoning: true, reasoningEfforts: ["low", "high"] })),
  });
  const registry = createDesktopBackendRegistry({
    turnRouting: service, codexClient, overlayStore, agentToolMcpServer: null,
    pdfToolMcpServer: null, messagingStore: null, threadTitleGenerationService: null,
  });
  const retry = vi.spyOn(CodexRuntimeSupervisor.prototype, "beginCodexTurnResponse");
  try {
    const identity = { backend: "codex" as const, threadId: "thread-1" };
    const routing = { callerKind: "factory", role: "verifier" };
    const settings = { model: "opus", reasoningEffort: "high" };
    const set = { model: "sonnet", reasoningEffort: "low" };
    store.upsert(parseTurnRoutingRule({ id: "verify", match: routing, set }));
    const collaborationMode = { mode: "plan" as const, settings };
    await registry.startTurn({ ...identity, ...settings, routing, collaborationMode, input: [{ type: "text", text: "Check" }] });
    expect(codexClient.lastStartTurnParams).toMatchObject({ ...set, collaborationMode: { settings: set } });
    expect.soft(await overlayStore.getThreadOverlayState(identity)).toMatchObject(settings);
    const receipt = retry.mock.calls[0][0].params;
    expect.soft(receipt.routing).toBe(routing);
    expect(receipt).toMatchObject({ ...settings, collaborationMode });
  } finally {
    retry.mockRestore();
    await registry.close();
    db.close();
  }
});

it("resolves vault display names to opaque IDs and rejects ambiguous names", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, caller, store } = fixture(db);
    const records = [{ ...key, name: "Anthropic 2" }];
    vi.spyOn(service.vault!, "readApiKeyRecords").mockImplementation(() => records);
    const call = caller("full-access");
    const args = { rule: { ...rule, set: { apiKeyId: " Anthropic 2 " } } };
    expect((await call("routing_rule_upsert", args)).isError).toBeFalsy();
    expect(store.get(rule.id)?.set).toEqual({ apiKeyId: key.id });
    records.push({ ...key, name: "anthropic 2", id: "ak_99999999" });
    expect((await call("routing_rule_upsert", args)).isError).toBe(true);
  } finally {
    db.close();
  }
});

it("separates read and operate and never echoes malformed secret input", async () => {
  const db = openInMemoryStateDb();
  try {
    const { caller, store } = fixture(db);
    for (const mode of [undefined, "default", "auto", "full-access"] as const) {
      const call = caller(mode);
      for (const [name, args] of Object.entries({ list: {}, get: { id: "credits" }, test: { context }, upsert: { rule }, delete: { id: "credits" } })) {
        const result = await call("routing_rule_" + name, args);
        expect(Boolean(result.isError)).toBe(!mode || (mode !== "full-access" && ["upsert", "delete"].includes(name)));
      }
    }
    const bad = await caller("full-access")("routing_rule_upsert", { rule: { ...rule, set: { apiKeyId: secret } } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad)).not.toContain(secret);
    expect(store.list()).toEqual([]);
  } finally {
    db.close();
  }
});

it("agrees with a map across duplicate writes, replacements and deletes", () => {
  const db = openInMemoryStateDb();
  try {
    const store = new TurnRoutingStore(db);
    fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom("a", "b"), fc.integer({ min: -1, max: 2 })), { size: "max", maxLength: 25 }), (ops) => {
      const model = new Map<string, number>();
      let lastVersion = 0;
      for (const [id, priority] of ops) {
        if (priority < 0) {
          expect(store.delete(id)).toBe(model.delete(id));
        } else {
          const input = parseTurnRoutingRule({ id, priority, match: {}, set: { model: "opus" } });
          const saved = store.upsert(input);
          expect(store.upsert(input)).toEqual(saved);
          if (model.get(id) !== priority) {
            expect(saved.version).toBeGreaterThan(lastVersion);
            lastVersion = saved.version;
          }
          model.set(id, priority);
        }
        expect(store.list().map(({ id, priority }) => [id, priority])).toEqual([...model].sort());
      }
      for (const id of model.keys()) store.delete(id);
    }), { numRuns: 5 });
  } finally {
    db.close();
  }
});

it("does not scan vault metadata for an effort-only dispatch", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, store } = fixture(db);
    const read = vi.spyOn(service.vault!, "readApiKeyRecords");
    store.upsert(parseTurnRoutingRule({ id: "effort", match: {}, set: { reasoningEffort: "low" } }));
    const result = await service.route({ backend: "claude", threadId: "worker" }, context);
    expect(result.reasoningEffort).toBe("low");
    expect(read).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it("does not revisit unrelated role predicates on every dispatch", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, store } = fixture(db);
    const readRole = vi.fn(() => "other");
    const unrelated = store.upsert(parseTurnRoutingRule({
      id: "other", match: { role: "other" }, set: { reasoningEffort: "low" },
    }));
    const match = Object.freeze({ get role() { return readRole(); } });
    const snapshot = [Object.freeze({ ...unrelated, match })];
    Object.freeze(snapshot);
    vi.spyOn(store, "list").mockReturnValue(snapshot);
    for (const role of ["builder", "steward", "verifier"]) {
      const result = await service.route({ backend: "claude", threadId: role, routing: { role } }, context);
      expect(result).toEqual(context);
    }
    expect(readRole.mock.calls.length).toBeLessThan(3);
    const result = await service.route({ backend: "claude", threadId: "other", routing: { role: "other" } }, context);
    expect(result.reasoningEffort).toBe("low");
  } finally {
    db.close();
  }
});

it("rejects a competing owner's write between preview and the mutation transaction", async () => {
  const { tempDir, dbPath } = createTempStateDb("routing-revision-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { caller, service, store } = fixture(db);
    const writer = new TurnRoutingStore(peer);
    const next = parseTurnRoutingRule({ id: "revision", match: { selector: "merge-low" }, set: { model: "sonnet" } });
    const competing = { ...next, set: { model: "opus" } };
    const upsert = store.upsert.bind(store);
    const remove = store.delete.bind(store);
    const intercept = vi.spyOn(store, "upsert");
    for (const expectedVersion of [0, 1]) {
      intercept.mockImplementationOnce((...args) => {
        writer.upsert({ ...competing, priority: expectedVersion });
        return upsert(...args);
      });
      await expect(factoryRouting(service, { action: "upsert", rule: next, expectedVersion })).rejects.toThrow(/changed/);
      expect(store.get(next.id)?.set.model).toBe("opus");
    }
    const expectedVersion = store.get(next.id)!.version;
    vi.spyOn(store, "delete").mockImplementationOnce((...args) => {
      writer.upsert(next);
      return remove(...args);
    });
    const result = await caller("full-access")("routing_rule_delete", { id: next.id, expectedVersion });
    expect(result.isError).toBe(true);
    expect(store.get(next.id)?.set.model).toBe("sonnet");
  } finally {
    peer.close();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

it("reuses decoded rules until another owner replaces or deletes one", async () => {
  const { tempDir, dbPath } = createTempStateDb("routing-cache-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { service, store } = fixture(db);
    const writer = new TurnRoutingStore(peer);
    const dispatch = () => service.route({ backend: "claude", threadId: "worker" }, context);
    const input = parseTurnRoutingRule({ id: "effort", match: {}, set: { reasoningEffort: "low" } });
    writer.upsert(input);
    expect((await dispatch()).reasoningEffort).toBe("low");
    const snapshot = store.list();
    writer.upsert(input);
    await dispatch();
    expect(store.list()[0]).toBe(snapshot[0]);
    expect(Object.isFrozen(snapshot[0].set)).toBe(true);
    writer.upsert({ ...input, set: { model: "sonnet" } });
    expect((await dispatch()).model).toBe("sonnet");
    writer.delete(input.id);
    expect(await dispatch()).toEqual(context);
    // The next commit can reuse the version assigned inside a rolled-back transaction.
    expect(() => db.raw.transaction(() => {
      store.upsert({ ...input, set: { model: "sonnet" } });
      expect(store.list()[0].set.model).toBe("sonnet");
      throw new Error("rollback");
    })()).toThrow("rollback");
    writer.upsert(input);
    expect((await dispatch()).reasoningEffort).toBe("low");
  } finally {
    peer.close();
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

it("routes every Claude dispatch kind and never selects an unapproved or foreign key", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, store, resolveNamedApiKeyById } = fixture(db);
    store.upsert(parseTurnRoutingRule({ ...rule, set: { apiKeyId: key.id } }));
    for (const callerKind of ["thread", "handoff", "automation", "factory", "subagent"]) {
      const result = await service.route({ backend: "claude", threadId: "fixture", routing: { callerKind } }, context);
      expect(result.routedApiKeyId).toBe(key.id);
    }
    for (const provider of ["anthropic", "openai", "custom"] as const) {
      for (const approved of [true, false]) {
        for (const pinnedElsewhere of [true, false]) {
          const isolated = new TurnRoutingService(store, {
            readApiKeyRecords: () => [{ ...key, provider, allowedFeatures: approved ? ["claude_turn"] : [],
              baseUrl: pinnedElsewhere ? "https://elsewhere.invalid" : undefined }],
            resolveNamedApiKeyById,
          }, async () => ({ models: [{ id: "opus", supportsReasoning: true, reasoningEfforts: ["high"] }] }), () => true);
          expect((await isolated.test(context)).changed).toBe(provider === "anthropic" && approved && !pinnedElsewhere);
        }
      }
    }
    expect(resolveNamedApiKeyById).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it("accepts equivalent Fast tiers at handoff and dispatch but rejects a different speed", async () => {
  const db = openInMemoryStateDb();
  try {
    const { store, resolveNamedApiKeyById } = fixture(db);
    const service = new TurnRoutingService(store, { readApiKeyRecords: () => [], resolveNamedApiKeyById },
      async () => ({ models: [{ id: "sample", supportsFast: true, serviceTiers: ["flex"] }] }), () => true);
    const tags = { callerKind: "handoff", stepKind: "subagent" };
    const settings = { model: "sample", serviceTier: "priority", fastMode: true };
    const setTier = (serviceTier: string) => store.upsert(parseTurnRoutingRule({
      id: "speed", match: { backend: "codex" }, set: { serviceTier },
    }));
    setTier("fast");
    await service.handoff(tags, "codex", settings, { fastMode: true });
    const dispatch = { backend: "codex" as const, threadId: "child", routing: tags };
    await expect(service.route(dispatch, settings, "p")).resolves.toMatchObject({ fastMode: true });
    setTier("flex");
    await expect(service.route(dispatch, settings, "p")).rejects.toThrow("modelOptions");
  } finally {
    db.close();
  }
});

it("rechecks selected effort when a project rule first matches at dispatch", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, store } = fixture(db);
    const tags = { callerKind: "handoff", stepKind: "subagent" };
    const settings = { model: "opus", reasoningEffort: "high" };
    store.upsert(parseTurnRoutingRule({
      id: "project", match: { projectKey: "p", backend: "claude" }, set: { reasoningEffort: "low" },
    }));
    await service.handoff(tags, "claude", settings, { reasoningEffort: "high" });
    const dispatch = { backend: "claude" as const, threadId: "child", routing: tags };
    await expect(service.route(dispatch, settings, "p")).rejects.toThrow("modelOptions");
    await expect(service.route(dispatch, settings, "other")).resolves.toEqual(settings);
    const legacy = { ...tags };
    await service.handoff(legacy, "claude", settings);
    await expect(service.route({ ...dispatch, routing: legacy }, settings, "p")).resolves.toMatchObject({ reasoningEffort: "low" });
  } finally {
    db.close();
  }
});

it("a fresh handoff can switch backend once and revalidates the destination at dispatch", async () => {
  const db = openInMemoryStateDb();
  try {
    const { service, store } = fixture(db);
    const tags = { callerKind: "handoff", stepKind: "subagent" };
    store.upsert(parseTurnRoutingRule({
      id: "switch", match: { backend: "codex" }, set: { backend: "claude", model: "sonnet", reasoningEffort: "high" },
    }));
    store.upsert(parseTurnRoutingRule({
      id: "project", priority: 1, match: { projectKey: "p", backend: "codex" }, set: { reasoningEffort: "low" },
    }));
    const source = { model: "source", reasoningEffort: "high" };
    const destination = await service.handoff(tags, "codex", source);
    expect(destination).toMatchObject({ backend: "claude", model: "sonnet" });
    const dispatch = { backend: "claude" as const, threadId: "child", routing: tags };
    await service.route(dispatch, { model: "sonnet" });
    expect(store.recent()[0]).toMatchObject({ original: { backend: "codex" }, effective: destination });
    expect(await service.route(dispatch, { model: "sonnet" }, "p")).toMatchObject({ reasoningEffort: "low" });
    expect(store.recent()[0].matchedRuleIds).toEqual(["project", "switch"]);
    await expect(service.route({ ...dispatch, backend: "codex", routing: { ...tags } }, source)).rejects.toThrow("pinned");
    store.delete("switch");
    await expect(service.route(dispatch, {})).rejects.toThrow("changed during admission");
  } finally {
    db.close();
  }
});

it("budgets CRUD, a matched dispatch and idle or duplicate work", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { tempDir, dbPath } = createTempStateDb("route-budget-");
  const db = StateDb.open(dbPath);
  try {
    const { service, store } = fixture(db);
    const input = parseTurnRoutingRule({ ...rule, set: { apiKeyId: key.id } });
    const create = await measureSqliteWrites(() => store.upsert(input));
    const idle = await measureSqliteWrites(async () => {
      store.upsert(input);
      store.delete("missing");
      await service.test(context);
      await service.route({ backend: "codex", threadId: "other" }, {});
    });
    const dispatch = await measureSqliteWrites(() => service.route({ ...context, threadId: "test" }, context));
    const remove = await measureSqliteWrites(() => store.delete(rule.id));
    for (const [name, { writes }] of Object.entries({ create, idle, dispatch, remove })) {
      expectSqliteWriteBudget({ scenario: "turn-routing-" + name, writes, note: "One routing " + name + " operation" });
    }
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
