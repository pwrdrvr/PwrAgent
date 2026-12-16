import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  LEGACY_RENDERER_READY_GRACE_MS,
  PROFILE_ALIVE_POLL_INTERVAL_MS,
  waitForProfileAlive,
  type ProfileAliveMarker,
} from "../shell/ipc/wait-for-profile-alive";

/** A marker on the replacement's timeline, in ms after the wait starts. */
type ScriptedMarker = {
  appearsAt: number;
  readyAt?: number;
  recordsRendererReady: boolean;
};

/**
 * Drives the wait on a virtual clock: `sleep` advances time, and the marker
 * source shows each marker from `appearsAt` and its stamp from `readyAt`.
 */
async function runWait(
  markers: readonly ScriptedMarker[],
  request: { timeoutMs: number; waitForRendererReady: boolean },
) {
  let now = 1_000_000;
  const startedAt = now;
  const readMarkers = (): ProfileAliveMarker[] => {
    const elapsed = now - startedAt;
    return markers
      .filter((marker) => marker.appearsAt <= elapsed)
      .map((marker) => ({
        ...(marker.recordsRendererReady ? { recordsRendererReady: true } : {}),
        ...(marker.readyAt !== undefined && marker.readyAt <= elapsed
          ? { rendererReadyAt: startedAt + marker.readyAt }
          : {}),
      }));
  };
  return await waitForProfileAlive(
    { profile: "work", ...request },
    {
      readMarkers,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
}

const POLL = PROFILE_ALIVE_POLL_INTERVAL_MS;
const GRACE = LEGACY_RENDERER_READY_GRACE_MS;
const timeoutArb = fc.integer({ min: 1_000, max: 20_000 });

describe("waitForProfileAlive", () => {
  it("returns rendererReady when a replacement stamps readiness 2.5 s in, within a 20 s timeout", async () => {
    // macOS CI lane 1 counterexample: the detached replacement's window took
    // longer than the old 2 s grace to stamp rendererReadyAt.
    const response = await runWait(
      [{ appearsAt: 300, readyAt: 2_500, recordsRendererReady: true }],
      { timeoutMs: 20_000, waitForRendererReady: true },
    );
    expect(response).toMatchObject({ alive: true, rendererReady: true });
    expect(response.waitedMs).toBeGreaterThanOrEqual(2_500);
    expect(response.waitedMs).toBeLessThan(2_500 + POLL);
  });

  it("waits for a stamp until the caller's timeout when the marker records readiness", async () => {
    await fc.assert(
      fc.asyncProperty(
        timeoutArb.chain((timeoutMs) => fc.record({
          timeoutMs: fc.constant(timeoutMs),
          appearsAt: fc.integer({ min: 0, max: timeoutMs - POLL - 1 }),
          readyAfter: fc.integer({ min: 0, max: timeoutMs }),
          legacy: fc.array(fc.integer({ min: 0, max: timeoutMs }), { maxLength: 2 }),
        })),
        async ({ timeoutMs, appearsAt, readyAfter, legacy }) => {
          const readyAt = appearsAt + readyAfter;
          // Legacy markers that appear first could end the wait on their own
          // grace; this property is about a recording marker seen first.
          const legacyMarkers = legacy.map((offset) => ({
            appearsAt: Math.max(appearsAt, offset),
            recordsRendererReady: false,
          }));
          const response = await runWait(
            [{ appearsAt, readyAt, recordsRendererReady: true }, ...legacyMarkers],
            { timeoutMs, waitForRendererReady: true },
          );
          expect(response.alive).toBe(true);
          // The last poll before the timeout runs at the largest multiple of
          // POLL below timeoutMs.
          const lastPoll = Math.ceil(timeoutMs / POLL) * POLL - POLL;
          if (readyAt <= lastPoll) {
            expect(response.rendererReady).toBe(true);
            expect(response.waitedMs).toBeGreaterThanOrEqual(readyAt);
          } else {
            expect(response.rendererReady).toBe(false);
            expect(response.waitedMs).toBeGreaterThanOrEqual(timeoutMs);
          }
        },
      ),
    );
  });

  it("keeps the short grace for markers that never record readiness", async () => {
    await fc.assert(
      fc.asyncProperty(
        timeoutArb.chain((timeoutMs) => fc.record({
          timeoutMs: fc.constant(timeoutMs),
          appearsAt: fc.array(fc.integer({ min: 0, max: timeoutMs }), { minLength: 1, maxLength: 3 }),
        })),
        async ({ timeoutMs, appearsAt }) => {
          const first = Math.min(...appearsAt);
          const response = await runWait(
            appearsAt.map((offset) => ({ appearsAt: offset, recordsRendererReady: false })),
            { timeoutMs, waitForRendererReady: true },
          );
          expect(response.rendererReady).toBe(false);
          expect(response.waitedMs).toBeLessThanOrEqual(
            Math.max(timeoutMs + POLL, first + GRACE + 2 * POLL),
          );
          if (first + GRACE + POLL < timeoutMs) {
            expect(response.alive).toBe(true);
            expect(response.waitedMs).toBeLessThan(first + GRACE + 2 * POLL);
          }
        },
      ),
    );
  });

  it("never reports readiness no marker stamped", async () => {
    const markerArb = fc.record({
      appearsAt: fc.integer({ min: 0, max: 20_000 }),
      readyAt: fc.option(fc.integer({ min: 0, max: 25_000 }), { nil: undefined }),
      recordsRendererReady: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(markerArb, { maxLength: 3 }),
        timeoutArb,
        fc.boolean(),
        async (markers, timeoutMs, waitForRendererReady) => {
          const response = await runWait(markers, { timeoutMs, waitForRendererReady });
          const seen = markers.filter((marker) => marker.appearsAt <= response.waitedMs);
          if (response.alive) expect(seen.length).toBeGreaterThan(0);
          if (response.rendererReady) {
            expect(seen.some((marker) => (
              marker.readyAt !== undefined && marker.readyAt <= response.waitedMs
            ))).toBe(true);
          }
          if (!response.alive) {
            expect(response.waitedMs).toBeGreaterThanOrEqual(timeoutMs);
          }
          if (!waitForRendererReady && response.alive) {
            const first = Math.min(...markers.map((marker) => marker.appearsAt));
            expect(response.waitedMs).toBeLessThan(first + POLL);
          }
        },
      ),
    );
  });
});
