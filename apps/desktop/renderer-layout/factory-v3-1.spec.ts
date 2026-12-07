import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/factory-v3-1-screenshots");

// Rule: every queue-rail section header control, focus ring included, fits
// inside its header, and a stuck header paints over every row scrolled
// beneath it. The rail scroller clips anything above the first header, and
// each row's title and meta lines carry their own z-index: unless the row
// isolates them they compete with the header and, coming later in the DOM,
// paint over its label, count, and Merge all button.
test("queue rail section headers hold their controls and cover scrolled rows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 400 });
  await page.goto("/factory-v3-1.html?theme=dark");
  await expect(page.getByTestId("factory-merge-all")).toBeVisible();
  // Row text is pointer-events: none so clicks reach the row's select button,
  // which hides it from elementFromPoint. Re-enable hit testing so the probe
  // follows paint order.
  await page.addStyleTag({ content: ".factory-rail-row * { pointer-events: auto !important; }" });

  const result = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".factory-rail__scroll")!;
    const heads = [...document.querySelectorAll<HTMLElement>(".factory-rail-section__head")];
    const rowHeight = document.querySelector<HTMLElement>(".factory-rail-row")!.offsetHeight;
    const failures: string[] = [];
    const clip = scroller.getBoundingClientRect();
    const describe = (el: Element | null) => (el ? el.getAttribute("class") || el.textContent || el.tagName : "nothing");
    scroller.scrollTop = 0;
    for (const sectionHead of heads) {
      const band = sectionHead.getBoundingClientRect();
      const ceiling = Math.max(band.top, clip.top);
      for (const child of sectionHead.children) {
        const rect = child.getBoundingClientRect();
        if (rect.top < ceiling || rect.bottom > band.bottom) {
          failures.push(
            `${describe(child)} spans ${rect.top}-${rect.bottom}`
            + ` outside header ${ceiling}-${band.bottom}`,
          );
        }
      }
      for (const control of sectionHead.querySelectorAll<HTMLElement>("button, input, a[href]")) {
        // preventScroll keeps `band` valid: focusing a control near the
        // rail's bottom edge would otherwise scroll it into view.
        control.focus({ focusVisible: true, preventScroll: true } as FocusOptions);
        if (!control.matches(":focus-visible")) {
          failures.push(`${describe(control)} did not take :focus-visible, so its ring was not measured`);
          control.blur();
          continue;
        }
        const style = getComputedStyle(control);
        const ring = style.outlineStyle === "none"
          ? 0
          : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const rect = control.getBoundingClientRect();
        if (rect.top - ring < ceiling || rect.bottom + ring > band.bottom) {
          failures.push(
            `${describe(control)} focus ring spans ${rect.top - ring}-${rect.bottom + ring}`
            + ` outside header ${ceiling}-${band.bottom}`,
          );
        }
        control.blur();
      }
    }
    // Scroll each section's rows under its own stuck header and hit-test the
    // header: its children and a sweep across the band must all hit it.
    const rowsUnderHead: Record<string, number> = {};
    for (const head of heads) {
      const label = head.closest("section")?.getAttribute("aria-label") ?? "section";
      scroller.scrollTop = 0;
      const start = head.getBoundingClientRect().top - clip.top;
      rowsUnderHead[label] = 0;
      for (let top = start; top <= start + rowHeight * 2; top += 4) {
        scroller.scrollTop = top;
        const band = head.getBoundingClientRect();
        if (band.top - clip.top > 0.5) continue;
        const underneath = [...document.querySelectorAll<HTMLElement>(".factory-rail-row")].some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top < band.bottom - 1 && rect.bottom > band.top + 1;
        });
        if (underneath) rowsUnderHead[label] += 1;
        const probes = [...head.children].map((child) => {
          const rect = child.getBoundingClientRect();
          return { name: describe(child), x: rect.left + rect.width / 2 };
        });
        for (let x = band.left + 4; x < band.right - 4; x += 24) probes.push({ name: "band", x });
        const y = band.top + band.height / 2;
        for (const probe of probes) {
          const hit = document.elementFromPoint(probe.x, y);
          if (!hit || !head.contains(hit)) {
            failures.push(
              `${label} scrollTop=${scroller.scrollTop} ${probe.name} @${Math.round(probe.x)}: ${describe(hit)}`,
            );
          }
        }
      }
    }
    return {
      scrolls: scroller.scrollHeight > scroller.clientHeight,
      rowsUnderHead,
      failures: failures.slice(0, 8),
      failureCount: failures.length,
    };
  });

  expect(result.scrolls).toBe(true);
  expect(result.rowsUnderHead).toEqual({ "Ready to land": expect.any(Number), "Needs you": expect.any(Number) });
  for (const [label, count] of Object.entries(result.rowsUnderHead)) {
    expect(count, `rows that passed under the stuck ${label} header`).toBeGreaterThan(0);
  }
  expect(result.failures, `${result.failureCount} failures; first ${result.failures.length} shown`).toEqual([]);
});

for (const theme of ["dark", "light"] as const) {
  test(`Factory v3.1 usability layout & screenshots (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/factory-v3-1.html?theme=${theme}`);

    await expect(page.getByTestId("factory-merge-all")).toContainText("Merge all ready (4)");
    await expect(page.getByTestId("factory-scope")).toContainText("All tracked · 2");
    await expect(page.getByTestId("factory-scope")).toContainText("+3 untracked");
    await expect(page.getByText(/Today \$/)).toHaveCount(0);

    // Select failed Dependabot PR #4255 to inspect CI X icon, Deps / Config chip, Careful · Deps, and unified Overview.
    await page.getByTestId("factory-queue-rail").getByRole("button", { name: /bump react and react-dom/i }).click();
    await expect(page.getByTestId("factory-ci-tile")).toHaveAttribute("data-tone", "bad");
    await expect(page.getByTestId("factory-risk-tile")).toContainText("Careful · Deps");
    await expect(page.getByTestId("factory-decision-card").getByRole("button", { name: "Open thread" })).toHaveCount(0);
    await expect(page.getByTestId("factory-decision-card").getByRole("button", { name: "Close PR" })).toBeVisible();

    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `queue-${theme}.png`) });
    }

    // Open Honest Project Scope Picker popover.
    await page.getByTestId("factory-scope").click();
    await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
    await expect(page.getByText("In sidebar · not tracked · 3")).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `scope-${theme}.png`) });
    }
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("factory-scope-menu")).toHaveCount(0);

    // Open Zero-Ceremony Local-First Autopilot drawer.
    await page.getByTestId("factory-autopilot-pill").click();
    await expect(page.getByTestId("factory-local-autopilot")).toBeVisible();
    await expect(page.getByTestId("factory-policy-source")).toContainText("Profile");
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `autopilot-${theme}.png`) });
    }

    // Navigate to Unified Backlog + Delivery loop.
    await page.getByTestId("factory-local-autopilot").getByRole("button", { name: "Backlog" }).click();
    await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
    await expect(page.getByText("2 of 2 in pipeline")).toBeVisible();
    await expect(page.getByText("Loop picks this up when a WIP slot opens").first()).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `backlog-${theme}.png`) });
    }
  });
}

// Rule: rendering an error banner inside .factory-v3-shell must keep the banner
// compact at its intrinsic height while .factory-v3-body fills the remaining viewport.
test("error banner stays compact and leaves the Factory body filling the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/factory-v3-1.html?theme=dark&errorBanner=1");
  const banner = page.locator(".factory-banner[role='alert']").first();
  await expect(banner).toBeVisible();

  const metrics = await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>(".factory-v3-shell")!.getBoundingClientRect();
    const viewbar = document.querySelector<HTMLElement>(".factory-viewbar")!.getBoundingClientRect();
    const alert = document.querySelector<HTMLElement>(".factory-banner[role='alert']")!.getBoundingClientRect();
    const body = document.querySelector<HTMLElement>(".factory-v3-body")!.getBoundingClientRect();
    return { shellHeight: shell.height, viewbarHeight: viewbar.height, bannerHeight: alert.height, bodyHeight: body.height };
  });

  if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: resolve(SCREENSHOT_DIR, "error-banner-dark.png") });
  }

  expect(metrics.bannerHeight).toBeLessThan(80);
  expect(metrics.bodyHeight).toBeGreaterThan(metrics.shellHeight * 0.7);
});
