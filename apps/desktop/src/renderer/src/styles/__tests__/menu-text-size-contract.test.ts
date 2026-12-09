import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { firstCssRuleBody } from "./css-rule-body";
import { parseStyleRules } from "./css-style-rules";

/**
 * Locks the interface text size (Settings → General → Appearance) onto every
 * menu, select list, context menu and popover.
 *
 * Menu text is not one size: an eyebrow is 10px, an item 12–13px, a picker
 * row 14px. So the axis is an offset each family adds to its own tuned size,
 * `calc(12px + var(--menu-text-offset))`, and a row height adds
 * `--menu-row-offset`. Before it, View → Zoom In was the only way to enlarge
 * a menu, and it scaled the whole window. A size written as a bare literal
 * in a listed family is text the setting silently cannot reach, and a fixed
 * row height is a row that clips its text at XL.
 *
 * The control that opens a menu (a composer chip, a picker trigger) belongs
 * to its surface and is not listed. Hover cards, tooltips, dialogs and the
 * jump palette are not menus and are not listed either. A new menu family
 * joins this list.
 */
const MENU_FAMILIES: Record<string, readonly string[]> = {
  "app menu bar": ["app-titlebar__menu-item"],
  "automation agent picker": [
    "automation-agent-picker__menu",
    "automation-agent-picker__results",
    "automation-agent-picker__tab",
    "automation-agent-picker__search",
    "automation-agent-picker__option",
    "automation-agent-picker__empty",
    "automation-agent-help-popover",
  ],
  "automation sender picker": [
    "automation-sender-picker__menu",
    "automation-sender-picker__section",
    "automation-sender-picker__option",
    "automation-sender-picker__username",
    "automation-sender-picker__badge",
    "automation-sender-picker__id",
    "automation-sender-picker__empty",
  ],
  "automations row menu": [
    "automations-table__menu-list",
    "automations-table__menu-item",
  ],
  "branch picker": [
    "branch-picker__menu",
    "branch-picker__search",
    "branch-picker__eyebrow",
    "branch-picker__list",
    "branch-picker__option",
    "branch-picker__badge",
    "branch-picker__divider",
    "branch-picker__empty",
  ],
  "compact composer menus": [
    "compact-composer__menu",
    "compact-composer__mention",
  ],
  "composer autocomplete": ["composer__autocomplete", "composer__skill-picker"],
  "composer schedule menu": ["composer__schedule-menu"],
  "composer dropdowns": [
    "composer-dropdown__menu",
    "composer-dropdown__group",
    "composer-dropdown__footnote",
    "composer-dropdown__check",
    "composer-dropdown__option",
    "composer-dropdown__separator",
  ],
  "composer thread options": [
    "composer-thread-options__menu",
    "composer-thread-options__note",
    "composer-thread-options__label",
    "composer-thread-options__option",
    "composer-thread-options__toggle",
  ],
  "context menus": ["thread-context-menu"],
  "federation status menu": ["federation-status-control__menu"],
  "messaging status popover": ["messaging-status-popover"],
  "messaging surface picker": [
    "messaging-surface-picker__panel",
    "messaging-surface-picker__list",
    "messaging-surface-picker__glyph",
    "messaging-surface-picker__context",
    "messaging-surface-picker__seen",
  ],
  "new thread menu": ["new-thread-menu"],
  "PR rollup popover": ["pr-rollup-popover"],
  "project picker": [
    "project-picker__pop",
    "project-picker__search",
    "project-picker__section",
    "project-picker__list",
    "project-picker__row",
    "project-picker__separator",
    "project-picker__empty",
    "project-picker__error",
  ],
  "reaction picker": ["reaction-picker"],
  "reference picker": [
    "reference-picker__pop",
    "reference-picker__search",
    "reference-picker__tab",
    "reference-picker__list",
    "reference-picker__row",
    "reference-picker__separator",
    "reference-picker__empty",
  ],
  "review commit picker": [
    "review-commit-picker__menu",
    "review-commit-picker__option",
    "review-commit-picker__sha",
    "review-commit-picker__subject",
    "review-commit-picker__time",
  ],
  "select lists": ["select-listbox", "select-option", "select-group"],
  "sidebar menus": ["sidebar__menu"],
  "Star Map card menu": [
    "star-map-card__menu-list",
    "star-map-card__menu-item",
  ],
  "terminal menu": ["terminal-menu"],
  "thread row chip menu": ["thread-row__chip-menu"],
  "to-do menus": [
    "todo-split__menu",
    "todo-split__item",
    "todo-split__separator",
    "todo-model-picker__menu",
    "todo-model-picker__custom",
    "todo-model-picker__footnote",
    "todo-model-picker__error",
    "todo-model-picker__provenance",
    "todo-model-picker__reset",
    "todo-model-picker__detail",
    "todo-model-picker__lead",
  ],
  "MCP split menu": ["transcript-mcp__split-menu"],
};

const PREFIXES = Object.values(MENU_FAMILIES).flat();

/** The only shapes the offsets are read in. At "md" both offsets are 0px,
 *  so each evaluates to the literal it wraps: the tuned menu, unchanged. */
const ON_TEXT_AXIS = /calc\(\d+(?:\.\d+)?px \+ var\(--menu-text-offset\)\)/g;
const ON_ROW_AXIS = /^calc\(\d+(?:\.\d+)?px \+ var\(--menu-row-offset\)\)$/;
const LITERAL_LENGTH = /\d(?:\.\d+)?(?:px|pt|rem)\b/;

/** Rows are 24–63px tall. Smaller boxes are glyphs, separators and
 *  switches; taller ones are panels whose lists scroll. */
const ROW_MIN = 24;
const ROW_MAX = 64;

const rendererDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const stylesheets = readdirSync(rendererDir, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".css"))
  .map((file) => file.split(path.sep).join("/"))
  .sort();

type Rule = { file: string; selectors: string[]; body: string };

/** Commas inside `:not()` / `:is()` do not separate selectors. */
function splitSelectorList(list: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(" || char === "[") depth++;
    if (char === ")" || char === "]") depth--;
    if (char === "," && depth === 0) {
      selectors.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  selectors.push(current.trim());
  return selectors.filter(Boolean);
}

const rules: Rule[] = stylesheets.flatMap((file) =>
  parseStyleRules(readFileSync(path.join(rendererDir, file), "utf8")).map(
    (rule) => ({
      file,
      selectors: splitSelectorList(rule.selectors.join(",")),
      body: rule.body,
    }),
  ));

function isFamilyClass(name: string): boolean {
  return PREFIXES.some((prefix) =>
    name === prefix
    || name.startsWith(`${prefix}-`)
    || name.startsWith(`${prefix}_`));
}

/**
 * The classes of the compound a selector styles: its subject, or, when the
 * subject names no class (`.thread-context-menu button`), the nearest
 * compound that does. `.pr-rollup-popover__list .pr-chip` styles a chip, not
 * the popover.
 */
function subjectClasses(selector: string): string[] {
  let flat = selector.replace(/\[[^\]]*\]/g, "");
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, "");
  const compounds = flat.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  for (let index = compounds.length - 1; index >= 0; index--) {
    const classes = [...compounds[index].matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    if (classes.length > 0) return classes;
  }
  return [];
}

function declarations(body: string): Array<[string, string]> {
  return body
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.includes(":"))
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      return [
        declaration.slice(0, colon).trim(),
        declaration.slice(colon + 1).trim(),
      ];
    });
}

const familyRules = rules.filter((rule) =>
  rule.selectors.some((selector) => subjectClasses(selector).some(isFamilyClass)));

function where(rule: Rule, declaration: string): string {
  return `${rule.file}: ${rule.selectors.join(", ")} { ${declaration} }`;
}

describe("interface text size", () => {
  it("finds every listed family in the stylesheets", () => {
    const styled = new Set(
      familyRules.flatMap((rule) =>
        rule.selectors.flatMap(subjectClasses)),
    );
    const missing = PREFIXES.filter((prefix) =>
      ![...styled].some((name) =>
        name === prefix
        || name.startsWith(`${prefix}-`)
        || name.startsWith(`${prefix}_`)));
    expect(missing, "a renamed family drops out of the contract silently").toEqual([]);
    expect(familyRules.length).toBeGreaterThan(100);
  });

  it("reaches every text size a menu family names", () => {
    const literals: string[] = [];
    for (const rule of familyRules) {
      for (const [property, value] of declarations(rule.body)) {
        if (!["font", "font-size", "line-height"].includes(property)) continue;
        if (LITERAL_LENGTH.test(value.replace(ON_TEXT_AXIS, ""))) {
          literals.push(where(rule, `${property}: ${value}`));
        }
      }
    }
    expect(
      literals,
      "write calc(<size> + var(--menu-text-offset)); in a shared rule, split the menu's selector out",
    ).toEqual([]);
  });

  it("grows every fixed row height with its text", () => {
    const fixed: string[] = [];
    for (const rule of familyRules) {
      const declared = declarations(rule.body);
      const holdsText = declared.some(([property]) =>
        ["font", "font-size", "line-height"].includes(property));
      const width = declared.find(([property]) => property === "width")?.[1];
      for (const [property, value] of declared) {
        if (property !== "height" && property !== "min-height") continue;
        const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
        if (!px || Number(px[1]) < ROW_MIN || Number(px[1]) >= ROW_MAX) continue;
        // A square box with no text of its own is an icon button.
        if (property === "height" && width === value && !holdsText) continue;
        fixed.push(where(rule, `${property}: ${value}`));
      }
    }
    expect(fixed, "write calc(<height> + var(--menu-row-offset))").toEqual([]);
  });

  it("keeps a square menu cell square", () => {
    for (const rule of familyRules) {
      const declared = new Map(declarations(rule.body));
      const height = declared.get("height");
      const width = declared.get("width");
      // A percentage width fills its grid track (the reaction picker's
      // options); only a cell with a fixed width of its own is a square.
      if (height && ON_ROW_AXIS.test(height) && width && !width.endsWith("%")) {
        expect(width, where(rule, `height: ${height}`)).toBe(height);
      }
    }
  });

  it("draws every menu as tuned at md", () => {
    const root = firstCssRuleBody(":root");
    expect(root).toMatch(/--menu-text-offset:\s*0px;/);
    expect(root).toMatch(/--menu-row-offset:\s*0px;/);

    // Read only as `calc(<px> + offset)`, which is the literal at 0px.
    const other: string[] = [];
    for (const rule of rules) {
      for (const [property, value] of declarations(rule.body)) {
        if (property.startsWith("--menu-")) continue;
        if (!value.includes("--menu-text-offset") && !value.includes("--menu-row-offset")) {
          continue;
        }
        const rest = value.replace(ON_TEXT_AXIS, "");
        if (rest.includes("--menu-text-offset") || (
          value.includes("--menu-row-offset") && !ON_ROW_AXIS.test(value)
        )) {
          other.push(where(rule, `${property}: ${value}`));
        }
      }
    }
    expect(other).toEqual([]);
  });

  it("moves text one pixel a notch, and never lets a row fall behind it", () => {
    const notches = ["xs", "sm", "lg", "xl"] as const;
    const offsets = notches.map((notch) => {
      const body = firstCssRuleBody(`:root[data-interface-text="${notch}"]`);
      const text = /--menu-text-offset:\s*(-?\d+)px;/.exec(body);
      // A notch that sets no row offset keeps the :root 0px.
      const row = /--menu-row-offset:\s*(-?\d+)px;/.exec(body);
      expect(text, notch).not.toBeNull();
      return { notch, text: Number(text?.[1]), row: Number(row?.[1] ?? 0) };
    });
    expect(offsets.map(({ text }) => text)).toEqual([-2, -1, 1, 2]);

    for (const { notch, text, row } of offsets) {
      // A line box at line-height 1–2 grows up to 2px per pixel of text, so
      // a row grows at least that much to fit at L and XL what fits at md.
      // It never shrinks: the shortest rows sit at the 24px target-size
      // floor (WCAG 2.5.8), which a11y.spec.ts audits in the context menu.
      expect(row, notch).toBeGreaterThanOrEqual(Math.max(0, 2 * text));
    }
  });
});
