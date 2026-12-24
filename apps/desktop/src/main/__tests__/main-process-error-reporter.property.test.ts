import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MainProcessErrorEvent } from "../../shared/main-process-error";
import {
  classifyMainProcessError,
  extractMainProcessError,
  fingerprintMainProcessError,
  MainProcessErrorReporter,
} from "../shell/main-process-error-reporter";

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
    );
  });
});
