import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  factoryRemotePrSearchString,
  parseFactoryRemotePrQuery,
} from "../factory-projection";

const repo = { owner: "pwrdrvr", name: "PwrAgnt" };

describe("remote PR lookup parsing", () => {
  it.each([
    ["#123", { kind: "number", number: 123 }],
    ["123", { kind: "number", number: 123 }],
    ["https://github.com/pwrdrvr/PwrAgnt/pull/77", { kind: "number", number: 77 }],
    ["github.com/PWRDRVR/pwragnt/pull/77/files", { kind: "number", number: 77 }],
    ["  ", { kind: "all" }],
    ["#0", { kind: "invalid", reason: "Pull request numbers start at 1." }],
    ["https://github.com/other/PwrAgnt/pull/77", { kind: "invalid", reason: "That pull request is not in pwrdrvr/PwrAgnt." }],
    ["author:me is:closed", { kind: "invalid", reason: "Search by number, URL, or words from the title." }],
    // Shrunk counterexample: a quote hid the qualifier until it was stripped.
    ["\"A: repo:evil/x", { kind: "invalid", reason: "Search by number, URL, or words from the title." }],
    ["\"repo:evil/x flaky", { kind: "text", text: "flaky" }],
  ])("parses %j", (input, expected) => {
    expect(parseFactoryRemotePrQuery(input, repo)).toEqual(expected);
  });

  it("never lets typed text widen the fixed repository and open-PR scope", () => {
    const token = fc.oneof(
      fc.constantFrom("repo:evil/x", "-is:open", "is:closed", "author:@me", "org:evil", "OR", "\"quoted\"", "a\\b", "sort:created"),
      fc.string({ minLength: 1, maxLength: 12 }),
    );
    fc.assert(fc.property(fc.array(token, { minLength: 1, maxLength: 12 }), (tokens) => {
      const parsed = parseFactoryRemotePrQuery(tokens.join(" "), repo);
      if (parsed.kind !== "text" && parsed.kind !== "all") return;
      const search = factoryRemotePrSearchString(repo, parsed);
      const qualifiers = search.split(/\s+/).filter((word) => /^-?[a-z][a-z-]*:/i.test(word));
      expect(qualifiers).toEqual(["repo:pwrdrvr/PwrAgnt", "is:pr", "is:open", ...(parsed.kind === "text" ? ["in:title,body"] : []), "sort:updated-desc"]);
      expect(search).not.toMatch(/["\\]/);
    }));
  });
});
