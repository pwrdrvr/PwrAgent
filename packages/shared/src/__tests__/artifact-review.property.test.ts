import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  extractArtifactTitle,
  formatArtifactApprovalReply,
  formatArtifactReviewReply,
  matchArtifactByQuery,
  parseArtifactReviewSections,
  parseArtifactSlashCommand,
  resolveArtifactReviewSection,
  type ThreadArtifactDocument,
} from "../artifact-review";

const SAMPLE_ARTIFACT = {
  name: "implementation-plan.md",
  title: "Implementation Plan",
  path: "/home/user/.gemini/antigravity-cli/brain/conv-1/implementation-plan.md",
};

describe("artifact-review", () => {
  it("never splits on hash comments inside fenced code blocks", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("```", "~~~"),
        fc.stringMatching(/^[a-z0-9 ]{1,24}$/),
        fc.stringMatching(/^[a-z0-9 ]{1,24}$/),
        (fence, heading, comment) => {
          const markdown = [
            `# ${heading.trim() || "Heading"}`,
            "",
            `${fence}bash`,
            `# ${comment.trim() || "shell comment"}`,
            "echo ok",
            fence,
            "",
            "After fence.",
          ].join("\n");

          const sections = parseArtifactReviewSections(markdown);
          expect(sections).toHaveLength(1);
          expect(sections[0]?.markdown).toContain(`# ${comment.trim() || "shell comment"}`);
          expect(sections[0]?.markdown).toContain("After fence.");
        },
      ),
      { numRuns: 24 },
    );
  });

  it("preserves monotonic indices, line bounds, and non-empty sections for arbitrary markdown", () => {
    const lineArb = fc.oneof(
      fc.constant(""),
      fc.stringMatching(/^#{1,3} [A-Za-z0-9 ]{1,16}$/),
      fc.stringMatching(/^[A-Za-z0-9 .,_-]{1,32}$/),
    );
    fc.assert(
      fc.property(fc.array(lineArb, { minLength: 1, maxLength: 12 }), (lines) => {
        const markdown = lines.join("\n");
        const sections = parseArtifactReviewSections(markdown);
        if (!markdown.trim()) {
          expect(sections).toEqual([]);
          return;
        }
        expect(sections.length).toBeGreaterThan(0);
        for (let index = 0; index < sections.length; index += 1) {
          const section = sections[index]!;
          expect(section.index).toBe(index);
          expect(section.startLine).toBeGreaterThanOrEqual(1);
          expect(section.endLine).toBeGreaterThanOrEqual(section.startLine);
          expect(section.markdown.trim().length).toBeGreaterThan(0);
          expect(section.excerpt.length).toBeGreaterThan(0);
          if (index > 0) {
            expect(section.startLine).toBeGreaterThan(sections[index - 1]!.endLine);
          }
        }
      }),
      { numRuns: 30 },
    );
  });

  it("splits plain documents without headings into blank-line-separated blocks", () => {
    const sections = parseArtifactReviewSections("First paragraph.\n\nSecond paragraph.\n\n```\n# not heading\n```");
    expect(sections).toHaveLength(3);
    expect(sections[0]?.markdown).toBe("First paragraph.");
    expect(sections[1]?.markdown).toBe("Second paragraph.");
    expect(sections[2]?.markdown).toContain("# not heading");
  });

  it("produces a non-empty excerpt when leading lines are pure markdown punctuation", () => {
    const sections = parseArtifactReviewSections("_\nA");
    expect(sections).toHaveLength(1);
    expect(sections[0]?.excerpt).toBe("A");

    const ruleOnly = parseArtifactReviewSections("---");
    expect(ruleOnly).toHaveLength(1);
    expect(ruleOnly[0]?.excerpt).toBe("---");
  });

  it("extracts H1 title outside code fences and falls back to humanized filename", () => {
    expect(
      extractArtifactTitle("```md\n# Fake Title\n```\n\n# Real Title\n", "fallback-doc.md"),
    ).toBe("Real Title");
    expect(extractArtifactTitle("No heading here.", "otlp-observability-investigation.md")).toBe(
      "Otlp observability investigation",
    );
  });

  it("parses /artifact and /artifacts commands without claiming unrelated slash text", () => {
    expect(parseArtifactSlashCommand("/artifact")).toEqual({ query: "" });
    expect(parseArtifactSlashCommand("  /artifacts  ")).toEqual({ query: "" });
    expect(parseArtifactSlashCommand("/artifact otlp report")).toEqual({ query: "otlp report" });
    expect(parseArtifactSlashCommand("/artifact-other")).toBeUndefined();
    expect(parseArtifactSlashCommand("hello /artifact")).toBeUndefined();
  });

  it("matches artifacts by exact, prefix, and substring query", () => {
    const artifacts: ThreadArtifactDocument[] = [
      {
        id: "1",
        name: "otlp-report.md",
        title: "OTLP Observability Report",
        path: "/brain/otlp-report.md",
        provider: "antigravity",
        updatedAtMs: 200,
      },
      {
        id: "2",
        name: "plan.md",
        title: "Migration Plan",
        path: "/brain/plan.md",
        provider: "antigravity",
        updatedAtMs: 100,
      },
    ];
    expect(matchArtifactByQuery(artifacts, "")?.id).toBe("1");
    expect(matchArtifactByQuery(artifacts, "plan.md")?.id).toBe("2");
    expect(matchArtifactByQuery(artifacts, "migration")?.id).toBe("2");
    expect(matchArtifactByQuery(artifacts, "unknown")?.id).toBe("1");
  });

  it("formats approval and structured section-comment review replies cleanly", () => {
    expect(formatArtifactApprovalReply(SAMPLE_ARTIFACT)).toContain("Approved artifact `implementation-plan.md`");
    expect(formatArtifactApprovalReply(SAMPLE_ARTIFACT, "Looks great, start with step 1.")).toContain(
      "Looks great, start with step 1.",
    );

    expect(
      formatArtifactReviewReply(SAMPLE_ARTIFACT, { comments: [], generalFeedback: "   " }),
    ).toBe("");

    const reply = formatArtifactReviewReply(SAMPLE_ARTIFACT, {
      comments: [
        {
          id: "c2",
          sectionIndex: 2,
          sectionHeading: "Rollback",
          sectionExcerpt: "Rollback",
          comment: "Add a feature flag fallback.",
        },
        {
          id: "c1",
          sectionIndex: 0,
          sectionExcerpt: "Intro paragraph",
          comment: "Clarify latency target.",
        },
      ],
      generalFeedback: "Overall direction looks solid.",
    });

    expect(reply.indexOf("Section 1")).toBeLessThan(reply.indexOf("**Rollback**"));
    expect(reply).toContain("Clarify latency target.");
    expect(reply).toContain("Add a feature flag fallback.");
    expect(reply).toContain("### General feedback");
    expect(reply).toContain("Overall direction looks solid.");
  });

  it("keeps a comment on its section wherever a rewrite moves it", () => {
    const headings = fc.uniqueArray(
      fc.constantFrom("Goals", "Scope", "Risks", "Rollback", "Tests", "Owners"),
      { minLength: 1 },
    );
    const render = (names: readonly string[]) =>
      parseArtifactReviewSections(names.map((name) => `## ${name}\n\nAbout ${name}.`).join("\n\n"));
    fc.assert(
      fc.property(headings, headings, fc.nat(), (before, after, pick) => {
        const section = render(before)[pick % before.length]!;
        const next = render(after);
        const resolved = resolveArtifactReviewSection(next, {
          sectionIndex: section.index,
          sectionHeading: section.heading,
          sectionExcerpt: section.excerpt,
        });
        // Its own section when that survives. Otherwise some section, so the
        // comment the footer counts is always somewhere on screen.
        expect(next[resolved!]).toBeDefined();
        if (after.some((name) => name === section.heading)) {
          expect(next[resolved!]!.heading).toBe(section.heading);
        }
      }),
    );
  });

  it("prefers the nearest of several sections with one heading", () => {
    const sections = parseArtifactReviewSections("## Step\n\na\n\n## Step\n\nb\n\n## Step\n\nc");
    const anchor = { sectionHeading: "Step", sectionExcerpt: "Step" };
    expect(resolveArtifactReviewSection(sections, { ...anchor, sectionIndex: 1 })).toBe(1);
    expect(resolveArtifactReviewSection(sections, { ...anchor, sectionIndex: 7 })).toBe(2);
    expect(resolveArtifactReviewSection([], { ...anchor, sectionIndex: 0 })).toBeUndefined();
  });
});
