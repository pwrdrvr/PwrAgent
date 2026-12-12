import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { appCss as css, firstCssRuleBody as ruleBody } from "./css-rule-body";

/**
 * Locks how the interface weight (Settings → General → Appearance) reaches text.
 *
 * Bold first lifted only the inherited weight, and about two hundred rules —
 * menu items, options, labels, popover summaries — name their own regular or
 * medium weight, so it changed almost nothing in a menu. Those weights are
 * tokens now, and bold moves the tokens. A literal 400 or 500 added later
 * would be text the setting silently cannot reach.
 */

const rendererDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const stylesheets = readdirSync(rendererDir, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".css"))
  .map((file) => file.split(path.sep).join("/"))
  .sort();

describe("font weight tokens", () => {
  it("leaves no regular or medium weight as a literal", () => {
    expect(stylesheets).toContain("styles/app.css");
    const literals: string[] = [];
    for (const file of stylesheets) {
      const source = readFileSync(path.join(rendererDir, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      source.split("\n").forEach((line, index) => {
        if (
          /(^|[\s;{])font-weight:\s*(400|500|normal)\s*[;}]/.test(line)
          || /(^|[\s;{])font:\s*(400|500|normal)\s/.test(line)
        ) {
          literals.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(literals, "use --font-weight-regular / --font-weight-medium").toEqual([]);
  });

  it("moves both tokens, and the inherited weight, when the interface is bold", () => {
    const root = ruleBody(":root");
    expect(root).toMatch(/--font-weight-regular:\s*400;/);
    expect(root).toMatch(/--font-weight-medium:\s*500;/);

    const bold = ruleBody(':root[data-interface-weight="bold"]');
    expect(bold).toMatch(/--font-weight-regular:\s*600;/);
    expect(bold).toMatch(/--font-weight-medium:\s*600;/);
    expect(bold).toMatch(/(^|\n)\s*font-weight:\s*600;/);
  });

  it("keeps the editor weight its own axis", () => {
    // A literal default: resolved against the interface tokens, interface
    // bold would make the editor bold too.
    expect(ruleBody(":root")).toMatch(/--editor-font-weight:\s*400;/);
    expect(ruleBody(':root[data-editor-weight="bold"]'))
      .toMatch(/--editor-font-weight:\s*600;/);

    // Inside the editor (and the preview that stands in for it in
    // Settings), a rule holding regular text follows the editor weight.
    for (const selector of [".composer-tiptap-input", ".font-preview__sample"]) {
      const body = ruleBody(selector);
      expect(body, selector).toMatch(
        /--font-weight-regular:\s*var\(--editor-font-weight\);/,
      );
      expect(body, selector).toMatch(/(^|\n)\s*font-weight:\s*var\(--editor-font-weight\);/);
    }
  });

  it("is read by the stylesheet it lives in", () => {
    expect(css).toContain("var(--font-weight-regular)");
    expect(css).toContain("var(--font-weight-medium)");
  });
});
