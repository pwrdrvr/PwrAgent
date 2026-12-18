import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MessagingThreadBindingSummary } from "@pwragent/shared/contracts/navigation";
import { elide, formatBindingCardFact, formatBindingLabel } from "../messaging-binding-display";
import {
  displayText,
  expectEndCut,
  hasLoneSurrogate,
} from "../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";

/**
 * The messaging chip elides its leaf segment (a topic, thread or channel
 * name) to about 20 characters so a long name cannot widen the row. The
 * budget includes the `…`.
 */
describe("thread row chip leaf elision properties", () => {
  it("keeps a whole-character prefix of the trimmed name within budget", () => {
    fc.assert(fc.property(displayText(), fc.integer({ min: 2, max: 40 }), (name, max) => {
      expectEndCut(name.trim(), elide(name, max), { ellipsis: "…", maxLength: max });
    }));
  });

  it("does not tear an emoji at the cut", () => {
    const label = elide(`${"x".repeat(18)}😀 standup`);
    expect(hasLoneSurrogate(label)).toBe(false);
    expect(label).toBe(`${"x".repeat(18)}…`);
  });

  it("does not keep half of an astral letter (shrunk counterexample)", () => {
    expect(elide("𝒳a", 2)).toBe("…");
  });

  it("leaves no space before the ellipsis", () => {
    expect(elide("Weekly sync digest for Q4")).toBe("Weekly sync digest…");
  });
});

const optionalName = fc.option(displayText(), { nil: undefined });
const binding: fc.Arbitrary<MessagingThreadBindingSummary> = fc.record({
  bindingId: fc.constant("binding-1"),
  platform: fc.constantFrom("telegram", "discord", "slack", "mattermost", "feishu", "line"),
  conversationKind: fc.option(fc.constantFrom("dm", "channel", "topic", "thread"), { nil: undefined }),
  conversationTitle: optionalName,
  parentTitle: optionalName,
  ancestorTitle: optionalName,
}) as fc.Arbitrary<MessagingThreadBindingSummary>;

/**
 * The thread card's binding row is where the chip's elided leaf is read in
 * full: it names the conversation whole and never elides.
 */
describe("thread card binding row properties", () => {
  it("names the conversation's own title in full, and is never empty", () => {
    fc.assert(fc.property(binding, (value) => {
      const fact = formatBindingCardFact(value);
      expect(fact.leaf.trim()).not.toBe("");
      expect(fact.kind).not.toBe("");
      const title = value.conversationTitle?.trim();
      // A Slack group DM's title is Slack's reserved `mpdm-…` id; it reads as members.
      const groupDm = value.platform === "slack" && value.conversationKind === "channel"
        && title?.toLowerCase().startsWith("mpdm");
      if (title && !groupDm) {
        expect(`${fact.within ?? ""} / ${fact.leaf}`).toContain(title);
      }
    }));
  });

  it("keeps every name the chip label shows", () => {
    fc.assert(fc.property(binding, (value) => {
      const fact = formatBindingCardFact(value);
      const card = `${fact.within ?? ""} / ${fact.leaf}`;
      for (const name of [value.parentTitle, value.ancestorTitle]) {
        const trimmed = name?.trim();
        if (trimmed && formatBindingLabel(value).includes(trimmed)) {
          expect(card).toContain(trimmed);
        }
      }
    }));
  });

  it("names a topic even without its supergroup (shrunk example)", () => {
    expect(formatBindingCardFact({
      bindingId: "b",
      platform: "telegram",
      conversationKind: "topic",
      conversationTitle: "Release checklist",
    })).toEqual({ leaf: "Release checklist", kind: "topic" });
  });
});
