/**
 * Opens `menu` at its end, for a menu whose most-used rows are its last ones
 * because they sit nearest the pointer: scrolls it to its end and, with
 * `focus`, moves focus from the first row (where `useMenuNavigation` puts it)
 * to the last checked row that can be used, else the last choice row (radio
 * or checkbox) that can, else the last row that can. A choice row comes
 * before a plain one so that Enter on open never runs an action, such as a
 * command's ▶. Without a row that can be used it leaves the menu as it is.
 */
export function startMenuAtEnd(menu: HTMLElement, focus: boolean): void {
  const target = menuEndTarget(menu);
  if (target === undefined) return;
  menu.scrollTop = menu.scrollHeight;
  if (focus) target.focus();
}

/** The row `startMenuAtEnd` focuses in `menu`, if any. */
export function menuEndTarget(menu: HTMLElement): HTMLElement | undefined {
  const rows = [
    ...menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    ),
  ].filter((row) => !row.matches(":disabled") && row.getAttribute("aria-disabled") !== "true");
  return rows.filter((row) => row.getAttribute("aria-checked") === "true").at(-1)
    ?? rows.filter((row) => row.getAttribute("role") !== "menuitem").at(-1)
    ?? rows.at(-1);
}
