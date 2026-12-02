import { partialReviewText } from "../../shared/__tests__/fixtures/partial-review";
import { describe, expect, it } from "vitest";
import type { MessagingCapabilityProfile } from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import {
  buildArtifactDeliveryIntent,
  buildPlanArtifactIntent,
  buildReviewArtifactIntent,
} from "../messaging/core/messaging-artifact-renderer";

describe("messaging artifact renderer", () => {
  it("renders short plans inline without a file part", () => {
    const intent = buildPlanArtifactIntent({
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      createdAt: 1000,
      id: "plan-short",
      plan: {
        type: "plan",
        id: "plan-1",
        steps: [{ step: "Write the test", status: "pending" }],
      },
    });

    expect(intent.artifactDelivery).toEqual({
      kind: "plan",
      mode: "inline_only",
    });
    expect(intent.parts).toHaveLength(1);
    expect(intent.parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Write the test"),
    });
  });

  it("renders a structured review explanation only once", () => {
    const explanation =
      "The forced fetch refspec correctly permits updating the shallow remote-tracking ref.";
    const intent = buildReviewArtifactIntent({
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      createdAt: 1000,
      id: "review-structured",
      review: {
        type: "review",
        id: "review-1",
        createdAt: 1000,
        displayText: "Code review completed",
        review: explanation,
        output: {
          findings: [],
          overall_correctness: "patch is correct",
          overall_confidence_score: 0.97,
          overall_explanation: explanation,
        },
      },
    });

    expect(intent.artifactDelivery).toEqual({
      kind: "review",
      mode: "inline_only",
    });
    const text = intent.parts[0]?.type === "text"
      ? intent.parts[0].text
      : "";
    expect(text).toContain("# Review");
    expect(text).toContain("Code review completed");
    expect(text).toContain("- Correctness: patch is correct");
    expect(text.split(explanation)).toHaveLength(2);
  });

  it("delivers verified findings and damaged evidence with an inconclusive verdict", () => {
    const intent = buildReviewArtifactIntent({
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE, createdAt: 1, id: "review",
      review: { type: "review", id: "exit", review: partialReviewText(["First", "Broken", "Last"], 1) },
    });
    const part = intent.parts[0];
    expect(part?.type).toBe("text");
    if (part?.type !== "text") throw new Error("expected review text");
    for (const text of ["Partial review", "Overall verdict inconclusive", "First", "Broken", "Invalid line location", "Last"]) {
      expect(part.text).toContain(text);
    }
    expect(part.text).not.toContain("patch is correct");
  });

  it.each([false, true])("formats a valid JSON exit report as readable messaging output (structured output supplied: %s)", (supplied) => {
    const output = { findings: [], overall_correctness: "patch is correct" as const, overall_explanation: "Checked the queue." };
    const review = JSON.stringify(output);
    const intent = buildReviewArtifactIntent({ capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE, createdAt: 1, id: "report",
      review: { type: "review", id: "exit", review, displayText: "Code review completed", ...(supplied ? { output } : {}) } });
    expect(intent.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("Checked the queue.") });
    expect(intent.parts[0]).not.toMatchObject({ text: expect.stringContaining('"findings"') });
  });

  it("delivers a failed review when the native artifact contains invalid JSON", () => {
    const intent = buildReviewArtifactIntent({
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE, createdAt: 1000, id: "review",
      review: { type: "review", id: "exit", review: '{"findings":[{"start":482 + 12000}]}',
        displayText: "Code review completed" },
    });
    expect(intent.parts).toEqual([expect.objectContaining({
      type: "text", text: expect.stringContaining("Review failed"),
    })]);
  });

  it("adds a markdown attachment and bounded preview for long artifacts when upload is supported", () => {
    const markdown = longMarkdown();
    const intent = buildArtifactDeliveryIntent({
      artifact: {
        kind: "review",
        title: "Review artifact",
        summary: "Review completed",
        markdown,
      },
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      createdAt: 1000,
      id: "review-long",
    });

    expect(intent.artifactDelivery.mode).toBe("attachment_summary");
    expect(intent.parts).toHaveLength(2);
    expect(intent.parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Open the attachment"),
    });
    expect(intent.parts[1]).toMatchObject({
      type: "file",
      mimeType: "text/markdown",
      name: expect.stringMatching(/^review-[a-f0-9]{10}\.md$/),
      sizeBytes: new TextEncoder().encode(markdown.trim()).byteLength,
    });
  });

  it("falls back to inline preview when provider cannot upload files", () => {
    const textOnlyProfileWithUndefinedOutbound: MessagingCapabilityProfile = {
      ...PERMISSIVE_CAPABILITY_PROFILE,
      text: {
        ...PERMISSIVE_CAPABILITY_PROFILE.text,
        maxLength: 4096,
        encoding: "characters",
        markdownDialect: "plain",
      },
    };
    const {
      outboundAttachments: _outboundAttachments,
      ...textOnlyProfile
    } = textOnlyProfileWithUndefinedOutbound;

    const intent = buildArtifactDeliveryIntent({
      artifact: {
        kind: "plan",
        title: "Plan artifact",
        markdown: longMarkdown(),
      },
      capabilityProfile: textOnlyProfile,
      createdAt: 1000,
      id: "plan-fallback",
    });

    expect(intent.artifactDelivery.mode).toBe("inline_fallback");
    expect(intent.parts).toHaveLength(1);
    expect(intent.parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Attachment delivery is unavailable"),
    });
  });

  it("falls back to inline preview when upload size exceeds the capability limit", () => {
    const tinyUploadProfile: MessagingCapabilityProfile = {
      ...PERMISSIVE_CAPABILITY_PROFILE,
      outboundAttachments: {
        ...PERMISSIVE_CAPABILITY_PROFILE.outboundAttachments!,
        maxUploadBytes: 32,
      },
    };

    const intent = buildArtifactDeliveryIntent({
      artifact: {
        kind: "plan",
        title: "Plan artifact",
        markdown: longMarkdown(),
      },
      capabilityProfile: tinyUploadProfile,
      createdAt: 1000,
      id: "plan-too-large",
    });

    expect(intent.artifactDelivery.mode).toBe("inline_fallback");
    expect(intent.parts.every((part) => part.type !== "file")).toBe(true);
  });
});

function longMarkdown(): string {
  return [
    "# Artifact",
    "",
    ...Array.from({ length: 120 }, (_, index) => (
      `- Item ${index + 1}: ${"Detailed artifact content ".repeat(4)}`
    )),
  ].join("\n");
}
