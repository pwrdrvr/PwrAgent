import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  parseThreadSearchFilterQuery,
  serializeThreadSearchFilterQuery,
  type ThreadSearchMachineOption,
} from "../thread-search-query";

const MACHINES: ThreadSearchMachineOption[] = [
  { instanceId: "m5", label: "Harold-MBP-M5-Max", shortLabel: "M5 Max" },
  { instanceId: "m2", label: "Harold-M2-Max", shortLabel: "M2 Max" },
  { instanceId: "docker", label: "Linux / docker", shortLabel: "docker" },
];

describe("thread-search-query structured filter grammar", () => {
  it("parses has:, is:, on: with aliases, negation, and unknown-token reporting", () => {
    const parsed = parseThreadSearchFilterQuery(
      'quic @PwrAgnt has:dirty -has:ahead is:running -is:unread on:m2max has:nonsense "has:unpushed"',
      MACHINES,
    );
    expect(parsed.projects).toEqual(["pwragnt"]);
    expect(parsed.threadFilter).toEqual({
      states: { include: ["active"], exclude: ["review"] },
      git: { include: ["uncommitted"], exclude: ["unpushed"] },
    });
    expect(parsed.machines).toEqual({ include: ["m2"] });
    expect(parsed.unknownTokens).toEqual(["has:nonsense"]);
    // Quoted token and unknown token remain in free text
    expect(parsed.query).toBe('quic has:nonsense "has:unpushed"');
  });

  it("is idempotent under serialize(parse(serialize(parse(q))))", () => {
    const tokenArb = fc.constantFrom(
      "quic",
      "retry",
      "@pwragnt",
      "has:uncommitted",
      "has:unpushed",
      "-has:uncommitted",
      "-has:unpushed",
      "is:active",
      "is:review",
      "-is:review",
      "is:waiting",
      "on:m5max",
      "on:m2max",
      "on:docker",
      "-on:docker",
    );

    fc.assert(
      fc.property(fc.array(tokenArb, { minLength: 0, maxLength: 8 }), (tokens) => {
        const raw = tokens.join(" ");
        const first = parseThreadSearchFilterQuery(raw, MACHINES);
        const serialized1 = serializeThreadSearchFilterQuery({
          query: first.query,
          projects: first.projects,
          threadFilter: first.threadFilter,
          machines: first.machines,
          machineOptions: MACHINES,
        });
        const second = parseThreadSearchFilterQuery(serialized1, MACHINES);
        const serialized2 = serializeThreadSearchFilterQuery({
          query: second.query,
          projects: second.projects,
          threadFilter: second.threadFilter,
          machines: second.machines,
          machineOptions: MACHINES,
        });
        expect(serialized2).toBe(serialized1);
        expect(second.threadFilter).toEqual(first.threadFilter);
        expect(second.machines).toEqual(first.machines);
        expect(second.projects).toEqual(first.projects);
      }),
      { numRuns: 100 },
    );
  });
});
