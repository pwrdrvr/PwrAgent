import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  capLatchSample,
  createFiveHourLatchStore,
  fiveHourLatchKey,
  type FiveHourSample,
} from "../five-hour-latch";

type HostObservation = {
  hostId: string;
  provider: string;
  limitName: string;
  sample: FiveHourSample;
};

const hostObservationArb: fc.Arbitrary<HostObservation> = fc.record({
  hostId: fc.constantFrom("local", "peer-a", "peer-b"),
  provider: fc.constantFrom("codex", "claude"),
  limitName: fc.constantFrom("5h limit", "Individual limit"),
  sample: fc.oneof(
    fc.record({
      usedPercent: fc.integer({ min: 0, max: 110 }),
      projectedPercent: fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
      resetAt: fc.option(fc.constantFrom(1_000_000, 1_500_000, 20_000_000), { nil: undefined }),
    }),
    fc.integer({ min: 0, max: 110 }).map((usedPercent) => capLatchSample(usedPercent)),
  ),
});

function replayHostIsolation(observations: readonly HostObservation[]): void {
  const sharedStore = createFiveHourLatchStore();
  // Independent oracle: one completely separate store per host.
  const perHostOracle = new Map<string, ReturnType<typeof createFiveHourLatchStore>>();

  for (const [step, obs] of observations.entries()) {
    let oracleStore = perHostOracle.get(obs.hostId);
    if (!oracleStore) {
      oracleStore = createFiveHourLatchStore();
      perHostOracle.set(obs.hostId, oracleStore);
    }
    const limit = { name: obs.limitName };
    const actual = sharedStore.observe(fiveHourLatchKey(obs.provider, limit, obs.hostId), obs.sample);
    const expected = oracleStore.observe(fiveHourLatchKey(obs.provider, limit), obs.sample);
    expect({ step, hostId: obs.hostId, actual }).toEqual({ step, hostId: obs.hostId, actual: expected });
  }
}

describe("fiveHourLatchKey host isolation", () => {
  // Pinned counterexample: M4 Mini at 90% Individual cap must not leak onto
  // local M5 Max at 65% (inside the [60%, 80%) hysteresis band).
  it("does not leak a latched cap from a remote peer onto the local machine", () => {
    replayHostIsolation([
      { hostId: "peer-m4", provider: "codex", limitName: "Individual limit", sample: capLatchSample(90) },
      { hostId: "local", provider: "codex", limitName: "Individual limit", sample: capLatchSample(65) },
    ]);
  });

  it("matches an independent per-host latch oracle across arbitrary interleaved host observations", () => {
    fc.assert(
      fc.property(
        fc.array(hostObservationArb, { minLength: 2, maxLength: 32, size: "max" }),
        replayHostIsolation,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 50) },
    );
  });
});
