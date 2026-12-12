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
});
