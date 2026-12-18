export function cloneMarkdownForComparison(container: HTMLElement): HTMLElement {
  const clone = container.cloneNode(true) as HTMLElement;
  const heading = clone.querySelector("section[data-footnotes] > h2[id]");
  if (heading) {
    // Separately mounted documents have different IDs. Only normalize the
    // references that name this heading so a broken relationship stays visible.
    const labelId = heading.id;
    heading.id = "footnote-label";
    for (const reference of clone.querySelectorAll("a[data-footnote-ref]")) {
      if (reference.getAttribute("aria-describedby") === labelId) {
        reference.setAttribute("aria-describedby", heading.id);
      }
    }
  }
  return clone;
}
