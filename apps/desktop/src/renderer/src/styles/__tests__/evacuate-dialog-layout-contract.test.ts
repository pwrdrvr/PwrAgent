import { describe, expect, it } from "vitest";

import { appCss, cssRuleBody } from "./css-rule-body";

/**
 * Locks Move Work to Another Machine against the overflow bugs a generated
 * search found. Machine names, thread titles, project labels, agent ids,
 * paths and errors reach this dialog from other machines and agents, and any
 * of them can be one long word with no place to break.
 *
 * The oracle was real Chromium: `e2e/fixtures/evacuate-dialog-layout-oracle.ts`
 * over 1,600 generated dialogs (viewports from 300x200 to 1600x1100, 0 to 70
 * threads, 1 to 16 machines, both views, every section open or folded). On
 * the first fixed-footer version it failed 15 ways in 80 cases:
 * - an `auto` grid column grew to a long project, agent id or reason and
 *   squeezed the thread title to 0px, so the list scrolled sideways;
 * - the shared machine grid grew to a long machine name and scrolled sideways;
 * - "Move 3 Threads to <machine>", an error, or an "Open on <machine>" button
 *   widened the footer's `auto` track past the dialog, so Cancel and Move
 *   left the window;
 * - a long "Continue with" agent widened its field's `auto` track;
 * - a finished move's title wrapped a long machine name over four lines and
 *   pushed the buttons out of a 362px window;
 * - a narrow list clipped "Choose path", the one way to make a thread movable;
 * - a table head that wrapped left its rows a 17px strip.
 * jsdom performs no layout, so this suite pins the declarations, and
 * `e2e/evacuate-dialog-layout.spec.ts` checks the rules in the app.
 */
describe("evacuate dialog layout contract", () => {
  it("keeps the title and actions fixed, and scrolls the dialog only when nothing else fits", () => {
    const dialog = cssRuleBody(".evacuate-dialog");
    expect(dialog).toMatch(/display:\s*flex;/);
    expect(dialog).toMatch(/flex-direction:\s*column;/);
    expect(dialog).toMatch(/overflow-x:\s*hidden;/);
    expect(dialog).toMatch(/overflow-y:\s*auto;/);
    expect(cssRuleBody(".evacuate-dialog__header")).toMatch(/flex:\s*0 0 auto;/);
    expect(cssRuleBody(".evacuate-dialog__footer")).toMatch(/flex:\s*0 0 auto;/);
    const body = cssRuleBody(".evacuate-dialog__body");
    expect(body).toMatch(/overflow-y:\s*auto;/);
    expect(body).toMatch(/min-height:\s*96px;/);
    expect(cssRuleBody(".evacuate-dialog__rows")).toMatch(/min-height:\s*64px;/);
  });

  it("never sizes a track to an untruncated name", () => {
    expect(cssRuleBody(".evacuate-dialog__footer")).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(cssRuleBody(".evacuate-dialog .workspace-handoff-dialog__field"))
      .toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(cssRuleBody(".thread-handoff-dialog__machines")).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(cssRuleBody(".thread-handoff-dialog__machine")).toMatch(/min-width:\s*0;/);
  });

  it("gives a row's title 40% and truncates its metadata", () => {
    const rows = cssRuleBody(".evacuate-dialog__row,\n.evacuate-dialog__run-row");
    expect(rows).toMatch(/display:\s*flex;/);
    expect(rows).not.toMatch(/grid-template-columns/);
    expect(cssRuleBody(".evacuate-dialog__row > .evacuate-dialog__title,\n.evacuate-dialog__run-row > .evacuate-dialog__title"))
      .toMatch(/min-width:\s*40%;/);
    expect(cssRuleBody(".evacuate-dialog__meta")).toMatch(/max-width:\s*calc\(60% - 44px\);/);
    const piece = cssRuleBody(".evacuate-dialog__meta > *,\n.evacuate-dialog__project-label");
    expect(piece).toMatch(/min-width:\s*0;/);
    expect(piece).toMatch(/text-overflow:\s*ellipsis;/);
    expect(cssRuleBody(".evacuate-dialog__meta > .evacuate-dialog__agent")).toMatch(/max-width:\s*14ch;/);
  });

  it("puts a narrow list's metadata on its own line, where Choose path fits", () => {
    expect(cssRuleBody(".evacuate-dialog__table")).toMatch(/container-type:\s*inline-size;/);
    const narrow = appCss.match(/@container \(max-width: 520px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(narrow).toMatch(/\.evacuate-dialog__row > \.evacuate-dialog__meta \{[^}]*flex-basis:\s*100%;[^}]*flex-wrap:\s*wrap;/);
  });

  it("truncates long labels in the footer and breaks unbroken text", () => {
    const truncating = cssRuleBody(
      ".evacuate-dialog__footer .workspace-handoff-dialog__actions > .evacuate-dialog__primary,\n.evacuate-dialog__open",
    );
    expect(truncating).toMatch(/min-width:\s*0;/);
    expect(truncating).toMatch(/text-overflow:\s*ellipsis;/);
    expect(cssRuleBody(".evacuate-dialog__footer-row .workspace-handoff-dialog__actions")).toMatch(/flex-wrap:\s*nowrap;/);
    expect(cssRuleBody(".evacuate-dialog h2,\n.evacuate-dialog p")).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(cssRuleBody(".evacuate-dialog__header h2")).toMatch(/-webkit-line-clamp:\s*2;/);
    expect(cssRuleBody(".evacuate-dialog__footer > p")).toMatch(/max-height:\s*4\.5em;/);
    expect(cssRuleBody(".evacuate-dialog__error")).toMatch(/overflow-wrap:\s*anywhere;/);
  });
});
