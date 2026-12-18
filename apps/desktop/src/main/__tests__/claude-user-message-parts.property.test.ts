import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { claudeUserMessageParts } from "../claude/claude-backend";

const localFile = fc.record({
  type: fc.constant("localFile" as const),
  path: fc.stringMatching(/^\/[a-z0-9]{1,12}(\/[a-z0-9]{1,12}){0,3}\.pdf$/),
  name: fc.option(fc.stringMatching(/^[A-Za-z0-9 -]{1,16}\.pdf$/), { nil: undefined }),
  mimeType: fc.option(fc.constantFrom("application/pdf", "text/plain"), { nil: undefined }),
  sizeBytes: fc.option(fc.nat({ max: 64 * 1024 * 1024 }), { nil: undefined }),
});
const text = fc.record({ type: fc.constant("text" as const), text: fc.string({ minLength: 1, maxLength: 12 }) });

describe("Claude operator message parts", () => {
  // Rule: every sent local file keeps the path of the copy the owner retained,
  // in order, so the transcript can render its cover and open it later.
  it("keeps each sent local file's retained path on its transcript part", () => {
    fc.assert(fc.property(fc.array(fc.oneof(localFile, text), { maxLength: 6 }), (input) => {
      const files = claudeUserMessageParts(input as AppServerTurnInputItem[])
        .filter((part) => part.type === "file");
      const sent = input.filter((item) => item.type === "localFile");
      expect(files).toHaveLength(sent.length);
      sent.forEach((item, index) => {
        expect(files[index]).toMatchObject({ type: "file", path: item.path });
      });
    }));
  });

  it("keeps the retained path of the counterexample that lost it", () => {
    expect(claudeUserMessageParts([
      { type: "localFile", path: "/a.pdf", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 0 },
    ])).toEqual([
      { type: "file", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 0, path: "/a.pdf" },
    ]);
  });
});
