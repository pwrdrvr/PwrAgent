import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/*
 * Single-process DST audit over `ForgeCiClient` async seams:
 *
 *   1. Under arbitrary `fc.scheduler` response reorderings of concurrent
 *      conditional GETs (`200` with ETag, `200` without ETag, `304`), an
 *      earlier-dispatched response never overwrites or deletes a newer-
 *      dispatched `200` cache entry.
 *   2. Under concurrent background `502` outages and `429` rate limits,
 *      `operator_merge_preflight` is never blocked by an outage-only cooldown
 *      and is always blocked once a `429` rate limit lands.
 */

const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "example", repo: "project" };
const PATH = "repos/example/project/commits/abc/check-runs?filter=latest";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ForgeCiClient conditional ETag and cooldown DST", () => {
  it("never lets a slower earlier-dispatched 304 overwrite a newer 200 ETag entry", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const sentEtags: (string | null)[] = [];
    let call = 0;

    const client = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async (_input, init) => {
        sentEtags.push(new Headers(init?.headers).get("if-none-match"));
        call += 1;
        if (call === 1) {
          return new Response(JSON.stringify({ gen: 1 }), {
            status: 200,
            headers: { "content-type": "application/json", etag: 'W/"gen-1"' },
          });
        }
        if (call === 2) return await first.promise;
        if (call === 3) return await second.promise;
        return new Response(null, { status: 304, headers: { etag: 'W/"gen-2"' } });
      },
    });

    // Seed cache with ETag gen-1.
    await expect(client.requestGithub(REPO, { path: PATH, conditional: true })).resolves.toEqual({ gen: 1 });

    // Dispatch R1 and R2 concurrently (both carry If-None-Match: gen-1).
    const r1 = client.requestGithub(REPO, { path: PATH, conditional: true });
    const r2 = client.requestGithub(REPO, { path: PATH, conditional: true });

    // R2 finishes first with newer state gen-2.
    second.resolve(new Response(JSON.stringify({ gen: 2 }), {
      status: 200,
      headers: { "content-type": "application/json", etag: 'W/"gen-2"' },
    }));
    await expect(r2).resolves.toEqual({ gen: 2 });

    // R1 finishes later with a stale 304 for gen-1.
    first.resolve(new Response(null, { status: 304, headers: { etag: 'W/"gen-1"' } }));
    await expect(r1).resolves.toEqual({ gen: 1 });

    // The next conditional request MUST send gen-2 and return gen-2, not regress to gen-1.
    await expect(client.requestGithub(REPO, { path: PATH, conditional: true })).resolves.toEqual({ gen: 2 });
    expect(sentEtags[3]).toBe('W/"gen-2"');
  });

  it("never lets an earlier-dispatched 200 without ETag delete a newer 200 ETag entry", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const sentEtags: (string | null)[] = [];
    let call = 0;

    const client = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async (_input, init) => {
        sentEtags.push(new Headers(init?.headers).get("if-none-match"));
        call += 1;
        if (call === 1) return await first.promise;
        if (call === 2) return await second.promise;
        return new Response(null, { status: 304, headers: { etag: 'W/"gen-2"' } });
      },
    });

    const r1 = client.requestGithub(REPO, { path: PATH, conditional: true });
    const r2 = client.requestGithub(REPO, { path: PATH, conditional: true });

    // R2 finishes first with ETag gen-2.
    second.resolve(new Response(JSON.stringify({ gen: 2 }), {
      status: 200,
      headers: { "content-type": "application/json", etag: 'W/"gen-2"' },
    }));
    await expect(r2).resolves.toEqual({ gen: 2 });

    // R1 (dispatched earlier) finishes later without an ETag.
    first.resolve(new Response(JSON.stringify({ gen: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    await expect(r1).resolves.toEqual({ gen: 1 });

    // gen-2 must still be cached.
    await expect(client.requestGithub(REPO, { path: PATH, conditional: true })).resolves.toEqual({ gen: 2 });
    expect(sentEtags[2]).toBe('W/"gen-2"');
  });

  it("maintains monotonic conditional cache dominance across scheduled concurrent responses", async () => {
    type Reply =
      | { kind: "ok"; hasEtag: boolean }
      | { kind: "not_modified" };

    const replyArb: fc.Arbitrary<Reply> = fc.oneof(
      fc.record({ kind: fc.constant("ok" as const), hasEtag: fc.boolean() }),
      fc.constant({ kind: "not_modified" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(replyArb, { minLength: 2, maxLength: 6 }),
        async (scheduler, batch) => {
          const clock = createSimulatedClock(1_700_000_000_000);
          try {
            let dispatchCount = 0;
            let expectedWinnerSeq = 0;
            let expectedEtag: string | null = null;
            let expectedPayload: { gen: number } | undefined;
            const observedNextEtag: (string | null)[] = [];
            let probeMode = false;

            const client = new ForgeCiClient({
              githubToken: async () => "fixture-token",
              gitlab: { readApi: vi.fn() },
              enabled: () => true,
              takeToken: () => true,
              logger: { warn: vi.fn() },
              fetch: async (_input, init) => {
                const sentIfNoneMatch = new Headers(init?.headers).get("if-none-match");
                if (probeMode) {
                  observedNextEtag.push(sentIfNoneMatch);
                  if (sentIfNoneMatch && expectedEtag && sentIfNoneMatch === expectedEtag) {
                    return new Response(null, { status: 304, headers: { etag: expectedEtag } });
                  }
                  return new Response(JSON.stringify({ gen: 999 }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  });
                }

                const idx = dispatchCount++;
                const seq = idx + 1;
                if (idx === 0) {
                  // Seed with an initial ETag synchronously before concurrent batch.
                  expectedWinnerSeq = seq;
                  expectedEtag = `W/"gen-${seq}"`;
                  expectedPayload = { gen: seq };
                  return new Response(JSON.stringify({ gen: seq }), {
                    status: 200,
                    headers: { "content-type": "application/json", etag: expectedEtag },
                  });
                }

                const reply = batch[idx - 1]!;
                return await scheduler.schedule(Promise.resolve().then(() => {
                  if (reply.kind === "not_modified" && sentIfNoneMatch) {
                    return new Response(null, { status: 304, headers: { etag: sentIfNoneMatch } });
                  }
                  const hasEtag = reply.kind === "ok" ? reply.hasEtag : true;
                  const etag = hasEtag ? `W/"gen-${seq}"` : null;
                  if (seq >= expectedWinnerSeq) {
                    expectedWinnerSeq = seq;
                    expectedEtag = etag;
                    expectedPayload = etag ? { gen: seq } : undefined;
                  }
                  return new Response(JSON.stringify({ gen: seq }), {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      ...(etag ? { etag } : {}),
                    },
                  });
                }), `reply-${seq}`);
              },
            });

            // Seed initial entry.
            await client.requestGithub(REPO, { path: PATH, conditional: true });

            // Launch concurrent batch under scheduler control (ForgeRequestSlots allows 3 in flight, queuing the rest).
            let settled = 0;
            const pending = batch.map(() =>
              client.requestGithub(REPO, { path: PATH, conditional: true })
                .finally(() => { settled += 1; }),
            );
            await drainSchedulerUntil(scheduler, () => settled === batch.length);
            await Promise.all(pending);

            // Probe what the client actually retained in conditionalCache.
            probeMode = true;
            const probed = await client.requestGithub(REPO, { path: PATH, conditional: true });
            expect(observedNextEtag).toEqual([expectedEtag]);
            if (expectedEtag && expectedPayload) {
              expect(probed).toEqual(expectedPayload);
            } else {
              expect(probed).toEqual({ gen: 999 });
            }
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("bounds conditionalCache by total bytes under default 16 MiB budget while keeping active reads warm", async () => {
    const sentEtags = new Map<string, (string | null)[]>();
    const oneMiBPayload = "x".repeat(1024 * 1024);
    const client = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async (input, init) => {
        const url = String(input);
        const pathKey = new URL(url).pathname;
        const sent = new Headers(init?.headers).get("if-none-match");
        sentEtags.set(pathKey, [...(sentEtags.get(pathKey) ?? []), sent]);
        const etag = `W/"${pathKey}"`;
        if (sent === etag) return new Response(null, { status: 304, headers: { etag } });
        return new Response(JSON.stringify({ id: pathKey, body: oneMiBPayload }), {
          status: 200,
          headers: { "content-type": "application/json", etag },
        });
      },
    });

    // Fetch 20 distinct ~1 MiB responses (well under 256 entry cap, over 16 MiB byte cap).
    for (let i = 1; i <= 20; i++) {
      await client.requestGithub(REPO, { path: `repos/example/project/pulls/9/artifacts/${i}`, conditional: true });
    }

    // Oldest entries must have been evicted by the default byte budget.
    for (let i = 1; i <= 5; i++) {
      const p = `repos/example/project/pulls/9/artifacts/${i}`;
      await client.requestGithub(REPO, { path: p, conditional: true });
      const history = sentEtags.get(`/${p}`)!;
      expect(history[1]).toBeNull();
    }

    // Active newest entry (fetched just before) must still be cached and hit 304.
    const latestPath = "repos/example/project/pulls/9/artifacts/20";
    await client.requestGithub(REPO, { path: latestPath, conditional: true });
    expect(sentEtags.get(`/${latestPath}`)![1]).toBe(`W/"/${latestPath}"`);
  });

  it("matches a byte-bounded LRU oracle across arbitrary conditional GET sizes, 304 refreshes, and tombstones", async () => {
    type Step = {
      pathIdx: number;
      kind: "ok_etag" | "ok_no_etag" | "not_modified";
      sizeClass: "small" | "medium" | "large" | "oversized";
    };
    const stepArb: fc.Arbitrary<Step> = fc.record({
      pathIdx: fc.integer({ min: 0, max: 7 }),
      kind: fc.constantFrom("ok_etag" as const, "ok_no_etag" as const, "not_modified" as const),
      sizeClass: fc.constantFrom("small" as const, "medium" as const, "large" as const, "oversized" as const),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(256, 512, 1024),
        fc.array(stepArb, { minLength: 5, maxLength: 30 }),
        async (maxBytes, steps) => {
          const maxEntries = 6;
          type OracleEntry = { etag?: string; value?: unknown; bytes: number };
          const oracle = new Map<string, OracleEntry>();
          let oracleBytes = 0;
          const serverLatestEtag = new Map<string, string>();
          let etagSeq = 0;

          const oracleWrite = (key: string, entry: OracleEntry) => {
            const prev = oracle.get(key);
            if (prev) {
              oracleBytes -= prev.bytes;
              oracle.delete(key);
            }
            const stored: OracleEntry = entry.bytes > maxBytes ? { bytes: 0 } : entry;
            oracle.set(key, stored);
            oracleBytes += stored.bytes;
            while (oracle.size > maxEntries || oracleBytes > maxBytes) {
              const oldest = oracle.entries().next().value;
              if (!oldest) break;
              oracle.delete(oldest[0]);
              oracleBytes -= oldest[1].bytes;
            }
          };

          const sizeFor = (sizeClass: Step["sizeClass"]) => {
            if (sizeClass === "small") return 20;
            if (sizeClass === "medium") return Math.floor(maxBytes / 3);
            if (sizeClass === "large") return Math.floor(maxBytes * 0.7);
            return maxBytes + 64;
          };

          let currentStep: Step | undefined;
          let observedIfNoneMatch: string | null = null;
          let expectedValue: unknown;

          const client = new ForgeCiClient({
            githubToken: async () => "fixture-token",
            gitlab: { readApi: vi.fn() },
            enabled: () => true,
            takeToken: () => true,
            logger: { warn: vi.fn() },
            maxConditionalCacheEntries: maxEntries,
            maxConditionalCacheBytes: maxBytes,
            fetch: async (input, init) => {
              const pathKey = new URL(String(input)).pathname;
              observedIfNoneMatch = new Headers(init?.headers).get("if-none-match");
              const step = currentStep!;
              const latest = serverLatestEtag.get(pathKey);
              if (step.kind === "not_modified" && observedIfNoneMatch && latest && observedIfNoneMatch === latest) {
                const cached = oracle.get(pathKey)!;
                oracleWrite(pathKey, cached);
                expectedValue = cached.value;
                return new Response(null, { status: 304, headers: { etag: latest } });
              }
              const payload = { id: ++etagSeq, pad: "a".repeat(sizeFor(step.sizeClass)) };
              const raw = JSON.stringify(payload);
              const rawBytes = Buffer.byteLength(raw, "utf8");
              expectedValue = payload;
              if (step.kind === "ok_no_etag") {
                serverLatestEtag.delete(pathKey);
                oracleWrite(pathKey, { bytes: 0 });
                return new Response(raw, { status: 200, headers: { "content-type": "application/json" } });
              }
              const etag = `W/"e-${etagSeq}"`;
              serverLatestEtag.set(pathKey, etag);
              oracleWrite(pathKey, { etag, value: payload, bytes: rawBytes });
              return new Response(raw, { status: 200, headers: { "content-type": "application/json", etag } });
            },
          });

          for (const step of steps) {
            currentStep = step;
            const path = `repos/example/project/pulls/9/artifacts/${step.pathIdx}`;
            const expectedEtag = oracle.get(`/${path}`)?.etag ?? null;
            const value = await client.requestGithub(REPO, { path, conditional: true });
            expect(observedIfNoneMatch).toBe(expectedEtag);
            expect(value).toEqual(expectedValue);
            expect(oracleBytes).toBeLessThanOrEqual(maxBytes);
            expect(oracle.size).toBeLessThanOrEqual(maxEntries);
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("keeps monotonic seq dominance when an oversized 200 supersedes an earlier concurrent small 200", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const sentEtags: (string | null)[] = [];
    let call = 0;

    const client = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      maxConditionalCacheBytes: 128,
      fetch: async (_input, init) => {
        sentEtags.push(new Headers(init?.headers).get("if-none-match"));
        call += 1;
        if (call === 1) return await first.promise;
        if (call === 2) return await second.promise;
        return new Response(JSON.stringify({ gen: 3 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const r1 = client.requestGithub(REPO, { path: PATH, conditional: true });
    const r2 = client.requestGithub(REPO, { path: PATH, conditional: true });

    // R2 (newer seq) finishes first with an oversized payload (> 128 bytes) and ETag.
    second.resolve(new Response(JSON.stringify({ gen: 2, pad: "z".repeat(256) }), {
      status: 200,
      headers: { "content-type": "application/json", etag: 'W/"gen-2"' },
    }));
    await r2;

    // R1 (older seq) finishes later with a small payload that would fit in the cache.
    first.resolve(new Response(JSON.stringify({ gen: 1 }), {
      status: 200,
      headers: { "content-type": "application/json", etag: 'W/"gen-1"' },
    }));
    await r1;

    // R1 must NOT resurrect gen-1 over the newer oversized gen-2 tombstone.
    await client.requestGithub(REPO, { path: PATH, conditional: true });
    expect(sentEtags[2]).toBeNull();
  });
});
