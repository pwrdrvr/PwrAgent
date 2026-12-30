import { expect, test } from "@playwright/test";

/**
 * A `#` thread row shows its age as a ⌘K row does. The ages form one column
 * at the rows' right edge, whatever the title's length and with or without an
 * Agent badge before it, and a long title gives way rather than the age.
 */
for (const surface of ["full", "compact"] as const) {
  test(`${surface} composer: thread ages share one right-edge column in ⌘K order`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await page.goto(`/hash-picker.html?surface=${surface}`);
    await page.getByRole("textbox").click();
    await page.keyboard.type("see #audit");
    const list = page.getByRole("listbox", { name: "Threads and pull requests" });
    await expect(list.getByRole("option")).toHaveCount(7);
    await page.evaluate(() => document.fonts.ready);

    // Each section newest first: this machine's threads, then the peer's.
    const titles = await list.getByRole("option").evaluateAll((rows) => rows.map((row) =>
      row.querySelector(".composer__autocomplete-label")!.textContent));
    expect(titles.map((title) => title!.slice(0, 16))).toEqual([
      "#Greenhouse audi", "#Relay sensor re", "#Irrigation valv", "#Audit", "#Audit probe cal",
      "#Humidity alarm ", "#Audit the seed ",
    ]);

    const rows = await list.getByRole("option").evaluateAll((options) => options.map((option) => {
      const style = getComputedStyle(option);
      const box = option.getBoundingClientRect();
      const age = option.querySelector<HTMLElement>(".composer__autocomplete-time")!;
      const ageBox = age.getBoundingClientRect();
      const label = option.querySelector<HTMLElement>(".composer__autocomplete-label")!;
      return {
        text: age.textContent,
        gap: box.right - Number.parseFloat(style.borderRightWidth)
          - Number.parseFloat(style.paddingRight) - ageBox.right,
        width: ageBox.width,
        icon: option.querySelector("svg")!.getBoundingClientRect().width,
        clipped: age.scrollWidth > age.clientWidth,
        overlap: label.getBoundingClientRect().right - ageBox.left,
        ellipsis: getComputedStyle(label).textOverflow === "ellipsis" && label.scrollWidth > label.clientWidth,
      };
    }));
    expect(rows.slice(0, 4).map((row) => row.text)).toEqual(["now", "4m", "11h", "3d"]);
    for (const row of rows) {
      expect(Math.abs(row.gap), `"${row.text}" at the right edge`).toBeLessThanOrEqual(1);
      expect(Math.abs(row.width - rows[0]!.width), `"${row.text}" column width`).toBeLessThanOrEqual(1);
      expect(row.icon, `icon beside "${row.text}"`).toBeCloseTo(rows[0]!.icon, 1);
      expect(row.clipped, `"${row.text}" is whole`).toBe(false);
      expect(row.overlap, `title clear of "${row.text}"`).toBeLessThanOrEqual(0);
    }
    expect(rows[1]!.ellipsis, "the long title is the one that gives way").toBe(true);
  });
}
