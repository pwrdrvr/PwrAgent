import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  formatQueuedMessagePreviewPlainText,
  parseQueuedMessagePreview,
} from "../queued-message-preview";

describe("queued-message-preview properties", () => {
  it("never leaks skill/project destinations, code fences, or newlines in preview output", () => {
    const slug = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,15}$/);
    const word = fc.stringMatching(/^[a-zA-Z0-9]{1,12}$/);

    const segmentArb = fc.oneof(
      slug.map((name) => `[$${name}](/Users/operator/.pwragent/skills/${name}/SKILL.md)`),
      slug.map((name) => `[@${name}](~/projects/${name})`),
      word.map((code) => `\`${code}()\``),
      fc.tuple(slug, word, word).map(
        ([lang, line1, line2]) => `\`\`\`${lang}\n${line1};\n${line2};\n\`\`\``,
      ),
      word.map((line) => `> ${line}`),
      fc.tuple(slug, word).map(
        ([name, line]) => `> Run [$${name}](/Users/operator/.pwragent/skills/${name}/SKILL.md) with \`${line}\``,
      ),
      word,
    );

    fc.assert(
      fc.property(fc.array(segmentArb, { minLength: 1, maxLength: 6 }), (segments) => {
        const markdown = segments.join("\n\n");
        const nodes = parseQueuedMessagePreview(markdown);
        const plain = formatQueuedMessagePreviewPlainText(markdown);

        expect(nodes.length).toBeGreaterThan(0);
        expect(plain).not.toContain("/Users/operator/");
        expect(plain).not.toContain("~/projects/");
        expect(plain).not.toContain("```");
        expect(plain).not.toMatch(/[\r\n]/);
      }),
      { numRuns: 50 },
    );
  });
});
