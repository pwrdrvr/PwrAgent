import {
  clipQueuedDisplayText,
  QUEUED_DISPLAY_TEXT_MAX_RAW,
} from "@pwragent/shared/queued-display-text";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { queuedTurnDisplayText } from "../app-server/backend-registry-notifications";

describe("queuedTurnDisplayText", () => {
  it("preserves multiple long skill and project links plus trailing prompt text", () => {
    const text =
      "[$model-based-bug-hunt](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/model-based-bug-hunt/SKILL.md) / [$pwragent-scaling-audit](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/pwragent-scaling-audit/SKILL.md) in [@PwrAgnt](~/src/PwrAgnt) check this";

    expect(text.length).toBeGreaterThan(200);
    expect(queuedTurnDisplayText([{ type: "text", text }])).toBe(text);
  });

  it("still truncates plain text at 200 characters", () => {
    const text = "a".repeat(250);
    const result = queuedTurnDisplayText([{ type: "text", text }]);
    expect(result).toBe(`${"a".repeat(200)}\u2026`);
  });

  it("truncates cleanly before an inline link that straddles maxRaw", () => {
    const link = "[$s](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/very-long-skill-name/SKILL.md)";
    const text = Array.from({ length: 22 }, () => link).join(" ");
    const result = clipQueuedDisplayText(text);

    expect(result.endsWith("\u2026")).toBe(true);
    expect(result.length).toBeLessThanOrEqual(QUEUED_DISPLAY_TEXT_MAX_RAW + 1);
    expect(result).not.toMatch(/\[[^\]\r\n]*\]\([^)\r\n]*\u2026$/);
  });

  it("scales in O(1) bounded work on pathological bracket-heavy and unclosed-link inputs", () => {
    const maxBudget = QUEUED_DISPLAY_TEXT_MAX_RAW * 3 + 16;
    for (const size of [2_000, 20_000, 200_000]) {
      for (const pathological of [
        `${"[".repeat(200)}${"a".repeat(size)}`,
        `[a](https://example.com/${"x".repeat(size)}`,
        `${"[x] ".repeat(100)}${"z".repeat(size)}`,
      ]) {
        const work = { chars: 0 };
        const clipped = clipQueuedDisplayText(pathological, { work });
        expect(work.chars).toBeLessThanOrEqual(maxBudget);
        expect(clipped.length).toBeLessThanOrEqual(QUEUED_DISPLAY_TEXT_MAX_RAW + 1);
      }
    }
  });

  it("property: never slices an inline Markdown link in half and stays within linear scan budget", () => {
    const slug = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,18}$/);
    const tokenArb = fc.oneof(
      slug.map((name) => `[$${name}](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/${name}/SKILL.md)`),
      slug.map((name) => `[@${name}](~/very/long/path/to/projects/${name})`),
      fc.constantFrom("[", "[[", "[unclosed", "[a](unclosed", "[x]"),
      fc.stringMatching(/^[a-zA-Z0-9 ]{1,30}$/),
    );

    fc.assert(
      fc.property(fc.array(tokenArb, { minLength: 1, maxLength: 30 }), (tokens) => {
        const text = tokens.join(" ");
        const work = { chars: 0 };
        const result = clipQueuedDisplayText(text, { work });

        expect(result).not.toMatch(/\[[^\]\r\n]*\]\([^)\r\n]*\u2026$/);
        expect(result.length).toBeLessThanOrEqual(QUEUED_DISPLAY_TEXT_MAX_RAW + 1);
        expect(work.chars).toBeLessThanOrEqual(QUEUED_DISPLAY_TEXT_MAX_RAW * 3 + 16);
      }),
      { numRuns: 50 },
    );
  });
});
