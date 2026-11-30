import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { inlineCodeLinkUrl, isSafeMarkdownUrl } from "../markdown-url-policy";

// The promise: a code span is a link exactly when its whole text is one
// explicit URL the transcript may open. Bare domains, other schemes,
// placeholders and prose around the URL keep it code.
const TEMPLATE_MARKER = /[{}<>\u2026]|\/\.{3}|\.{3}$/u;

const httpsUrl = fc
  .webUrl({ validSchemes: ["https"], withQueryParameters: true, withFragments: true })
  .filter((url) => !TEMPLATE_MARKER.test(url));

describe("inline code link URLs", () => {
  it("links a code span holding exactly one https URL, ignoring code-span padding", () => {
    fc.assert(
      fc.property(httpsUrl, fc.constantFrom("", " ", "  "), (url, pad) => {
        expect(inlineCodeLinkUrl(`${pad}${url}${pad}`)).toBe(url);
      }),
    );
  });

  it("links plain http only on loopback hosts", () => {
    const loopback = fc.constantFrom("localhost", "127.0.0.1", "[::1]", "app.localhost");
    fc.assert(
      fc.property(loopback, fc.webPath(), (host, path) => {
        fc.pre(!TEMPLATE_MARKER.test(path));
        const url = `http://${host}:5173${path}`;
        expect(inlineCodeLinkUrl(url)).toBe(url);
      }),
    );
    fc.assert(
      fc.property(fc.domain(), fc.webPath(), (host, path) => {
        fc.pre(!host.endsWith("localhost"));
        expect(inlineCodeLinkUrl(`http://${host}${path}`)).toBeUndefined();
      }),
    );
  });

  it("keeps a URL with prose, whitespace or a placeholder as code", () => {
    const interruption = fc.constantFrom(" ", "\t", "\n", "{", "}", "<", ">", "\u2026", "/...");
    fc.assert(
      fc.property(httpsUrl, interruption, fc.nat(), (url, mark, at) => {
        // Inside the URL, past its scheme: padding at either end is trimmed
        // like a code span's, so it must not count as an interruption.
        const index = "https://".length + (at % (url.length - "https://".length));
        const text = `${url.slice(0, index)}${mark}${url.slice(index)}`;
        expect(inlineCodeLinkUrl(text)).toBeUndefined();
      }),
    );
  });

  it("never links a bare domain or a scheme outside the allowlist", () => {
    const otherScheme = fc.constantFrom(
      "",
      "//",
      "www.",
      "file:///",
      "mailto:",
      "javascript:",
      "data:text/html,",
      "ftp://",
      "ssh://",
      "vscode://file/",
    );
    fc.assert(
      fc.property(otherScheme, fc.domain(), fc.webPath(), (prefix, host, path) => {
        expect(inlineCodeLinkUrl(`${prefix}${host}${path}`)).toBeUndefined();
      }),
    );
  });

  it("only returns URLs the markdown link filter would also allow", () => {
    const candidate = fc.oneof(
      httpsUrl,
      fc.webUrl({ validSchemes: ["http", "https", "ftp", "file"] }),
      fc.string(),
    );
    fc.assert(
      fc.property(candidate, (text) => {
        const url = inlineCodeLinkUrl(text);
        if (url !== undefined) {
          expect(url).toBe(text.trim());
          expect(isSafeMarkdownUrl(url)).toBe(true);
        }
      }),
    );
  });

  it.each([
    ["https://*.example.com/path", undefined],
    ["https://", undefined],
    ["HTTPS://Example.com/Docs", "HTTPS://Example.com/Docs"],
    // Three dots are GitHub compare syntax between refs, an elision elsewhere.
    ["https://github.com/org/repo/compare/v1.0...v2.0", "https://github.com/org/repo/compare/v1.0...v2.0"],
    ["https://github.com/.../pull/1", undefined],
    ["https://linear.app/org/issue/ACME-42/anchor-the...", undefined],
    ["pwragent://thread/0198c6f2-3b1a-7c00-8000-000000000001", "pwragent://thread/0198c6f2-3b1a-7c00-8000-000000000001"],
  ])("handles %s", (text, expected) => {
    expect(inlineCodeLinkUrl(text)).toBe(expected);
  });
});
