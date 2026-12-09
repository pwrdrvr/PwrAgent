import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BOUNDARY_TRIPWIRE_KINDS,
  BOUNDARY_TRIPWIRE_REASONS,
  BOUNDARY_TRIPWIRE_RING_CAPACITY,
  BOUNDARY_TRIPWIRE_SURFACES,
  BoundaryTripwireError,
  BoundaryTripwireRegistry,
  formatBoundaryTripwireEvent,
  sanitizeBoundaryDetailCode,
} from "../boundary-tripwire";

describe("BoundaryTripwireRegistry", () => {
  it("keeps ring size bounded and totals exact across arbitrary event streams", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.array(
          fc.record({
            kind: fc.constantFrom(...BOUNDARY_TRIPWIRE_KINDS),
            surface: fc.constantFrom(...BOUNDARY_TRIPWIRE_SURFACES),
            reason: fc.constantFrom(...BOUNDARY_TRIPWIRE_REASONS),
            count: fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
            detailCode: fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 120 },
        ),
        (capacity, inputs) => {
          let clock = 1_000;
          const warned: string[] = [];
          const registry = new BoundaryTripwireRegistry({
            capacity,
            now: () => {
              clock += 50;
              return clock;
            },
            warnThrottleMs: 1_000,
            onWarn: (formatted) => warned.push(formatted),
          });

          for (const input of inputs) {
            registry.record(input);
          }

          const snap = registry.snapshot();
          expect(snap.version).toBe(1);
          expect(snap.capacity).toBe(capacity);
          expect(snap.total).toBe(inputs.length);
          expect(snap.events.length).toBe(Math.min(inputs.length, capacity));
          const kindSum = Object.values(snap.countsByKind).reduce((acc, value) => acc + value, 0);
          expect(kindSum).toBe(inputs.length);

          // Events stay ordered oldest -> newest inside the ring.
          for (let index = 1; index < snap.events.length; index += 1) {
            expect(snap.events[index]!.atMs).toBeGreaterThanOrEqual(snap.events[index - 1]!.atMs);
          }
          // Every warning line is single-line and prefixed consistently.
          for (const line of warned) {
            expect(line.startsWith("[pwragent:boundary-tripwire] ")).toBe(true);
            expect(line).not.toContain("\n");
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("never leaks URLs, file paths, or whitespace through detailCode sanitization", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("pwragent-image://federation/owner_one/secret.png"),
          fc.constant("/Users/operator/private/shot.png"),
          fc.constant("C:\\Users\\operator\\shot.png"),
          fc.constant("https://example.com/path?token=ghp_12345"),
          fc.constant("contains spaces"),
          fc.string({ minLength: 49, maxLength: 120 }),
        ),
        (unsafe) => {
          expect(sanitizeBoundaryDetailCode(unsafe)).toBe("redacted");
        },
      ),
      { numRuns: 50 },
    );

    expect(sanitizeBoundaryDetailCode("local-file")).toBe("local-file");
    expect(sanitizeBoundaryDetailCode("malformed-protocol")).toBe("malformed-protocol");
    expect(sanitizeBoundaryDetailCode("acp:antigravity")).toBe("acp:antigravity");
    expect(sanitizeBoundaryDetailCode(undefined)).toBeUndefined();
  });

  it("does not suppress warnings on backward clock skew or evict unrelated keys on in-place update", () => {
    let clock = 5_000;
    const warned: string[] = [];
    const registry = new BoundaryTripwireRegistry({
      now: () => clock,
      warnThrottleMs: 1_000,
      onWarn: (formatted) => warned.push(formatted),
    });

    // 1. Backward clock jump (e.g. NTP adjustment) must NOT suppress a new warning.
    registry.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: "federated",
    });
    expect(warned).toHaveLength(1);

    // Within forward throttle window -> suppressed.
    clock = 5_500;
    registry.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: "federated",
    });
    expect(warned).toHaveLength(1);

    // Clock jumps backward -> NOT suppressed.
    clock = 4_000;
    registry.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: "federated",
    });
    expect(warned).toHaveLength(2);

    // 2. Updating an existing key at throttle map capacity (256) must NOT evict the oldest unrelated key.
    const capWarned: string[] = [];
    let capClock = 10_000;
    const capRegistry = new BoundaryTripwireRegistry({
      now: () => capClock,
      warnThrottleMs: 10_000,
      onWarn: (formatted) => capWarned.push(formatted),
    });
    for (let index = 0; index < 256; index += 1) {
      capRegistry.record({
        kind: "federated-agent-event-key-drift",
        surface: "main",
        reason: "unclassified-event-key",
        detailCode: `k${index}`,
      });
    }
    expect(capWarned).toHaveLength(256);

    // Advance past throttle window for k255 and update k255 in place.
    capClock = 25_000;
    capRegistry.record({
      kind: "federated-agent-event-key-drift",
      surface: "main",
      reason: "unclassified-event-key",
      detailCode: "k255",
    });
    expect(capWarned).toHaveLength(257);

    // Roll clock back inside k0's original window (15_000 is within [10_000, 20_000)):
    // if k0 was wrongly evicted when k255 updated, k0 would warn again; since it stayed, it is throttled.
    capClock = 15_000;
    capRegistry.record({
      kind: "federated-agent-event-key-drift",
      surface: "main",
      reason: "unclassified-event-key",
      detailCode: "k0",
    });
    expect(capWarned).toHaveLength(257);
  });

  it("keeps strict mode active across overlapping async withStrict scopes", async () => {
    const registry = new BoundaryTripwireRegistry({ capacity: BOUNDARY_TRIPWIRE_RING_CAPACITY });
    let resolveA!: () => void;
    let resolveB!: () => void;
    const waitA = new Promise<void>((resolve) => {
      resolveA = resolve;
    });
    const waitB = new Promise<void>((resolve) => {
      resolveB = resolve;
    });

    const scopeA = registry.withStrict(async () => {
      await waitA;
    });
    const scopeB = registry.withStrict(async () => {
      await waitB;
      expect(registry.isStrict()).toBe(true);
      expect(() =>
        registry.record({
          kind: "stale-read-overwrite",
          surface: "renderer",
          reason: "stale-page-regression",
        }),
      ).toThrow(BoundaryTripwireError);
    });

    // Finish A before B; B must remain strict until B completes.
    resolveA();
    await scopeA;
    expect(registry.isStrict()).toBe(true);

    resolveB();
    await scopeB;
    expect(registry.isStrict()).toBe(false);
  });

  it("throws BoundaryTripwireError in strict mode and restores prior mode cleanly", async () => {
    const registry = new BoundaryTripwireRegistry({ capacity: BOUNDARY_TRIPWIRE_RING_CAPACITY });
    expect(registry.isStrict()).toBe(false);

    await expect(
      registry.withStrict(() => {
        registry.record({
          kind: "image-protocol-fetch-escape",
          surface: "renderer",
          reason: "missing-ipc-bridge",
          detailCode: "federated",
        });
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);

    expect(registry.isStrict()).toBe(false);
    expect(registry.snapshot().total).toBe(1);
    expect(formatBoundaryTripwireEvent(registry.snapshot().events[0]!)).toBe(
      "[pwragent:boundary-tripwire] kind=image-protocol-fetch-escape surface=renderer reason=missing-ipc-bridge detail=federated",
    );
  });
});
