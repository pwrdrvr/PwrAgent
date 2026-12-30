import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { wcagWithExtraRules } from "./axe-audit";

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

const CAPTURE_DIR = process.env.PWRAGENT_CAPTURE_PR_ARTIFACTS_SCREENSHOTS
  ? path.resolve(process.cwd(), "../../.local/pr-screenshots")
  : undefined;

test.describe("GitHub Pull Request Artifacts UI geometric & accessibility invariants", () => {
  test("no overflow, hit-test collisions, or embedded iframes across 650px-1280px", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/pr-artifacts.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    for (const viewport of [
      { label: "narrow-650-dark", width: 650, height: 860, theme: "dark" as const },
      { label: "standard-1200-light", width: 1200, height: 900, theme: "light" as const },
    ]) {
      await test.step(viewport.label, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(
          (cfg) => window.prArtifactsFixture!.mount(cfg),
          {
            theme: viewport.theme,
            listOutcome: "ok" as const,
            publishOutcome: "ok" as const,
            machineName: "Studio Max",
          },
        );

        // Expand PR artifacts on demand and publish review artifact.
        await page.getByRole("button", { name: "Artifacts", exact: true }).click();
        await expect(page.getByRole("button", { name: "Artifacts (2)", exact: true })).toBeVisible();
        await expect(page.locator("iframe")).toHaveCount(0);

        await expect(page.getByRole("checkbox")).toHaveCount(0);
        await page.getByRole("button", { name: "Publish to #412 Artifacts", exact: true }).click();
        await expect(page.getByRole("checkbox", { name: "Include machine name: Studio Max" })).not.toBeChecked();
        const choosingResult = await page.evaluate(() =>
          window.prArtifactsFixture!.checkInvariants(".pr-artifacts-workbench__review"),
        );
        expect(choosingResult.violations).toEqual([]);
        await page.getByRole("button", { name: "Publish now", exact: true }).click();
        await expect(page.getByRole("status")).toContainText("Published to #412 Artifacts");

        // Clicking an artifact link hands the validated GitHub URL to window.open.
        await page.getByRole("button", { name: /Visual Diff Report/ }).click();
        const opened = await page.evaluate(() => window.prArtifactsFixture!.openedUrls);
        expect(opened).toEqual(["https://github.com/acme/widget-workbench/pull/412/artifacts/1"]);

        const reviewResult = await page.evaluate(() =>
          window.prArtifactsFixture!.checkInvariants(".pr-artifacts-workbench__review"),
        );
        const railResult = await page.evaluate(() =>
          window.prArtifactsFixture!.checkInvariants(".pr-artifacts-workbench__rail"),
        );
        expect(pageErrors).toEqual([]);
        expect(reviewResult.checkedControls).toBeGreaterThan(0);
        expect(reviewResult.violations).toEqual([]);
        expect(railResult.checkedControls).toBeGreaterThan(0);
        expect(railResult.violations).toEqual([]);

        if (CAPTURE_DIR && viewport.width === 1200) {
          fs.mkdirSync(CAPTURE_DIR, { recursive: true });
          await page.locator(".pr-artifacts-workbench").screenshot({
            path: path.join(CAPTURE_DIR, `pr-artifacts-phase3-${viewport.theme}.png`),
          });
        }
      });
    }
  });

  test("the gesture that opens the machine-name question never answers it", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto("/pr-artifacts.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
    const opener = page.getByRole("button", { name: "Publish to #412 Artifacts", exact: true });
    const option = page.getByRole("checkbox", { name: "Include machine name: Studio Max" });
    const mount = () => page.evaluate(
      (cfg) => window.prArtifactsFixture!.mount(cfg),
      { theme: "dark" as const, machineName: "Studio Max" },
    );

    for (const share of [0.2, 0.9]) {
      await mount();
      const box = (await opener.boundingBox())!;
      await page.mouse.dblclick(box.x + box.width * share, box.y + box.height / 2);
      await expect(option).not.toBeChecked();
    }

    await mount();
    await opener.focus();
    await page.keyboard.down("Enter");
    await expect(option).toBeVisible();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(option).not.toBeChecked();

    // A separate press is an answer, and focus comes back to the card.
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Republish", exact: true })).toBeFocused();
  });

  for (const theme of ["dark", "light"] as const) {
    test(`WCAG 2.2 AA and label-content-name-mismatch pass in ${theme} theme across loaded, published, and error states`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1200, height: 900 });
      await page.goto("/pr-artifacts.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      const runAxe = async () => {
        const results = await new AxeBuilder({ page })
          .include(".pr-artifacts-workbench")
          .withRules(wcagWithExtraRules(A11Y_EXTRA_RULES))
          .analyze();
        expect(
          results.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
          })),
        ).toEqual([]);
      };

      // State 1: Expanded artifacts list + published review artifact.
      await page.evaluate(
        (cfg) => window.prArtifactsFixture!.mount(cfg),
        { theme, listOutcome: "ok" as const, publishOutcome: "ok" as const },
      );
      await page.getByRole("button", { name: "Artifacts", exact: true }).click();
      await expect(page.getByRole("button", { name: "Artifacts (2)", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Publish to #412 Artifacts", exact: true }).click();
      await expect(page.getByRole("status")).toContainText("Published to #412 Artifacts");
      if (CAPTURE_DIR) {
        fs.mkdirSync(CAPTURE_DIR, { recursive: true });
        await page.locator(".pr-artifacts-workbench").screenshot({
          path: path.join(CAPTURE_DIR, `pr-artifacts-phase3-${theme}.png`),
        });
      }
      await runAxe();

      // State 2: Publishing asks about this machine's name.
      await page.evaluate(
        (cfg) => window.prArtifactsFixture!.mount(cfg),
        { theme, machineName: "Studio Max" },
      );
      await page.getByRole("button", { name: "Publish to #412 Artifacts", exact: true }).click();
      await expect(page.getByRole("checkbox", { name: "Include machine name: Studio Max" })).toBeVisible();
      // The pointer still rests where it clicked; audit the unhovered colors.
      await page.mouse.move(0, 0);
      if (CAPTURE_DIR) {
        await page.locator(".transcript-review").screenshot({
          path: path.join(CAPTURE_DIR, `pr-artifacts-machine-name-${theme}.png`),
        });
      }
      await runAxe();

      // State 3: Error states (Feature preview disabled / API failure).
      await page.evaluate(
        (cfg) => window.prArtifactsFixture!.mount(cfg),
        { theme, listOutcome: "error" as const, publishOutcome: "error" as const },
      );
      await page.getByRole("button", { name: "Artifacts", exact: true }).click();
      await page.getByRole("button", { name: "Publish to #412 Artifacts", exact: true }).click();
      await expect(page.getByRole("alert")).toHaveCount(2);
      await runAxe();
    });
  }
});
