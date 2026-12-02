/**
 * Opens `menu` at its end, for a menu whose most-used rows are its last ones
 * because they sit nearest the pointer: scrolls it to its end and, with
 * `focus`, moves focus from the first row (where `useMenuNavigation` puts it)
 * to the last checked row that can be used, else the last row that can.
 * Without such a row it leaves the menu as it is.
 */
export function startMenuAtEnd(menu: HTMLElement, focus: boolean): void {
  const rows = [
    ...menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    ),
  ].filter((row) => !row.matches(":disabled") && row.getAttribute("aria-disabled") !== "true");
  const target = rows.filter((row) => row.getAttribute("aria-checked") === "true").at(-1) ?? rows.at(-1);
  if (target === undefined) return;
  menu.scrollTop = menu.scrollHeight;
  if (focus) target.focus();
}
