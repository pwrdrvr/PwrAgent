import { expect, test } from "@playwright/test";
import { SEAM_CASES, type SeamCase } from "./sidebar-section-seams-cases";

/**
 * Every seam in a project's list follows two numbers, both measured in the
 * same page and density: the seam above a first row under the project header,
 * and the gap between two rows. A row after a row keeps the row gap. A divider
 * straight after another divider (the section between them folded) meets it
 * flush, so stacked dividers keep the 24px pitch they hold when stuck. Every
 * other item (the first one under the header, a divider after a row, a row
 * after a divider) keeps the first-row seam.
 *
 * Zero-height list items must not change any seam: the pin drop boundary once
 * cancelled the list gap on both of its sides, so a row after it touched the
 * row before it, and the Unpinned divider carried a 4px top margin to make up
 * for it, which doubled to 8px when nothing was above the divider.
 */
for (const density of ["compact", "minimal"] as const) {
  test(`section dividers keep the first-row seam (${density})`, async ({ page }) => {
    await page.goto("/sidebar-section-seams.html");
    await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
    for (const name of Object.keys(SEAM_CASES) as SeamCase[]) {
      // A project holding the selected thread opens on its own.
      const project = page.locator(`[data-seam-case="${name}"]`).getByRole("button", { name: "Project 1", exact: true });
      if (await project.getAttribute("aria-expanded") !== "true") await project.click();
      await expect(page.locator(`[data-seam-case="${name}"] .directory-row__threads`)).toBeVisible();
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

    const reference = seams.find(({ name }) => name === "noPinsOpenSettledSnoozed")!.seams;
    expect(reference.slice(0, 2).map(({ what, after }) => `${after}>${what}`)).toEqual(["header>row", "row>row"]);
    const [firstRow, rowGap] = [reference[0]!.seam, reference[1]!.seam];
    const expected = (what: string, after: string) => {
      if (what === "row" && after === "row") return rowGap;
      if (what !== "row" && after === "divider") return 0;
      return firstRow;
    };
    expect(seams).toEqual(seams.map((lane) => ({
      ...lane,
      seams: lane.seams.map((seam) => ({ ...seam, seam: expected(seam.what, seam.after) })),
    })));
    // The folded no-pin case puts Unpinned first under the header, and the
    // all-settled and all-snoozed cases put their divider there.
    const first = Object.fromEntries(seams.map(({ name, seams: lane }) => [name, lane[0]?.what]));
    expect([first.noPinsFolded, first.onlySettled, first.onlySnoozed]).toEqual(["unpinned", "settled", "snoozed"]);
    // Without pins an open project draws no Unpinned divider over its rows.
    expect(reference.map(({ what }) => what)).not.toContain("unpinned");
  });
}
