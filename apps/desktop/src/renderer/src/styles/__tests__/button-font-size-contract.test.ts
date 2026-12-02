import { describe, expect, it } from "vitest";
import { cssRuleBodies } from "./css-rule-body";
import { appStyleRules, type StyleRule } from "./css-style-rules";

/**
 * A `.button` that nothing else sizes draws its label at the control text
 * size, not the browser's 16px.
 *
 * `body` sets no font size and `button { font: inherit }` passes the
 * browser's 16px straight through, so a `button button--secondary` placed in a
 * Settings pane, a dialog or the Factory window drew 16px labels in a 34px
 * control beside 12px toolbar buttons. The default that fixes it must stay
 * below every component rule that sizes its own button, wherever that rule
 * sits in the file, and panels that size all of their text must keep that size
 * on their buttons.
 *
 * jsdom cannot answer this: it ranks `:is()` and `:where()` against class
 * rules differently from Chromium and leaves `var()` unresolved. The oracle
 * here walks `app.css` itself: it collects every rule that can size a button
 * standing directly under `body`, ranks them by `!important`, specificity and
 * source order, and resolves the winner through `:root` tokens.
 */

/** The browser's default font size: what `inherit` from `body` yields. */
const BROWSER_DEFAULT_SIZE = "16px";

/** The style guide's secondary-metadata size, used by compact controls. */
const CONTROL_SIZE = "12px";

type Target = { tag: string; classes: ReadonlySet<string> };
type Declaration = {
  selector: string;
  value: string;
  important: boolean;
  specificity: [number, number, number];
  order: number;
};

/**
 * Splits a selector list at its top-level commas. `parseStyleRules` splits at
 * every comma, which cuts `:where(.a, .b) .c` into pieces.
 */
function splitTopLevel(text: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    if (depth === 0 && separator.test(char)) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function selectorsOf(rule: StyleRule): string[] {
  return splitTopLevel(rule.selectors.join(","), /,/).map((selector) =>
    selector.replace(/\s+/g, " "),
  );
}

/** A selector's compounds, outermost first. Combinators become boundaries. */
function compounds(selector: string): string[] {
  return splitTopLevel(selector.replace(/\s*([>+~])\s*/g, " "), /\s/);
}

function compare(a: readonly number[], b: readonly number[]): number {
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

function specificity(selector: string): [number, number, number] {
  const total: [number, number, number] = [0, 0, 0];
  let rest = selector.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, " ");
  rest = rest.replace(/:(?:not|is|has)\(((?:[^()]|\([^()]*\))*)\)/g, (_, inner: string) => {
    const heaviest = splitTopLevel(inner, /,/)
      .map((argument) => specificity(argument))
      .reduce((best, next) => (compare(next, best) > 0 ? next : best), [0, 0, 0] as [number, number, number]);
    total[0] += heaviest[0];
    total[1] += heaviest[1];
    total[2] += heaviest[2];
    return " ";
  });
  // Drop attribute selectors and pseudo-elements before counting names, so a
  // word in `[aria-label="Close dialog"]` is not a type and `::before` is not
  // a pseudo-class.
  const attributes = rest.match(/\[[^\]]*\]/g)?.length ?? 0;
  rest = rest.replace(/\[[^\]]*\]/g, "");
  const pseudoElements = rest.match(/::[\w-]+/g)?.length ?? 0;
  rest = rest.replace(/::[\w-]+/g, "");
  total[0] += rest.match(/#[\w-]+/g)?.length ?? 0;
  total[1] += attributes + (rest.match(/\.[\w-]+|:[\w-]+/g)?.length ?? 0);
  total[2] += pseudoElements + (rest.match(/(?:^|[\s>+~])[a-z][\w-]*/gi)?.length ?? 0);
  return total;
}

/**
 * Whether a compound can match the element in some state. Attributes and
 * state pseudo-classes (`:hover`, `[disabled]`) are assumed on, so a rule
 * that sizes a hovered button still counts; a pseudo-element never matches
 * the element itself.
 */
function canMatch(compound: string, element: Target): boolean {
  if (compound.includes("::")) return false;
  let rest = compound;
  const functional = /:(is|where|not|has)\(((?:[^()]|\([^()]*\))*)\)/;
  for (let match = functional.exec(rest); match; match = functional.exec(rest)) {
    const [whole, name, inner] = match;
    const args = splitTopLevel(inner!, /,/);
    if (name === "is" || name === "where") {
      // A complex argument (`:is(body > .button)`) must fit the chain above.
      const fits = args.some((argument) =>
        compounds(argument).length === 1
          ? canMatch(argument, element)
          : matchesUnderBody(argument, element),
      );
      if (!fits) return false;
    } else if (name === "not") {
      // `:not(.a)` rules the element out only when the argument is certain to
      // match: a bare type or class list, no state.
      const certain = args.some(
        (argument) => /^[a-z]*(?:\.[\w-]+)*$/i.test(argument) && canMatch(argument, element),
      );
      if (certain) return false;
    }
    rest = rest.replace(whole, "");
  }
  const tag = /^([a-z][\w-]*|\*)/i.exec(rest)?.[1];
  if (tag && tag !== "*" && tag.toLowerCase() !== element.tag) return false;
  for (const [, className] of rest.matchAll(/\.([\w-]+)/g)) {
    if (!element.classes.has(className!)) return false;
  }
  if (/#[\w-]+/.test(rest)) return false;
  return true;
}

/** `html` and `body`, which every ancestor chain in the renderer starts with. */
const ROOT_CHAIN: Target[] = [
  { tag: "html", classes: new Set() },
  { tag: "body", classes: new Set() },
];

/** Whether a selector can match `element` with only `html` and `body` above it. */
function matchesUnderBody(selector: string, element: Target): boolean {
  const parts = compounds(selector);
  if (!canMatch(parts.at(-1)!, element)) return false;
  // Each ancestor compound must land on `html` or `body`, in order.
  let next = 0;
  for (const part of parts.slice(0, -1)) {
    const root = part.replace(/:root/g, "html");
    while (next < ROOT_CHAIN.length && !canMatch(root, ROOT_CHAIN[next]!)) next += 1;
    if (next === ROOT_CHAIN.length) return false;
    next += 1;
  }
  return true;
}

/** The font size a declaration list sets, through `font-size` or `font`. */
function declaredFontSize(body: string): { value: string; important: boolean } | null {
  let found: { value: string; important: boolean } | null = null;
  for (const declaration of splitTopLevel(body, /;/)) {
    const match = /^(font-size|font)\s*:\s*([\s\S]+)$/i.exec(declaration);
    if (!match) continue;
    const important = /!\s*important\s*$/i.test(match[2]!);
    const value = match[2]!.replace(/!\s*important\s*$/i, "").trim();
    if (match[1]!.toLowerCase() === "font-size") {
      found = { value, important };
      continue;
    }
    if (/^(?:inherit|initial|unset|revert|revert-layer)$/i.test(value)) {
      found = { value, important };
      continue;
    }
    const size = /(?:^|\s)((?:\d*\.?\d+)(?:px|rem|em|%)|var\([^)]*\)|calc\([^)]*\))(?:\s*\/|\s|$)/.exec(value);
    if (size) found = { value: size[1]!, important };
  }
  return found;
}

/** Rules that can never paint an element: keyframes and font faces. */
function styles(rule: StyleRule): boolean {
  return !rule.atRules.some((atRule) => /^@(?:keyframes|font-face)/.test(atRule));
}

/** Every font size `app.css` declares, one entry per selector. */
const FONT_SIZE_DECLARATIONS: Declaration[] = appStyleRules.flatMap((rule, order) => {
  const declared = styles(rule) ? declaredFontSize(rule.body) : null;
  if (!declared) return [];
  return selectorsOf(rule).map((selector) => ({
    selector,
    ...declared,
    specificity: specificity(selector),
    order,
  }));
});

function fontSizeDeclarations(element: Target): Declaration[] {
  return FONT_SIZE_DECLARATIONS.filter((declaration) =>
    matchesUnderBody(declaration.selector, element),
  );
}

function winner(declarations: readonly Declaration[]): Declaration | undefined {
  return [...declarations].sort(
    (a, b) =>
      Number(a.important) - Number(b.important)
      || compare(a.specificity, b.specificity)
      || a.order - b.order,
  ).at(-1);
}

/**
 * Custom properties declared on a bare `:root`, by name. Read from the file
 * rather than `appStyleRules`: the walk takes the `@import` above the first
 * `:root` block into its prelude and files the block as an at-rule.
 */
function rootTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const body of cssRuleBodies(":root")) {
    for (const declaration of splitTopLevel(body.replace(/\/\*[\s\S]*?\*\//g, ""), /;/)) {
      const match = /^(--[\w-]+)\s*:\s*([\s\S]+)$/.exec(declaration);
      if (match) tokens.set(match[1]!, match[2]!.trim());
    }
  }
  return tokens;
}

const ROOT_TOKENS = rootTokens();

/** The size a bare button resolves to, following `inherit` up to `body`. */
function resolvedSize(element: Target): string {
  const tokens = ROOT_TOKENS;
  let chain = [...ROOT_CHAIN, element];
  for (;;) {
    const current = chain.at(-1)!;
    const above = chain.slice(0, -1);
    // An ancestor rule like `html .x` only matches with the real chain above.
    const declared = winner(
      fontSizeDeclarations(current).filter(
        (declaration) => compounds(declaration.selector).length - 1 <= above.length,
      ),
    );
    let value = declared?.value;
    if (!value || /^(?:inherit|unset)$/i.test(value)) {
      if (above.length === 0) return BROWSER_DEFAULT_SIZE;
      chain = above;
      continue;
    }
    for (let token = /^var\((--[\w-]+)\)$/.exec(value); token; token = /^var\((--[\w-]+)\)$/.exec(value)) {
      value = tokens.get(token[1]!) ?? value;
      if (!tokens.has(token[1]!)) break;
    }
    return value;
  }
}

const VARIANTS = ["", "button--secondary", "button--ghost", "button--primary"];
const BARE_BUTTONS: Target[] = ["button", "a"].flatMap((tag) =>
  VARIANTS.map((variant) => ({
    tag,
    classes: new Set(["button", ...(variant ? [variant] : [])]),
  })),
);

function describeElement(element: Target): string {
  return [element.tag, ...element.classes].join(".");
}

/** The rule that sets the default: it sizes every bare button. */
function defaultRule(): Declaration {
  const winners = new Set(BARE_BUTTONS.map((element) => winner(fontSizeDeclarations(element))));
  const [only] = winners;
  if (winners.size !== 1 || !only) {
    throw new Error("bare .button variants are not sized by one rule");
  }
  return only;
}

/** The selector that hands a sized panel's text size to its buttons. */
function inheritRule(): { selector: string; order: number; containers: string[] } {
  for (const declaration of FONT_SIZE_DECLARATIONS) {
    if (declaration.value !== "inherit") continue;
    const parts = compounds(declaration.selector);
    if (parts.length !== 2 || !canMatch(parts[1]!, BARE_BUTTONS[1]!)) continue;
    const list = /^:where\(([\s\S]*)\)$/.exec(parts[0]!);
    if (!list) continue;
    return { ...declaration, containers: splitTopLevel(list[1]!, /,/) };
  }
  throw new Error("no rule hands a sized panel's font size to its buttons");
}

describe("bare .button font size", () => {
  it.each(BARE_BUTTONS.map((element) => [describeElement(element), element] as const))(
    "%s with no sized ancestor draws at the control size",
    (_, element) => {
      expect(resolvedSize(element)).toBe(CONTROL_SIZE);
    },
  );

  it("keeps the default below every rule that sizes a button", () => {
    const fallback = defaultRule();
    // A class-bearing rule anywhere in the file must outrank the default, so
    // `.review-status__button` defined above it still wins. At `.button`'s
    // own (0,1,0) the default would beat every earlier one-class rule.
    expect(fallback.specificity).toEqual([0, 0, 1]);
    // A rule that sizes a button without a class outside `:where()`
    // (`:where(.toolbar) button`) ties the default and loses if it sits
    // above it. Only the `button { font: inherit }` reset may lose to it.
    const outranked = FONT_SIZE_DECLARATIONS
      .filter((declaration) => declaration !== fallback)
      .filter((declaration) => !/^(?:inherit|unset)$/i.test(declaration.value))
      .filter((declaration) => {
        const subject = compounds(declaration.selector).at(-1)!;
        return BARE_BUTTONS.some((element) => canMatch(subject, element));
      })
      .filter((declaration) => {
        const ranked = compare(declaration.specificity, fallback.specificity);
        return ranked < 0 || (ranked === 0 && declaration.order < fallback.order);
      })
      .map((declaration) => `${declaration.order}: ${declaration.selector}`);
    expect(outranked).toEqual([]);
  });

  it("keeps a sized panel's text size on its buttons", () => {
    const fallback = defaultRule();
    const handOff = inheritRule();
    // Same specificity as the default, so it only wins from below it.
    expect(compare(specificity(handOff.selector), fallback.specificity)).toBe(0);
    expect(handOff.order).toBeGreaterThan(fallback.order);
    // `inherit` takes the parent's size, so each entry must be the element
    // that sets one; naming an unsized ancestor would bring 16px back. The
    // sizing rule may scope the element (`.settings-mcp-local .…__field`).
    const unsized = handOff.containers.filter(
      (container) =>
        !FONT_SIZE_DECLARATIONS.some(
          (declaration) =>
            (declaration.selector === container
              || compounds(declaration.selector).at(-1) === container)
            && !/^(?:inherit|unset)$/i.test(declaration.value),
        ),
    );
    expect(unsized).toEqual([]);
  });
});
