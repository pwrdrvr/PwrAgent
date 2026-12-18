import type { Page } from "@playwright/test";

/**
 * Layout rules for the open Move Work to Another Machine dialog, checked in
 * the page's real layout. jsdom performs no layout, so the vitest contract
 * (`evacuate-dialog-layout-contract.test.ts`) can only pin the
 * declarations; these rules hold whatever declarations produce them.
 *
 * Names, paths and errors reach this dialog from other machines and agents,
 * and any of them can be one long word with no place to break.
 *
 * - R1: the dialog stays inside the viewport.
 * - R2: the heading starts inside the dialog.
 * - R3: every footer control (Cancel, the primary action, the quit check)
 *   is in view and takes a click at its centre. Only when the dialog must
 *   scroll, because its title, footer and the body's peek do not fit, may
 *   a control need scrolling into view first. A label may truncate only
 *   with an ellipsis and its full text as a portal tooltip (`data-tooltip`).
 * - R4: nothing scrolls sideways, and the dialog clips nothing sideways.
 * - R5: text clipped anywhere else ends in an ellipsis, and the full text
 *   is in its tooltip.
 * - R6: nothing outside a clipping box spills past the dialog's edges.
 * - R7: a row's metadata (state, project, agent, status, Open on) stays at
 *   least 8px wide inside its row, and a row's title keeps 40px.
 * - R8: a list keeps a 32px peek, or all of itself when it is shorter, and
 *   the picker's body keeps 96px.
 *
 * Each rule is stated about what the operator sees, so a fix that holds
 * them some other way still passes. The generated search that found the
 * bugs these rules describe ran the same rules over rendered markup in
 * headless Chromium. Call it with every scroll offset in the dialog at zero;
 * R3 may scroll the dialog, so it runs last.
 */
export async function evacuateDialogLayoutViolations(page: Page): Promise<string[]> {
  return page.locator(".evacuate-dialog").evaluate((dialog: HTMLElement) => {
    const violations: string[] = [];
    const name = (element: Element): string => {
      const className = typeof element.className === "string" && element.className
        ? `.${element.className.trim().split(/\s+/).join(".")}`
        : element.tagName.toLowerCase();
      return `${className} "${(element.textContent ?? "").trim().slice(0, 30)}"`;
    };
    const titledEllipsis = (element: Element): boolean => {
      const style = getComputedStyle(element);
      if (style.textOverflow !== "ellipsis" || style.whiteSpace !== "nowrap") return false;
      const text = (element.textContent ?? "").trim();
      const title = element.closest(".tooltip-target[data-tooltip]")?.getAttribute("data-tooltip") ?? "";
      return text.length > 0 && title.includes(text.slice(0, 40));
    };
    const box = dialog.getBoundingClientRect();
    if (box.left < -0.5 || box.top < -0.5 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5) {
      violations.push(`R1: the dialog spans ${Math.round(box.left)},${Math.round(box.top)} to `
        + `${Math.round(box.right)},${Math.round(box.bottom)} in a ${innerWidth}x${innerHeight} viewport`);
    }
    const heading = dialog.querySelector("h2")?.getBoundingClientRect();
    if (!heading || heading.top < box.top - 0.5 || heading.top < 0) violations.push("R2: the heading starts outside the dialog");
    for (const element of [dialog, ...dialog.querySelectorAll("*")]) {
      if (element.clientWidth === 0 || element.scrollWidth <= element.clientWidth + 1 || element.matches("input, textarea")) continue;
      const overflow = getComputedStyle(element).overflowX;
      if (overflow === "auto" || overflow === "scroll") {
        violations.push(`R4: ${name(element)} scrolls sideways`);
      } else if (element === dialog && overflow !== "visible") {
        violations.push(`R4: the dialog clips ${element.scrollWidth - element.clientWidth}px sideways`);
      } else if ((overflow === "hidden" || overflow === "clip") && !titledEllipsis(element)) {
        violations.push(`R5: ${name(element)} is clipped without an ellipsis and tooltip`);
      }
    }
    for (const element of dialog.querySelectorAll("*")) {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      let clipped = false;
      for (let ancestor = element.parentElement; ancestor && ancestor !== dialog; ancestor = ancestor.parentElement) {
        if (getComputedStyle(ancestor).overflowX !== "visible") {
          clipped = true;
          break;
        }
      }
      if (!clipped && (rect.right > box.right + 0.5 || rect.left < box.left - 0.5)) {
        violations.push(`R6: ${name(element)} spills past the dialog`);
        break;
      }
    }
    for (const row of dialog.querySelectorAll(".evacuate-dialog__row, .evacuate-dialog__run-row")) {
      const rowBox = row.getBoundingClientRect();
      const meta = row.querySelectorAll(".evacuate-dialog__state, .evacuate-dialog__project, .evacuate-dialog__agent, "
        + ".evacuate-dialog__status, .evacuate-dialog__reason, .evacuate-dialog__open");
      for (const piece of meta) {
        const rect = piece.getBoundingClientRect();
        if (rect.width < 8 || rect.right > rowBox.right + 0.5 || rect.left < rowBox.left - 0.5) {
          violations.push(`R7: ${name(piece)} is ${Math.round(rect.width)}px wide or outside its row`);
          break;
        }
      }
      const title = row.querySelector(":scope > .evacuate-dialog__title");
      if (title?.textContent && title.getBoundingClientRect().width < 40) {
        violations.push(`R7: ${name(row)} squeezes its title to ${Math.round(title.getBoundingClientRect().width)}px`);
      }
    }
    for (const list of dialog.querySelectorAll(".evacuate-dialog__rows, .evacuate-dialog__run-list, .evacuate-dialog__machines")) {
      if (list.children.length && list.clientHeight + 0.5 < Math.min(32, list.scrollHeight)) {
        violations.push(`R8: ${name(list)} collapsed to ${list.clientHeight}px`);
      }
    }
    const body = dialog.querySelector(".evacuate-dialog__body");
    if (body && body.clientHeight + 0.5 < Math.min(96, body.scrollHeight)) {
      violations.push(`R8: the body collapsed to ${body.clientHeight}px`);
    }
    const dialogScrolls = dialog.scrollHeight > dialog.clientHeight + 1;
    for (const control of dialog.querySelectorAll(".workspace-handoff-dialog__actions button, .evacuate-dialog__quit")) {
      const inView = (): boolean => {
        const rect = control.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5 && rect.left >= box.left - 0.5
          && rect.right <= box.right + 0.5 && hit !== null && control.contains(hit);
      };
      if (!inView()) {
        if (!dialogScrolls) violations.push(`R3: ${name(control)} is out of view or covered though the dialog fits`);
        control.scrollIntoView({ block: "nearest" });
        if (!inView()) violations.push(`R3: ${name(control)} cannot be scrolled into view and clicked`);
      }
      if (control.scrollWidth > control.clientWidth + 1 && !titledEllipsis(control)) {
        violations.push(`R3: ${name(control)} clips its label`);
      }
    }
    return [...new Set(violations)];
  });
}
