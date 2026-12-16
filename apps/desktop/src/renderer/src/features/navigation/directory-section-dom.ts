/**
 * DOM reads for a project's foldable thread sections and the sticky controls
 * that fold them, shared by the Directories list and its press anchor.
 */

/** A project's foldable thread sections below its pins, in drawing order. */
export type DirectoryThreadSection = "unpinned" | "snoozed" | "settled";

export function sectionDivider(row: Element | null | undefined, section: DirectoryThreadSection): HTMLElement | null {
  return row?.querySelector<HTMLElement>(`.directory-row__thread-divider[data-section="${section}"]`) ?? null;
}

export function sectionDividerExpanded(divider: HTMLElement | null): string | null {
  if (!divider) return null;
  return divider.getAttribute("aria-expanded")
    ?? divider.dataset.expanded
    ?? divider.querySelector<HTMLElement>("[aria-expanded]")?.getAttribute("aria-expanded")
    ?? null;
}

/**
 * The Unpinned divider sticks to the bottom of the list while its project's
 * pinned rows run past it. Its normal-flow place, read from the origin
 * marker before it, is then further down than where it is drawn.
 */
export function isStuckToListBottom(divider: HTMLElement): boolean {
  const origin = divider.previousElementSibling;
  return origin?.classList.contains("directory-row__thread-divider-origin") === true
    && divider.getBoundingClientRect().top < origin.getBoundingClientRect().top - 1;
}

/**
 * Where a control rests in the list, unstuck. A stuck header or divider is
 * drawn where it sticks, which can depend on the selected-thread dock rather
 * than the scroll position. It is measured unstuck for one synchronous
 * layout read (nothing paints in between).
 */
export function restingTop(control: HTMLElement, list: HTMLElement): number {
  let sticky: HTMLElement | undefined;
  for (let element: HTMLElement | null = control; element && element !== list; element = element.parentElement) {
    if (getComputedStyle(element).position === "sticky") {
      sticky = element;
      break;
    }
  }
  if (!sticky) return control.getBoundingClientRect().top;
  const position = sticky.style.position;
  sticky.style.position = "static";
  const top = control.getBoundingClientRect().top;
  sticky.style.position = position;
  return top;
}
