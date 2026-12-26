import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// A request from a waited-on thread: the banner on each side, the row chips,
// the notice and the release dialog, in the real CSS. Texts and controls stay
// inside their boxes at narrow and wide sizes, and the notice never takes the
// request or the wait with it.

const settle = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});
const sent = (page: Page) => page.evaluate(() =>
  (window as unknown as { dependencyRequests: { action: string }[] }).dependencyRequests.map(({ action }) => action));

test("the notice opens the asking thread, and neither closing nor opening it ends the request", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/operator-requests.html?waiters=2");
  const notice = page.locator('[data-notice-id^="dependency-request:"]');
  await expect(notice).toHaveCount(1);
  const row = (name: string) => page.locator("aside.sidebar .thread-row-shell").filter({ hasText: name });
  await expect(row("Tank wagon")).toContainText("Waiting on you");
  await expect(row("Rail siding")).toContainText("Blocked");
  await expect(page.locator("aside.sidebar").getByText("Waiting on you", { exact: true })).toHaveCount(1);

  await notice.getByRole("button", { name: "Open request" }).click();
  await expect(page.getByTestId("selected")).toHaveText("Tank wagon");
  await expect(notice).toHaveCount(0);
  const request = page.locator('[data-operator-request="asks"]');
  await expect(request).toContainText("Start a local review of PR #12.");
  await expect(request).toContainText("This thread is blocking Rail, Rail siding");
  await row("Rail siding").click();
  await expect(page.locator('[data-operator-request="blocked"]')).toContainText("This thread is blocked by Tank wagon");
  await expect(notice).toHaveCount(0);
  await page.getByRole("button", { name: "Open request" }).click();
  await expect(request).toBeVisible();
  expect((await sent(page)).filter((action) => action !== "active" && action !== "list")).toEqual([]);

  await page.getByRole("button", { name: "Release waits…" }).click();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.getByRole("button", { name: "Release 2 waits" }).click();
  await expect(request).toHaveCount(0);
  await expect(page.locator("aside.sidebar").getByText("Waiting on you", { exact: true })).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  for (const [width, note] of [[1200, "short"], [760, "long"], [1200, "long"]] as const) {
    test(`requests fit at ${width}px with a ${note} note in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 720 });
      for (const selected of ["yardmaster", "tank", "rail"]) {
        await page.goto(`/operator-requests.html?waiters=2&theme=${theme}&note=${note}&selected=${selected}`);
        if (selected === "yardmaster") await expect(page.locator('[data-notice-id^="dependency-request:"]')).toBeVisible();
        else await expect(page.locator("[data-operator-request]")).toBeVisible();
        await settle(page);
        await page.screenshot({ path: testInfo.outputPath(`${selected}.png`) });
        const problems = await page.evaluate(() => {
          const found: string[] = [];
          const banner = document.querySelector<HTMLElement>(".continue-after-status");
          if (banner) {
            const box = banner.getBoundingClientRect();
            if (banner.scrollWidth > banner.clientWidth) found.push("banner scrolls sideways");
            if (document.querySelector("[data-testid=transcript]")!.getBoundingClientRect().height < 200) found.push("banner takes the transcript");
            for (const element of banner.querySelectorAll("p, button")) {
              const inner = element.getBoundingClientRect();
              if (inner.left < box.left || inner.right > box.right + 0.5) found.push(`outside: ${element.textContent}`);
            }
            for (const line of banner.querySelectorAll(".continue-after-status__row")) {
              const text = line.querySelector(".continue-after-status__text")!.getBoundingClientRect();
              const actions = line.querySelector(".continue-after-status__actions")!.getBoundingClientRect();
              if (text.right > actions.left + 0.5) found.push("text under the buttons");
              if (text.width < 160) found.push(`text squeezed to ${text.width}px`);
            }
          }
          const toast = document.querySelector<HTMLElement>("[data-notice-id]");
          if (toast) {
            const box = toast.getBoundingClientRect();
            if (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) found.push("notice off screen");
            if (toast.scrollWidth > toast.clientWidth) found.push("notice scrolls sideways");
          }
          return found;
        });
        expect(problems, selected).toEqual([]);
        const audit = await runAxeAudit(page, selected === "yardmaster" ? ".app-notice-toast" : ".continue-after-status");
        expect(audit.violations, selected).toEqual([]);
      }
      await page.getByRole("button", { name: "Release wait…" }).first().click();
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath("release.png") });
      expect((await runAxeAudit(page, ".release-wait-dialog")).violations).toEqual([]);
      const overflow = await page.locator(".release-wait-dialog").evaluate((dialog) => dialog.scrollWidth - dialog.clientWidth);
      expect(overflow).toBe(0);
    });
  }
}
