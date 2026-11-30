import { describe, expect, it } from "vitest";

import { appCss } from "./css-rule-body";
import { parseStyleRules } from "./css-style-rules";

/**
 * A fixed-shape notice is one size for every notice of its kind and every
 * state it passes through.
 *
 * The CPU profile notices were not. A batch pages through one card at the
 * bottom of the notice stack, and each notice sized itself to its own text,
 * so paging and Rearm moved the card's top edge. The real `AppNoticeStack`,
 * `useHotCpuProfileNotices` and notice reducer were rendered in headless
 * Chromium and driven with generated sequences of captures, failed captures,
 * post-cap warnings, paging, Rearm with each outcome, and dismissals, across
 * densities, platforms, text sizes and window heights. Every step checked
 * that the card kept its first height and width, that no line wrapped, and
 * that no line hid text below its box. The pre-fix tree failed on its first
 * case; the fix passed 200.
 *
 * Removing each rule below, one at a time, made that search fail:
 *
 * - without the facts' `min-height`, a failed capture (four facts) was
 *   shorter than a capture (six);
 * - without the card's full width, a longer line widened the card;
 * - without `nowrap` on the text line, a two-rule headline wrapped;
 * - without `nowrap` on a fact value, a long value wrapped inside its fixed
 *   16px row, which kept the row's height and hid the second line.
 *
 * jsdom has no layout engine, so those rules are pinned here.
 */
const rules = parseStyleRules(appCss);
const card = '.app-notice-toast[data-fixed-shape="true"]';

function declarations(selector: string): string {
  const matching = rules.filter((rule) => rule.atRules.length === 0 && rule.selectors.includes(selector));
  if (matching.length === 0) {
    throw new Error(`Expected app.css to define ${selector}`);
  }
  return matching.map((rule) => rule.body).join("\n");
}

describe("fixed-shape notice stylesheet", () => {
  it("takes the stack's full width, so no line can widen the card", () => {
    expect(declarations(card)).toMatch(/(^|;|\s)width:\s*100%/);
  });

  it.each([
    `${card} .app-notice-toast__title`,
    `${card} .app-notice-toast__message`,
    `${card} .app-notice-toast__fact dt`,
    `${card} .app-notice-toast__fact dd`,
  ])("draws %s as one ellipsized line", (selector) => {
    const body = declarations(selector);
    expect(body).toMatch(/white-space:\s*nowrap/);
    expect(body).toMatch(/overflow:\s*hidden/);
    expect(body).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("keeps room for every fact row, one line-height per row", () => {
    const facts = declarations(`${card} .app-notice-toast__facts`);
    const lineHeight = declarations(".app-notice-toast__facts").match(/line-height:\s*(\d+)px/)?.[1];
    expect(lineHeight).toBeDefined();
    // A row shorter than the line clips it; a taller one spaces the rows
    // apart from the reserved height below.
    expect(facts).toMatch(new RegExp(`grid-auto-rows:\\s*${lineHeight}px`));
    expect(facts).toMatch(new RegExp(`min-height:\\s*calc\\(var\\(--app-notice-fact-rows\\)\\s*\\*\\s*${lineHeight}px\\)`));
  });
});
