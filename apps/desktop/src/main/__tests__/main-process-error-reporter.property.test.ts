import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MainProcessErrorEvent } from "../../shared/main-process-error";
import {
  classifyMainProcessError,
  extractMainProcessError,
  fingerprintMainProcessError,
  MainProcessErrorReporter,
} from "../shell/main-process-error-reporter";
import { createSimulatedClock, dstRunCount } from "./helpers/dst-kit";

describe("MainProcessErrorReporter", () => {
  it("classifies ENOSPC, EDQUOT, and SQLITE_FULL as disk-full and coalesces them", () => {
    const emitted: MainProcessErrorEvent[] = [];
    let now = 1_000;
    const reporter = new MainProcessErrorReporter({
      emit: (event) => emitted.push(event),
      now: () => now,
      cooldownMs: 5_000,
    });

    const enospc = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    const wrappedQuota = new Error("outer write error", {
      cause: Object.assign(new Error("quota exceeded"), { code: "EDQUOT" }),
    });
    const sqliteFull = new Error("SQLITE_FULL: database or disk is full");

    const first = reporter.report("uncaughtException", enospc);
    expect(first).toMatchObject({
      kind: "disk-full",
      fingerprint: "disk-full",
      code: "ENOSPC",
      count: 1,
    });

    // Different subsystem hitting disk-full inside cooldown coalesces.
    now += 500;
    expect(reporter.report("unhandledRejection", wrappedQuota)).toBeUndefined();

    // After cooldown, the next occurrence emits with the accumulated count.
    now += 5_000;
    const second = reporter.report("unhandledRejection", sqliteFull);
    expect(second).toMatchObject({
      kind: "disk-full",
      fingerprint: "disk-full",
      count: 3,
    });
    expect(emitted).toHaveLength(2);
  });

  it("elevates disk-full unhandledRejections while keeping ordinary rejections silent", () => {
    const emitted: MainProcessErrorEvent[] = [];
    const reporter = new MainProcessErrorReporter({
      emit: (event) => emitted.push(event),
      now: () => 1_000,
    });

    expect(reporter.report("unhandledRejection", new Error("network timeout"))).toBeUndefined();
    expect(emitted).toHaveLength(0);

    const diskFull = reporter.report(
      "unhandledRejection",
      Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
    );
    expect(diskFull?.kind).toBe("disk-full");
    expect(emitted).toHaveLength(1);
  });

  it("never recurses or escapes when the emit sink throws or calls report re-entrantly", () => {
    let calls = 0;
    const reporter = new MainProcessErrorReporter({
      emit: () => {
        calls++;
        reporter.report("uncaughtException", new Error("re-entrant"));
        throw new Error("broken webContents");
      },
      now: () => 1_000,
    });

    expect(() =>
      reporter.report("uncaughtException", new Error("Command receipt unavailable")),
    ).not.toThrow();
    expect(calls).toBe(1);
  });

  it("always classifies disk-full codes into the single disk-full fingerprint", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ENOSPC", "EDQUOT", "SQLITE_FULL"),
        fc.string({ minLength: 1, maxLength: 120 }),
        fc.boolean(),
        (code, message, wrapInCause) => {
          const inner = Object.assign(new Error(message), { code });
          const error = wrapInCause ? new Error("wrapper", { cause: inner }) : inner;
          const extracted = extractMainProcessError(error);
          const kind = classifyMainProcessError(extracted);
          expect(kind).toBe("disk-full");
          expect(fingerprintMainProcessError(kind, extracted)).toBe("disk-full");
        },
      ),
    );
  });

  it("enforces sliding-window rate limits and per-fingerprint cooldowns under error storms", () => {
    const cooldownMs = 500;
    const windowMs = 2_000;
    const maxEventsPerWindow = 4;

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            deltaMs: fc.integer({ min: 0, max: 600 }),
            message: fc.constantFrom("alpha", "beta", "gamma", "delta", "epsilon", "zeta"),
            origin: fc.constantFrom("uncaughtException" as const, "unhandledRejection" as const),
            diskFull: fc.boolean(),
            sinkThrows: fc.boolean(),
          }),
          { minLength: 12, maxLength: 30, size: "max" },
        ),
        (steps) => {
          let now = 10_000;
          let shouldThrow = false;
          const emitted: Array<{ at: number; event: MainProcessErrorEvent }> = [];
          const reporter = new MainProcessErrorReporter({
            emit: (event) => {
              emitted.push({ at: now, event });
              if (shouldThrow) throw new Error("sink failure");
            },
            now: () => now,
            cooldownMs,
            windowMs,
            maxEventsPerWindow,
          });

          for (const step of steps) {
            now += step.deltaMs;
            shouldThrow = step.sinkThrows;
            const error = step.diskFull
              ? Object.assign(new Error(step.message), { code: "ENOSPC" })
              : new Error(step.message);
            expect(() => reporter.report(step.origin, error)).not.toThrow();
          }

          // Sliding window bound: at any emitted timestamp, at most maxEventsPerWindow events occurred in (t - windowMs, t].
          for (let i = 0; i < emitted.length; i++) {
            const current = emitted[i]!;
            const inWindow = emitted.filter(
              (entry) => entry.at <= current.at && current.at - entry.at < windowMs,
            );
            expect(inWindow.length).toBeLessThanOrEqual(maxEventsPerWindow);
          }

          // Per-fingerprint cooldown: consecutive emits of the same fingerprint are at least cooldownMs apart.
          const lastByFingerprint = new Map<string, number>();
          for (const { at, event } of emitted) {
            const prev = lastByFingerprint.get(event.fingerprint);
            if (prev !== undefined) {
              expect(at - prev).toBeGreaterThanOrEqual(cooldownMs);
            }
            lastByFingerprint.set(event.fingerprint, at);
            if (event.origin === "unhandledRejection") {
              expect(event.kind).toBe("disk-full");
            }
          }
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("does not mute error toasts after a backward wall-clock jump (counterexample)", () => {
    const clock = createSimulatedClock(100_000);
    try {
      const emitted: MainProcessErrorEvent[] = [];
      const reporter = new MainProcessErrorReporter({
        emit: (event) => emitted.push(event),
        now: () => clock.now(),
        cooldownMs: 5_000,
        windowMs: 10_000,
        maxEventsPerWindow: 2,
      });

      // Fill the sliding window at t=100_000.
      expect(reporter.report("uncaughtException", new Error("first"))).toBeDefined();
      expect(reporter.report("uncaughtException", new Error("second"))).toBeDefined();
      expect(reporter.report("uncaughtException", new Error("throttled"))).toBeUndefined();

      // Wall clock steps backwards by 60 seconds (e.g. NTP rollback).
      clock.jump(-60_000);
      const afterRollback = reporter.report(
        "unhandledRejection",
        Object.assign(new Error("write failed"), { code: "ENOSPC" }),
      );
      expect(afterRollback?.kind).toBe("disk-full");
      expect(emitted).toHaveLength(3);
    } finally {
      clock.restore();
    }
  });

  it("classifies wrapped cause-chain disk-full messages without a .code property (counterexample)", () => {
    const emitted: MainProcessErrorEvent[] = [];
    const reporter = new MainProcessErrorReporter({
      emit: (event) => emitted.push(event),
      now: () => 5_000,
    });

    const wrapped = new Error("outer persistence failure", {
      cause: new Error("SQLITE_FULL: database or disk is full"),
    });
    const event = reporter.report("unhandledRejection", wrapped);
    expect(event).toMatchObject({
      kind: "disk-full",
      fingerprint: "disk-full",
      origin: "unhandledRejection",
      message: "outer persistence failure",
    });
    expect(emitted).toHaveLength(1);
  });

  it("truncates multi-MB error payloads in bounded time and size", () => {
    const hugeMessage = `   ${"x".repeat(2_000_000)}`;
    const hugeStack = `Error: boom\n    at handler (/app/index.js:1:1)\n${"y".repeat(2_000_000)}`;
    const error = new Error(hugeMessage);
    error.stack = hugeStack;

    const extracted = extractMainProcessError(error);
    expect(extracted.message.length).toBeLessThanOrEqual(1_000);
    expect(extracted.message.endsWith("…")).toBe(true);
    expect(extracted.stack?.length).toBeLessThanOrEqual(4_000);
    expect(extracted.stack?.endsWith("…")).toBe(true);
  });

  it("classifies wrapped disk-full cause codes even when outer errors carry non-disk-full codes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom("ENOSPC", "EDQUOT", "SQLITE_FULL"),
        fc.constantFrom("EIO", "ERR_PERSISTENCE", "EACCES"),
        (depth, diskCode, outerCode) => {
          let current: Error & { code?: string } = Object.assign(new Error("write failed"), { code: diskCode });
          for (let i = 0; i < depth; i++) {
            current = Object.assign(new Error(`wrapper-${i}`, { cause: current }), { code: outerCode });
          }
          const emitted: MainProcessErrorEvent[] = [];
          const reporter = new MainProcessErrorReporter({
            emit: (event) => emitted.push(event),
            now: () => 5_000,
          });
          const event = reporter.report("unhandledRejection", current);
          expect(event).toMatchObject({
            kind: "disk-full",
            fingerprint: "disk-full",
            origin: "unhandledRejection",
          });
          expect(emitted).toHaveLength(1);
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("classifies wrapped disk-full messages up to cause depth 3 regardless of .code", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom(
          "ENOSPC: write failed",
          "EDQUOT: quota reached",
          "SQLITE_FULL: database or disk is full",
          "no space left on device",
          "disk quota exceeded",
        ),
        (depth, innerMessage) => {
          let current: Error = new Error(innerMessage);
          for (let i = 0; i < depth; i++) {
            current = new Error(`wrapper-${i}`, { cause: current });
          }
          const extracted = extractMainProcessError(current);
          const kind = classifyMainProcessError(extracted);
          expect(kind).toBe("disk-full");
          expect(fingerprintMainProcessError(kind, extracted)).toBe("disk-full");
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("stays unmuted and memory-bounded under DST forward/backward clock jumps and error storms", () => {
    const clock = createSimulatedClock(1_000_000);
    try {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              clockDeltaMs: fc.integer({ min: -30_000, max: 15_000 }),
              label: fc.integer({ min: 0, max: 60 }).map((n) => `err-${n}`),
              diskFull: fc.boolean(),
            }),
            { minLength: 10, maxLength: 35, size: "max" },
          ),
          (steps) => {
            clock.set(1_000_000);
            const maxEventsPerWindow = 4;
            const maxFingerprints = 8;
            const reporter = new MainProcessErrorReporter({
              emit: () => undefined,
              now: () => clock.now(),
              cooldownMs: 500,
              windowMs: 2_000,
              maxEventsPerWindow,
              maxFingerprints,
            });
            const internal = reporter as unknown as {
              fingerprints: Map<string, unknown>;
              emittedTimestamps: number[];
            };

            for (const step of steps) {
              clock.jump(step.clockDeltaMs);
              const err = step.diskFull
                ? new Error("outer", { cause: new Error("no space left on device") })
                : new Error(step.label);
              reporter.report("uncaughtException", err);
              expect(internal.fingerprints.size).toBeLessThanOrEqual(maxFingerprints);
              expect(internal.emittedTimestamps.length).toBeLessThanOrEqual(maxEventsPerWindow);
              for (const ts of internal.emittedTimestamps) {
                expect(ts).toBeLessThanOrEqual(clock.now());
              }
            }

            // A backward clock jump past the entire active window must never leave the reporter muted.
            clock.jump(-60_000);
            const postRollback = reporter.report("uncaughtException", new Error("post-rollback-probe"));
            expect(postRollback).toBeDefined();
          },
        ),
        { numRuns: dstRunCount(30) },
      );
    } finally {
      clock.restore();
    }
  });
});
