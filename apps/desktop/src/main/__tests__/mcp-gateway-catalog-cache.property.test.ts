import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpGatewayTool } from "../mcp-connections/mcp-gateway-catalog";
import { McpGatewayCatalogCache, type GatewayCatalogCacheKey } from "../mcp-connections/mcp-gateway-catalog-cache";
import { waitForMcp } from "../mcp-connections/mcp-discovery";

const TTL_MS = 60_000;

function makeTool(version: number): McpGatewayTool {
  return {
    connectionId: "fixture",
    serverName: "Fixture",
    toolName: `tool_v${version}`,
    schemaRevision: `rev-${version}`,
    definition: { name: `tool_v${version}`, inputSchema: { type: "object" } },
  };
}

function sameKey(left: GatewayCatalogCacheKey, right: GatewayCatalogCacheKey): boolean {
  return left.generation === right.generation
    && left.sessionKey === right.sessionKey
    && left.consentEpoch === right.consentEpoch
    && left.displayName === right.displayName
    && left.scriptIdentity === right.scriptIdentity
    && left.listChanged === right.listChanged;
}

describe("McpGatewayCatalogCache properties", () => {
  it("matches the freshness, key-binding, and invalidation oracle across arbitrary operation sequences", async () => {
    const ops = fc.array(
      fc.oneof(
        fc.constant({ type: "read" as const }),
        fc.record({ type: fc.constant("advance" as const), deltaMs: fc.constantFrom(-5, 0, 1, 10_000, TTL_MS - 1, TTL_MS, TTL_MS + 1) }),
        fc.constant({ type: "bumpGeneration" as const }),
        fc.constant({ type: "changeConsent" as const }),
        fc.constant({ type: "changeSession" as const }),
        fc.constant({ type: "rename" as const }),
        fc.constant({ type: "evictToken" as const }),
        fc.constant({ type: "evictClient" as const }),
        fc.constant({ type: "mutateUpstream" as const }),
        fc.constant({ type: "failNext" as const }),
      ),
      { minLength: 10, maxLength: 35, size: "max" },
    );

    await fc.assert(
      fc.asyncProperty(fc.boolean(), ops, async (listChanged, sequence) => {
        let now = 1_000_000;
        const cache = new McpGatewayCatalogCache(() => now);
        const client = {} as Client;
        const token = "tok-1";

        let upstreamVersion = 1;
        let failNext = false;
        let upstreamFetches = 0;
        let key: GatewayCatalogCacheKey = {
          generation: 0,
          sessionKey: "session-0",
          consentEpoch: "consent-0",
          displayName: "Server",
          scriptIdentity: "script-0",
          listChanged,
        };

        // Reference oracle state: what is validly cached right now.
        let modelEntry: { version: number; key: GatewayCatalogCacheKey; fetchedAt: number } | undefined;

        for (const op of sequence) {
          switch (op.type) {
            case "advance":
              now += op.deltaMs;
              break;
            case "bumpGeneration":
              key = { ...key, generation: key.generation + 1 };
              break;
            case "changeConsent":
              key = { ...key, consentEpoch: `consent-${key.generation}-${now}` };
              break;
            case "changeSession":
              key = { ...key, sessionKey: `session-${now}-${upstreamFetches}` };
              break;
            case "rename":
              key = { ...key, displayName: `Server-${now}` };
              break;
            case "evictToken":
              cache.evictToken(client, token);
              modelEntry = undefined;
              break;
            case "evictClient":
              cache.evictClient(client);
              modelEntry = undefined;
              break;
            case "mutateUpstream":
              upstreamVersion += 1;
              break;
            case "failNext":
              failNext = true;
              break;
            case "read": {
              const expectedFresh = modelEntry !== undefined
                && sameKey(modelEntry.key, key)
                && (key.listChanged || (now - modelEntry.fetchedAt >= 0 && now - modelEntry.fetchedAt < TTL_MS));
              const fetchesBefore = upstreamFetches;
              if (!expectedFresh && failNext) {
                failNext = false;
                await expect(cache.read(client, token, key, {
                  ttlMs: TTL_MS,
                  fetch: async () => {
                    upstreamFetches += 1;
                    throw new Error("upstream unavailable");
                  },
                  canStore: () => true,
                  wait: async (promise) => await promise,
                })).rejects.toThrow("upstream unavailable");
                expect(upstreamFetches).toBe(fetchesBefore + 1);
                modelEntry = undefined;
                break;
              }
              const { entry, cached } = await cache.read(client, token, key, {
                ttlMs: TTL_MS,
                fetch: async () => {
                  upstreamFetches += 1;
                  const tool = makeTool(upstreamVersion);
                  return { tools: [tool], names: [tool.toolName] };
                },
                canStore: () => true,
                wait: async (promise) => await promise,
              });
              expect(cached).toBe(expectedFresh);
              if (expectedFresh) {
                expect(upstreamFetches).toBe(fetchesBefore);
                expect(entry.tools[0].toolName).toBe(`tool_v${modelEntry!.version}`);
              } else {
                expect(upstreamFetches).toBe(fetchesBefore + 1);
                expect(entry.tools[0].toolName).toBe(`tool_v${upstreamVersion}`);
                modelEntry = { version: upstreamVersion, key, fetchedAt: now };
              }
              break;
            }
          }
        }
      }),
      { numRuns: 50 },
    );
  });

  it("coalesces concurrent reads, isolates waiter cancellations, and fences evicted in-flight writes under arbitrary schedules", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 2, max: 5 }),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.boolean(),
        async (scheduler, waiterCount, cancelFlags, evictMidFlight) => {
          let now = 10_000;
          const cache = new McpGatewayCatalogCache(() => now);
          const client = {} as Client;
          const token = "tok-concurrent";
          const key: GatewayCatalogCacheKey = {
            generation: 1,
            sessionKey: "s1",
            consentEpoch: "c1",
            displayName: "Linear",
            scriptIdentity: "id1",
            listChanged: false,
          };

          let inFlight = 0;
          let maxConcurrentFetches = 0;
          let totalFetches = 0;
          let producerSignal: AbortSignal | undefined;
          let upstreamVersion = 1;

          const startRead = (signal: AbortSignal) => cache.read(client, token, key, {
            ttlMs: TTL_MS,
            fetch: async (readSignal) => {
              producerSignal = readSignal;
              totalFetches += 1;
              inFlight += 1;
              maxConcurrentFetches = Math.max(maxConcurrentFetches, inFlight);
              const capturedVersion = upstreamVersion;
              try {
                await scheduler.schedule(Promise.resolve(), `fetch-${totalFetches}`);
                readSignal.throwIfAborted();
                const tool = makeTool(capturedVersion);
                return { tools: [tool], names: [tool.toolName] };
              } finally {
                inFlight -= 1;
              }
            },
            canStore: () => true,
            wait: async (promise) => await waitForMcp(promise, signal),
          });

          const controllers = Array.from({ length: waiterCount }, () => new AbortController());
          const promises = controllers.map((controller) => startRead(controller.signal));

          let cancelledCount = 0;
          for (let index = 0; index < waiterCount; index += 1) {
            if (cancelFlags[index]) {
              cancelledCount += 1;
              void scheduler.schedule(Promise.resolve(), `cancel-${index}`).then(() => {
                controllers[index].abort(new DOMException("Cancelled.", "AbortError"));
              });
            }
          }
          if (evictMidFlight) {
            void scheduler.schedule(Promise.resolve(), "evict").then(() => {
              upstreamVersion = 2;
              cache.evictToken(client, token);
            });
          }

          await scheduler.waitAll();
          const settled = await Promise.allSettled(promises);

          // All concurrent waiters shared exactly one upstream fetch.
          expect(totalFetches).toBe(1);
          expect(maxConcurrentFetches).toBe(1);

          const allCancelled = cancelledCount === waiterCount;
          if (allCancelled || evictMidFlight) {
            expect(producerSignal?.aborted).toBe(true);
          } else {
            // Every uncancelled waiter resolved cleanly without being aborted by cancelled siblings.
            for (let index = 0; index < waiterCount; index += 1) {
              if (!cancelFlags[index]) {
                expect(settled[index].status).toBe("fulfilled");
              }
            }
          }

          // If evicted mid-flight, the stale in-flight read must NOT have poisoned the cache:
          // a subsequent read must fetch the newer upstreamVersion = 2.
          if (evictMidFlight) {
            const after = await cache.read(client, token, key, {
              ttlMs: TTL_MS,
              fetch: async () => {
                totalFetches += 1;
                const tool = makeTool(upstreamVersion);
                return { tools: [tool], names: [tool.toolName] };
              },
              canStore: () => true,
              wait: async (promise) => await promise,
            });
            expect(after.cached).toBe(false);
            expect(after.entry.tools[0].toolName).toBe("tool_v2");
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
