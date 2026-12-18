import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  filterRecentSentMessages,
  formatSentAge,
  recentSentMessageKey,
  recentSentMessages,
  type SentMessageEntry,
} from "../recent-sent-messages";

const project = fc.constantFrom<string | undefined>(undefined, "/src/app", "/src/app/", "/src/other");
const entry: fc.Arbitrary<SentMessageEntry> = fc.record({
  body: fc.constantFrom("", "  ", "fix the tests", "fix the tests\n", " review this PR", "review this PR", "ship it"),
  sentAt: fc.integer({ min: 0, max: 50 }),
  projectPath: project,
}, { requiredKeys: ["body", "sentAt"] });

const sameProject = (left: string | undefined, right: string | undefined) =>
  left?.replace(/\/+$/, "") === right?.replace(/\/+$/, "");

describe("the / picker's Recent tab", () => {
  it("lists each text sent in this project once, at its newest send, newest first", () => {
    fc.assert(fc.property(fc.array(entry, { maxLength: 12 }), project, fc.nat({ max: 8 }), (entries, here, limit) => {
      const listed = recentSentMessages(entries, here, limit);
      // Oracle: the newest send of each non-blank text from this project.
      const newest = new Map<string, number>();
      for (const sent of entries) {
        const key = sent.body.trim();
        if (!key || !sameProject(sent.projectPath, here)) continue;
        newest.set(key, Math.max(newest.get(key) ?? -1, sent.sentAt));
      }
      expect(listed.length).toBe(Math.min(limit, newest.size));
      expect(new Set(listed.map((message) => message.body)).size).toBe(listed.length);
      for (const message of listed) expect(message.sentAt).toBe(newest.get(message.body));
      for (let index = 1; index < listed.length; index += 1) {
        expect(listed[index - 1]!.sentAt).toBeGreaterThanOrEqual(listed[index]!.sentAt);
      }
      // Nothing newer was cut in favour of something older.
      const cutoff = listed.at(-1)?.sentAt ?? Infinity;
      const kept = new Set(listed.map((message) => message.body));
      for (const [body, sentAt] of newest) {
        if (!kept.has(body)) expect(sentAt).toBeLessThanOrEqual(cutoff);
      }
    }));
  });

  it("never lists a message from another project", () => {
    fc.assert(fc.property(fc.array(entry, { maxLength: 12 }), project, (entries, here) => {
      const allowed = new Set(entries.filter((sent) => sameProject(sent.projectPath, here)).map((sent) => recentSentMessageKey(sent.body)));
      for (const message of recentSentMessages(entries, here)) expect(allowed.has(message.body)).toBe(true);
    }));
  });

  it("filters by the typed text without reordering", () => {
    fc.assert(fc.property(fc.array(entry, { maxLength: 12 }), fc.constantFrom("", "fix", "REVIEW", "zzz"), (entries, query) => {
      const listed = recentSentMessages(entries, undefined);
      const filtered = filterRecentSentMessages(listed, query);
      expect(filtered).toEqual(listed.filter((message) => message.body.toLowerCase().includes(query.toLowerCase())));
    }));
  });
});

describe("a Recent row's age", () => {
  it.each([
    [0, "just now"],
    [59_000, "just now"],
    [5 * 60_000, "5m ago"],
    [3 * 3_600_000, "3h ago"],
    [2 * 86_400_000, "2d ago"],
    [42 * 86_400_000, "6w ago"],
  ])("reads %i ms as %s", (age, label) => {
    expect(formatSentAge(1_000_000_000_000 - age, 1_000_000_000_000)).toBe(label);
  });
});
