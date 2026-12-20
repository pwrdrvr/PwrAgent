import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CAPTURE_RUNNERS, captureRunnerChoices } from "../token-miser-capture-helpers";

const backend = (kind: string, available: boolean) => ({ kind, available }) as BackendSummary;

describe("Token Miser runner rail", () => {
  it("dims every runner that is not connected, the chosen one included, and keeps only the chosen one pickable", () => {
    fc.assert(
      fc.property(
        fc.subarray([...CAPTURE_RUNNERS]),
        fc.subarray([...CAPTURE_RUNNERS]),
        fc.constantFrom<string>(...CAPTURE_RUNNERS, "acp:opencode"),
        (connected, listedOffline, chosen) => {
          const backends = [
            ...connected.map((kind) => backend(kind, true)),
            ...listedOffline.filter((kind) => !connected.includes(kind)).map((kind) => backend(kind, false)),
          ];
          const rows = captureRunnerChoices(chosen, backends);
          expect(rows.map((row) => row.value)).toEqual([...CAPTURE_RUNNERS]);
          for (const row of rows) {
            const live = connected.includes(row.value as (typeof CAPTURE_RUNNERS)[number]);
            expect(Boolean(row.unavailable)).toBe(!live);
            expect(row.description).toBe(live ? undefined : "Not connected");
            expect(Boolean(row.disabled)).toBe(!live && row.value !== chosen);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("dims a chosen runner that has gone offline", () => {
    expect(captureRunnerChoices("claude", [backend("codex", true), backend("claude", false)])[1]).toEqual({
      value: "claude",
      label: "Claude",
      unavailable: true,
      description: "Not connected",
    });
  });
});
