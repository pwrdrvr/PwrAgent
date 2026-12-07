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
    // The auto margin is the launchpad's alone. In a thread the panel can
    // sit above a terminal, a banner or a recovery slot rather than the
    // composer itself, and an auto margin there would split the column's
    // slack with the transcript and float the panel mid-column.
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
        // Any edge but the top hairline, any fill, any rounding.
        declares(
          rule.body,
          /border(?:-(?:left|right|bottom|inline|block|block-end|inline-start|inline-end))?(?:-width|-style|-color)?|background(?:-color|-image)?|border-radius|outline|box-shadow/,
        ),
        `${rule.selectors.join(", ")} { ${rule.body.trim()} }`,
      ).toBe(false);
    }
  });

  it("divides a row from the one above with a hairline", () => {
    const row = rulesFor(".mcp-access-panel__row").map((rule) => rule.body).join("\n");
    expect(row).toMatch(/border-top:\s*1px solid var\(--border-subtle\)/);
    const first = rulesFor(".mcp-access-panel__row:first-child").map((rule) => rule.body).join("\n");
    expect(first).toMatch(/border-top:\s*0;/);
  });

  it("draws the close control as a bare glyph, not a darker well in the header", () => {
    const dismissRules = rulesFor(".mcp-inventory-panel__dismiss");
    expect(dismissRules.length).toBeGreaterThan(0);
    for (const rule of dismissRules) {
      const label = rule.selectors.join(", ");
      // A fill is the well again; `transparent` is the only background.
      expect(rule.body, label).not.toMatch(/(?:^|;)\s*background(?:-color)?:(?!\s*transparent;)/);
      // So is a visible edge; `border: 0` is the only border.
      expect(rule.body, label).not.toMatch(/(?:^|;)\s*border:(?!\s*0;)/);
      expect(declares(rule.body, /border(?:-(?:top|right|bottom|left|inline|block))?-(?:width|style|color)|box-shadow/), label).toBe(false);
    }
  });
});

/**
 * Shrunk counterexamples from a model-based search: the real `McpAccessPanel`
 * in the real thread column, rendered in headless Chromium over this
 * stylesheet, across generated connections, names, sandboxes and window
 * sizes. A pinned rail and a wide sidebar leave a thread column near 300px
 * at the 960px window minimum, and zoom narrows it further. jsdom cannot lay
 * out, so each case pins the declaration that fixed its cause.
 */
describe("PwrAgent MCPs panel in a narrow thread column", () => {
  const rules = parseStyleRules(appCss);
  const bodyOf = (selector: string) =>
    rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join("\n");

  it("wraps a row's controls under its text instead of crushing the name", () => {
    // 370px column, a remote thread's selected local command: Fix in
    // Settings, Reconnect and a switch held their width, the name took the
    // rest at one letter per line, and the switch sat past the panel edge.
    for (const row of [
      ".mcp-access-panel__row",
      ".mcp-access-panel__policy",
      ".mcp-access-panel__sandbox",
      ".mcp-access-panel__forwards li",
    ]) {
      expect(bodyOf(row), row).toMatch(/flex-wrap:\s*wrap;/);
    }
    // The wrap needs the text to claim a real share first.
    const text = bodyOf(".mcp-access-panel__row-body");
    expect(text).toMatch(/flex:\s*1\s+1\s+(?:1[2-9]\d|[2-9]\d\d)px;/);
    expect(text).toMatch(/min-width:\s*0;/);
    // Three controls wider than the column wrap among themselves.
    const actions = bodyOf(".mcp-access-panel__row-actions");
    expect(actions).not.toMatch(/flex:\s*0\s+0\b/);
    expect(actions).toMatch(/flex-wrap:\s*wrap;/);
    expect(actions).toMatch(/min-width:\s*0;/);
  });

  it.each([
    ".mcp-access-panel__verify-list",
    ".mcp-access-panel__sandboxes",
    ".mcp-access-panel__sandboxes > li",
    ".mcp-access-panel__forwards",
  ])("keeps %s to the panel's width", (list) => {
    // 368px column, one Boat sandbox with a tunnel: the grid's implicit
    // `auto` column took the nowrap tunnel URL's width, and Stop, Delete and
    // Close sat 314px past the panel's right edge.
    expect(bodyOf(list)).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  });

  it("puts a verification status under a name too long to share its line", () => {
    // 367px column: "Session ended (native MCP, tool search)" is nowrap, and
    // a long connection name beside it ran past the panel edge.
    expect(bodyOf(".mcp-access-panel__verify-list li")).toMatch(/flex-wrap:\s*wrap;/);
    const name = bodyOf(".mcp-access-panel__verify-name");
    expect(name).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(name).toMatch(/min-width:\s*0;/);
  });

  it("centres a switch that sits directly in a row on that row's text", () => {
    // The provider-policy row and a stranded connection's row hold a bare
    // switch, and `.settings-switch` is `align-self: flex-start` for
    // Settings' stacked fields: it hung 11px and 18px above the centre of
    // its two-line text, beside rows whose grouped controls were centred.
    expect(bodyOf(".mcp-access-panel__policy > .settings-switch")).toMatch(/align-self:\s*center;/);
    expect(bodyOf(".mcp-access-panel__row > .settings-switch")).toMatch(/align-self:\s*center;/);
  });

  it("wraps a long connection name in the turned-off line", () => {
    // 360px launchpad: "<name> is turned off for every thread." with an
    // unbroken 30-character name ran 22px past the panel edge.
    expect(bodyOf(".mcp-access-panel__state")).toMatch(/overflow-wrap:\s*anywhere;/);
  });
});

/**
 * Style-recalc cost, from counting Chromium's work (CDP trace,
 * `UpdateLayoutTree` element counts and `SelectorStats` match attempts) for
 * streamed transcript messages and for connections added to the panel.
 */
describe("PwrAgent MCPs panel selector cost", () => {
  /** Selectors in a rule prelude, split on top-level commas only. */
  const selectorsOf = (prelude: string): string[] => {
    const out: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < prelude.length; i++) {
      const ch = prelude[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        out.push(prelude.slice(start, i).trim());
        start = i + 1;
      }
    }
    out.push(prelude.slice(start).trim());
    return out;
  };
  const panelSelectors = [...appCss.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(?:^|\})\s*([^{}@]*mcp-access-panel[^{}]*)\{/g)]
    .flatMap((match) => selectorsOf(match[1]!));

  it("keys the rightmost compound of every panel rule", () => {
    // `:is(.row, .policy, .forwards li) > :is(.button, .settings-switch)` is
    // not indexed by class: Chromium tried it on every element of every
    // recalc, each streamed transcript message included.
    expect(panelSelectors.length).toBeGreaterThan(0);
    for (const selector of panelSelectors) {
      const rightmost = selector.split(/\s*[>+~\s]\s*(?![^(]*\))/).at(-1) ?? "";
      expect(rightmost, selector).not.toMatch(/^:(?:is|where)\(/);
    }
  });

  it("draws the row divider without a sibling combinator", () => {
    // `.row + .row` restyled every later row when a connection was added at
    // the top: 247, 316 and 397 elements for 10 inserts into 5, 10 and 20
    // rows, against a flat 172 to 191 with `:first-child`.
    for (const selector of panelSelectors) {
      expect(selector, selector).not.toMatch(/mcp-access-panel__row\s*[+~]/);
    }
  });
});
