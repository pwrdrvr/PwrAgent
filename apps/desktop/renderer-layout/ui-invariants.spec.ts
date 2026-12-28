import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator } from "@playwright/test";
import { runAxeAudit, wcagWithExtraRules } from "./axe-audit";
import type { FaultInjectionKind, WorkbenchConfig } from "./ui-invariants-workbench-fixture";

const VIEWPORT_MATRIX: ReadonlyArray<{
  label: string;
  width: number;
  height: number;
  sidebarWidth: number;
  sidebarHidden?: boolean;
}> = [
  { label: "narrow-650-focused", width: 650, height: 720, sidebarWidth: 210, sidebarHidden: true },
  { label: "compact-900", width: 900, height: 760, sidebarWidth: 240, sidebarHidden: false },
  { label: "standard-1200", width: 1200, height: 840, sidebarWidth: 260, sidebarHidden: false },
  { label: "wide-1440", width: 1440, height: 900, sidebarWidth: 280, sidebarHidden: false },
];

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

test.describe("Geometric & interaction UI invariants workbench", () => {
  test("long effort and access labels fit their segments without clipping", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    for (const width of [650, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
        theme: "dark", composerMode: "launchpad", daybreakCatalog: true, sidebarHidden: true,
      }));
      const pill = page.getByTestId("composer-model-settings");
      for (const trigger of [pill, page.locator(".access-picker__trigger")]) {
        await trigger.click();
        const ticks = page.locator(".stepped-bar__tick:visible");
        await expect(ticks.first()).toBeVisible();
        // Substitute translated display text without changing the provider's values.
        const label = trigger === pill ? "Außergewöhnlich" : "Standardeinstellungen der Anwendung";
        await ticks.evaluateAll(async (nodes, longLabel) => {
          nodes.forEach((node, i) => { node.textContent = i % 2 ? "Très élevé" : longLabel; });
          await document.fonts.ready;
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }, label);
        expect(await ticks.count()).toBeGreaterThan(1);
        const clipped = await ticks.evaluateAll((nodes) => nodes
          .filter((node) => !node.clientWidth || !node.clientHeight
            || node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)
          .map((node) => node.textContent));
        expect(clipped, `clipped level labels at ${width}px`).toEqual([]);
        if (trigger === pill) {
          await ticks.nth(3).click();
          await expect(pill).toHaveAttribute("data-effort", "xhigh");
        }
        await page.keyboard.press("Escape");
      }
    }
  });

  test("each Astra effort label selects the same level as its segment", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
      theme: "dark", composerMode: "launchpad", daybreakCatalog: true, sidebarHidden: true,
    }));
    const pill = page.getByTestId("composer-model-settings");
    await pill.click();
    const bar = page.getByTestId("composer-model-settings-panel").locator(".model-settings__effort-bar");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const labels = await bar.locator(".stepped-bar__tick").allTextContents();
    expect(labels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    for (const label of labels) {
      await bar.getByText(label, { exact: true }).click();
      await expect(pill).toHaveAttribute("data-effort", label);
      await expect(bar.getByRole("slider")).toHaveAttribute("aria-valuetext", label);
    }
  });

  test("a remote mouse-up keeps the previewed effort and requests confirmation for Full Access", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
      theme: "dark", composerMode: "launchpad", daybreakCatalog: true, sidebarHidden: true,
    }));
    const pill = page.getByTestId("composer-model-settings");
    await pill.click();
    const bar = page.getByTestId("composer-model-settings-panel").locator(".model-settings__effort-bar");
    await bar.locator('[data-effort="low"]').click();
    await expect(pill).toHaveAttribute("data-effort", "low");
    // Deliver a release at the origin without dragging there. Let Chromium
    // handle pointer capture and retarget the release to the slider.
    const cdp = await page.context().newCDPSession(page);
    const remoteClick = async (stop: Locator, preview: string) => {
      await expect(stop).toBeVisible();
      const box = (await stop.boundingBox())!;
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed", button: "left", buttons: 1, clickCount: 1,
        x: box.x + box.width / 2, y: box.y + box.height / 2,
      });
      await expect(page.locator(".stepped-bar__tick.is-on")).toHaveText(preview);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, x: 0, y: 0,
      });
    };
    await remoteClick(bar.locator('[data-effort="high"]'), "high");
    await expect(pill).toHaveAttribute("data-effort", "high");
    await page.keyboard.press("Escape");
    const access = page.locator(".access-picker__trigger");
    await access.click();
    await remoteClick(page.locator('[data-access="full-access"]'), "Full");
    await expect(page.getByRole("button", { name: "Allow Full Access" })).toBeVisible();
    await expect(access).toHaveAttribute("data-value", "default");
  });

  test("Daybreak keeps eligible older models reachable and makes a change to Standard reversible", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    for (const width of [650, 1200]) {
      await page.setViewportSize({ width, height: 760 });
      await page.evaluate((theme) => window.uiInvariantsWorkbench!.mount({
        theme, composerMode: "launchpad", daybreakCatalog: true, sidebarHidden: true,
      }), width === 650 ? "dark" as const : "light" as const);
      const pill = page.getByTestId("composer-model-settings");
      await pill.click();
      const panel = page.getByTestId("composer-model-settings-panel");
      const grid = panel.locator(".model-settings__grid");
      const row = panel.locator(".model-settings__toggles");
      const blue = panel.getByRole("button", { name: "Daybreak Blue", exact: true });
      const checkCompact = async () => {
        // The 320px grid, the search field over it (36px) and the panel's frame.
        expect(Math.round((await panel.boundingBox())!.height)).toBe(403);
        await expect(grid).toHaveCSS("height", "320px");
        await expect(row).toHaveCSS("height", "30px");
        await expect(panel).toBeInViewport({ ratio: 1 });
        const hint = panel.getByRole("status");
        if (await hint.count()) expect((await hint.boundingBox())!.height).toBeLessThanOrEqual(20);
      };
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await checkCompact();
      await expect(blue).toHaveCount(0);
      await panel.getByRole("button", { name: /Other/ }).click();
      await panel.getByRole("option", { name: /GPT-6-Sol/ }).click();
      await expect(blue).toHaveAttribute("aria-pressed", "false");
      await blue.click();
      await checkCompact();
      await expect(pill).toHaveAccessibleName(/GPT-6-Sol.*Daybreak Blue on/);
      await expect(blue).toHaveAttribute("aria-pressed", "true");
      const bolts = panel.getByRole("group", { name: "Speed" });
      const fast = bolts.getByRole("button", { name: "Fast", exact: true });
      const ultra = bolts.getByRole("button", { name: "Ultrafast" });
      await fast.click();
      await expect(fast).toHaveAttribute("aria-pressed", "true");
      await ultra.click();
      await expect(fast).toHaveAttribute("aria-pressed", "false");
      await expect(ultra).toHaveAttribute("aria-pressed", "true");
      await ultra.click();
      await expect(ultra).toHaveAttribute("aria-pressed", "false");
      const axe = await runAxeAudit(page, ".model-settings__panel");
      expect(axe.violations.map((v) => v.id)).toEqual([]);
      await expect(panel.getByRole("option", { name: /GPT-6-Sol/ })).toHaveAttribute("aria-selected", "true");
      await expect(panel).toBeInViewport({ ratio: 1 });
      expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await panel.getByRole("option", { name: /GPT-6.3-Astra/ }).click();
      await expect(panel.getByRole("status")).toContainText("Daybreak Blue off");
      await checkCompact();
      await expect(pill).not.toContainText("Blue");
      await expect(blue).toHaveCount(0);
      await panel.getByRole("button", { name: "Undo" }).click();
      await expect(pill).toHaveAccessibleName(/GPT-6-Sol.*Daybreak Blue on/);
      await panel.getByRole("button", { name: /Use AI Providers default/ }).click();
      await expect(panel.getByRole("status")).toContainText("Daybreak Blue off");
      await checkCompact();
      await panel.getByRole("button", { name: "Undo" }).click();
      await expect(pill).toHaveAccessibleName(/GPT-6-Sol.*Daybreak Blue on/);
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
      await expect(pill).toBeFocused();
    }
  });

  test("the provider rail keeps every name on one line, dims one that cannot run in place, and names a cut one in its tooltip", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    for (const theme of ["dark", "light"] as const) {
      await page.setViewportSize({ width: 900, height: 760 });
      await page.evaluate((theme) => window.uiInvariantsWorkbench!.mount({
        theme, composerMode: "launchpad", namedProviders: true, sidebarHidden: true,
      }), theme);
      await page.getByTestId("composer-model-settings").click();
      const panel = page.getByTestId("composer-model-settings-panel");
      const rail = panel.locator(".model-settings__rail");
      await expect(rail.getByRole("button", { name: "Unavailable" })).toHaveCount(0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const rows = await rail.locator(".model-settings__option").evaluateAll((nodes) =>
        nodes.map((node) => {
          const label = node.querySelector<HTMLElement>(".model-settings__option-label")!;
          const lineHeight = parseFloat(getComputedStyle(label).lineHeight);
          return {
            name: label.textContent,
            lines: Math.round(label.getBoundingClientRect().height / lineHeight),
            cut: label.scrollWidth > label.clientWidth,
            tooltip: node.getAttribute("data-tooltip"),
            color: getComputedStyle(node).color,
          };
        }));
      expect(rows.map((row) => row.name)).toEqual([
        "OpenAI", "Workstation llama.cpp Qwen3 Coder", "Flint", "Lab Inference Cluster East", "Claude",
      ]);
      // A wrapped name broke mid-word ("Unavailabl" over "e") and a long one
      // took three lines.
      for (const row of rows) expect(row, row.name ?? "").toMatchObject({ lines: 1 });
      // A provider that cannot run keeps its place, drawn in the muted color.
      const color = (name: string) => rows.find((row) => row.name === name)!.color;
      const muted = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--text-muted)";
        document.querySelector(".model-settings__panel")!.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      });
      expect([color("Flint"), color("Lab Inference Cluster East")]).toEqual([muted, muted]);
      expect(color("Workstation llama.cpp Qwen3 Coder")).not.toBe(muted);
      for (const row of rows.filter((row) => row.cut)) {
        expect(row.tooltip, row.name ?? "").toMatch(new RegExp(`^${row.name} — `));
      }
      expect(rows.filter((row) => row.cut).map((row) => row.name)).toContain("Workstation llama.cpp Qwen3 Coder");
      // A name shown whole is not repeated in its tooltip, which says why.
      expect(rows.find((row) => row.name === "Flint")!.tooltip).toMatch(/^Runs on Codex · offline\. Flint did not answer/);
      const axe = await runAxeAudit(page, ".model-settings__panel");
      expect(axe.violations.map((v) => v.id)).toEqual([]);
      await page.keyboard.press("Escape");
    }
  });

  test("Daybreak stays hidden without enrollment and retired models have neutral guidance", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    for (const state of ["alias", "locked"] as const) {
      await page.evaluate((daybreakCatalog) => window.uiInvariantsWorkbench!.mount({
        daybreakCatalog, composerMode: "launchpad", sidebarHidden: true,
      }), state);
      await page.getByTestId("composer-model-settings").click();
      const panel = page.getByTestId("composer-model-settings-panel");
      const hint = panel.getByRole("status");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await expect(hint).toHaveCount(0);
      if (state === "locked") {
        await expect(panel.locator("[data-program], .model-settings__access-tag")).toHaveCount(0);
        expect(await panel.innerHTML()).not.toMatch(/daybreak|cyber|trusted access|enroll/i);
        const fast = panel.getByRole("button", { name: "Fast", exact: true });
        await fast.press("Enter");
        await expect(fast).toBeFocused();
        await expect(fast).toHaveAttribute("aria-pressed", "false");
        await expect(fast).toHaveAttribute("data-tooltip", "Fast mode is off in Settings → Models.");
      }
    }
  });

  test("a refused Daybreak choice explains itself in one compact row", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    const notice = page.locator(".composer__access-notice");
    for (const width of [650, 1440]) {
      await page.setViewportSize({ width, height: 760 });
      for (const [savedAccess, label] of [["refusedHeld", "Turn off Daybreak Blue"], ["refused", "Dismiss"]] as const) {
        await page.evaluate((state) => window.uiInvariantsWorkbench!.mount({
          savedAccess: state, composerMode: "thread", sidebarHidden: true,
        }), savedAccess);
        const action = notice.getByRole("button", { name: label });
        await expect(action).toBeVisible();
        const [row, button] = [(await notice.boundingBox())!, (await action.boundingBox())!];
        // The action used to stretch across the whole composer.
        expect(button.width).toBeLessThan(row.width / 2);
        expect(row.height).toBeLessThan(90);
        expect(button.x + button.width).toBeLessThanOrEqual(row.x + row.width);
      }
    }
    await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
      savedAccess: "unconfirmed", composerMode: "thread", sidebarHidden: true,
    }));
    await expect(page.getByTestId("composer-model-settings")).toHaveAccessibleName(/Daybreak Blue on/);
    await expect(notice).toHaveCount(0);
  });

  test("universal layout, overflow, hit-test, and layout-box laws hold across 650px-1440px", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const viewport of VIEWPORT_MATRIX) {
      await test.step(`${viewport.label} (${viewport.width}x${viewport.height})`, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        const config: Partial<WorkbenchConfig> = {
          theme: viewport.width === 900 ? "light" : "dark",
          density: viewport.width <= 900 ? "minimal" : "compact",
          sidebarWidth: viewport.sidebarWidth,
          sidebarHidden: viewport.sidebarHidden ?? false,
          lens: "directories",
          composerMode: "launchpad",
        };
        await page.evaluate((cfg) => window.uiInvariantsWorkbench!.mount(cfg), config);
        expect(pageErrors, "no uncaught page errors during mount").toEqual([]);

        // Expand the top work-phase group and pin its sticky header inside the
        // scrollport while staying well above the bottom so both sticky headers
        // and the jump-to-latest floating button are exercised regardless of OS font metrics.
        await page.getByRole("button", { name: "Previous work" }).first().click();
        // Move the pointer off the transcript before scrolling so an answer row
        // cannot slide under the resting cursor mid-opacity-transition.
        await page.mouse.move(0, 0);
        const pinned = await page.evaluate(() => window.uiInvariantsWorkbench!.pinExpandedStickyHeader());
        expect(pinned.ok, "found and pinned expanded work-phase sticky header").toBe(true);
        expect(pinned.distanceFromBottom, "kept jump-to-latest button visible").toBeGreaterThan(120);

        const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
        expect(pageErrors).toEqual([]);
        expect(result.stats.checkedControls, "checked interactive controls").toBeGreaterThan(6);
        expect(result.stats.hitTestedControls, "hit-tested visible controls").toBeGreaterThan(4);
        expect(result.stats.hiddenActionRowsChecked, "checked opacity-0 hover-reveal action rows").toBeGreaterThan(0);
        expect(result.stats.stickyHeadersChecked, "checked expanded sticky headers").toBeGreaterThan(0);
        expect(result.stats.floatingChromeChecked, "checked floating jump-to-latest button").toBeGreaterThan(0);
        expect(result.violations, `Violations at ${viewport.label}`).toEqual([]);
      });
    }
  });

  test("scroll-anchor stability holds during live appends while scrolled up across viewports (#5115)", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const width of [650, 1200] as const) {
      await test.step(`live appends at ${width}px`, async () => {
        await page.setViewportSize({ width, height: 720 });
        await page.evaluate(
          (opts) => window.uiInvariantsWorkbench!.mount(opts),
          { sidebarWidth: width <= 650 ? 210 : 260, sidebarHidden: width <= 650, composerMode: "thread" as const },
        );

        const before = await page.evaluate(() => window.uiInvariantsWorkbench!.scrollTranscriptToFraction(0.3));
        expect(before.distanceFromBottom, "scrolled meaningfully away from bottom").toBeGreaterThan(120);
        expect(before.anchorKey, "captured an anchored transcript entry").not.toBeNull();

        for (let i = 0; i < 4; i += 1) {
          await page.evaluate((idx) => window.uiInvariantsWorkbench!.appendLiveMessage(idx), i);
          const check = await page.evaluate(
            (snap) => window.uiInvariantsWorkbench!.checkTranscriptAnchorDelta(snap),
            before,
          );
          expect(check.violations, `Scroll jump after append #${i} at ${width}px`).toEqual([]);
        }
      });
    }
    expect(pageErrors).toEqual([]);
  });

  test("composer popovers (Access, Model settings, Project, Environment, Thread options) hold bounds, overflow, hit-tests, dismissal, and focus restoration across 650px and 1200px (#5106, #5153)", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    const popovers = [
      {
        label: "Access",
        triggerName: /^Access:/,
        panelSelector: '[role="dialog"][aria-label="Access"]',
      },
      {
        label: "Model settings",
        triggerName: /Model settings/i,
        panelSelector: '[role="dialog"][aria-label="Model settings"]',
      },
      {
        label: "Project",
        triggerName: /^Project:/,
        panelSelector: '[role="dialog"][aria-label="Project picker"]',
      },
      {
        label: "Environment",
        triggerName: /^Environment:/,
        panelSelector: '.composer-dropdown__menu',
      },
      {
        label: "Thread options",
        triggerName: /^Thread options/,
        panelSelector: '[role="menu"][aria-label="Thread options"]',
      },
    ];

    for (const width of [650, 1200] as const) {
      await page.setViewportSize({ width, height: 760 });
      await page.evaluate(
        (opts) => window.uiInvariantsWorkbench!.mount(opts),
        { sidebarWidth: width <= 650 ? 210 : 260, sidebarHidden: width <= 650, composerMode: "launchpad" as const },
      );

      for (const spec of popovers) {
        await test.step(`${spec.label} popover at ${width}px`, async () => {
          const trigger = page.getByRole("button", { name: spec.triggerName }).first();
          const panel = page.locator(spec.panelSelector);

          // 1. Open and check viewport bounds, horizontal overflow, and interactive hit-tests.
          await trigger.click();
          await expect(panel).toBeVisible();
          const check = await page.evaluate(
            ({ selector, surface }) => window.uiInvariantsWorkbench!.checkPopoverInvariants(selector, surface),
            { selector: spec.panelSelector, surface: `composer-popover:${spec.label}` },
          );
          expect(check.found, `${spec.label} popover found at ${width}px`).toBe(true);
          expect(check.hitTestedControls, `${spec.label} hit-tested controls at ${width}px`).toBeGreaterThan(0);
          expect(check.violations, `${spec.label} violations at ${width}px`).toEqual([]);

          if (width === 1200) {
            const wcag = await new AxeBuilder({ page })
              .include(spec.panelSelector)
              .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
              .analyze();
            const a11ySummary = wcag.violations.map((v) => ({
              id: v.id,
              impact: v.impact,
              targets: v.nodes.map((n) => n.target.join(" ")),
            }));
            expect(a11ySummary, `${spec.label} popover WCAG 2.2 AA violations`).toEqual([]);
          }

          // 2. Outside pointer click dismisses cleanly.
          await page.mouse.click(20, 20);
          await expect(panel).toHaveCount(0);

          // 3. Reopen via keyboard and Escape restores focus to trigger.
          await trigger.focus();
          await page.keyboard.press("Enter");
          await expect(panel).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(panel).toHaveCount(0);
          await expect(trigger).toBeFocused();
        });
      }
    }
    expect(pageErrors).toEqual([]);
  });

  test("composer state transitions (@ project pick, /review panel, docked MCPs panel, dictation band) hold geometry, hit-tests, and WCAG 2.2 AA (#5182, #5139)", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    // 1. Real @ project pick -> Referenced folders row (#5182) across 650px and 1200px.
    for (const width of [650, 1200] as const) {
      await test.step(`@ project pick -> Referenced folders row at ${width}px`, async () => {
        await page.setViewportSize({ width, height: 760 });
        await page.evaluate(
          (opts) => window.uiInvariantsWorkbench!.mount(opts),
          { sidebarWidth: width <= 650 ? 210 : 260, sidebarHidden: width <= 650, composerMode: "launchpad" as const },
        );
        const composer = page.locator("form.composer");
        const textbox = composer.getByRole("textbox").first();
        await textbox.click();
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("second line @");
        const projects = composer.getByRole("listbox", { name: "Projects and instances", exact: true });
        await expect(projects).toBeVisible();
        const mentionOption = projects.getByRole("option", { name: /Docs site/i }).first();
        await mentionOption.click();
        await expect(projects).toBeHidden();
        await expect(
          composer.getByRole("group", { name: "Referenced folders", exact: true }),
        ).toContainText("Docs site");
        const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkComposerPanels());
        expect(result.composerHitCount).toBeGreaterThan(2);
        expect(result.violations, `@ pick violations at ${width}px`).toEqual([]);
      });
    }

    // 2. /review panel, docked MCPs panel (#5139), and dictation band across 650px and 1200px + dark/light axe.
    const panelMatrix: ReadonlyArray<{
      label: string;
      width: number;
      theme: "dark" | "light";
      config: Partial<WorkbenchConfig>;
      expectReview?: boolean;
      expectMcp?: boolean;
      expectDictation?: boolean;
      runAxe?: boolean;
    }> = [
      {
        label: "review panel narrow 650px dark",
        width: 650,
        theme: "dark",
        config: { sidebarWidth: 210, sidebarHidden: true, composerMode: "thread", composerReviewOpen: true },
        expectReview: true,
        runAxe: true,
      },
      {
        label: "review panel wide 1200px light",
        width: 1200,
        theme: "light",
        config: { sidebarWidth: 260, sidebarHidden: false, composerMode: "thread", composerReviewOpen: true },
        expectReview: true,
        runAxe: true,
      },
      {
        label: "launchpad docked MCPs + dictation narrow 650px dark",
        width: 650,
        theme: "dark",
        config: {
          sidebarWidth: 210,
          sidebarHidden: true,
          composerMode: "launchpad",
          launchpadOnly: true,
          composerMcpPanelOpen: true,
          composerDictationEnabled: true,
        },
        expectMcp: true,
        expectDictation: true,
        runAxe: true,
      },
      {
        label: "launchpad docked MCPs + dictation wide 1200px light",
        width: 1200,
        theme: "light",
        config: {
          sidebarWidth: 260,
          sidebarHidden: false,
          composerMode: "launchpad",
          launchpadOnly: true,
          composerMcpPanelOpen: true,
          composerDictationEnabled: true,
        },
        expectMcp: true,
        expectDictation: true,
        runAxe: true,
      },
    ];

    for (const scenario of panelMatrix) {
      await test.step(scenario.label, async () => {
        await page.setViewportSize({ width: scenario.width, height: 840 });
        await page.evaluate(
          (opts) => window.uiInvariantsWorkbench!.mount(opts),
          { ...scenario.config, theme: scenario.theme },
        );
        if (scenario.expectReview) {
          await expect(page.locator(".composer__review-config")).toBeVisible();
        }
        if (scenario.expectMcp) {
          await expect(page.locator(".mcp-access-panel")).toBeVisible();
          await expect(page.getByText("Linear Issue Tracker (Engineering Workspace)")).toBeVisible();
        }
        if (scenario.expectDictation) {
          // Start real dictation through Composer's own control (or Thread options if folded
          // on a narrower font metric) so ComposerDictationFeedback mounts inside
          // `.composer > .composer__pending-controls > .composer__band`.
          const dictateButton = page.getByRole("button", { name: /^Dictate/ });
          if (await dictateButton.count() > 0 && await dictateButton.first().isVisible()) {
            await dictateButton.first().click();
          } else {
            await page.getByRole("button", { name: /^Thread options/ }).click();
            await page.getByRole("menuitem", { name: /^Dictate/ }).click();
          }
          const bandFeedback = page.locator(".composer .composer__band .composer__dictation-feedback");
          await expect(bandFeedback).toBeVisible();
          await expect(bandFeedback).toContainText("Listening");
          await expect(bandFeedback).toContainText("Checking dictation band contrast");
        }

        const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkComposerPanels());
        if (scenario.expectReview) expect(result.hasReviewPanel).toBe(true);
        if (scenario.expectMcp) {
          expect(result.hasMcpPanel).toBe(true);
          expect(result.usesLaunchpadDock, "exercised true launchpad docking layout without .transcript-panel").toBe(true);
          expect(result.mcpHitCount, "hit-tested MCP panel controls").toBeGreaterThan(2);
          expect(result.mcpGapPx, "docked MCP gap within [-1, 28]px").not.toBeNull();
          expect(result.mcpGapPx!).toBeGreaterThanOrEqual(-1);
          expect(result.mcpGapPx!).toBeLessThanOrEqual(28);
        }
        if (scenario.expectDictation) {
          expect(result.hasDictationBand, "dictation feedback rendered inside .composer__band").toBe(true);
        }
        expect(result.violations, `Violations in ${scenario.label}`).toEqual([]);

        if (scenario.runAxe) {
          const axeScope = scenario.expectMcp
            ? ".mcp-access-panel, [data-surface=\"composer\"]"
            : "[data-surface=\"composer\"]";
          const results = await new AxeBuilder({ page })
            .include(axeScope)
            .withRules(wcagWithExtraRules(["label-content-name-mismatch"]))
            .analyze();
          const summary = results.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            targets: v.nodes.map((n) => n.target.join(" ")),
          }));
          expect(summary, `WCAG 2.2 AA + label-content-name-mismatch violations in ${scenario.label}`).toEqual([]);
        }
      });
    }
    expect(pageErrors).toEqual([]);
  });

  test("Law 7 focus-ring containment and Copy hit-test hold under an expanded work group (#5166), and horizontal-scroll exemptions work", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");
    await page.evaluate(() => window.uiInvariantsWorkbench!.mount({ composerMode: "thread" }));

    // Verify allowHorizontalScrollSelector exempts controls inside horizontally scrollable containers.
    const exemption = await page.evaluate(() => window.uiInvariantsWorkbench!.verifyHorizontalScrollExemption());
    expect(exemption.withExemptionCheckedControls).toBe(1);
    expect(exemption.withExemptionViolations).toEqual([]);
    expect(exemption.withoutExemptionViolations.some((v) => v.invariant === "control-clipped")).toBe(true);

    // Pick a mounted user row whose following sibling is a "Previous work" group and expand that group.
    const targetEntryId = await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
      scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) * 0.45);
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (const item of scroller.querySelectorAll<HTMLElement>("[data-entry-id^=\"user-\"]")) {
        const next = item.nextElementSibling;
        const toggle = next?.querySelector<HTMLButtonElement>("button.transcript-work-phase-group__toggle");
        if (toggle) {
          toggle.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          item.scrollIntoView({ block: "center" });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return item.getAttribute("data-entry-id");
        }
      }
      return null;
    });
    expect(targetEntryId, "found a mounted user entry above an expanded work group").not.toBeNull();

    // Activate genuine Chromium keyboard focus modality before focusing the Copy button.
    const copyButton = page.locator(
      `[data-entry-id="${targetEntryId!}"] .transcript-message__controls > button[aria-label="Copy message"]`,
    );
    await page.keyboard.press("Tab");
    await copyButton.focus();
    await expect(copyButton).toBeFocused();

    const clean = await page.evaluate(
      (entryId) => window.uiInvariantsWorkbench!.checkCopyButtonUnderExpandedActivity(entryId),
      targetEntryId!,
    );
    expect(clean.found).toBe(true);
    expect(clean.hitChecked).toBe(1);
    expect(clean.matchesFocusVisible, "keyboard modality triggered real :focus-visible").toBe(true);
    expect(clean.violations).toEqual([]);

    // Inject #5166 focus-ring bleed mutation (outline-offset: 2px) -> must trigger focus-ring-containment.
    await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("focus-ring-bleeds-into-next-row"));
    const bleed = await page.evaluate(
      (entryId) => window.uiInvariantsWorkbench!.checkCopyButtonUnderExpandedActivity(entryId),
      targetEntryId!,
    );
    expect(
      bleed.violations.some((v) => v.invariant === "focus-ring-containment"),
      `Expected focus-ring-containment violation, got: ${JSON.stringify(bleed.violations)}`,
    ).toBe(true);

    // Inject #5166 sticky ::before hit occlusion -> must trigger interactive-hit-test.
    await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("sticky-before-clips-copy"));
    const occluded = await page.evaluate(
      (entryId) => window.uiInvariantsWorkbench!.checkCopyButtonUnderExpandedActivity(entryId),
      targetEntryId!,
    );
    expect(
      occluded.violations.some((v) => v.invariant === "interactive-hit-test"),
      `Expected interactive-hit-test violation, got: ${JSON.stringify(occluded.violations)}`,
    ).toBe(true);

    expect(pageErrors).toEqual([]);
  });

  test("headless Chromium axe WCAG 2.2 AA + label-content-name-mismatch passes in dark and light themes (#5107, #5043)", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const theme of ["dark", "light"] as const) {
      await test.step(`axe audit (${theme})`, async () => {
        await page.evaluate(
          (t) => window.uiInvariantsWorkbench!.mount({ theme: t, sidebarHidden: false, composerMode: "launchpad" }),
          theme,
        );
        await expect(page.locator("aside.sidebar")).toBeVisible();
        await expect(page.locator(".transcript-list__items")).toBeVisible();
        await expect(page.locator(".composer__input-wrap")).toBeVisible();
        const results = await new AxeBuilder({ page })
          .withRules(wcagWithExtraRules(A11Y_EXTRA_RULES))
          .analyze();
        const summary = results.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          targets: v.nodes.map((n) => n.target.join(" ")),
        }));
        expect(summary, `WCAG 2.2 AA + landmark/name-match violations in ${theme}`).toEqual([]);
      });
    }
  });

  test("mutation verification: invariants catch injected historical regressions (#5117, #5115, #5139, #5182, #5140)", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 720 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    const mountClean = async () => {
      await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
        theme: "dark",
        density: "compact",
        sidebarWidth: 210,
        sidebarHidden: true,
        composerMode: "launchpad",
      }));
    };

    const injectFault = (fault: FaultInjectionKind) =>
      page.evaluate((kind) => window.uiInvariantsWorkbench!.setFault(kind), fault);

    // Mutation 1 (#5139): narrow-column horizontal overflow & clipped controls.
    await test.step("catches narrow-column horizontal overflow (#5139)", async () => {
      await mountClean();
      await injectFault("narrow-column-overflow");
      const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(
        result.violations.some((v) => v.invariant === "control-clipped" || v.invariant === "no-horizontal-overflow"),
        `Expected overflow/clipping violation, got: ${JSON.stringify(result.violations)}`,
      ).toBe(true);
    });

    // Mutation 2 (#5182): composer input box collapse on state change.
    await test.step("catches collapsed composer input wrap (#5182)", async () => {
      await mountClean();
      await injectFault("composer-input-collapse");
      const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(
        result.violations.some((v) => v.invariant === "layout-box-preserved" && v.target === ".composer__input-wrap"),
        `Expected layout-box-preserved violation, got: ${JSON.stringify(result.violations)}`,
      ).toBe(true);
    });

    // Mutation 3 (#5115): transcript scroll jump during live append while scrolled up.
    await test.step("catches scroll jump during live append while scrolled up (#5115)", async () => {
      await mountClean();
      const before = await page.evaluate(() => window.uiInvariantsWorkbench!.scrollTranscriptToFraction(0.3));
      await injectFault("scroll-jump-on-append");
      await page.evaluate(() => window.uiInvariantsWorkbench!.appendLiveMessage(99));
      const check = await page.evaluate(
        (snap) => window.uiInvariantsWorkbench!.checkTranscriptAnchorDelta(snap),
        before,
      );
      expect(
        check.violations.some((v) => v.invariant === "scroll-anchor-stability"),
        `Expected scroll-anchor-stability violation, got: ${JSON.stringify(check.violations)}`,
      ).toBe(true);
    });

    // Mutation 4 (#5140): opacity-0 hidden action row intercepting pointer events.
    await test.step("catches hidden action row intercepting pointer hits (#5140)", async () => {
      await mountClean();
      await page.evaluate(() => window.uiInvariantsWorkbench!.scrollTranscriptToFraction(0.2));
      await injectFault("hidden-actions-intercept-pointer");
      const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(
        result.violations.some((v) => v.invariant === "hidden-control-pointer"),
        `Expected hidden-control-pointer violation, got: ${JSON.stringify(result.violations)}`,
      ).toBe(true);
    });

    // Mutation 5 (#5117): sticky expanded work header painting over jump-to-latest button.
    await test.step("catches sticky header occluding jump-to-latest button (#5117)", async () => {
      await mountClean();
      await page.evaluate(() => window.uiInvariantsWorkbench!.scrollTranscriptToFraction(0.55));
      // Expand the last rendered "Previous work" group so it has plenty of scroll room above it
      // to align squarely with the jump-to-latest button near the bottom of the scrollport.
      const workToggle = page.getByRole("button", { name: "Previous work" }).last();
      await workToggle.click();
      const aligned = await page.evaluate(async () => {
        const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
        const jump = document.querySelector<HTMLElement>(".transcript-list__scroll-bottom");
        const header = document.querySelector<HTMLElement>(
          ".transcript-work-phase-group[data-expanded=\"true\"] > .transcript-work-phase-group__header",
        );
        if (!header || !jump) {
          return { ok: false, hasHeader: Boolean(header), hasJump: Boolean(jump) };
        }
        const jumpRect = jump.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        scroller.scrollTop += Math.round(headerRect.top - jumpRect.top);
        scroller.dispatchEvent(new Event("scroll"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const afterHeader = header.getBoundingClientRect();
        const afterJump = jump.getBoundingClientRect();
        return {
          ok: true,
          jump: { left: Math.round(afterJump.left), right: Math.round(afterJump.right), top: Math.round(afterJump.top), bottom: Math.round(afterJump.bottom) },
          header: { left: Math.round(afterHeader.left), right: Math.round(afterHeader.right), top: Math.round(afterHeader.top), bottom: Math.round(afterHeader.bottom) },
          hitAtJumpCenter: document.elementFromPoint(afterJump.left + afterJump.width / 2, afterJump.top + afterJump.height / 2)?.className ?? null,
        };
      });
      expect(aligned.ok, "aligned expanded sticky header with jump-to-latest button").toBe(true);
      const cleanBeforeFault = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(cleanBeforeFault.stats.stickyHeadersChecked, "clean baseline checked sticky headers").toBeGreaterThan(0);
      expect(cleanBeforeFault.stats.floatingChromeChecked, "clean baseline checked floating chrome").toBeGreaterThan(0);
      expect(cleanBeforeFault.violations, "clean aligned sticky-header baseline has zero violations").toEqual([]);

      await injectFault("z-index-jump-occlusion");
      const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(
        result.violations.some((v) => v.invariant === "sticky-non-occlusion"),
        `Expected sticky-non-occlusion violation (aligned=${JSON.stringify(aligned)}), got: ${JSON.stringify(result.violations)}`,
      ).toBe(true);
    });

    // Mutation 6: anchored row shifts/disappears while scrollTop stays unchanged.
    await test.step("catches anchored row disappearing without scrollTop change", async () => {
      await mountClean();
      const before = await page.evaluate(() => window.uiInvariantsWorkbench!.scrollTranscriptToFraction(0.3));
      await injectFault("anchor-shift-without-scroll-change");
      await page.evaluate(() => window.uiInvariantsWorkbench!.appendLiveMessage(100));
      const check = await page.evaluate(
        (snap) => window.uiInvariantsWorkbench!.checkTranscriptAnchorDelta(snap),
        before,
      );
      expect(
        check.violations.some((v) => v.invariant === "scroll-anchor-stability"),
        `Expected scroll-anchor-stability violation when anchor row changed, got: ${JSON.stringify(check.violations)}`,
      ).toBe(true);
    });

    // Mutation 7: ancestor overlay occluding child controls must fail checkInteractiveHitTests.
    await test.step("catches ancestor overlay occluding interactive controls", async () => {
      await mountClean();
      await injectFault("ancestor-occludes-control");
      const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkAllSurfaceInvariants());
      expect(
        result.violations.some((v) => v.invariant === "interactive-hit-test"),
        `Expected interactive-hit-test violation for ancestor occlusion, got: ${JSON.stringify(result.violations)}`,
      ).toBe(true);
    });

    // Mutation 8 (#5139): breaking launchpad auto-margin docking leaves MCPs panel stranded at column top.
    await test.step("catches launchpad MCPs panel floating above composer when docking CSS breaks (#5139)", async () => {
      await page.setViewportSize({ width: 650, height: 840 });
      await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
        theme: "dark",
        density: "compact",
        sidebarWidth: 210,
        sidebarHidden: true,
        composerMode: "launchpad",
        launchpadOnly: true,
        composerMcpPanelOpen: true,
      }));
      await expect(page.getByText("Linear Issue Tracker (Engineering Workspace)")).toBeVisible();
      const clean = await page.evaluate(() => window.uiInvariantsWorkbench!.checkComposerPanels());
      expect(clean.usesLaunchpadDock).toBe(true);
      expect(clean.violations).toEqual([]);

      await injectFault("launchpad-mcp-floats");
      const broken = await page.evaluate(() => window.uiInvariantsWorkbench!.checkComposerPanels());
      expect(broken.mcpGapPx).toBeGreaterThan(28);
      expect(
        broken.violations.some((v) => v.invariant === "layout-box-preserved" && v.target === ".mcp-access-panel"),
        `Expected docked MCP floating violation, got: ${JSON.stringify(broken.violations)}`,
      ).toBe(true);
    });
  });
});

test.describe("Sidebar & SelectedThreadDock geometric, dock, menu, and a11y invariants", () => {
  // Real production sidebar range: 280px drag/responsive floor, 354px/358px across
  // the 356px sidebar (324px `sidebar-lanes` container-query) ProjectIndex threshold,
  // and 408px default width.
  const SIDEBAR_WIDTHS = [280, 354, 358, 408] as const;
  const SIDEBAR_DENSITIES = ["minimal", "compact", "mission-control"] as const;
  const SIDEBAR_LENSES = ["attention", "drafts", "inbox", "recents", "directories"] as const;

  test("Sidebar holds overflow, hit-test, lens focus-ring, and ProjectIndex visibility laws across 280px-408px, 3 densities, and 5 lenses", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    // 1. Width x density matrix on the Directories lens (exercises ProjectIndex threshold at 324px).
    for (const density of SIDEBAR_DENSITIES) {
      for (const sidebarWidth of SIDEBAR_WIDTHS) {
        await test.step(`${density} @ ${sidebarWidth}px`, async () => {
          await page.evaluate(
            (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
            {
              theme: (sidebarWidth === 354 ? "light" : "dark") as "dark" | "light",
              density,
              sidebarWidth,
              sidebarHidden: false,
              lens: "directories" as const,
              composerMode: "thread" as const,
              sidebarRich: true,
            },
          );
          const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSidebarSurface());
          expect(result.checkedControls, `controls at ${density}@${sidebarWidth}`).toBeGreaterThan(6);
          expect(result.hitTestedControls, `hit-tests at ${density}@${sidebarWidth}`).toBeGreaterThan(6);
          expect(result.lensButtonsChecked, `lens buttons at ${density}@${sidebarWidth}`).toBeGreaterThanOrEqual(5);
          // ProjectIndex renders beside the directory list only when the sidebar lane container is >= 324px (>= 356px sidebar).
          if (sidebarWidth >= 358) {
            expect(result.projectIndexVisible, `ProjectIndex visible at ${sidebarWidth}px`).toBe(true);
            expect(result.projectIndexWidth).toBeGreaterThanOrEqual(72);
          } else if (sidebarWidth <= 354) {
            expect(result.projectIndexVisible, `ProjectIndex hidden at ${sidebarWidth}px`).toBe(false);
          }
          expect(result.violations, `Sidebar violations at ${density}@${sidebarWidth}px`).toEqual([]);
        });
      }
    }

    // 2. All 5 lenses at 280px minimum and 408px default width.
    for (const sidebarWidth of [280, 408] as const) {
      for (const lens of SIDEBAR_LENSES) {
        await test.step(`lens=${lens} @ ${sidebarWidth}px`, async () => {
          await page.evaluate(
            (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
            {
              theme: (lens === "inbox" ? "light" : "dark") as "dark" | "light",
              density: "compact" as const,
              sidebarWidth,
              sidebarHidden: false,
              lens,
              composerMode: "thread" as const,
              sidebarRich: true,
            },
          );
          const result = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSidebarSurface());
          expect(result.checkedControls, `controls in ${lens}@${sidebarWidth}`).toBeGreaterThan(4);
          expect(result.violations, `Violations in ${lens}@${sidebarWidth}px`).toEqual([]);
        });
      }
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("SelectedThreadDock stays unobscured and never occludes top-stuck headers or bottom-stuck Unpinned/Snoozed/Settled dividers across all 3 densities (#5177)", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1200, height: 520 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const density of SIDEBAR_DENSITIES) {
      await test.step(`top & bottom dock sweep (${density})`, async () => {
        // 1. Selected thread near top (pinned #0) -> scroll down -> top dock mounts cleanly above top-stuck header/divider.
        await page.evaluate(
          (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
          {
            theme: (density === "compact" ? "light" : "dark") as "dark" | "light",
            density,
            sidebarWidth: 280,
            sidebarHidden: false,
            lens: "directories" as const,
            composerMode: "thread" as const,
            sidebarRich: true,
            selectedThreadId: "workbench-thread-0",
          },
        );
        const scrolledDown = await page.evaluate(() => window.uiInvariantsWorkbench!.scrollSidebar(420));
        expect(scrolledDown.ok && scrolledDown.maxScroll > 200, `sidebar scrolls in ${density}`).toBe(true);

        const topCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSelectedThreadDock("top"));
        expect(topCheck.stuckElementsChecked, `top stuck elements checked in ${density}`).toBeGreaterThan(0);
        expect(topCheck.violations, `Top dock violations in ${density}`).toEqual([]);

        // Clicking top dock reveals the row and dismisses the dock.
        await page.locator(".selected-thread-dock--top").click();
        await page.waitForFunction(() => !document.querySelector(".selected-thread-dock"));
        const dismissedTop = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSelectedThreadDock("none"));
        expect(dismissedTop.violations).toEqual([]);

        // 2. Selected thread near bottom of PwrAgent (10th unpinned row, below 10 pinned rows) -> scroll to top -> bottom dock mounts cleanly below bottom-stuck Snoozed/Settled dividers.
        await page.evaluate(
          (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
          {
            theme: "dark" as const,
            density,
            sidebarWidth: 280,
            sidebarHidden: false,
            lens: "directories" as const,
            composerMode: "thread" as const,
            sidebarRich: true,
            selectedThreadId: "workbench-thread-24",
          },
        );
        await page.evaluate(() => window.uiInvariantsWorkbench!.scrollSidebar("top"));
        const bottomCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSelectedThreadDock("bottom"));
        expect(bottomCheck.dividersChecked, `bottom-stuck dividers checked in ${density}`).toBeGreaterThan(0);
        expect(bottomCheck.violations, `Bottom dock violations in ${density}`).toEqual([]);

        // Clicking bottom dock reveals the row and dismisses the dock.
        await page.locator(".selected-thread-dock--bottom").click();
        await page.waitForFunction(() => !document.querySelector(".selected-thread-dock"));
      });
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("SidebarViewMenu, Profile menu, LensCard, and thread context menu hold viewport bounds, overflow, hit-tests, and dismissal", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1200, height: 420 });
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const sidebarWidth of [280, 408] as const) {
      await test.step(`sidebar menus at ${sidebarWidth}px`, async () => {
        await page.evaluate(
          (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
          {
            theme: "dark" as const,
            density: "compact" as const,
            sidebarWidth,
            sidebarHidden: false,
            lens: "directories" as const,
            composerMode: "thread" as const,
            sidebarRich: true,
          },
        );

        // 1. SidebarViewMenu (short 420px viewport + 280px narrow floor tests vertical & horizontal clamping)
        const viewTrigger = page.getByRole("button", { name: "Sidebar view" });
        await viewTrigger.click();
        await expect(page.locator(".sidebar__menu--view")).toBeVisible();
        const viewCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkPopoverInvariants(
          ".sidebar__menu--view",
          "sidebar-view-menu",
        ));
        expect(viewCheck.hitTestedControls, `SidebarViewMenu controls at ${sidebarWidth}px`).toBeGreaterThanOrEqual(4);
        expect(viewCheck.violations, `SidebarViewMenu violations at ${sidebarWidth}px`).toEqual([]);

        // Escape closes and restores focus to trigger.
        await page.keyboard.press("Escape");
        await expect(page.locator(".sidebar__menu--view")).toHaveCount(0);
        await expect(viewTrigger).toBeFocused();

        // Reopen and outside-click dismisses.
        await viewTrigger.click();
        await expect(page.locator(".sidebar__menu--view")).toBeVisible();
        await page.mouse.click(sidebarWidth + 40, 40);
        await expect(page.locator(".sidebar__menu--view")).toHaveCount(0);

        // 2. Profile menu
        const profileTrigger = page.getByRole("button", { name: /Open PwrAgent profile menu/ });
        await profileTrigger.click();
        await expect(page.locator(".sidebar__menu--profile")).toBeVisible();
        const profileCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkPopoverInvariants(
          ".sidebar__menu--profile",
          "sidebar-profile-menu",
        ));
        expect(profileCheck.hitTestedControls, `Profile menu controls at ${sidebarWidth}px`).toBeGreaterThanOrEqual(2);
        expect(profileCheck.violations, `Profile menu violations at ${sidebarWidth}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.locator(".sidebar__menu--profile")).toHaveCount(0);

        // 3. LensCard (focusing a lens tab opens .lens-card immediately; verify viewport bounds, overflow, and dismissal).
        const attentionTab = page.locator('.lens-switch__button[aria-controls], .lens-switch [role="tab"]').first();
        await attentionTab.focus();
        const lensCard = page.locator(".lens-card");
        await expect(lensCard).toBeVisible();
        const lensCardCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkPopoverInvariants(
          ".lens-card",
          "lens-card",
        ));
        expect(lensCardCheck.violations, `LensCard violations at ${sidebarWidth}px`).toEqual([]);
        await attentionTab.evaluate((el) => (el as HTMLElement).blur());
        await expect(lensCard).toHaveCount(0);

        // 4. Thread row context menu (right-click on first thread row).
        const firstRow = page.locator(".thread-row__open").first();
        await firstRow.click({ button: "right" });
        const ctxMenu = page.locator(".thread-context-menu").first();
        await expect(ctxMenu).toBeVisible();
        const ctxCheck = await page.evaluate(() => window.uiInvariantsWorkbench!.checkPopoverInvariants(
          ".thread-context-menu",
          "thread-context-menu",
        ));
        expect(ctxCheck.hitTestedControls, `Thread context menu controls at ${sidebarWidth}px`).toBeGreaterThan(2);
        expect(ctxCheck.violations, `Thread context menu violations at ${sidebarWidth}px`).toEqual([]);

        await page.keyboard.press("Escape");
        await expect(page.locator(".thread-context-menu")).toHaveCount(0);
      });
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("Sidebar axe-core WCAG 2.2 AA audit in dark & light themes and dock/menu mutation kill-power", async ({ page }) => {
    await page.goto("/ui-invariants-workbench.html");
    await page.waitForFunction(() => document.body.dataset.workbenchReady === "true");

    for (const theme of ["dark", "light"] as const) {
      // Fit every sidebar row in the viewport. Sticky headers and the dock
      // can temporarily cover targets that scroll clear at shorter heights.
      await page.setViewportSize({ width: 1200, height: 1600 });
      for (const lens of SIDEBAR_LENSES) {
        await test.step(`axe-core (${theme}, ${lens})`, async () => {
          await page.evaluate(
            (cfg) => window.uiInvariantsWorkbench!.mount(cfg),
            {
              theme,
              density: lens === "directories" ? ("mission-control" as const) : ("compact" as const),
              sidebarWidth: 340,
              sidebarHidden: false,
              lens,
              composerMode: "thread" as const,
              sidebarRich: true,
              selectedThreadId: "workbench-thread-24",
            },
          );
          const scroll = await page.evaluate(() => window.uiInvariantsWorkbench!.scrollSidebar("top"));
          expect(scroll, "sidebar rows fit without scrolling during the audit").toMatchObject({
            ok: true,
            maxScroll: 0,
          });
          const axe = await runAxeAudit(page, ".sidebar");
          expect(
            axe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
            `Sidebar axe violations (${theme}, ${lens})`,
          ).toEqual([]);
        });
      }

      // The dock appears once the selected row scrolls out of the short viewport.
      await test.step(`SelectedThreadDock axe-core (${theme})`, async () => {
        await page.setViewportSize({ width: 1200, height: 520 });
        await page.evaluate(() => window.uiInvariantsWorkbench!.scrollSidebar("top"));
        await expect(page.getByTestId("selected-thread-dock")).toBeVisible();
        const dockAxe = await runAxeAudit(page, ".selected-thread-dock");
        expect(dockAxe.violations.map((violation) => violation.id)).toEqual([]);
      });
    }

    // Mutation 1 (#5177): zeroing bottom dock lift causes bottom-stuck dividers to sit behind SelectedThreadDock.
    await test.step("mutation: catches bottom-stuck dividers occluded by SelectedThreadDock (#5177)", async () => {
      await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
        theme: "dark",
        density: "compact",
        sidebarWidth: 280,
        sidebarHidden: false,
        lens: "directories",
        composerMode: "thread",
        sidebarRich: true,
        selectedThreadId: "workbench-thread-24",
      }));
      await page.evaluate(() => window.uiInvariantsWorkbench!.scrollSidebar("top"));
      const clean = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSelectedThreadDock("bottom"));
      expect(clean.violations).toEqual([]);

      await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("dock-occludes-stuck-divider"));
      const broken = await page.evaluate(() => window.uiInvariantsWorkbench!.checkSelectedThreadDock("bottom"));
      expect(
        broken.violations.some((v) => v.invariant === "sticky-non-occlusion"),
        `Expected sticky-non-occlusion violation, got: ${JSON.stringify(broken.violations)}`,
      ).toBe(true);
      await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("none"));
    });

    // Mutation 2: SidebarViewMenu escaping viewport fails popover-viewport-bounds.
    await test.step("mutation: catches SidebarViewMenu escaping viewport bounds", async () => {
      await page.evaluate(() => window.uiInvariantsWorkbench!.mount({
        theme: "dark",
        density: "compact",
        sidebarWidth: 280,
        sidebarHidden: false,
        lens: "directories",
        composerMode: "thread",
        sidebarRich: true,
      }));
      await page.getByRole("button", { name: "Sidebar view" }).click();
      await expect(page.locator(".sidebar__menu--view")).toBeVisible();
      await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("sidebar-view-menu-overflow"));
      const broken = await page.evaluate(() => window.uiInvariantsWorkbench!.checkPopoverInvariants(
        ".sidebar__menu--view",
        "sidebar-view-menu",
      ));
      expect(
        broken.violations.some((v) => v.invariant === "popover-viewport-bounds"),
        `Expected popover-viewport-bounds violation, got: ${JSON.stringify(broken.violations)}`,
      ).toBe(true);
      await page.evaluate(() => window.uiInvariantsWorkbench!.setFault("none"));
    });
  });
});
