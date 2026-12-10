import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeMarkdownDestination } from "../directory-references";

/**
 * The transcript renderer encodes a link destination the way CommonMark's
 * reference implementation does (micromark `normalizeUri`, applied by
 * mdast-util-to-hast): an existing `%` plus two alphanumerics is kept, and
 * every other character outside its safe ASCII set is UTF-8 percent-encoded.
 * Decoding that href must give back the path the link named.
 *
 * Oracle: an independent copy of that encoding rule.
 */
function normalizeUriOracle(value: string): string {
  let result = "";
  const characters = [...value];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (character === "%" && /^[a-z0-9]{2}$/i.test((characters[index + 1] ?? "") + (characters[index + 2] ?? ""))) {
      result += character;
    } else if (/^[!#$&-;=?-Z_a-z~]$/.test(character)) {
      result += character;
    } else {
      result += encodeURIComponent(character);
    }
  }
  return result;
}

// File-name pieces a model writes, including literal escapes that start no
// UTF-8 character (`%aa`, `%ff`) and a `%` that escapes nothing. A literal
// such as `%41` is left out: it is indistinguishable from an encoded `A`.
const piece = fc.oneof(
  fc.stringMatching(/^[a-z0-9._-]{1,6}$/),
  fc.constantFrom("/", " ", "é", "😀", "%-", "%aa", "%ff", "%zz", "%4-", "+", "&", "@", "(", ")"),
);

describe("decodeMarkdownDestination", () => {
  it("recovers the path from its CommonMark-encoded href", () => {
    fc.assert(fc.property(
      fc.array(piece, { minLength: 1, maxLength: 12 }),
      (pieces) => {
        const path = `/repo/${pieces.join("")}`;
        expect(decodeMarkdownDestination(normalizeUriOracle(path))).toBe(path);
      },
    ));
  });

  // Shrunk counterexamples: one undecodable escape used to keep the whole
  // destination encoded.
  it.each([
    ["/repo/a%aa/a%C3%A9a.rs", "/repo/a%aa/aéa.rs"],
    ["/repo/a%aa.rs%23L5", "/repo/a%aa.rs#L5"],
    ["/repo/%ff%F0%9F%98%80%aa", "/repo/%ff😀%aa"],
  ])("decodes %s around its literal escapes", (encoded, path) => {
    expect(decodeMarkdownDestination(encoded)).toBe(path);
  });
});
