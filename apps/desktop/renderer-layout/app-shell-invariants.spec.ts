import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const transitions = document
      .getAnimations()
      .filter((anim) => anim instanceof CSSTransition && anim.playState === "running");
    await Promise.all(transitions.map((anim) => anim.finished.catch(() => undefined)));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

async function openWorkbench(page: Page): Promise<void> {
  await page.goto("/app-shell-invariants.html");
  await page.waitForFunction(() => Boolean(window.appShellWorkbench));
  await settle(page);
}

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const AXE_EXTRA_RULE_IDS = [
  "label-content-name-mismatch",
  "aria-allowed-role",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

async function runAxeAudit(page: Page, include?: string) {
  const wcagBuilder = new AxeBuilder({ page }).withTags(AXE_TAGS);
  const extraBuilder = new AxeBuilder({ page }).withRules(AXE_EXTRA_RULE_IDS);
  if (include) {
    wcagBuilder.include(include);
    extraBuilder.include(include);
  }
  const wcag = await wcagBuilder.analyze();
  const extra = await extraBuilder.analyze();
  const executedWcagRules = new Set([
    ...wcag.passes,
    ...wcag.violations,
    ...wcag.incomplete,
    ...wcag.inapplicable,
  ].map((entry) => entry.id));
  const executedExtraRules = new Set([
    ...extra.passes,
    ...extra.violations,
    ...extra.incomplete,
    ...extra.inapplicable,
  ].map((entry) => entry.id));
  expect(executedWcagRules.has("target-size"), "WCAG 2.2 AA target-size rule must execute").toBe(true);
  expect(executedExtraRules.has("aria-allowed-role"), "aria-allowed-role rule must execute").toBe(true);
  expect(
    executedExtraRules.has("label-content-name-mismatch"),
    "label-content-name-mismatch rule must execute",
  ).toBe(true);
  return [...wcag.violations, ...extra.violations];
}

test.describe("App shell responsive breakpoints, context rail, and overlay stacking invariants", () => {
  test("responsive shell holds overflow, hit-tests, and primary pane preservation across 650px-1440px, sidebar visibility, and context rail states", async ({ page }) => {
    await openWorkbench(page);

    const matrix = [
      { label: "focused-650-hidden-pinned", width: 650, height: 720, sidebarHidden: true, sidebarWidth: 280, contextRailMode: "pinned" as const, platform: "darwin" as const },
      { label: "focused-820-hidden-open", width: 820, height: 720, sidebarHidden: true, sidebarWidth: 280, contextRailMode: "open" as const, platform: "darwin" as const },
      { label: "min-960-sidebar-pinned", width: 960, height: 720, sidebarHidden: false, sidebarWidth: 280, contextRailMode: "pinned" as const, platform: "darwin" as const },
      { label: "mid-1100-sidebar-pinned", width: 1100, height: 760, sidebarHidden: false, sidebarWidth: 408, contextRailMode: "pinned" as const, platform: "darwin" as const },
      { label: "wide-1440-win32-pinned", width: 1440, height: 900, sidebarHidden: false, sidebarWidth: 408, contextRailMode: "pinned" as const, platform: "win32" as const },
    ];

    for (const step of matrix) {
      await test.step(step.label, async () => {
        await page.setViewportSize({ width: step.width, height: step.height });
        await page.evaluate((cfg) => {
          window.appShellWorkbench!.configure({
            platform: cfg.platform,
            sidebarHidden: cfg.sidebarHidden,
            sidebarWidth: cfg.sidebarWidth,
            contextRailMode: cfg.contextRailMode,
            settingsOpen: false,
            toastVisible: false,
            overlay: "none",
          });
        }, step);
        await settle(page);

        const report = await page.evaluate(() => window.appShellWorkbench!.checkShell());
        expect(report.checkedLanes, `lanes checked at ${step.label}`).toBeGreaterThan(0);
        expect(report.hitTestedControls, `controls hit-tested at ${step.label}`).toBeGreaterThan(0);
        expect(report.violations, `shell violations at ${step.label}`).toEqual([]);

        if (step.contextRailMode === "pinned") {
          const geometry = await page.evaluate(() => {
            const primary = document.querySelector<HTMLElement>("[data-testid=thread-view-primary]")!.getBoundingClientRect();
            const rail = document.querySelector<HTMLElement>(".context-rail")!.getBoundingClientRect();
            return { primaryRight: primary.right, railLeft: rail.left };
          });
          expect(
            geometry.primaryRight,
            `pinned context rail must not overlap primary pane at ${step.label}`,
          ).toBeLessThanOrEqual(geometry.railLeft + 1);
        }
      });
    }

    await test.step("stacked-820-sidebar-visible preserves stacked scroll mode and height: auto on darwin and win32", async () => {
      for (const platform of ["darwin", "win32"] as const) {
        await page.setViewportSize({ width: 820, height: 720 });
        await page.evaluate((nextPlatform) => {
          window.appShellWorkbench!.configure({
            platform: nextPlatform,
            sidebarHidden: false,
            sidebarWidth: 408,
            contextRailMode: "collapsed",
            settingsOpen: false,
            toastVisible: false,
            overlay: "none",
          });
        }, platform);
        await settle(page);

        const stacked = await page.evaluate(() => {
          const shell = document.querySelector<HTMLElement>(".app-shell")!;
          const shellRect = shell.getBoundingClientRect();
          const sidebar = document.querySelector<HTMLElement>(".sidebar")!.getBoundingClientRect();
          const main = document.querySelector<HTMLElement>(".app-main")!.getBoundingClientRect();
          const style = getComputedStyle(shell);
          return {
            overflow: style.overflow,
            sidebarReserve: style.getPropertyValue("--sidebar-reserve").trim(),
            shellHeight: shellRect.height,
            stackedContentHeight: sidebar.height + main.height,
            sidebarBottom: sidebar.bottom,
            mainTop: main.top,
          };
        });
        expect(stacked.overflow, `stacked overflow on ${platform}`).toBe("visible");
        expect(stacked.sidebarReserve, `--sidebar-reserve on ${platform}`).toBe("0px");
        expect(stacked.mainTop, `main stacked below sidebar on ${platform}`).toBeGreaterThanOrEqual(
          stacked.sidebarBottom - 1,
        );
        expect(
          Math.abs(stacked.shellHeight - stacked.stackedContentHeight),
          `shell uses height: auto instead of fixed viewport height on ${platform} (shell=${stacked.shellHeight}, content=${stacked.stackedContentHeight})`,
        ).toBeLessThanOrEqual(2);
      }
    });
  });

  test("Settings layer holds overflow and hit-tests across 650px-1440px, including live SettingsSearch results", async ({ page }) => {
    await openWorkbench(page);

    for (const width of [650, 820, 960, 1100, 1440]) {
      await test.step(`Settings at ${width}px`, async () => {
        await page.setViewportSize({ width, height: 760 });
        await page.evaluate(() => {
          window.appShellWorkbench!.configure({
            platform: "darwin",
            settingsOpen: true,
            settingsSearchQuery: "dark",
            toastVisible: false,
            overlay: "none",
          });
        });
        await settle(page);

        const report = await page.evaluate(() => window.appShellWorkbench!.checkSettingsLayer());
        expect(report.checkedLanes).toBeGreaterThan(0);
        expect(report.hitTestedControls).toBeGreaterThan(0);
        expect(report.violations, `Settings layer violations at ${width}px`).toEqual([]);

        const chromeGeometry = await page.evaluate(() => {
          const layer = document.querySelector<HTMLElement>(".app-shell__settings-layer")!;
          const style = getComputedStyle(layer);
          return {
            paddingTop: Number.parseFloat(style.paddingTop),
            paddingLeft: Number.parseFloat(style.paddingLeft),
            top: layer.getBoundingClientRect().top,
          };
        });
        expect(chromeGeometry.paddingTop, `settings layer paddingTop at ${width}px`).toBe(0);
        expect(chromeGeometry.paddingLeft, `settings layer paddingLeft at ${width}px`).toBe(0);
        expect(chromeGeometry.top, `settings layer top at ${width}px`).toBe(0);
      });
    }

    await test.step("Settings layer at 650px on win32 clears the fixed titlebar", async () => {
      await page.setViewportSize({ width: 650, height: 760 });
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          settingsSearchQuery: "",
          toastVisible: false,
          overlay: "none",
        });
      });
      await settle(page);

      const report = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit(".settings-search__input"),
      );
      expect(report.targetHit, `Settings search input hit-test (hit=${report.targetHitTag})`).toBe(true);
      expect(report.titlebarHit, "win32 titlebar close button remains hit-testable at 650px").toBe(true);
      const layerTop = await page.locator(".app-shell__settings-layer").evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(layerTop, "settings layer starts below win32 titlebar at 650px").toBeGreaterThanOrEqual(
        report.titlebarBottom - 0.5,
      );
    });
  });

  test("overlays obey App shell stacking hierarchy over Settings layer, Select popovers clear API key modals, and Windows titlebar stays unobstructed", async ({ page }) => {
    await openWorkbench(page);
    await page.setViewportSize({ width: 1100, height: 760 });

    await test.step("AddApiKeyDialog Select listbox paints above .api-key-modal-overlay and clears win32 titlebar", async () => {
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          toastVisible: false,
          overlay: "api-key-modal",
        });
      });
      await settle(page);

      const trigger = page.locator("#fixture-api-key-provider");
      await trigger.click();
      await expect(page.locator(".select-listbox")).toBeVisible();

      const report = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit("#fixture-api-key-provider", {
          selectOptionSelector: ".select-listbox .select-option",
        }),
      );
      expect(report.selectOptionHit, `Select option hit-test (hit=${report.selectOptionHitTag})`).toBe(true);
      expect(report.titlebarHit, "win32 titlebar close button remains hit-testable").toBe(true);
      const modalTop = await page.locator("[data-testid=api-key-modal-overlay]").evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(modalTop, "api-key-modal-overlay starts below win32 titlebar").toBeGreaterThanOrEqual(
        report.titlebarBottom - 0.5,
      );

      // Tall dialog on a short win32 viewport must stay inside the offset overlay
      // rather than overflowing symmetrically under .app-titlebar or past bottom.
      await page.setViewportSize({ width: 1100, height: 520 });
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          toastVisible: false,
          overlay: "api-key-modal",
          tallApiKeyModal: true,
        });
      });
      await settle(page);
      const tallDialogRect = await page.locator("[data-testid=api-key-modal-dialog]").evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      expect(tallDialogRect.top, "tall api-key-modal stays below win32 titlebar").toBeGreaterThanOrEqual(
        report.titlebarBottom - 0.5,
      );
      expect(tallDialogRect.bottom, "tall api-key-modal stays within viewport bottom").toBeLessThanOrEqual(520.5);

      await page.setViewportSize({ width: 1100, height: 760 });
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({ tallApiKeyModal: false });
      });
    });

    await test.step("GetStarted overlay paints above Settings layer, stays viewport-centered, and leaves win32 titlebar unobstructed", async () => {
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          toastVisible: false,
          overlay: "get-started",
        });
      });
      await settle(page);

      const report = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit("[data-testid=get-started-continue]"),
      );
      expect(report.targetHit, `GetStarted continue hit-test (hit=${report.targetHitTag})`).toBe(true);
      expect(report.titlebarHit, "win32 titlebar close button remains hit-testable").toBe(true);
      const cardRect = await page.locator("[data-testid=get-started-overlay] .settings-confirm-dialog").evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, centerY: rect.top + rect.height / 2, viewportCenterY: window.innerHeight / 2 };
      });
      expect(cardRect.top, "get-started card clears win32 titlebar").toBeGreaterThanOrEqual(
        report.titlebarBottom - 0.5,
      );
      expect(
        Math.abs(cardRect.centerY - cardRect.viewportCenterY),
        "get-started card stays vertically centered in viewport",
      ).toBeLessThanOrEqual(1);
    });

    await test.step("CodexConfigWarningBanner paints above Settings layer and below win32 titlebar", async () => {
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          toastVisible: false,
          overlay: "codex-warning",
        });
      });
      await settle(page);

      const report = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit("[data-testid=codex-warning-dismiss]"),
      );
      expect(report.targetHit, `Codex warning dismiss hit-test (hit=${report.targetHitTag})`).toBe(true);
      const bannerTop = await page.locator("[data-testid=codex-warning-banner]").evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(bannerTop, "codex-config-warning-banner sits below win32 titlebar").toBeGreaterThanOrEqual(
        report.titlebarBottom + 8,
      );
    });

    await test.step("FullAccessWarningModal and SettingsConfirmModal paint above Settings layer and clear win32 titlebar", async () => {
      for (const [overlay, containerSelector, actionSelector] of [
        ["full-access-modal", "[data-testid=full-access-modal]", "[data-testid=full-access-confirm]"],
        ["settings-confirm-modal", "[data-testid=settings-confirm-modal]", "[data-testid=settings-confirm-ok]"],
      ] as const) {
        await page.evaluate((nextOverlay) => {
          window.appShellWorkbench!.configure({
            platform: "win32",
            settingsOpen: true,
            toastVisible: false,
            overlay: nextOverlay,
          });
        }, overlay);
        await settle(page);
        const report = await page.evaluate((sel) => window.appShellWorkbench!.checkOverlayHit(sel), actionSelector);
        expect(report.targetHit, `${overlay} primary action hit-test (hit=${report.targetHitTag})`).toBe(true);
        expect(report.titlebarHit, `${overlay} keeps win32 titlebar close button hit-testable`).toBe(true);
        const overlayTop = await page.locator(containerSelector).evaluate(
          (el) => el.getBoundingClientRect().top,
        );
        expect(overlayTop, `${overlay} starts below win32 titlebar`).toBeGreaterThanOrEqual(
          report.titlebarBottom - 0.5,
        );
      }
    });

    await test.step("JumpPalette and AppNoticeStack paint above Settings layer", async () => {
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "win32",
          settingsOpen: true,
          toastVisible: true,
          overlay: "jump-palette",
        });
      });
      await settle(page);

      const paletteReport = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit("[data-testid=jump-palette-close]"),
      );
      expect(paletteReport.targetHit, "JumpPalette close button hit-test").toBe(true);
      const paletteTop = await page.locator("[data-testid=jump-palette-overlay]").evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(paletteTop).toBeGreaterThanOrEqual(paletteReport.titlebarBottom - 0.5);

      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "darwin",
          settingsOpen: true,
          toastVisible: true,
          overlay: "none",
        });
      });
      await settle(page);

      const toastReport = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit(".app-toast-stack button"),
      );
      expect(toastReport.targetHit, "AppNoticeStack button hit-test over Settings layer").toBe(true);
    });
  });

  test("dark and light WCAG 2.2 AA + label-content-name-mismatch + landmarks pass on shell and Settings overlay", async ({ page }) => {
    await openWorkbench(page);
    await page.setViewportSize({ width: 1100, height: 760 });

    for (const theme of ["dark", "light"] as const) {
      await test.step(`shell (${theme})`, async () => {
        await page.evaluate((t) => {
          window.appShellWorkbench!.configure({
            platform: "darwin",
            theme: t,
            sidebarHidden: false,
            sidebarWidth: 280,
            contextRailMode: "pinned",
            settingsOpen: false,
            toastVisible: true,
            overlay: "none",
          });
        }, theme);
        await settle(page);

        const violations = await runAxeAudit(page);
        expect(
          violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })),
          `shell axe violations (${theme})`,
        ).toEqual([]);
      });

      await test.step(`Settings overlay with search results (${theme})`, async () => {
        await page.evaluate((t) => {
          window.appShellWorkbench!.configure({
            platform: "darwin",
            theme: t,
            settingsOpen: true,
            settingsSearchQuery: "dark",
            toastVisible: true,
            overlay: "none",
          });
        }, theme);
        await settle(page);

        const violations = await runAxeAudit(page, "[data-testid=settings-layer]");
        expect(
          violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })),
          `Settings overlay axe violations (${theme})`,
        ).toEqual([]);
      });
    }
  });

  test("mutation verification catches z-index inversion and narrow-shell overflow regressions", async ({ page }) => {
    await openWorkbench(page);
    await page.setViewportSize({ width: 1100, height: 760 });

    await test.step("mutant: lowering .select-listbox below .api-key-modal-overlay fails hit-test", async () => {
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "darwin",
          settingsOpen: true,
          overlay: "api-key-modal",
        });
        window.appShellWorkbench!.injectMutant(".select-listbox { z-index: 100 !important; }");
      });
      await settle(page);
      await page.locator("#fixture-api-key-provider").click();
      await expect(page.locator(".select-listbox")).toBeVisible();
      const report = await page.evaluate(() =>
        window.appShellWorkbench!.checkOverlayHit("#fixture-api-key-provider", {
          selectOptionSelector: ".select-listbox .select-option",
        }),
      );
      expect(report.selectOptionHit).toBe(false);
      await page.evaluate(() => window.appShellWorkbench!.injectMutant(null));
    });

    await test.step("mutant: unshrinkable settings field breaks narrow Settings overflow check", async () => {
      await page.setViewportSize({ width: 650, height: 720 });
      await page.evaluate(() => {
        window.appShellWorkbench!.configure({
          platform: "darwin",
          settingsOpen: true,
          settingsSearchQuery: "",
          overlay: "none",
        });
        window.appShellWorkbench!.injectMutant(".settings-stack { min-width: 700px !important; }");
      });
      await settle(page);
      const report = await page.evaluate(() => window.appShellWorkbench!.checkSettingsLayer());
      expect(report.violations.some((v) => v.invariant === "no-horizontal-overflow")).toBe(true);
      await page.evaluate(() => window.appShellWorkbench!.injectMutant(null));
    });
  });
});
