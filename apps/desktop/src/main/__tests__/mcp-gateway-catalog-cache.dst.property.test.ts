import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import {
  MCP_GATEWAY_CATALOG_TTL_MS,
  MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS,
} from "../mcp-connections/mcp-connection-timeouts";
import { validateJsonSchemaValue, type McpGatewayTool } from "../mcp-connections/mcp-gateway-catalog";
import {
  McpGatewayCatalogCache,
  type GatewayCatalogCacheKey,
} from "../mcp-connections/mcp-gateway-catalog-cache";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { mcpTypes } from "../mcp-connections/mcp-sdk";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const services: McpConnectionGatewayService[] = [];
const directories: string[] = [];

const context: AgentToolCallContext = {
  backend: "codex",
  threadId: "thread-dst",
  turnId: "turn-dst",
  callId: "call-dst",
  transport: "codex_dynamic_tool",
};

function createSettings() {
  return {
    resolvePwrSnapMcpCredential: async () => undefined,
    resolvePwrGitMcpCredential: async () => undefined,
    resolveMcpConnectionCredentials: async () => undefined,
    clearPwrSnapMcpCredential: async () => undefined,
    clearPwrGitMcpCredential: async () => undefined,
    clearMcpConnectionCredentials: async () => undefined,
    savePwrSnapMcpCredential: async () => undefined,
    saveMcpConnectionCredentials: async () => undefined,
  };
}

function makeGatewayTool(version: number, displayName = "Fixture"): McpGatewayTool {
  const name = `op_v${version}`;
  return {
    connectionId: "fixture",
    serverName: displayName,
    toolName: name,
    schemaRevision: `rev-${displayName}-${version}`,
    definition: { name, inputSchema: { type: "object" } },
  };
}

function createDstGatewayFixture(options: {
  listChanged: boolean;
  ttlMs?: number;
  scheduler?: fc.Scheduler;
}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-dst-"));
  directories.push(directory);
  const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
  const connection = registry.create({
    displayName: "Linear",
    serverUrl: "https://linear.example/mcp",
    authMode: "none",
  });
  let selectedIds = [connection.id];
  const service = new McpConnectionGatewayService({
    registry,
    settings: createSettings(),
    leaseManager: null,
    readGatewaySelection: async () => selectedIds,
  });
  services.push(service);

  let schemaVersion = 1;
  let totalListCalls = 0;
  let inFlightLists = 0;
  let maxConcurrentLists = 0;
  let lastListSignal: AbortSignal | undefined;
  let closeCallback: (() => void) | undefined;
  const notificationHandlers = new Map<string, (notification: { method: string; params?: unknown }) => void>();
  const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
  const close = vi.fn(async () => undefined);

  const buildTools = (): Tool[] => [{
    name: "list_issues",
    description: `List issues v${schemaVersion}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { version: { type: "number" } },
    },
  }];

  const listTools = vi.fn(async (_params?: unknown, requestOptions?: { signal?: AbortSignal }) => {
    totalListCalls += 1;
    inFlightLists += 1;
    maxConcurrentLists = Math.max(maxConcurrentLists, inFlightLists);
    lastListSignal = requestOptions?.signal;
    try {
      if (options.scheduler) {
        await options.scheduler.schedule(Promise.resolve(), `listTools-${totalListCalls}`);
      }
      requestOptions?.signal?.throwIfAborted();
      return { tools: buildTools(), ttlMs: options.ttlMs };
    } finally {
      inFlightLists -= 1;
    }
  });

  Object.assign(service, {
    connectUpstreamClient: vi.fn(async (_conn: unknown, connectOptions?: { onClose?: (client: unknown) => void }) => {
      await mcpTypes.load();
      const client = {
        listTools,
        callTool,
        close,
        getServerCapabilities: () => ({
          tools: options.listChanged ? { listChanged: true } : {},
        }),
        setNotificationHandler: (
          schema: { shape?: { method?: { value?: string } } },
          handler: (n: { method: string; params?: unknown }) => void,
        ) => {
          const method = schema?.shape?.method?.value;
          if (method) notificationHandlers.set(method, handler);
        },
      };
      (service as unknown as {
        installDiscoveryNotifications: (c: unknown, conn: unknown, threadSession: boolean) => void;
      }).installDiscoveryNotifications(client, connection, true);
      closeCallback = () => connectOptions?.onClose?.(client);
      return { client, transport: { close } };
    }),
  });

  const approve = vi.fn(async () => true);
  const gateway = new McpGatewayToolService({
    connections: service,
    selectedConnections: async () => selectedIds,
    approve,
  });

  return {
    connection,
    registry,
    service,
    gateway,
    approve,
    callTool,
    get schemaVersion() { return schemaVersion; },
    set schemaVersion(v: number) { schemaVersion = v; },
    get totalListCalls() { return totalListCalls; },
    get maxConcurrentLists() { return maxConcurrentLists; },
    get lastListSignal() { return lastListSignal; },
    setSelected(ids: string[]) { selectedIds = ids; },
    emitListChanged() {
      notificationHandlers.get("notifications/tools/list_changed")?.({ method: "notifications/tools/list_changed" });
    },
    triggerSessionClose() {
      closeCallback?.();
    },
    rename(displayName: string) {
      registry.update({ connectionId: connection.id, displayName });
    },
  };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => await service.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("DST audit counterexamples and invariants", () => {
  it("expires a tool catalog at its advertised deadline, even before the gateway TTL", async () => {
    const clock = createSimulatedClock();
    try {
      const fixture = createDstGatewayFixture({ listChanged: false, ttlMs: 100 });
      const search = async () => await fixture.gateway.search({
        query: "list_issues", connectionId: fixture.connection.id,
      }, context);
      await search();
      fixture.schemaVersion = 2;
      clock.advance(99);
      expect((await search()).tools[0].definition.description).toBe("List issues v1");
      clock.advance(1);
      expect((await search()).tools[0].definition.description).toBe("List issues v2");
      expect(fixture.totalListCalls).toBe(2);
    } finally {
      clock.restore();
    }
  });

  // Counterexample #1: superseded in-flight read finishing after a newer key's read
  // must never overwrite the newer cache entry with stale data.
  it("prevents a superseded in-flight read from overwriting a newer key's cache entry", async () => {
    const clock = createSimulatedClock();
    try {
      const cache = new McpGatewayCatalogCache(clock.now);
      const client = {} as Client;
      const token = "tok-supersede";
      const key1: GatewayCatalogCacheKey = {
        generation: 1,
        sessionKey: "s1",
        consentEpoch: "c1",
        displayName: "Old Name",
        scriptIdentity: "id1",
        listChanged: true,
      };
      const key2: GatewayCatalogCacheKey = { ...key1, displayName: "New Name" };

      let releaseOld!: () => void;
      const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
      let oldSignal: AbortSignal | undefined;

      // Start read 1 with key1 and pause it in flight.
      const read1 = cache.read(client, token, key1, {
        ttlMs: MCP_GATEWAY_CATALOG_TTL_MS,
        fetch: async (signal) => {
          oldSignal = signal;
          await oldGate;
          // Intentionally ignore signal to prove write-back fencing holds even if fetch resolves.
          const tool = makeGatewayTool(1, "Old Name");
          return { tools: [tool], names: [tool.toolName] };
        },
        canStore: () => true,
        wait: async (promise) => await promise,
      });

      // Start read 2 with key2 while read 1 is still in flight; read 2 finishes immediately.
      const read2 = await cache.read(client, token, key2, {
        ttlMs: MCP_GATEWAY_CATALOG_TTL_MS,
        fetch: async () => {
          const tool = makeGatewayTool(2, "New Name");
          return { tools: [tool], names: [tool.toolName] };
        },
        canStore: () => true,
        wait: async (promise) => await promise,
      });
      expect(read2.entry.tools[0].serverName).toBe("New Name");
      expect(oldSignal?.aborted).toBe(true);

      // Now let the superseded read 1 resolve late: it must NOT overwrite key2's cache entry.
      releaseOld();
      await read1;

      let refetched = false;
      const after = await cache.read(client, token, key2, {
        ttlMs: MCP_GATEWAY_CATALOG_TTL_MS,
        fetch: async () => {
          refetched = true;
          const tool = makeGatewayTool(3, "New Name");
          return { tools: [tool], names: [tool.toolName] };
        },
        canStore: () => true,
        wait: async (promise) => await promise,
      });
      expect(refetched).toBe(false);
      expect(after.cached).toBe(true);
      expect(after.entry.tools[0].toolName).toBe("op_v2");
    } finally {
      clock.restore();
    }
  });

  // Counterexample #2: mid-flight notifications/tools/list_changed must immediately
  // abort the stale upstream tools/list and not mark discoveryHealth as failed.
  it("aborts an in-flight tools/list immediately on notifications/tools/list_changed without poisoning discovery health", async () => {
    const f = createDstGatewayFixture({ listChanged: true });
    // Warm session first so notification handlers are registered.
    await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
    expect(f.totalListCalls).toBe(1);

    // Emit list_changed to clear cache, then start a slow tools/list that hangs until aborted.
    f.emitListChanged();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const internals = f.service as unknown as {
      upstreamSessions: Map<string, { client: { listTools: ReturnType<typeof vi.fn> } }>;
    };
    const [session] = [...internals.upstreamSessions.values()];
    let abortedSignal: AbortSignal | undefined;
    session.client.listTools.mockImplementationOnce(async (_params: unknown, opts?: { signal?: AbortSignal }) => {
      abortedSignal = opts?.signal;
      entered();
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
      });
    });

    const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
    const inFlight = f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: new AbortController().signal,
    });
    await started;

    // A second list_changed arrives mid-flight: must immediately abort the stale request.
    f.schemaVersion = 2;
    f.emitListChanged();
    await expect(inFlight).rejects.toThrow("The MCP connection changed during discovery. Search again.");
    expect(abortedSignal?.aborted).toBe(true);

    const status = (await f.service.listConnections()).find((c) => c.id === f.connection.id);
    expect(status?.discovery?.state).not.toBe("failed");

    // Subsequent search sees v2 cleanly.
    const refreshed = await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
    expect(refreshed.tools[0].definition.description).toBe("List issues v2");
  });

  // Counterexample #3: backward wall-clock jump (NTP adjustment) must fail closed on
  // non-listChanged servers rather than extending cache TTL indefinitely.
  it("fails closed on backward wall-clock jumps for non-listChanged servers while keeping listChanged cached", async () => {
    const clock = createSimulatedClock();
    try {
      const fNoNotify = createDstGatewayFixture({ listChanged: false });
      await fNoNotify.gateway.search({ query: "list_issues", connectionId: fNoNotify.connection.id }, context);
      expect(fNoNotify.totalListCalls).toBe(1);

      clock.jump(-60_000);
      fNoNotify.schemaVersion = 2;
      const refreshed = await fNoNotify.gateway.search({ query: "list_issues", connectionId: fNoNotify.connection.id }, context);
      expect(fNoNotify.totalListCalls).toBe(2);
      expect(refreshed.tools[0].definition.description).toBe("List issues v2");

      const fNotify = createDstGatewayFixture({ listChanged: true });
      await fNotify.gateway.search({ query: "list_issues", connectionId: fNotify.connection.id }, context);
      expect(fNotify.totalListCalls).toBe(1);

      clock.jump(-60_000);
      await fNotify.gateway.search({ query: "list_issues", connectionId: fNotify.connection.id }, context);
      expect(fNotify.totalListCalls).toBe(1);
    } finally {
      clock.restore();
    }
  });

  // Counterexample #4: mid-flight rename changes displayName and must fail post-check fencing.
  it("fences mid-flight displayName changes so stale serverName is neither cached nor returned", async () => {
    const f = createDstGatewayFixture({ listChanged: true });
    await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
    f.emitListChanged();

    const internals = f.service as unknown as {
      upstreamSessions: Map<string, { client: { listTools: ReturnType<typeof vi.fn> } }>;
    };
    const [session] = [...internals.upstreamSessions.values()];
    session.client.listTools.mockImplementationOnce(async () => {
      f.rename("Linear Renamed");
      return {
        tools: [{ name: "list_issues", description: "List issues v1", inputSchema: { type: "object" } }],
      };
    });

    const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
    await expect(f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: new AbortController().signal,
    })).rejects.toThrow("The MCP connection changed during discovery. Search again.");

    // Next read must fetch fresh with the new serverName rather than hitting a stale cached entry.
    const next = await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
    expect(next.tools[0].serverName).toBe("Linear Renamed");
  });

  // DST stateful interleaving audit across the real gateway service + tool service.
  it("preserves cache freshness, invalidation, and call-fencing invariants under simulated clock and async interleavings", async () => {
    type Step =
      | { kind: "search" }
      | { kind: "call" }
      | { kind: "advance"; deltaMs: number }
      | { kind: "jumpBack"; deltaMs: number }
      | { kind: "listChanged" }
      | { kind: "mutateTools" }
      | { kind: "closeSession" }
      | { kind: "deselectAndReselect" }
      | { kind: "rename"; name: string };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "search" as const }),
      fc.constant({ kind: "call" as const }),
      fc.record({ kind: fc.constant("advance" as const), deltaMs: fc.constantFrom(0, 5_000, MCP_GATEWAY_CATALOG_TTL_MS - 1, MCP_GATEWAY_CATALOG_TTL_MS) }),
      fc.record({ kind: fc.constant("jumpBack" as const), deltaMs: fc.constantFrom(1, 30_000) }),
      fc.constant({ kind: "listChanged" as const }),
      fc.constant({ kind: "mutateTools" as const }),
      fc.constant({ kind: "closeSession" as const }),
      fc.constant({ kind: "deselectAndReselect" as const }),
      fc.record({ kind: fc.constant("rename" as const), name: fc.constantFrom("Linear", "Linear EU") }),
    );

    // Module I/O runs outside fast-check. Load the SDK and schema validators
    // before the first search or call can spend the scheduler's step budget.
    await Promise.all([mcpTypes.load(), validateJsonSchemaValue({ type: "object" }, {})]);

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.scheduler(),
        fc.array(stepArb, { minLength: 8, maxLength: 18, size: "max" }),
        async (listChanged, scheduler, steps) => {
          const clock = createSimulatedClock();
          const f = createDstGatewayFixture({ listChanged, scheduler });
          let lastRevision: string | undefined;
          let lastDiscoveredVersion: number | undefined;
          let cacheWarm = false;
          let cachedAtMs = 0;
          let cachedVersion = 0;
          let cachedName = "Linear";
          let currentName = "Linear";

          const runScheduled = async <T>(promise: Promise<T>): Promise<T> => {
            let done = false;
            let value!: T;
            let err: unknown;
            let failed = false;
            void promise.then(
              (v) => { value = v; done = true; },
              (e) => { err = e; failed = true; done = true; },
            );
            await drainSchedulerUntil(scheduler, () => done);
            if (failed) throw err;
            return value;
          };

          const isCacheExpectedFresh = (): boolean => {
            if (!cacheWarm) return false;
            if (cachedName !== currentName) return false;
            if (listChanged) return true;
            const age = clock.now() - cachedAtMs;
            return age >= 0 && age < MCP_GATEWAY_CATALOG_TTL_MS;
          };

          try {
            for (const step of steps) {
              switch (step.kind) {
                case "advance":
                  clock.advance(step.deltaMs);
                  break;
                case "jumpBack":
                  clock.jump(-step.deltaMs);
                  break;
                case "mutateTools":
                  f.schemaVersion += 1;
                  break;
                case "listChanged":
                  f.emitListChanged();
                  // Per MCP capability negotiation, notifications/tools/list_changed
                  // is only honored when the server advertised tools.listChanged.
                  if (listChanged) cacheWarm = false;
                  break;
                case "closeSession":
                  f.triggerSessionClose();
                  cacheWarm = false;
                  break;
                case "deselectAndReselect": {
                  f.setSelected([]);
                  const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
                  await expect(runScheduled(f.service.requestGatewayToolOperation({
                    connectionId: f.connection.id,
                    scopeKey,
                    operation: "gateway/tools/list",
                    signal: new AbortController().signal,
                  }))).rejects.toThrow("no longer selected");
                  f.setSelected([f.connection.id]);
                  cacheWarm = false;
                  break;
                }
                case "rename":
                  f.rename(step.name);
                  currentName = step.name;
                  break;
                case "search": {
                  const listsBefore = f.totalListCalls;
                  const expectedFresh = isCacheExpectedFresh();
                  const result = await runScheduled(
                    f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context),
                  );
                  expect(result.tools).toHaveLength(1);
                  const entry = result.tools[0];
                  if (expectedFresh) {
                    expect(f.totalListCalls).toBe(listsBefore);
                    expect(entry.definition.description).toBe(`List issues v${cachedVersion}`);
                  } else {
                    expect(f.totalListCalls).toBe(listsBefore + 1);
                    expect(entry.definition.description).toBe(`List issues v${f.schemaVersion}`);
                    cacheWarm = true;
                    cachedAtMs = clock.now();
                    cachedVersion = f.schemaVersion;
                    cachedName = currentName;
                  }
                  expect(entry.serverName).toBe(currentName);
                  lastRevision = entry.schemaRevision;
                  lastDiscoveredVersion = expectedFresh ? cachedVersion : f.schemaVersion;
                  break;
                }
                case "call": {
                  if (!lastRevision) break;
                  const listsBefore = f.totalListCalls;
                  const callsBefore = f.callTool.mock.calls.length;
                  const expectedFresh = isCacheExpectedFresh();
                  const callOutcome = await runScheduled(
                    f.gateway.call({
                      connectionId: f.connection.id,
                      toolName: "list_issues",
                      schemaRevision: lastRevision,
                      arguments: { version: 1 },
                    }, context).then(
                      () => ({ ok: true as const }),
                      (error: unknown) => ({ ok: false as const, error }),
                    ),
                  );
                  // Instant auto-approval must perform at most 1 upstream tools/list (0 if warm, 1 if cold).
                  expect(f.totalListCalls - listsBefore).toBeLessThanOrEqual(expectedFresh ? 0 : 1);
                  if (!expectedFresh) {
                    cacheWarm = true;
                    cachedAtMs = clock.now();
                    cachedVersion = f.schemaVersion;
                    cachedName = currentName;
                  }
                  if (callOutcome.ok) {
                    expect(f.callTool).toHaveBeenCalledTimes(callsBefore + 1);
                    // A succeeded call must never execute a different tool version than what was approved.
                    expect(cachedVersion).toBe(lastDiscoveredVersion);
                  } else {
                    expect(f.callTool).toHaveBeenCalledTimes(callsBefore);
                  }
                  break;
                }
              }
            }
          } finally {
            clock.restore();
            await f.service.close();
          }
        },
      ),
      { numRuns: dstRunCount(6) },
    );
  });
});

describe("MCP gateway scaling audit probes", () => {
  it("keeps concurrent fan-in tools/list sweeps O(1) across 4, 8, and 16 parallel callers", async () => {
    for (const n of [4, 8, 16]) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const f = createDstGatewayFixture({ listChanged: true });
      await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
      f.emitListChanged();

      const internals = f.service as unknown as {
        upstreamSessions: Map<string, { client: { listTools: ReturnType<typeof vi.fn> } }>;
      };
      const [session] = [...internals.upstreamSessions.values()];
      let sweeps = 0;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      session.client.listTools.mockImplementation(async () => {
        sweeps += 1;
        entered();
        await gate;
        return { tools: [{ name: "list_issues", description: "List issues", inputSchema: { type: "object" } }] };
      });

      const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
      const pending = Array.from({ length: n }, () => f.service.requestGatewayToolOperation({
        connectionId: f.connection.id,
        scopeKey,
        operation: "gateway/tools/list",
        signal: new AbortController().signal,
      }));
      await started;
      release();
      const results = await Promise.all(pending);
      expect(results).toHaveLength(n);
      expect(sweeps).toBe(1);
      await f.service.close();
    }
  });

  it("keeps sequential warm call_mcp_tool upstream tools/list sweeps O(1) across 1, 5, and 20 calls", async () => {
    for (const k of [1, 5, 20]) {
      const f = createDstGatewayFixture({ listChanged: false });
      const found = await f.gateway.search({ query: "list_issues", connectionId: f.connection.id }, context);
      const entry = found.tools[0];
      for (let i = 0; i < k; i += 1) {
        await f.gateway.call({
          connectionId: entry.connectionId,
          toolName: entry.toolName,
          schemaRevision: entry.schemaRevision,
          arguments: { version: i },
        }, context);
      }
      expect(f.callTool).toHaveBeenCalledTimes(k);
      expect(f.totalListCalls).toBe(1);
    }
  });

  it("prevents stalled first-wave servers from starving later healthy waves across 8 and 12 selected connections", async () => {
    vi.useFakeTimers();
    for (const total of [8, 12]) {
      const ids = Array.from({ length: total }, (_, index) => (index < 4 ? `stalled-${index}` : `healthy-${index}`));
      const requestGatewayToolOperation = vi.fn(async (params: Parameters<ConstructorParameters<typeof McpGatewayToolService>[0]["connections"]["requestGatewayToolOperation"]>[0]) => {
        if (params.connectionId.startsWith("healthy-")) {
          return [{
            connectionId: params.connectionId,
            serverName: params.connectionId,
            toolName: "list_issues",
            schemaRevision: `rev-${params.connectionId}`,
            definition: { name: "list_issues", inputSchema: { type: "object" as const } },
          }];
        }
        return await new Promise<never>((_resolve, reject) => {
          params.signal.addEventListener("abort", () => reject(params.signal.reason), { once: true });
        });
      });
      const gateway = new McpGatewayToolService({
        connections: { requestGatewayToolOperation },
        selectedConnections: async () => ids,
        approve: async () => true,
      });

      const searching = gateway.search({ query: "list_issues", limit: 5 }, context);
      // All 4 stalled first-wave connections time out at 20s + 1s grace, freeing all 4 workers for healthy waves.
      await vi.advanceTimersByTimeAsync(MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS + 1_000);
      const result = await searching;

      expect(result.tools).toHaveLength(Math.min(5, total - 4));
      expect(result.unavailable).toHaveLength(4);
      expect(requestGatewayToolOperation).toHaveBeenCalledTimes(total);
    }
  });
});
