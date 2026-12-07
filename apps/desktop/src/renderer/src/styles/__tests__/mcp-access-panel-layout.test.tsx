import { afterEach, describe, expect, it } from "vitest";
import { cssWithOnlyProperties } from "./css-property-cascade";
import { appCss } from "./css-rule-body";
import { parseStyleRules } from "./css-style-rules";

/**
 * The PwrAgent MCPs panel opens on the composer it configures, and reads as
 * one list.
 *
 * Two rules, both broken before:
 *
 * - On a launchpad the composer takes the column's slack with
 *   `margin-top: auto`, so the panel above it sat at the top of the column
 *   with the whole empty launchpad between them, while in a thread the
 *   transcript takes the slack and the panel sits on the composer. The panel
 *   now carries the auto margin wherever a launchpad composer follows it.
 * - Each connection was a bordered, filled card inside the panel's card. A
 *   row now has no box of its own; a hairline divides it from the one above.
 *
 * jsdom performs no layout, so the placement is asserted as the computed
 * margins that decide it, through the real cascade rather than a regex.
 */
const PROPERTIES = ["margin", "margin-top"];

const css = cssWithOnlyProperties(appCss, PROPERTIES);

afterEach(() => {
  document.head.querySelectorAll("style[data-mcp-access-panel-test]").forEach((node) => node.remove());
  document.body.replaceChildren();
});

function mount(markup: string): void {
  const style = document.createElement("style");
  style.dataset.mcpAccessPanelTest = "";
  style.textContent = css;
  document.head.append(style);
  document.body.innerHTML = markup;
}

function element(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Expected ${selector} in the fixture`);
  return found;
}

const PANEL = `
  <aside class="live-work-rail mcp-access-panel" aria-label="PwrAgent MCPs">
    <header class="live-work-rail__header">
      <span class="live-work-rail__title">PwrAgent MCPs</span>
      <div class="live-work-rail__header-actions">
        <button class="mcp-inventory-panel__dismiss" type="button" aria-label="Close PwrAgent MCPs"></button>
      </div>
    </header>
    <div class="live-work-rail__body">
      <ul class="mcp-access-panel__list">
        <li class="mcp-access-panel__row">PwrSnap</li>
        <li class="mcp-access-panel__row">CloudFlare</li>
        <li class="mcp-access-panel__row">Context7</li>
      </ul>
    </div>
  </aside>`;

describe("PwrAgent MCPs panel placement", () => {
  it("takes a launchpad's slack above itself, so it sits on the composer", () => {
    mount(`
      <div class="thread-view__primary">
        <div class="thread-view__connections"></div>
        ${PANEL}
        <div class="thread-view__launchpad-composer"></div>
      </div>`);
    expect(getComputedStyle(element(".mcp-access-panel")).marginTop).toBe("auto");
    // Two auto margins would split the slack and float the panel mid-column.
    expect(getComputedStyle(element(".thread-view__launchpad-composer")).marginTop).toBe("0px");
  });

  it("leaves a launchpad composer's auto margin alone when the panel is closed", () => {
    mount(`
      <div class="thread-view__primary">
        <div class="thread-view__connections"></div>
        <div class="thread-view__launchpad-composer"></div>
      </div>`);
    expect(getComputedStyle(element(".thread-view__launchpad-composer")).marginTop).toBe("auto");
  });

  it("does not push the panel off the transcript in a thread", () => {
    // In a thread the transcript takes the slack; an auto margin on the
    // panel would split it with nothing and change nothing, but the rule is
    // the launchpad's, and the panel's own spacing should hold here.
    mount(`
      <div class="thread-view__primary">
        <div class="transcript-panel"></div>
        ${PANEL}
        <div class="thread-view__composer-slot"><div class="composer"></div></div>
      </div>`);
    expect(getComputedStyle(element(".mcp-access-panel")).marginTop).toBe("0px");
  });
});

describe("PwrAgent MCPs panel rows", () => {
  // These are read off the parsed rules, not through jsdom: every border and
  // fill here is a shorthand over `var()`, which jsdom's computed style
  // resolves to nothing, so a computed-style check passed on the boxed rows
  // too. The hairline itself is measured in headless Chromium.
  const rules = parseStyleRules(appCss);
  const rulesFor = (selector: string) => rules.filter((rule) => rule.selectors.includes(selector));
  const declares = (body: string, property: RegExp) =>
    new RegExp(`(?:^|;)\\s*(?:${property.source})\\s*:`).test(body);

  it("gives a row no box of its own", () => {
    const rowRules = rulesFor(".mcp-access-panel__row");
    expect(rowRules.length).toBeGreaterThan(0);
    for (const rule of rowRules) {
      expect(
        declares(rule.body, /border(?:-left|-right|-bottom)?(?:-width|-style|-color)?|background(?:-color)?|border-radius/),
        `${rule.selectors.join(", ")} { ${rule.body.trim()} }`,
      ).toBe(false);
    }
  });

  it("divides a row from the one above with a hairline", () => {
    const [divider] = rulesFor(".mcp-access-panel__row + .mcp-access-panel__row");
    expect(divider?.body).toMatch(/border-top:\s*1px solid var\(--border-subtle\)/);
  });

  it("draws the close control as a bare glyph, not a darker well in the header", () => {
    const dismissRules = rulesFor(".mcp-inventory-panel__dismiss");
    expect(dismissRules.length).toBeGreaterThan(0);
    for (const rule of dismissRules) {
      expect(rule.body, rule.selectors.join(", ")).not.toMatch(/var\(--bg-input\)/);
      // A visible edge is the well again; `border: 0` is the only border.
      expect(rule.body, rule.selectors.join(", ")).not.toMatch(/(?:^|;)\s*border:(?!\s*0;)/);
    }
  });
});
