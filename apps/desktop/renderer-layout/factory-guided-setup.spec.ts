import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { label: "wide-1440", width: 1440, height: 900 },
  { label: "medium-900", width: 900, height: 760 },
  { label: "narrow-440", width: 440, height: 860 },
] as const;

const SCENES = [
  "setup-track",
  "setup-remote",
  "fleet-stuck",
  "backlog-plan",
  "policy-remote",
  "read-failure",
  "receipt-failed",
  "receipt-retried",
] as const;

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

const PR_SHOT_DIR = resolve(import.meta.dirname, "../../../.local/pr-screenshots");
const CAPTURE_SHOTS = process.env.CAPTURE_GUIDED_SETUP_SHOTS === "1";

test.describe("Factory Guided Setup, Fleet Health & Stall Recovery renderer-layout", () => {
  test("geometric, hit-test, and zero-overflow invariants hold across 1440/900/440px for every scene", async ({ page }) => {
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const scene of SCENES) {
        await test.step(`${scene} @ ${vp.label}`, async () => {
          await page.goto(`/factory-guided-setup.html?scene=${scene}&theme=dark`);
          await expect(page.getByTestId("factory-window")).toBeVisible();
          const violations = await page.evaluate(
            (s) => window.guidedSetupInvariants!.checkGeometry(s),
            `${scene}:${vp.label}`,
          );
          expect(violations, `Geometry violations on ${scene} @ ${vp.label}`).toEqual([]);
        });
      }
    }
  });

  test("fleet health and read health popovers stay within viewport bounds and toolbar has 0px CLS on read-state toggles", async ({ page }) => {
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/factory-guided-setup.html?scene=read-failure&theme=dark");
      await expect(page.getByTestId("factory-viewbar")).toBeVisible();

      // Measure toolbar vertical & horizontal stability while toggling read-health ok <-> partial.
      const before = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="factory-viewbar"]')!;
        const fleet = document.querySelector<HTMLElement>('[data-testid="factory-fleet-health"]')!;
        const tabs = document.querySelector<HTMLElement>(".factory-segmented")!;
        return {
          barHeight: bar.getBoundingClientRect().height,
          tabsLeft: tabs.getBoundingClientRect().left,
          fleetTop: fleet.getBoundingClientRect().top,
        };
      });

      await page.getByTestId("toggle-read-health").click();
      const mid = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="factory-viewbar"]')!;
        const fleet = document.querySelector<HTMLElement>('[data-testid="factory-fleet-health"]')!;
        const tabs = document.querySelector<HTMLElement>(".factory-segmented")!;
        return {
          barHeight: bar.getBoundingClientRect().height,
          tabsLeft: tabs.getBoundingClientRect().left,
          fleetTop: fleet.getBoundingClientRect().top,
        };
      });

      await page.getByTestId("toggle-read-health").click();
      const after = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="factory-viewbar"]')!;
        const fleet = document.querySelector<HTMLElement>('[data-testid="factory-fleet-health"]')!;
        const tabs = document.querySelector<HTMLElement>(".factory-segmented")!;
        return {
          barHeight: bar.getBoundingClientRect().height,
          tabsLeft: tabs.getBoundingClientRect().left,
          fleetTop: fleet.getBoundingClientRect().top,
        };
      });

      expect(mid.barHeight, `viewbar height shift at ${vp.label}`).toBeCloseTo(before.barHeight, 1);
      expect(after.barHeight, `viewbar height return at ${vp.label}`).toBeCloseTo(before.barHeight, 1);
      expect(mid.tabsLeft, `center tabs x shift at ${vp.label}`).toBeCloseTo(before.tabsLeft, 1);
      expect(after.fleetTop, `fleet strip y shift at ${vp.label}`).toBeCloseTo(before.fleetTop, 1);

      // Open Fleet health popover and verify viewport bounds, Escape dismissal + focus restoration, and outside pointerdown dismissal.
      const fleetTrigger = page.getByTestId("factory-fleet-health");
      await fleetTrigger.click();
      await expect(page.getByTestId("factory-fleet-popover")).toBeVisible();
      const fleetPopoverViolations = await page.evaluate(
        (label) => window.guidedSetupInvariants!.checkPopover('[data-testid="factory-fleet-popover"]', label),
        `fleet-popover:${vp.label}`,
      );
      expect(fleetPopoverViolations, `fleet popover bounds at ${vp.label}`).toEqual([]);
      // Focus inside popover, press Escape -> must close AND restore focus to trigger (UI Law 8).
      await page.locator('[data-testid="factory-fleet-popover"] button').first().focus();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("factory-fleet-popover")).toHaveCount(0);
      await expect(fleetTrigger).toBeFocused();
      // Re-open and dismiss via outside pointerdown.
      await fleetTrigger.click();
      await expect(page.getByTestId("factory-fleet-popover")).toBeVisible();
      await page.locator('[data-testid="factory-window"]').click({ position: { x: 8, y: 8 } });
      await expect(page.getByTestId("factory-fleet-popover")).toHaveCount(0);

      // Open Read health popover and verify viewport bounds, Escape dismissal + focus restoration, and outside pointerdown dismissal.
      const readTrigger = page.getByTestId("factory-read-health-trigger");
      await readTrigger.click();
      await expect(page.getByTestId("factory-read-health-popover")).toBeVisible();
      const readPopoverViolations = await page.evaluate(
        (label) => window.guidedSetupInvariants!.checkPopover('[data-testid="factory-read-health-popover"]', label),
        `read-popover:${vp.label}`,
      );
      expect(readPopoverViolations, `read popover bounds at ${vp.label}`).toEqual([]);
      await page.locator('[data-testid="factory-read-health-popover"] button').first().focus();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("factory-read-health-popover")).toHaveCount(0);
      await expect(readTrigger).toBeFocused();
      await readTrigger.click();
      await expect(page.getByTestId("factory-read-health-popover")).toBeVisible();
      await page.locator('[data-testid="factory-window"]').click({ position: { x: 8, y: 8 } });
      await expect(page.getByTestId("factory-read-health-popover")).toHaveCount(0);
    }
  });

  test("WCAG 2.2 AA + label-content-name-mismatch + landmark audit passes in Light and Dark themes", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    if (CAPTURE_SHOTS) {
      await mkdir(PR_SHOT_DIR, { recursive: true });
    }
    for (const theme of ["light", "dark"] as const) {
      for (const scene of SCENES) {
        await test.step(`axe ${scene} (${theme})`, async () => {
          await page.goto(`/factory-guided-setup.html?scene=${scene}&theme=${theme}`);
          await expect(page.getByTestId("factory-window")).toBeVisible();
          const audit = await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .withRules(A11Y_EXTRA_RULES)
            .analyze();
          expect(
            audit.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
            `axe violations on ${scene} (${theme})`,
          ).toEqual([]);

          if (CAPTURE_SHOTS && ["setup-track", "fleet-stuck", "backlog-plan", "receipt-failed", "policy-remote"].includes(scene)) {
            await page.screenshot({
              path: resolve(PR_SHOT_DIR, `after-${scene}-${theme}.png`),
            });
          }
        });
      }
    }
  });
});
