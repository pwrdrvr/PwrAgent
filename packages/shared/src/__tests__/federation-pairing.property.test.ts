import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildFederationPairingUri,
  FEDERATION_PAIRING_CODE_ALPHABET,
  FEDERATION_PAIRING_CODE_LENGTH,
  formatPairingCode,
  formatPairingCodeInputWithCaret,
  normalizePairAddress,
  normalizePairingCode,
  parseFederationPairingUri,
  spellPairingCodeForAria,
} from "../federation-pairing";

const VALID_CODE_CHAR = fc.constantFrom(
  ...FEDERATION_PAIRING_CODE_ALPHABET.split(""),
);
const VALID_8_CHAR_CODE = fc
  .array(VALID_CODE_CHAR, {
    minLength: FEDERATION_PAIRING_CODE_LENGTH,
    maxLength: FEDERATION_PAIRING_CODE_LENGTH,
  })
  .map((chars) => chars.join(""));

const SEPARATOR_CHAR = fc.constantFrom(" ", "-", "\u2013", "\u2014", "_", "");

describe("federation pairing code & address normalization (property + examples)", () => {
  it("normalizing any case, spacing, or hyphen variant of a valid 8-char code is a fixed point", () => {
    fc.assert(
      fc.property(
        VALID_8_CHAR_CODE,
        fc.array(SEPARATOR_CHAR, { minLength: 9, maxLength: 9 }),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        (code, separators, lowerFlags) => {
          let variant = separators[0]!;
          for (let i = 0; i < 8; i += 1) {
            const ch = lowerFlags[i] ? code[i]!.toLowerCase() : code[i]!;
            variant += ch + separators[i + 1]!;
          }

          const first = normalizePairingCode(variant);
          expect(first.kind).toBe("code");
          if (first.kind !== "code") return;
          expect(first.valid).toBe(true);
          expect(first.complete).toBe(true);
          expect(first.normalized).toBe(code);
          expect(first.formatted).toBe(`${code.slice(0, 4)}-${code.slice(4)}`);
          expect(first.formatted).toMatch(
            /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/,
          );

          // Fixed point after formatting.
          const second = normalizePairingCode(formatPairingCode(variant));
          expect(second).toEqual(first);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects characters outside the 32-char unambiguous alphabet and flags 0/1/I/O as ambiguous", () => {
    fc.assert(
      fc.property(
        VALID_8_CHAR_CODE,
        fc.constantFrom("0", "1", "I", "i", "O", "o"),
        fc.integer({ min: 0, max: 7 }),
        (code, badChar, pos) => {
          const corrupted = `${code.slice(0, pos)}${badChar}${code.slice(pos + 1)}`;
          const result = normalizePairingCode(corrupted);
          expect(result.kind).toBe("code");
          if (result.kind !== "code") return;
          expect(result.valid).toBe(false);
          expect(result.ambiguousChars.length).toBeGreaterThanOrEqual(1);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("routes pwragent-federation: prefixed input to the full-invite fallback", () => {
    const invite = "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ";
    expect(normalizePairingCode(`  ${invite}  `)).toEqual({
      kind: "invite",
      invite,
    });
    expect(formatPairingCodeInputWithCaret(invite, invite.length)).toEqual({
      kind: "invite",
      invite,
    });
    expect(normalizePairAddress(invite)).toEqual({
      kind: "invite",
      invite,
    });
  });

  it("preserves logical caret position across auto-hyphenation and separator/ambiguous stripping", () => {
    // Typing the 5th valid character jumps past the inserted hyphen.
    expect(formatPairingCodeInputWithCaret("K7M9P", 5)).toEqual({
      kind: "code",
      value: "K7M9-P",
      normalized: "K7M9P",
      caret: 6,
      hadAmbiguousChar: false,
      hadOtherInvalidChar: false,
    });
    // Dropping an ambiguous '0' keeps caret aligned to remaining valid chars.
    expect(formatPairingCodeInputWithCaret("k70m9p", 6)).toEqual({
      kind: "code",
      value: "K7M9-P",
      normalized: "K7M9P",
      caret: 6,
      hadAmbiguousChar: true,
      hadOtherInvalidChar: false,
    });
    // Caret in the middle stays in the middle.
    expect(formatPairingCodeInputWithCaret("k7 m9-p4x2", 4)).toEqual({
      kind: "code",
      value: "K7M9-P4X2",
      normalized: "K7M9P4X2",
      caret: 3,
      hadAmbiguousChar: false,
      hadOtherInvalidChar: false,
    });
    expect(spellPairingCodeForAria("K7M9P4X2")).toBe(
      "Pairing code K 7 M 9, P 4 X 2",
    );
  });

  it("normalizes documented address forms to exact ordered candidate base URLs", () => {
    expect(normalizePairAddress("ws://100.64.0.9:47830")).toEqual({
      kind: "candidates",
      displayHost: "100.64.0.9:47830",
      candidates: ["http://100.64.0.9:47830/pwragent-pair"],
    });
    expect(
      normalizePairAddress("wss://studio.tail4f2a.ts.net/pwragent-federation"),
    ).toEqual({
      kind: "candidates",
      displayHost: "studio.tail4f2a.ts.net",
      candidates: ["https://studio.tail4f2a.ts.net/pwragent-federation/pair"],
    });
    expect(normalizePairAddress("192.168.1.42:49000")).toEqual({
      kind: "candidates",
      displayHost: "192.168.1.42:49000",
      candidates: ["http://192.168.1.42:49000/pwragent-pair"],
    });
    expect(normalizePairAddress("[fd7a:115c:a1e0::1]:47830")).toEqual({
      kind: "candidates",
      displayHost: "[fd7a:115c:a1e0::1]:47830",
      candidates: ["http://[fd7a:115c:a1e0::1]:47830/pwragent-pair"],
    });
    expect(normalizePairAddress("fd7a:115c:a1e0::1")).toEqual({
      kind: "candidates",
      displayHost: "[fd7a:115c:a1e0::1]:47830",
      candidates: ["http://[fd7a:115c:a1e0::1]:47830/pwragent-pair"],
    });
    expect(normalizePairAddress("studio.tail4f2a.ts.net")).toEqual({
      kind: "candidates",
      displayHost: "studio.tail4f2a.ts.net",
      candidates: [
        "http://studio.tail4f2a.ts.net:47830/pwragent-pair",
        "https://studio.tail4f2a.ts.net/pwragent-federation/pair",
      ],
    });
    expect(
      normalizePairAddress("mac-studio", { tailnetSuffix: "tail4f2a.ts.net" }),
    ).toEqual({
      kind: "candidates",
      displayHost: "mac-studio",
      candidates: [
        "http://mac-studio:47830/pwragent-pair",
        "https://mac-studio/pwragent-federation/pair",
        "http://mac-studio.tail4f2a.ts.net:47830/pwragent-pair",
        "https://mac-studio.tail4f2a.ts.net/pwragent-federation/pair",
      ],
    });
    expect(normalizePairAddress("mac-studio:0")).toEqual({
      kind: "invalid",
      reason: "invalid-port",
    });
    expect(normalizePairAddress("mac-studio:70000")).toEqual({
      kind: "invalid",
      reason: "invalid-port",
    });
    expect(normalizePairAddress("mac studio")).toEqual({
      kind: "invalid",
      reason: "whitespace",
    });
    expect(normalizePairAddress("ftp://example.com")).toEqual({
      kind: "invalid",
      reason: "invalid-host",
    });
  });

  it("never produces a URL outside http/https or a port outside 1-65535 for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (input) => {
        const result = normalizePairAddress(input, {
          tailnetSuffix: "tail4f2a.ts.net",
        });
        if (result.kind !== "candidates") return;
        expect(result.candidates.length).toBeGreaterThan(0);
        for (const candidate of result.candidates) {
          const match = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[^/:?#]+)(?::(\d+))?(\/[^?#]*)?$/.exec(
            candidate,
          );
          expect(match, `expected valid http/https candidate URL, got ${candidate}`).not.toBeNull();
          if (match?.[3]) {
            const port = Number(match[3]);
            expect(Number.isInteger(port)).toBe(true);
            expect(port).toBeGreaterThanOrEqual(1);
            expect(port).toBeLessThanOrEqual(65535);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it("round-trips valid pwragent://pair URIs and rejects hostile or malformed URIs", () => {
    const uri = buildFederationPairingUri({
      host: "studio.tail4f2a.ts.net",
      code: "k7m4r9t2",
    });
    expect(uri).toBe("pwragent://pair?host=studio.tail4f2a.ts.net&code=K7M4-R9T2");
    expect(parseFederationPairingUri(uri!)).toEqual({
      host: "studio.tail4f2a.ts.net",
      code: "K7M4R9T2",
      formattedCode: "K7M4-R9T2",
    });

    const httpsUri = buildFederationPairingUri({
      host: "https://gateway.example.com",
      code: "K7M4-R9T2",
    });
    expect(httpsUri).toBe(
      "pwragent://pair?host=https%3A%2F%2Fgateway.example.com&code=K7M4-R9T2",
    );
    expect(parseFederationPairingUri(httpsUri!)).toEqual({
      host: "https://gateway.example.com",
      code: "K7M4R9T2",
      formattedCode: "K7M4-R9T2",
    });

    // Reject hostile / malformed URIs.
    expect(parseFederationPairingUri("https://pair?host=mac&code=K7M4-R9T2")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://other?host=mac&code=K7M4-R9T2")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://pair/extra?host=mac&code=K7M4-R9T2")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://user:pass@pair?host=mac&code=K7M4-R9T2")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://pair?host=javascript:alert(1)&code=K7M4-R9T2")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://pair?host=mac&code=0000-1111")).toBeUndefined();
    expect(parseFederationPairingUri("pwragent://pair?host=mac&code=K7M4")).toBeUndefined();

    // Property: every generated valid host+code pair round-trips cleanly.
    const validCodeArb = fc
      .array(fc.constantFrom(...FEDERATION_PAIRING_CODE_ALPHABET.split("")), {
        minLength: FEDERATION_PAIRING_CODE_LENGTH,
        maxLength: FEDERATION_PAIRING_CODE_LENGTH,
      })
      .map((chars) => chars.join(""));
    const validHostArb = fc.constantFrom(
      "mac-studio",
      "studio.tail4f2a.ts.net",
      "100.64.0.9:47830",
      "https://gateway.example.com",
      "[fd7a:115c:a1e0::1]:47830",
    );
    fc.assert(
      fc.property(validHostArb, validCodeArb, (host, code) => {
        const built = buildFederationPairingUri({ host, code });
        expect(built).toBeDefined();
        const parsed = parseFederationPairingUri(built!);
        expect(parsed).toEqual({
          host,
          code,
          formattedCode: formatPairingCode(code),
        });
      }),
      { numRuns: 40 },
    );

    // Property: arbitrary strings never parse into an invalid code or invalid host.
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (raw) => {
        const parsed = parseFederationPairingUri(raw);
        if (!parsed) return;
        expect(normalizePairAddress(parsed.host).kind).toBe("candidates");
        const norm = normalizePairingCode(parsed.code);
        expect(norm.kind).toBe("code");
        if (norm.kind === "code") {
          expect(norm.valid).toBe(true);
        }
      }),
      { numRuns: 80 },
    );
  });
});
