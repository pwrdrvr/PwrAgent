import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse as parseYamlOracle } from "yaml";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";

describe("parseFactoryPolicy YAML frontmatter differential oracle", () => {
  it("agrees with npm yaml.parse across generated FACTORY.md documents", () => {
    const modeArb = fc.constantFrom("off", "observe", "semi_auto", "enforce");
    const cmdArb = fc.stringMatching(/^[a-z0-9 _./:-]{1,32}$/).filter((s) => s.trim().length > 0);
    const bodyArb = fc.stringMatching(/^[A-Za-z0-9 #*._\-\n]{0,80}$/);
    fc.assert(
      fc.property(
        modeArb,
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom<0 | 1 | 2>(0, 1, 2),
        fc.array(cmdArb, { maxLength: 4 }),
        bodyArb,
        (mode, spend, concurrent, maxRounds, lowSeats, commands, body) => {
          const frontmatter = [
            "autopilot:",
            `  mode: ${mode}`,
            `  daily_spend_usd: ${spend}`,
            `  max_concurrent_runs: ${concurrent}`,
            "verify:",
            commands.length > 0
              ? ["  commands:", ...commands.map((c) => `    - ${JSON.stringify(c)}`)].join("\n")
              : "  commands: []",
            "review:",
            `  max_rounds: ${maxRounds}`,
            "seats:",
            `  low: ${lowSeats}`,
          ].join("\n");
          const markdown = `---\n${frontmatter}\n---\n\n${body}`;
          const oracle = parseYamlOracle(frontmatter) as {
            autopilot: { mode: string; daily_spend_usd: number; max_concurrent_runs: number };
            verify: { commands: string[] };
            review: { max_rounds: number };
            seats: { low: number };
          };
          const { policy, warnings } = parseFactoryPolicy(markdown, {
            ref: "refs/remotes/origin/main",
            commitOid: "a".repeat(40),
            found: true,
          });
          expect(warnings).toEqual([]);
          expect(policy.autopilot.mode).toBe(oracle.autopilot.mode);
          expect(policy.autopilot.dailySpendUsd).toBe(oracle.autopilot.daily_spend_usd);
          expect(policy.autopilot.maxConcurrentRuns).toBe(oracle.autopilot.max_concurrent_runs);
          expect(policy.verify.commands).toEqual(oracle.verify.commands.map((c) => c.trim()));
          expect(policy.review.maxRounds).toBe(oracle.review.max_rounds);
          expect(policy.seats.byBand.low).toBe(oracle.seats.low);
          expect(policy.instructionsMarkdown).toBe(body.trim() || undefined);
        },
      ),
      { numRuns: 40 },
    );
  });
});
