import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { label: "wide-1440", width: 1440, height: 900 },
  { label: "medium-900", width: 900, height: 760 },
  { label: "narrow-440", width: 440, height: 860 },
] as const;

for (const view of ["thread", "backlog"]) {
  test("failed Verify is reachable without intake rows in " + view, async ({ page }, testInfo) => {
    await page.goto("/factory-guided-setup.html?scene=verify-" + view);
    if (view === "backlog") await page.getByRole("tab", { name: /^Backlog/ }).click();
    const retry = page.getByRole("button", { name: "Retry Verify at aaaaaaaaaa" });
    for (const width of [440, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(retry).toBeVisible();
      await retry.focus();
      await expect(retry).toBeFocused();
      await retry.click({ trial: true });
      expect(await retry.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
      })).toBe(true);
      if (process.env.CAPTURE_VERIFY_RECOVERY === "1") {
        await page.screenshot({ path: testInfo.outputPath(view + "-" + width + ".png") });
      }
    }
    await retry.press("Enter");
    await expect(retry).toHaveCount(0);
  });
}

const SCENES = [
  "setup-track",
  "setup-remote",
  "fleet-stuck",
  "backlog-plan",
  "policy-remote",
  "policy-warm-worktrees",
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
const CAPTURE_PW377 = process.env.CAPTURE_PW377;
const CAPTURE_STEP2 = process.env.CAPTURE_FACTORY_STEP2;

for (const theme of ["light", "dark"]) {
  test(`Factory profile ownership and Settings return fit the 650px viewport in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 900 });
    const open = async (scene: string) => {
      await page.goto(`/factory-guided-setup.html?scene=${scene}&theme=${theme}`);
    };
    const fits = async (surface: string) => {
      const issues = await page.evaluate(async (name) => {
        await document.fonts.ready;
        await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        return window.guidedSetupInvariants!.checkGeometry(name);
      }, surface);
      expect(issues).toEqual([]);
    };

    await open("s1-first-use");
    await expect(page.getByRole("heading", { name: "Track a repository to start" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Track this project, Dormer" })).toBeInViewport({ ratio: 1 });
    await fits("first project");
    await page.getByTestId("factory-scope").click();
    await expect(page.getByRole("button", { name: /Dormer.*Untracked/ })).toBeVisible();

    await open("s1-owner-conflict");
    const conflict = page.getByTestId("factory-owner-conflict");
    await expect(conflict).toContainText("Owned by Studio Mac");
    const takeOver = conflict.getByRole("button", { name: "Make this Mac the owner" });
    await expect(takeOver).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Track this project, Dormer" })).toBeDisabled();
    await fits("owner conflict");
    await takeOver.click();
    await expect(conflict).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Track this project, Dormer" })).toBeEnabled();

    await open("s1-settings-return");
    const workflow = page.getByTestId("factory-setup-step-workflow");
    await expect(workflow.getByTestId("factory-workflow-tracking-receipt")).toContainText("Tracking Dormer");
    const todos = workflow.getByRole("switch", { name: "Watch To-dos" });
    await expect(todos).toBeChecked();
    await todos.click();
    await page.evaluate(() => window.returnFromTrackerSettings!());
    await expect(workflow.getByText(/Linear.*connected · back to step 2/)).toBeVisible();
    await expect(todos).toHaveAttribute("aria-checked", "false");
    await expect(workflow.getByRole("button", { name: "Save and preview a dry run" })).toBeInViewport({ ratio: 1 });
    await fits("Settings return");
  });
}

for (const theme of ["light", "dark"]) {
  for (const width of [1440, 650]) {
    test(`keeps the complete authority Save action in view at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/factory-guided-setup.html?scene=setup-open-pr&theme=${theme}&live=1`);
      const pane = page.getByTestId("factory-setup-step-authority");
      const save = pane.getByRole("button", { name: /^Save: Live, 2 at a time, asks before PRs/ });
      await expect(save).toBeInViewport({ ratio: 1 });
      const off = pane.getByRole("radio", { name: /^Off/ });
      await off.click();
      await off.press("ArrowRight");
      await expect(pane.getByRole("radio", { name: /^Observe/ })).toBeFocused();
      await expect(pane.getByRole("radio", { name: /^Observe/ })).toBeChecked();
      await off.click();
      const grants = pane.getByRole("table", { name: "What Factory may do" });
      await expect(grants.getByRole("row", { name: /Start ready items/ })).toContainText("Up to 2 at a time");
      await expect(grants.getByRole("row", { name: /Read PRs/ })).toContainText("Yes");
      await expect(grants.getByRole("row")).toHaveCount(6);
      expect(await grants.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await pane.locator("..").evaluate((node) => { node.scrollTop = node.scrollHeight; });
      await expect(save).toBeInViewport({ ratio: 1 });
    });
  }
}

for (const live of [false, true]) {
  test(`shares grant rows across Setup, Policy and Backlog with the loop ${live ? "Live" : "Paused"}`, async ({ page }) => {
    const grants = async (scene: string, selector: string) => {
      await page.goto(`/factory-guided-setup.html?scene=${scene}&parity=1&live=${live ? 1 : 0}`);
      const table = page.getByTestId(selector).getByRole("table", { name: "What Factory may do" });
      await expect(table.getByRole("row")).toHaveCount(6);
      return table.getByRole("row").allTextContents();
    };
    const setup = await grants("setup-open-pr", "factory-setup-step-authority");
    expect(await grants("policy-authority", "factory-authority-summary")).toEqual(setup);
    expect(await grants("backlog-plan", "factory-authority-compact")).toEqual(setup);
  });
}

test("renders just the runtime's first blocker and checks in dispatch order", async ({ page }) => {
  await page.goto("/factory-guided-setup.html?scene=backlog-plan&blocked=1&theme=light");
  const checks = page.getByRole("region", { name: "Delivery loop checks" });
  const blocker = checks.getByTestId("factory-dispatch-blocker");
  await expect(blocker).toHaveCount(1);
  await expect(blocker).toContainText("Not starting · Trackers in sync");
  await expect(blocker).toContainText("Linear read was unauthorized.");
  await expect(blocker.getByRole("button", { name: "Retry sync" })).toBeVisible();
  await expect(checks.getByRole("listitem")).toHaveText([
    "Delivery loopPassed", "Factory ownerPassed", "Trackers in syncFailed",
    "Refinery authorityNot checked yet", "Harness availableNot checked yet",
    "Ready workNot checked yet", "CapacityNot checked yet",
  ]);
});

test("keeps the Local-only dry-run heading and decisions readable at 650px", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 900 });
  await page.goto("/factory-guided-setup.html?scene=setup-local-preview&theme=dark");
  const plan = page.getByTestId("factory-dry-run-plan");
  await expect(plan.getByText(/Local only · no tracker/)).toBeVisible();
  await expect(plan.getByText("Would start", { exact: true }).first()).toBeVisible();
  await expect(plan.getByText("PwrAgent · ci.toml")).toBeVisible();
  await expect(plan.getByText("Independent /review at the head commit")).toBeVisible();
  expect(await plan.locator("header").evaluate((header) => {
    const heading = header.querySelector("h3")!.getBoundingClientRect();
    const metadata = header.querySelector("span")!.getBoundingClientRect();
    return heading.bottom <= metadata.top && header.scrollWidth <= header.clientWidth;
  })).toBe(true);
});

test.describe("Factory Guided Setup, Fleet Health & Stall Recovery renderer-layout", () => {
  test("PWR-377 authority and local delivery fit and remain keyboard accessible", async ({ page }) => {
    for (const theme of ["light", "dark"]) {
      for (const scene of ["setup-open-pr", "setup-local-delivery"]) {
        await page.setViewportSize({ width: 1200, height: 1000 });
        await page.goto(`/factory-guided-setup.html?scene=${scene}&theme=${theme}`);
        const panel = page.getByTestId(scene === "setup-open-pr" ? "factory-setup-step-authority" : "factory-setup-step-workflow");
        await expect(panel).toBeVisible();
        if (CAPTURE_PW377) {
          await mkdir(PR_SHOT_DIR, { recursive: true });
          await panel.screenshot({ path: resolve(PR_SHOT_DIR, `pwr377-${CAPTURE_PW377}-${scene}-${theme}.png`) });
        }
        if (CAPTURE_PW377 === "before") continue;
        await page.setViewportSize({ width: 650, height: 1080 });
        if (scene === "setup-open-pr") {
          const group = panel.getByRole("radiogroup", { name: "Open PR authority" });
          const ask = group.getByRole("radio", { name: "Asks you first" });
          await expect(ask).toBeVisible();
          await ask.press("ArrowRight");
          await expect(group.getByRole("radio", { name: "Auto (Draft PR)" })).toBeFocused();
          await expect(group.getByRole("radio", { name: "Auto (Draft PR)" })).toHaveAttribute("aria-checked", "true");
        } else {
          await expect(panel.getByRole("list", { name: "Local delivery steps" }).getByText("/review")).toBeVisible();
          await expect(panel.getByText("pnpm test")).toBeVisible();
        }
        expect(await page.evaluate(() => window.guidedSetupInvariants!.checkGeometry("pwr377"))).toEqual([]);
      }
    }
  });

  test("local delivery Step 2 keeps Intake on screen with a one-row pipeline and no raw Git refs", async ({ page }) => {
    for (const theme of ["light", "dark"]) {
      for (const vp of [{ width: 1440, height: 900 }, { width: 1000, height: 700 }]) {
        await page.setViewportSize(vp);
        await page.goto(`/factory-guided-setup.html?scene=setup-local-delivery&theme=${theme}`);
        const panel = page.getByTestId("factory-setup-step-workflow");
        await expect(panel).toBeVisible();
        if (CAPTURE_STEP2 && vp.width === 1440) {
          await mkdir(PR_SHOT_DIR, { recursive: true });
          await page.getByTestId("factory-window").screenshot({
            path: resolve(PR_SHOT_DIR, `factory-step2-${CAPTURE_STEP2}-${theme}.png`),
          });
        }
        if (CAPTURE_STEP2 === "before") continue;
        const factoryWindow = page.getByTestId("factory-window");
        await expect(factoryWindow).not.toContainText(/refs\/(?:heads|remotes)\//);
        await expect(panel).toContainText("Rebase onto main");
        await expect(page.getByRole("button", { name: /Choose workflow and intake/ })).toContainText("Workflow and sources");
        await expect(panel).not.toContainText("Linear lists unavailable");
        await expect(panel.getByRole("group", { name: "Linear intake scope" })).toHaveCount(0);
        await expect(panel.getByTestId("factory-intake-unconnected")).toContainText("Linear isn't connected.");
        const geometry = await panel.evaluate((root) => {
          const rect = (el: Element | null) => el?.getBoundingClientRect();
          const steps = [...root.querySelectorAll(".factory-local-chain > li")].map((li) => li.getBoundingClientRect());
          const footer = rect(root.querySelector('[data-testid="factory-intake-unconnected"]'));
          return {
            rowTops: [...new Set(steps.map((step) => Math.round(step.top)))],
            intakeRowBottom: rect(root.querySelector(".factory-intake-source"))?.bottom ?? Infinity,
            footerBottom: footer?.bottom ?? Infinity,
            viewportHeight: window.innerHeight,
            pool: rect(root.querySelector(".factory-setup-pool")),
            intake: rect(root.querySelector(".factory-intake-sources")),
            chain: rect(root.querySelector(".factory-local-chain")),
          };
        });
        expect(geometry.rowTops, "the delivery pipeline wraps").toHaveLength(1);
        expect(geometry.intakeRowBottom, "the first intake source is below the fold").toBeLessThanOrEqual(geometry.viewportHeight);
        if (vp.width === 1440) expect(geometry.footerBottom).toBeLessThanOrEqual(geometry.viewportHeight);
        for (const box of [geometry.pool, geometry.chain]) {
          expect(Math.abs(box!.left - geometry.intake!.left)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(box!.right - geometry.intake!.right)).toBeLessThanOrEqual(0.5);
        }
        expect(await page.evaluate(() => window.guidedSetupInvariants!.checkGeometry("local-delivery"))).toEqual([]);
      }
    }
  });

  test("a long local base branch wraps inside the delivery strip instead of overflowing it", async ({ page }) => {
    const branch = "release/2026-q4/factory-delivery-train/very-long-integration-branch-for-local-landing";
    for (const width of [1000, 650, 440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `/factory-guided-setup.html?scene=setup-local-delivery&theme=dark&localBase=${encodeURIComponent(`refs/remotes/origin/${branch}`)}`,
      );
      const strip = page.getByRole("list", { name: "Local delivery steps" });
      await expect(strip).toContainText(`Rebase onto ${branch}`);
      const geometry = await strip.evaluate((list) => {
        const box = list.getBoundingClientRect();
        const style = getComputedStyle(list);
        const contentRight = box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
        const contentLeft = box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
        const items = [...list.querySelectorAll(":scope > li, :scope > li *")].map((el) => el.getBoundingClientRect())
          .filter((rect) => rect.width > 0);
        const pane = list.closest('[data-testid="factory-setup-step-workflow"]')!.getBoundingClientRect();
        return {
          overflow: list.scrollWidth - list.clientWidth,
          outside: items.filter((rect) => rect.right > contentRight + 0.5 || rect.left < contentLeft - 0.5).length,
          stripRight: box.right,
          paneRight: pane.right,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(geometry.overflow, `strip scrolls horizontally at ${width}px`).toBeLessThanOrEqual(0);
      expect(geometry.outside, `strip text leaves the strip at ${width}px`).toBe(0);
      expect(geometry.stripRight, `strip leaves the step pane at ${width}px`).toBeLessThanOrEqual(geometry.paneRight + 0.5);
      expect(geometry.pageOverflow, `page scrolls horizontally at ${width}px`).toBeLessThanOrEqual(0);
      expect(await page.evaluate(() => window.guidedSetupInvariants!.checkGeometry("local-delivery-long-branch"))).toEqual([]);
    }
  });

  test("PWR-377 local landing shows four proof tiles and both landing methods", async ({ page }) => {
    for (const theme of ["light", "dark"]) {
      for (const width of [1200, 650]) {
        await page.setViewportSize({ width, height: 950 });
        await page.goto(`/factory-guided-setup.html?scene=local-landing&theme=${theme}`);
        const drawer = page.getByTestId("factory-local-drawer");
        await expect(drawer.getByTestId("factory-local-proof").locator(".factory-proof-tile")).toHaveCount(4);
        await expect(drawer.getByRole("button", { name: "Squash merge into main" })).toBeEnabled();
        if (CAPTURE_PW377 === "after" && width === 1200) {
          await mkdir(PR_SHOT_DIR, { recursive: true });
          await drawer.screenshot({ path: resolve(PR_SHOT_DIR, `pwr377-after-local-landing-${theme}.png`) });
        }
        const method = drawer.getByRole("radiogroup", { name: "Local landing method" });
        await method.getByRole("radio", { name: "Squash merge" }).press("ArrowRight");
        await expect(method.getByRole("radio", { name: "Fast-forward" })).toBeFocused();
        await expect(drawer.getByRole("button", { name: "Fast-forward main" })).toBeEnabled();
      }
    }
  });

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
      await page.evaluate(() => document.fonts.ready);

      // Measure toolbar vertical & horizontal stability while toggling read-health partial <-> ok <-> partial.
      const measureToolbar = () => page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="factory-viewbar"]')!;
        const left = bar.querySelector<HTMLElement>(".factory-viewbar__left")!;
        const right = bar.querySelector<HTMLElement>(".factory-viewbar__right")!;
        const fleet = document.querySelector<HTMLElement>('[data-testid="factory-fleet-health"]')!;
        const tabs = document.querySelector<HTMLElement>(".factory-segmented")!;
        const refresh = document.querySelector<HTMLElement>(".factory-refresh-btn")!;
        const barRect = bar.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        const fleetRect = fleet.getBoundingClientRect();
        const tabsRect = tabs.getBoundingClientRect();
        const refreshRect = refresh.getBoundingClientRect();
        const leftOverlapsRight = [...left.querySelectorAll<HTMLElement>("button")].some((btn) => {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const horizOverlap = r.right > rightRect.left + 0.5 && r.left < rightRect.right - 0.5;
          const vertOverlap = r.bottom > rightRect.top + 0.5 && r.top < rightRect.bottom - 0.5;
          return horizOverlap && vertOverlap;
        });
        return {
          barHeight: barRect.height,
          tabsLeft: tabsRect.left,
          fleetLeft: fleetRect.left,
          fleetRight: fleetRect.right,
          fleetTop: fleetRect.top,
          refreshLeft: refreshRect.left,
          leftOverlapsRight,
        };
      });

      const before = await measureToolbar();
      expect(before.leftOverlapsRight, `left toolbar buttons overlap right health strip at ${vp.label}`).toBe(false);

      await page.getByTestId("toggle-read-health").click();
      const mid = await measureToolbar();

      await page.getByTestId("toggle-read-health").click();
      const after = await measureToolbar();

      expect(Math.abs(mid.barHeight - before.barHeight), `viewbar height shift at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(after.barHeight - before.barHeight), `viewbar height return at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(mid.tabsLeft - before.tabsLeft), `center tabs x shift at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(after.tabsLeft - before.tabsLeft), `center tabs x return at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(mid.fleetLeft - before.fleetLeft), `fleet control x shift (partial->ok) at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(mid.fleetRight - before.fleetRight), `fleet control right shift (partial->ok) at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(mid.fleetTop - before.fleetTop), `fleet control y shift (partial->ok) at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(after.fleetLeft - before.fleetLeft), `fleet control x shift (ok->partial) at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(after.fleetTop - before.fleetTop), `fleet control y shift (ok->partial) at ${vp.label}`).toBeLessThanOrEqual(1);
      expect(Math.abs(mid.refreshLeft - before.refreshLeft), `refresh button x shift at ${vp.label}`).toBeLessThanOrEqual(1);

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

test("warm worktree purge is keyboard reachable and restores focus on cancel", async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 810 });
  await page.goto("/factory-guided-setup.html?scene=policy-warm-worktrees&theme=dark&poolDialog=1");
  const slideover = page.getByRole("dialog", { name: "Factory" });
  const pool = page.getByTestId("factory-worktree-pool-section");
  const menu = pool.getByRole("button", { name: "Worktree pool actions", exact: true });
  await menu.focus();
  await page.keyboard.press("Enter");
  await pool.getByRole("menuitem", { name: "Purge…", exact: true }).click();
  await expect(pool.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(slideover).toBeVisible();
  await expect(menu).toBeFocused();
  await expect(pool.getByRole("list", { name: "Warm worktree slots" }).getByRole("listitem")).toHaveCount(4);
  await page.keyboard.press("Escape");
  await expect(slideover).toHaveCount(0);
});

test("Autopilot can override a repository-sourced worktree pool size", async ({ page }) => {
  await page.goto("/factory-guided-setup.html?scene=policy-warm-worktrees&repoPool=1");
  const pool = page.getByTestId("factory-worktree-pool-section");
  await expect(pool.getByText("Repo .pwragent/FACTORY.md", { exact: true })).toBeVisible();
  await pool.getByRole("button", { name: "Fewer warm worktrees" }).click();
  await expect(pool.getByRole("group", { name: "Warm worktree pool size" })).toContainText("3");
  await expect(pool.getByText("Profile", { exact: true })).toBeVisible();
});

test("a rejected pool purge keeps keyboard focus in the confirmation", async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 810 });
  await page.goto("/factory-guided-setup.html?scene=policy-warm-worktrees&failPool=1&poolDialog=1");
  const pool = page.getByTestId("factory-worktree-pool-section");
  await pool.getByRole("button", { name: "Worktree pool actions", exact: true }).click();
  await pool.getByRole("menuitem", { name: "Purge…", exact: true }).click();
  const cancel = pool.getByRole("button", { name: "Cancel", exact: true });
  const purge = pool.getByRole("button", { name: "Purge worktrees", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(purge).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(purge).toBeDisabled();
  await expect(cancel).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:finish-factory-purge")));
  await expect(pool.getByRole("alert")).toHaveText("Factory owner is unavailable.");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(purge).toBeFocused();
});

test("Dry-run plan and Go-live tracker link labels keep secondary resting color and transition to primary on hover", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/factory-guided-setup.html?scene=backlog-plan&theme=dark");

  const tokens = await page.evaluate(() => {
    const measure = (token: string) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${token})`;
      document.body.appendChild(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    };
    return {
      primary: measure("--text-primary"),
      secondary: measure("--text-secondary"),
      muted: measure("--text-muted"),
    };
  });

  // Dry-run plan tracker link transitions from --text-secondary to --text-primary on hover.
  const planLink = page.locator(".factory-plan__ref.factory-tracker-link").first();
  await expect(planLink).toBeVisible();
  expect(await planLink.evaluate((el) => getComputedStyle(el).color)).toBe(tokens.secondary);
  await planLink.hover();
  await expect.poll(async () => planLink.evaluate((el) => getComputedStyle(el).color)).toBe(tokens.primary);

  // Go-live dialog tracker link label must NOT be stuck at --text-muted and must transition to --text-primary on hover.
  await page.getByRole("button", { name: /^Go live/i }).click();
  const goliveLink = page.locator(".factory-golive__ref.factory-tracker-link").first();
  await expect(goliveLink).toBeVisible();
  const goliveLabel = goliveLink.locator(".factory-tracker-link__label");
  expect(await goliveLabel.evaluate((el) => getComputedStyle(el).color)).toBe(tokens.secondary);
  expect(await goliveLabel.evaluate((el) => getComputedStyle(el).color)).not.toBe(tokens.muted);
  await goliveLink.hover();
  await expect.poll(async () => goliveLabel.evaluate((el) => getComputedStyle(el).color)).toBe(tokens.primary);
});

test("capture Factory worktree pool before and after", async ({ page }) => {
  test.skip(!CAPTURE_SHOTS, "Screenshots are requested explicitly.");
  await mkdir(PR_SHOT_DIR, { recursive: true });
  await page.setViewportSize({ width: 568, height: 1740 });
  for (const theme of ["light", "dark"]) {
    for (const [scene, label] of [["policy-before-worktrees", "before"], ["policy-warm-worktrees", "after"]]) {
      await page.goto(`/factory-guided-setup.html?scene=${scene}&theme=${theme}`);
      const section = page.getByTestId("factory-placement-isolation-section");
      await expect(section).toBeVisible();
      await expect(page.getByTestId("factory-worktree-pool-section")).toHaveCount(label === "after" ? 1 : 0);
      await section.screenshot({ path: resolve(PR_SHOT_DIR, `pwr-379-${label}-${theme}.png`) });
    }
  }
});

test("Verify environment keeps repository setup distinct from the suggested YAML", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 800 });
  for (const theme of ["light", "dark"]) {
    for (const state of ["default", "ready", "missing"]) {
      await page.goto("/factory-placement.html?surface=policy&variant=fail-closed&theme=" + theme + "&verify=" + state);
      await page.getByRole("navigation", { name: "Autopilot sections" }).getByRole("button", { name: "Verify" }).click();
      const section = page.getByRole("region", { name: "Verify environment" });
      await expect(section).toContainText(state === "missing" ? "Verify is on hold"
        : state === "ready" ? "PwrAgent · ci.toml" : "Owner tools");
      if (state === "default") {
        await section.locator("summary").click();
        await section.getByLabel("Environment for YAML").click();
        await page.getByRole("option", { name: "linux.toml" }).click();
        await expect(section).toContainText('environment: "linux"');
        await expect(section).toContainText("Owner tools");
      }
      await expect(section).toContainText("trunk");
      await section.evaluate(element => element.scrollIntoView({ block: "center" }));
      await page.evaluate(() => document.fonts.ready);
      expect(await section.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      if (CAPTURE_SHOTS) {
        await mkdir(PR_SHOT_DIR, { recursive: true });
        await page.screenshot({ path: resolve(PR_SHOT_DIR, "verify-" + theme + "-" + state + ".png") });
      }
    }
  }
});
