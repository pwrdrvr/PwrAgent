import { expect, test } from "@playwright/test";
import { SEAM_CASES, type SeamCase } from "./sidebar-section-seams-cases";

/**
 * A project's section dividers (Unpinned, Snoozed, Settled) sit as far below
 * whatever precedes them as a first row sits below the project header. The
 * Unpinned divider once kept its own 4px top margin when it was the list's
 * first item (a folded Unpinned with no pins), doubling the seam under the
 * header to 8px while every other seam stayed at 4px.
 *
 * The oracle is relative: the header-to-first-row seam of an open project
 * with no pins, measured in the same page and density. A divider straight
 * after another divider (the section between them folded) meets it flush,
 * so stacked dividers keep the 24px pitch they hold when stuck.
 */
for (const density of ["compact", "minimal"] as const) {
  test(`section dividers keep the first-row seam (${density})`, async ({ page }) => {
    await page.goto("/sidebar-section-seams.html");
    await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
    for (const name of Object.keys(SEAM_CASES) as SeamCase[]) {
      await page.locator(`[data-seam-case="${name}"]`).getByRole("button", { name: "Project 1", exact: true }).click();
    }

    const seams = await page.evaluate(() => {
      type Box = { top: number; bottom: number };
      const boxOf = (element: Element): Box | null => {
        if (getComputedStyle(element).display === "contents") {
          const boxes = [...element.children].map(boxOf).filter((box): box is Box => box !== null);
          return boxes.length === 0 ? null : {
            top: Math.min(...boxes.map((box) => box.top)),
            bottom: Math.max(...boxes.map((box) => box.bottom)),
          };
        }
        const rect = element.getBoundingClientRect();
        return rect.height > 0 ? { top: rect.top, bottom: rect.bottom } : null;
      };
      return [...document.querySelectorAll<HTMLElement>("[data-seam-case]")].map((lane) => {
        const list = lane.querySelector(".directory-row__threads")!;
        const header = list.closest(".directory-row")!.querySelector(".directory-row__header")!;
        const headerBottom = header.getBoundingClientRect().bottom;
        const items = [...list.children]
          .map((child) => ({ child, box: boxOf(child) }))
          .filter((item): item is { child: Element; box: Box } => item.box !== null);
        const sectionOf = (element: Element) =>
          element.querySelector<HTMLElement>(".directory-row__thread-divider")?.dataset.section ?? "row";
        const seams = items.map((item, index) => ({
          what: sectionOf(item.child),
          after: index === 0 ? "header" : sectionOf(items[index - 1]!.child) === "row" ? "row" : "divider",
          seam: Math.round((item.box.top - (index === 0 ? headerBottom : items[index - 1]!.box.bottom)) * 10) / 10,
        }));
        return { name: lane.dataset.seamCase!, seams };
      });
    });

    const firstRow = seams.find(({ name }) => name === "noPinsOpenSettledSnoozed")!.seams[0]!;
    expect(firstRow).toMatchObject({ what: "row", after: "header" });
    const dividerSeams = seams.flatMap(({ name, seams: lane }) => lane
      .filter(({ what }) => what !== "row")
      .map(({ what, after, seam }) => ({ name, what, after, seam })));
    // Every case draws at least one divider, and the folded no-pin case puts
    // Unpinned first under the header.
    expect(new Set(dividerSeams.map(({ name }) => name))).toEqual(new Set(Object.keys(SEAM_CASES)));
    expect(dividerSeams.some(({ name, what, after }) => name === "noPinsFolded" && what === "unpinned" && after === "header"))
      .toBe(true);
    expect(dividerSeams).toEqual(dividerSeams.map((entry) => ({
      ...entry,
      seam: entry.after === "divider" ? 0 : firstRow.seam,
    })));
    // Without pins an open project draws no Unpinned divider over its rows.
    expect(seams.find(({ name }) => name === "noPinsOpenSettledSnoozed")!.seams.map(({ what }) => what))
      .not.toContain("unpinned");
  });
}
