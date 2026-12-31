import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { FactoryFaultInjectionKind } from "./factory-v3-1-fixture";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/factory-v3-1-screenshots");

test("budget-only policy lets an operator lower Semi-auto in the Autopilot drawer", async ({ page }) => {
  for (const [width, theme] of [[420, "dark"], [1200, "light"]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&autopilot=semi-auto&budget-only`);
    await page.getByTestId("factory-autopilot-pill").click();
    const group = page.getByRole("radiogroup", { name: "Autopilot mode", exact: true });
    await expect(group.getByRole("radio", { checked: true })).toHaveAccessibleName("Semi-auto");
    const panel = page.getByTestId("factory-local-autopilot");
    await expect(panel).toContainText("PR Late · Assigned · Live");
    await expect(panel).toContainText("Repository budget · $500 per day");
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const check = await page.evaluate(() => window.factoryInvariants!.checkPopover(
      "[data-testid='factory-policy-slideover']", { surface: "factory-local-autopilot" },
    ));
    expect(check.hitTestedControls).toBeGreaterThan(0);
    expect(check.violations).toEqual([]);
    await group.getByRole("radio", { name: "Observe" }).click();
    await expect(group.getByRole("radio", { checked: true })).toHaveAccessibleName("Observe");
    await expect(panel).toContainText("PR Late still controls publication");
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await group.scrollIntoViewIfNeeded();
      await page.locator("#factory-ap-sec-mode").screenshot({ path: resolve(SCREENSHOT_DIR, `profile-mode-${theme}.png`) });
    }
    await page.keyboard.press("Home");
    await expect(group.getByRole("radio", { checked: true })).toHaveAccessibleName("Off");
    await expect(group.getByRole("radio", { name: "Off" })).toBeFocused();
  }
});

const FACTORY_VIEWPORT_MATRIX: ReadonlyArray<{ label: string; width: number; height: number }> = [
  { label: "wide-1440", width: 1440, height: 900 },
  { label: "standard-1200", width: 1200, height: 840 },
  { label: "medium-980", width: 980, height: 800 },
  { label: "narrow-780", width: 780, height: 760 },
  { label: "compact-720", width: 720, height: 760 },
  { label: "min-420", width: 420, height: 760 },
];

test("PR Late keeps operator controls reachable with partial ownership at minimum and wide widths", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await page.goto("/factory-v3-1.html?pr-late");
  await page.getByTestId("factory-scope").click();
  await page.getByRole("button", { name: "PR Late setup" }).click();
  const dialog = page.getByRole("dialog", { name: "PR Late setup" });
  await dialog.getByRole("button", { name: "Autopilot controls" }).click();
  await page.getByTestId("factory-policy-slideover").getByRole("button", { name: "PR Late setup" }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("factory-scope")).toBeFocused({ timeout: 1500 });
  await page.getByTestId("factory-scope").click();
  await page.getByRole("button", { name: "PR Late setup" }).click();
  await dialog.getByRole("button", { name: "Edit PR Late" }).click();
  const preview = dialog.getByRole("button", { name: "Preview changes" });
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => window.factoryInvariants!.setTheme(value), theme);
    for (const width of [420, 1440]) {
      await page.setViewportSize({ width, height: 760 });
      await preview.scrollIntoViewIfNeeded();
      await page.evaluate(() => window.factoryInvariants!.waitSettled());
      const result = await page.evaluate(() => window.factoryInvariants!.checkSurface({
        rootSelector: ".factory-slideover", surface: "PR Late",
      }));
      expect(result.stats.checkedControls).toBeGreaterThan(4);
      expect(result.stats.hitTestedControls).toBeGreaterThan(1);
      expect(result.violations).toEqual([]);
    }
    const audit = await runAxeAudit(page, ".factory-slideover");
    expect(audit.violations).toEqual([]);
  }
  await preview.click();
  await expect(dialog.getByRole("button", { name: "Preview again" })).toBeVisible();
  await page.keyboard.press("Escape");
  const prompt = page.getByRole("alertdialog");
  await expect(prompt).toContainText("preview");
  await expect(prompt.getByRole("button", { name: "Save changes" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Preview again" })).toBeFocused();
});

test("Linux Factory title bar keeps its label and controls clear at minimum width", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await page.goto("/factory-v3-1.html?platform=linux&voice=connecting&autopilot=semi-auto");
  const bar = page.locator(".activity-titlebar");
  const label = bar.getByText("Factory", { exact: true });
  const autopilot = bar.getByTestId("factory-autopilot-pill");
  const buttons = [
    autopilot,
    ...["Director voice", "Minimize", "Maximize", "Close"].map((name) => bar.getByRole("button", { name, exact: true })),
  ];
  await expect(label).toBeVisible();
  for (const button of buttons) await expect(button).toBeVisible();
  await expect(autopilot).toHaveText(/Semi-auto/);
  const setup = bar.getByTestId("factory-setup-pill");
  const spend = bar.getByTestId("factory-titlebar-spend");

  // The Factory label keeps its full box and each visible control owns its
  // pointer target inside the title bar, including when setup or spend appears.
  // At the 420px native minimum, 200% page zoom gives a 210 CSS px viewport.
  for (const width of [210, 280, 340, 341, 420, 480, 481, 640, 641, 900, 901, 1440, 420, 210]) {
    await page.setViewportSize({ width, height: 760 });
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    await expect.soft(setup).toBeVisible({ timeout: 500 });
    if (width > 640) await expect(spend).toBeVisible();
    const result = await page.evaluate(() => window.factoryInvariants!.checkSurface({
      rootSelector: ".activity-titlebar",
      surface: "Linux Factory title bar",
    }));
    expect.soft(result.violations, `${width}px title bar control geometry`).toEqual([]);
    expect.soft(result.stats.checkedControls).toBeGreaterThanOrEqual(buttons.length + 1);
    expect.soft(result.stats.hitTestedControls).toBeGreaterThanOrEqual(buttons.length + 1);
    const labelFits = await label.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const breadcrumb = element.parentElement!.getBoundingClientRect();
      return box.left >= breadcrumb.left && box.right <= breadcrumb.right + 0.5;
    });
    expect.soft(labelFits, `${width}px Factory label fits in its breadcrumb`).toBe(true);
  }

  await page.setViewportSize({ width: 420, height: 760 });
  await buttons.at(-1)!.focus();
  await page.keyboard.press("Tab");
  await expect(setup).toBeFocused();
});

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

// Rule: at Factory's 420px minWidth and across every responsive breakpoint,
// every visible titlebar control and identity label stays inside the viewport,
// avoids overlap, clears OS chrome gutters in the top 40px strip (macOS
// traffic lights on the left, Windows WCO caption buttons on the right), and
// keeps Linux's painted Minimize / Maximize / Close buttons reachable — under
// both loaded bundled fonts and fallback system fonts.
async function measureFactoryTitlebar(page: Page, platform: "linux" | "darwin" | "win32") {
  return page.evaluate((currentPlatform) => {
    const header = document.querySelector<HTMLElement>("header.activity-titlebar")!;
    const headerRect = header.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const chromeBandHeight = 40;
    const controls = [...header.querySelectorAll<HTMLElement>("button")].filter(
      (button) => button.getClientRects().length > 0,
    );
    const violations: string[] = [];
    if (header.scrollWidth > header.clientWidth + 0.5) {
      violations.push(`titlebar overflows horizontally (${header.scrollWidth} > ${header.clientWidth})`);
    }
    const checkChromeGutter = (label: string, rect: DOMRect) => {
      if (rect.left < -0.5 || rect.right > viewportWidth + 0.5) {
        violations.push(`${label} extends [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] past viewport [0, ${viewportWidth}]`);
      }
      if (
        currentPlatform === "win32"
        && rect.top < chromeBandHeight - 0.5
        && rect.right > viewportWidth - 140 + 0.5
      ) {
        violations.push(`${label} extends [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] into win32 caption gutter [${viewportWidth - 140}, ${viewportWidth}]`);
      }
      if (
        currentPlatform === "darwin"
        && rect.top < chromeBandHeight - 0.5
        && rect.left < 95.5
      ) {
        violations.push(`${label} extends [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] into darwin traffic-light gutter [0, 96]`);
      }
      if (rect.top < headerRect.top - 0.5 || rect.bottom > headerRect.bottom + 0.5) {
        violations.push(`${label} vertical [${rect.top.toFixed(1)}, ${rect.bottom.toFixed(1)}] outside titlebar [${headerRect.top.toFixed(1)}, ${headerRect.bottom.toFixed(1)}]`);
      }
    };

    const boxes: Array<{ label: string; rect: DOMRect }> = [];
    const brand = header.querySelector<HTMLElement>(".brand-lockup");
    const brandRect = brand?.getBoundingClientRect();
    if (brandRect) {
      checkChromeGutter("BrandLockup", brandRect);
      boxes.push({ label: "BrandLockup", rect: brandRect });
    }
    const eyebrow = header.querySelector<HTMLElement>(".activity-titlebar__eyebrow");
    const breadcrumb = eyebrow?.parentElement;
    if (eyebrow && breadcrumb) {
      const eyebrowRect = eyebrow.getBoundingClientRect();
      const breadcrumbRect = breadcrumb.getBoundingClientRect();
      if (eyebrowRect.left < breadcrumbRect.left - 0.5 || eyebrowRect.right > breadcrumbRect.right + 0.5) {
        violations.push(
          `Factory label [${eyebrowRect.left.toFixed(1)}, ${eyebrowRect.right.toFixed(1)}] overflows breadcrumb [${breadcrumbRect.left.toFixed(1)}, ${breadcrumbRect.right.toFixed(1)}]`,
        );
      }
      checkChromeGutter("Factory label", eyebrowRect);
      boxes.push({ label: "Factory label", rect: eyebrowRect });
    }

    const spend = header.querySelector<HTMLElement>(".factory-titlebar-spend");
    if (spend && spend.getClientRects().length > 0) {
      const spendRect = spend.getBoundingClientRect();
      checkChromeGutter("Spend", spendRect);
      boxes.push({ label: "Spend", rect: spendRect });
    }

    for (const button of controls) {
      const rect = button.getBoundingClientRect();
      const label = button.getAttribute("aria-label") || button.textContent?.trim() || button.className;
      checkChromeGutter(label, rect);
      boxes.push({ label, rect });
      const cx = Math.min(viewportWidth - 1, Math.max(0, rect.left + rect.width / 2));
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !button.contains(hit)) {
        violations.push(`${label} hit-test at (${cx.toFixed(1)}, ${cy.toFixed(1)}) landed on ${hit?.className || hit?.tagName || "nothing"}`);
      }
    }

    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        if (
          a.rect.left < b.rect.right - 0.5
          && b.rect.left < a.rect.right - 0.5
          && a.rect.top < b.rect.bottom - 0.5
          && b.rect.top < a.rect.bottom - 0.5
        ) {
          violations.push(`${a.label} overlaps ${b.label}`);
        }
      }
    }

    const captionCount = header.querySelectorAll(".app-titlebar__control").length;
    const brandLeft = brandRect?.left ?? -1;
    return {
      currentPlatform,
      viewportWidth,
      headerScrollWidth: header.scrollWidth,
      headerClientWidth: header.clientWidth,
      captionCount,
      brandLeft,
      violations,
    };
  }, platform);
}

for (const platform of ["linux", "darwin", "win32"] as const) {
  test(`Factory titlebar keeps all controls inside the viewport on ${platform} down to 420px`, async ({ page }) => {
    for (const autopilot of ["off", "semi-auto"] as const) {
      await page.setViewportSize({ width: 420, height: 760 });
      await page.goto(`/factory-v3-1.html?theme=dark&platform=${platform}&voice=connecting&autopilot=${autopilot}`);
      const autopilotPill = page.getByTestId("factory-autopilot-pill");
      await expect(autopilotPill).toBeVisible();
      await expect(autopilotPill).toHaveText(autopilot === "semi-auto" ? /Semi-auto/ : /Off/);

      for (const width of [210, 280, 340, 341, 420, 480, 481, 520, 521, 620, 621, 900, 901]) {
        await page.setViewportSize({ width, height: 760 });
        if (platform === "linux" || width > 480) {
          await expect(page.getByTestId("factory-setup-pill")).toBeVisible();
        }
        if (autopilot === "semi-auto" && width > 620) {
          await expect(page.getByTestId("factory-titlebar-spend")).toBeVisible();
        }
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const metrics = await measureFactoryTitlebar(page, platform);

        if (platform === "linux") {
          expect(metrics.captionCount, `${platform} ${autopilot} ${width}px captions`).toBe(3);
        } else {
          expect(metrics.captionCount, `${platform} ${autopilot} ${width}px captions`).toBe(0);
        }
        if (platform === "darwin" && width > 340) {
          expect(metrics.brandLeft, `${platform} ${autopilot} ${width}px brandLeft`).toBeGreaterThanOrEqual(95.5);
        }
        expect(metrics.violations, `${platform} ${autopilot} ${width}px titlebar`).toEqual([]);
      }
    }
  });
}

test("Factory titlebar stays inside the win32 viewport at 420px even with fallback fonts", async ({ page }) => {
  await page.route(/\.(woff2?|ttf|otf)(\?.*)?$/i, (route) => route.abort());
  for (const autopilot of ["off", "semi-auto"] as const) {
    await page.setViewportSize({ width: 420, height: 760 });
    await page.goto(`/factory-v3-1.html?theme=dark&platform=win32&voice=connecting&autopilot=${autopilot}`);
    const autopilotPill = page.getByTestId("factory-autopilot-pill");
    await expect(autopilotPill).toBeVisible();
    await expect(autopilotPill).toHaveText(autopilot === "semi-auto" ? /Semi-auto/ : /Off/);
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const metrics = await measureFactoryTitlebar(page, "win32");
    expect(metrics.violations, `win32 fallback fonts (${autopilot}) at 420px`).toEqual([]);
  }
});

type IconButtonMetrics = {
  label: string;
  width: number;
  height: number;
  padding: string;
  svgWidth: number;
  svgHeight: number;
  svgInside: boolean;
  contrast: number;
};

// Measures every visible `.factory-icon-btn` and its glyph. The icon's stroke
// is `currentColor`, so its contrast is the button's text color against the
// first opaque background behind it.
async function measureFactoryIconButtons(page: Page): Promise<IconButtonMetrics[]> {
  return page.evaluate(() => {
    // Computed colors can serialize as `color(srgb 0-1 …)` (color-mix tokens),
    // so let a canvas resolve every form to 8-bit sRGB.
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (value: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = value;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
      const channel = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const backdrop = (start: Element) => {
      for (let el: Element | null = start; el; el = el.parentElement) {
        const color = rgba(getComputedStyle(el).backgroundColor);
        if (color.a >= 0.99) return color;
      }
      return rgba(getComputedStyle(document.body).backgroundColor);
    };
    return [...document.querySelectorAll<HTMLElement>(".factory-icon-btn")]
      .filter((button) => button.getClientRects().length > 0 && button.querySelector("svg"))
      .map((button) => {
        const style = getComputedStyle(button);
        const rect = button.getBoundingClientRect();
        const svg = button.querySelector("svg")!.getBoundingClientRect();
        const fg = luminance(rgba(style.color));
        const bg = luminance(backdrop(button));
        return {
          label: button.getAttribute("aria-label") ?? button.className,
          width: rect.width,
          height: rect.height,
          padding: style.padding,
          svgWidth: svg.width,
          svgHeight: svg.height,
          svgInside: svg.left >= rect.left && svg.right <= rect.right
            && svg.top >= rect.top && svg.bottom <= rect.bottom,
          contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
        };
      });
  });
}

function expectLegibleIconButtons(buttons: IconButtonMetrics[], where: string) {
  for (const button of buttons) {
    const name = `${where}: ${button.label}`;
    expect(button.svgWidth, `${name} icon width`).toBeGreaterThanOrEqual(12);
    expect(button.svgHeight, `${name} icon height`).toBeGreaterThanOrEqual(12);
    expect(button.padding, `${name} padding`).toBe("0px");
    expect(button.width, `${name} width`).toBeGreaterThanOrEqual(24);
    expect(button.height, `${name} height`).toBeGreaterThanOrEqual(24);
    expect(button.height, `${name} height`).toBeLessThanOrEqual(28);
    expect(button.svgInside, `${name} icon inside its button`).toBe(true);
    // WCAG 1.4.11 non-text contrast for a graphical control.
    expect(button.contrast, `${name} icon contrast`).toBeGreaterThanOrEqual(3);
  }
}

// Rule: every Factory icon-only button draws its glyph at a legible size and
// contrast in both themes. factory.css loads before app.css, so a bare
// `.factory-icon-btn` lost to `.button { min-height: 34px; padding: 0 12px }`
// and the 15px SVG inside a 24px-wide button collapsed to zero width.
for (const theme of ["dark", "light"] as const) {
  test(`Factory icon buttons render legible glyphs (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/factory-v3-1.html?theme=${theme}`);
    await expect(page.getByRole("button", { name: "Refresh pull requests" })).toBeVisible();

    const toolbar = await measureFactoryIconButtons(page);
    expect(toolbar.map((button) => button.label)).toEqual(
      expect.arrayContaining(["Refresh pull requests", "Keyboard shortcuts"]),
    );
    expectLegibleIconButtons(toolbar, "toolbar");

    await page.getByTestId("factory-autopilot-pill").click();
    await expect(page.getByTestId("factory-local-autopilot")).toBeVisible();
    await page.getByTestId("factory-local-autopilot").getByRole("button", { name: "Backlog" }).click();
    await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
    const backlog = await measureFactoryIconButtons(page);
    expect(backlog.length, "icon buttons on the backlog view").toBeGreaterThan(toolbar.length);
    expectLegibleIconButtons(backlog, "backlog");
  });
}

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
    await expect(page.getByText("0 of 2 running · 2 ready")).toBeVisible();
    await expect(page.getByText("Loop picks this up when a WIP slot opens").first()).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `backlog-${theme}.png`) });
    }

    // The aside summarizes safeguards in one line; Edit opens them in a slideover.
    const summary = page.getByTestId("factory-safeguards-summary");
    await expect(summary).toContainText("Pre-flight");
    await summary.getByRole("button", { name: "Edit safeguards" }).click();
    const safeguards = page.getByTestId("factory-safeguards-slideover").getByTestId("factory-delivery-loop-safeguards");
    await expect(safeguards.getByRole("meter", { name: "CI fixes (failed checks, conflicts)" }))
      .toHaveAttribute("aria-valuetext", "2 of 5, 1 refunded");
    await expect(safeguards.getByRole("button", { name: "Remove trusted reviewer rivera-ops" })).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await safeguards.screenshot({ path: resolve(SCREENSHOT_DIR, `backlog-safeguards-${theme}.png`) });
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

test.describe("FactoryWindow & FactoryViewBar geometric, popover, and a11y invariants", () => {
  test("layout, overflow, hit-test, layout-box, and viewbar focus-ring laws hold across 420px-1440px and Queue/Board/Backlog", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/factory-v3-1.html?theme=dark");
    await expect(page.getByTestId("factory-merge-all")).toBeVisible();
    await page.evaluate(() => window.factoryInvariants!.waitSettled());

    for (const vp of FACTORY_VIEWPORT_MATRIX) {
      await test.step(`${vp.label} (${vp.width}x${vp.height})`, async () => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.evaluate(
          (t: "dark" | "light") => window.factoryInvariants!.setTheme(t),
          vp.width === 720 ? ("light" as const) : ("dark" as const),
        );

        // Queue view
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Queue/ }).click();
        await expect(page.getByTestId("factory-queue-rail")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        const queueCheck = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-queue" }));
        expect(queueCheck.stats.checkedControls, `Queue controls at ${vp.label}`).toBeGreaterThan(6);
        expect(queueCheck.stats.hitTestedControls, `Queue hit-tests at ${vp.label}`).toBeGreaterThan(4);
        expect(queueCheck.violations, `Queue violations at ${vp.label}`).toEqual([]);

        const bodyCheck = await page.evaluate(() => window.factoryInvariants!.checkBodyLayoutPreserved());
        expect(bodyCheck, `Body layout preserved at ${vp.label}`).toEqual([]);

        // Enter keyboard focus modality so :focus-visible paints genuine focus rings.
        await page.keyboard.press("Tab");
        const focusCheck = await page.evaluate(() => window.factoryInvariants!.checkViewbarFocusRings());
        expect(focusCheck.checked, `Viewbar focusable controls at ${vp.label}`).toBeGreaterThan(4);
        expect(focusCheck.violations, `Viewbar focus rings at ${vp.label}`).toEqual([]);

        // Board -> Kanban & Timeline
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }).click();
        await expect(page.getByTestId("factory-board-mode")).toBeVisible();
        await page.getByTestId("factory-board-mode").getByRole("tab", { name: "Kanban" }).click();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        const kanbanCheck = await page.evaluate(() => window.factoryInvariants!.checkSurface({
          surface: "factory-board-kanban",
          allowHorizontalScrollSelector: ".factory-kanban, .factory-board__scroll",
        }));
        expect(kanbanCheck.stats.checkedControls, `Kanban controls at ${vp.label}`).toBeGreaterThan(5);
        expect(kanbanCheck.violations, `Kanban violations at ${vp.label}`).toEqual([]);

        await page.getByTestId("factory-board-mode").getByRole("tab", { name: "Timeline" }).click();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const timelineCheck = await page.evaluate(() => window.factoryInvariants!.checkSurface({
          surface: "factory-board-timeline",
          allowHorizontalScrollSelector: ".factory-timeline__grid, .factory-timeline__track",
        }));
        expect(timelineCheck.stats.checkedControls, `Timeline controls at ${vp.label}`).toBeGreaterThan(5);
        expect(timelineCheck.violations, `Timeline violations at ${vp.label}`).toEqual([]);

        // Backlog
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
        await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const backlogCheck = await page.evaluate(() => window.factoryInvariants!.checkSurface({
          surface: "factory-backlog",
        }));
        expect(backlogCheck.stats.checkedControls, `Backlog controls at ${vp.label}`).toBeGreaterThan(5);
        expect(backlogCheck.violations, `Backlog violations at ${vp.label}`).toEqual([]);

        // Backlog with the safeguards slideover open
        const summary = page.getByTestId("factory-safeguards-summary");
        await summary.getByRole("button", { name: "Edit safeguards" }).click();
        const slideover = page.getByTestId("factory-safeguards-slideover");
        const safeguards = slideover.getByTestId("factory-delivery-loop-safeguards");
        await expect(safeguards.getByRole("list", { name: "Failure classification" })).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const safeguardsCheck = await page.evaluate(() => window.factoryInvariants!.checkSurface({
          surface: "factory-backlog-safeguards",
          // The modal slideover covers the window on purpose; check the controls inside it.
          rootSelector: "[data-testid='factory-safeguards-slideover']",
        }));
        expect(safeguardsCheck.stats.checkedControls, `Safeguards controls at ${vp.label}`).toBeGreaterThan(5);
        expect(safeguardsCheck.violations, `Safeguards violations at ${vp.label}`).toEqual([]);
        await slideover.getByRole("button", { name: "Close" }).click();
        await expect(slideover).toHaveCount(0);
        await expect(summary.getByRole("button", { name: "Edit safeguards" })).toBeFocused();
      });
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("Factory popovers, menus, and sheets hold viewport bounds, hit-tests, outside-click dismissal, and Escape focus restoration across 420px and 1200px", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/factory-v3-1.html?theme=dark");
    await expect(page.getByTestId("factory-merge-all")).toBeVisible();
    await page.evaluate(() => window.factoryInvariants!.waitSettled());

    for (const width of [1200, 420] as const) {
      await test.step(`popovers & menus at ${width}px`, async () => {
        await page.setViewportSize({ width, height: 840 });
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Queue/ }).click();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        // 1. Scope picker dialog
        const scopeTrigger = page.getByTestId("factory-scope");
        await scopeTrigger.click();
        await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        const scopeCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-scope-menu']",
          { surface: "factory-scope-menu" },
        ));
        expect(scopeCheck.hitTestedControls, `Scope menu controls at ${width}px`).toBeGreaterThan(2);
        expect(scopeCheck.violations, `Scope menu bounds/hit-tests at ${width}px`).toEqual([]);

        // Filter query keeps popover anchored inside viewport
        await page.getByTestId("factory-scope-filter").fill("docs");
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const scopeFiltered = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-scope-menu']",
          { surface: "factory-scope-menu-filtered" },
        ));
        expect(scopeFiltered.violations, `Filtered scope menu at ${width}px`).toEqual([]);

        // Escape dismisses and restores focus to trigger
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("factory-scope-menu")).toHaveCount(0);
        await expect(scopeTrigger).toBeFocused();

        // Reopen and outside-click dismisses
        await scopeTrigger.click();
        await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
        await page.mouse.click(width - 10, 12);
        await expect(page.getByTestId("factory-scope-menu")).toHaveCount(0);

        // 2. Merge method menu inside DecisionCard (select a Ready PR first so Merge controls render)
        await page.getByTestId("factory-queue-rail").getByRole("button", { name: /#5084/ }).click();
        const methodTrigger = page.locator(".factory-method-toggle").first();
        await expect(methodTrigger).toBeVisible();
        await methodTrigger.scrollIntoViewIfNeeded();
        await methodTrigger.click();
        await expect(page.locator(".factory-method-menu")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const methodCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          ".factory-method-menu",
          { surface: "factory-method-menu" },
        ));
        expect(methodCheck.hitTestedControls, `Merge method controls at ${width}px`).toBeGreaterThanOrEqual(3);
        expect(methodCheck.violations, `Merge method menu at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.locator(".factory-method-menu")).toHaveCount(0);
        await expect(methodTrigger).toBeFocused();

        await methodTrigger.click();
        await expect(page.locator(".factory-method-menu")).toBeVisible();
        await page.mouse.click(width - 10, 12);
        await expect(page.locator(".factory-method-menu")).toHaveCount(0);

        // 3. Drafts popover in Queue rail footer. A narrow window shows the
        // Queue and the decision one at a time, so return to the Queue first.
        const narrowBack = page.getByTestId("factory-narrow-back");
        if (await narrowBack.isVisible()) await narrowBack.click();
        const draftsTrigger = page.getByTestId("factory-drafts");
        await draftsTrigger.scrollIntoViewIfNeeded();
        await draftsTrigger.click();
        await expect(page.getByTestId("factory-drafts-popover")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const draftsCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-drafts-popover']",
          { surface: "factory-drafts-popover" },
        ));
        expect(draftsCheck.hitTestedControls, `Drafts popover controls at ${width}px`).toBeGreaterThan(0);
        expect(draftsCheck.violations, `Drafts popover at ${width}px`).toEqual([]);

        // Move focus inside Drafts popover, press Escape -> closes & restores focus to trigger
        await page.getByTestId("factory-drafts-popover").getByRole("button", { name: "Adopt" }).first().focus();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("factory-drafts-popover")).toHaveCount(0);
        await expect(draftsTrigger).toBeFocused();

        // Reopen and outside-click dismisses
        await draftsTrigger.click();
        await expect(page.getByTestId("factory-drafts-popover")).toBeVisible();
        await page.mouse.click(width - 10, 12);
        await expect(page.getByTestId("factory-drafts-popover")).toHaveCount(0);

        // 4. Backlog row menu (both spacious below and bottom-edge upward flip)
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
        await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const rowMenuTrigger = page.locator(".factory-brow-menu-wrap button[aria-haspopup='menu']").first();
        await rowMenuTrigger.scrollIntoViewIfNeeded();
        await rowMenuTrigger.click();
        await expect(page.locator(".factory-brow-menu")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const rowMenuCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          ".factory-brow-menu",
          { surface: "factory-backlog-row-menu" },
        ));
        expect(rowMenuCheck.hitTestedControls, `Backlog row menu controls at ${width}px`).toBeGreaterThan(0);
        expect(rowMenuCheck.violations, `Backlog row menu at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.locator(".factory-brow-menu")).toHaveCount(0);
        await expect(rowMenuTrigger).toBeFocused();

        await rowMenuTrigger.click();
        await expect(page.locator(".factory-brow-menu")).toBeVisible();
        await page.mouse.click(width - 10, 12);
        await expect(page.locator(".factory-brow-menu")).toHaveCount(0);

        // Pin the last Backlog row trigger right above the bottom of the
        // Backlog scrollport so opening its menu exercises the upward flip.
        const lastRowTrigger = page.locator(".factory-brow-menu-wrap button[aria-haspopup='menu']").last();
        const triggerOffsetFromTop = await lastRowTrigger.evaluate((el) => {
          const host = el.closest<HTMLElement>(".factory-backlog--v31");
          if (host) host.scrollTop = 0;
          return Math.ceil(el.getBoundingClientRect().bottom);
        });
        await page.setViewportSize({ width, height: Math.max(360, triggerOffsetFromTop + 20) });
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        await lastRowTrigger.click();
        const flippedMenu = page.locator(".factory-brow-menu");
        await expect(flippedMenu).toBeVisible();
        await expect(flippedMenu).toHaveAttribute("data-placement", "above");
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const flippedMenuCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          ".factory-brow-menu",
          { surface: "factory-backlog-row-menu-bottom-edge" },
        ));
        expect(flippedMenuCheck.hitTestedControls, `Bottom-edge Backlog menu controls at ${width}px`).toBeGreaterThan(0);
        expect(flippedMenuCheck.violations, `Bottom-edge Backlog menu at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(flippedMenu).toHaveCount(0);
        await page.setViewportSize({ width, height: 840 });
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        // 5. Merge all ready modal sheet (on Queue view)
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Queue/ }).click();
        await expect(page.getByTestId("factory-merge-all")).toBeVisible();
        await page.getByTestId("factory-merge-all").click();
        await expect(page.getByTestId("factory-merge-all-sheet")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const mergeAllCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-merge-all-sheet']",
          { surface: "factory-merge-all-sheet" },
        ));
        expect(mergeAllCheck.hitTestedControls, `Merge all sheet controls at ${width}px`).toBeGreaterThan(2);
        expect(mergeAllCheck.violations, `Merge all sheet at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("factory-merge-all-sheet")).toHaveCount(0);

        // 6. Autopilot slideover & Shortcuts modal sheet
        await page.getByTestId("factory-autopilot-pill").click();
        await expect(page.getByTestId("factory-local-autopilot")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const autopilotCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-policy-slideover']",
          { surface: "factory-local-autopilot" },
        ));
        expect(autopilotCheck.violations, `Autopilot slideover at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("factory-local-autopilot")).toHaveCount(0);

        await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
        await expect(page.getByTestId("factory-shortcuts-sheet")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const shortcutsCheck = await page.evaluate(() => window.factoryInvariants!.checkPopover(
          "[data-testid='factory-shortcuts-sheet']",
          { surface: "factory-shortcuts-sheet" },
        ));
        expect(shortcutsCheck.violations, `Shortcuts sheet at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("factory-shortcuts-sheet")).toHaveCount(0);
      });
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("fast axe-core WCAG 2.2 AA + label-content-name-mismatch + landmark audit passes in dark and light themes", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/factory-v3-1.html?theme=dark");
    await expect(page.getByTestId("factory-merge-all")).toBeVisible();

    for (const theme of ["dark", "light"] as const) {
      await test.step(`axe-core (${theme})`, async () => {
        await page.evaluate((t) => window.factoryInvariants!.setTheme(t), theme);

        // Queue view
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Queue/ }).click();
        await expect(page.getByTestId("factory-queue-rail")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const queueAxe = await runAxeAudit(page);
        expect(
          queueAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Queue axe violations (${theme})`,
        ).toEqual([]);

        // Open Scope dialog
        await page.getByTestId("factory-scope").click();
        await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const scopeAxe = await runAxeAudit(page, "[data-testid='factory-scope-menu']");
        expect(
          scopeAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Scope dialog axe violations (${theme})`,
        ).toEqual([]);
        await page.keyboard.press("Escape");

        // Open Merge all ready sheet
        await page.getByTestId("factory-merge-all").click();
        await expect(page.getByTestId("factory-merge-all-sheet")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const mergeAllAxe = await runAxeAudit(page, "[data-testid='factory-merge-all-sheet']");
        expect(
          mergeAllAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Merge all sheet axe violations (${theme})`,
        ).toEqual([]);
        await page.keyboard.press("Escape");

        // Open Autopilot slideover
        await page.getByTestId("factory-autopilot-pill").click();
        await expect(page.getByTestId("factory-local-autopilot")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const autopilotAxe = await runAxeAudit(page, "[data-testid='factory-local-autopilot']");
        expect(
          autopilotAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Autopilot slideover axe violations (${theme})`,
        ).toEqual([]);
        await page.keyboard.press("Escape");

        // Board view
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }).click();
        await expect(page.getByTestId("factory-board-mode")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const boardAxe = await runAxeAudit(page);
        expect(
          boardAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Board axe violations (${theme})`,
        ).toEqual([]);

        // Backlog view
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
        await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        const backlogAxe = await runAxeAudit(page);
        expect(
          backlogAxe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `Backlog axe violations (${theme})`,
        ).toEqual([]);
      });
    }
  });

  test("the axe audit reports an unnamed Factory Projects dialog", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/factory-v3-1.html?theme=dark");
    await page.getByTestId("factory-scope").click();
    const projects = page.getByRole("dialog", { name: "Projects in Factory" });
    await expect(projects).toBeVisible();
    await projects.evaluate((dialog) => dialog.removeAttribute("aria-label"));

    const audit = await runAxeAudit(page, "[data-testid='factory-scope-menu']");
    expect(audit.violations.map((violation) => violation.id)).toContain("aria-dialog-name");
  });

  test("mutation kill-power: injected Factory layout, popover-bounds, and occlusion regressions fail their invariants", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    await page.goto("/factory-v3-1.html?theme=dark");
    await expect(page.getByTestId("factory-merge-all")).toBeVisible();
    await page.evaluate(() => window.factoryInvariants!.waitSettled());

    const runFault = async (fault: FactoryFaultInjectionKind) => {
      await page.evaluate((f) => window.factoryInvariants!.injectFault(f), fault);
    };

    await runFault("viewbar-overflow");
    const overflow = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-queue" }));
    expect(overflow.violations.some((v) => v.invariant === "no-horizontal-overflow" || v.invariant === "control-clipped")).toBe(true);
    await runFault("none");

    await page.getByTestId("factory-scope").click();
    await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
    await runFault("scope-popover-clips-right");
    const clipped = await page.evaluate(() => window.factoryInvariants!.checkPopover("[data-testid='factory-scope-menu']"));
    expect(clipped.violations.some((v) => v.invariant === "popover-viewport-bounds")).toBe(true);
    await runFault("none");
    await page.keyboard.press("Escape");

    await page.getByTestId("factory-queue-rail").getByRole("button", { name: /#5084/ }).click();
    await expect(page.locator(".factory-method-toggle").first()).toBeVisible();
    await runFault("merge-method-occluded");
    const occluded = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-queue" }));
    expect(occluded.violations.some((v) => v.invariant === "interactive-hit-test")).toBe(true);
    await runFault("none");
  });

  test("Factory Backlog direct tracker links keep geometry, hit-tests, and a11y clean at 1440px and 650px in Dark and Light", async ({ page }) => {
    for (const theme of ["dark", "light"] as const) {
      for (const width of [1440, 650]) {
        await page.setViewportSize({ width, height: 840 });
        await page.goto(`/factory-v3-1.html?theme=${theme}`);
        await page.evaluate(() => {
          (window as unknown as { __openedUrls?: Array<[string, string, string]> }).__openedUrls = [];
          window.open = ((url?: string | URL, target?: string, features?: string) => {
            (window as unknown as { __openedUrls?: Array<[string, string, string]> }).__openedUrls!.push([
              String(url ?? ""),
              String(target ?? ""),
              String(features ?? ""),
            ]);
            return null;
          }) as typeof window.open;
        });

        await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
        await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());

        const intakeList = page.getByRole("list", { name: "Intake" });
        const linearLink = intakeList.getByRole("button", { name: /Linear PWR-422/i }).first();
        const githubLink = intakeList.getByRole("button", { name: /Issue #123/i }).first();
        const pipeLink = page.getByTestId("factory-delivery-loop").getByRole("button", { name: /Open PWR-418 in Linear/i }).first();
        await expect(linearLink).toBeVisible();
        await expect(githubLink).toBeVisible();
        await expect(pipeLink).toBeVisible();

        // Tracker-only rows must not render a redundant 1-item kebab menu.
        const linearRow = linearLink.locator("xpath=ancestor::*[@role='listitem']");
        await expect(linearRow.locator(".factory-brow-menu-wrap")).toHaveCount(0);

        // Monospace typography and hover color transitions must not be clobbered by .factory-tracker-link cascade rules.
        const pipeStyleRest = await pipeLink.evaluate((el) => {
          const probe = document.createElement("span");
          probe.className = "factory-mono";
          probe.style.color = "var(--text-primary)";
          document.body.appendChild(probe);
          const expectedMono = getComputedStyle(probe).fontFamily;
          const expectedPrimary = getComputedStyle(probe).color;
          probe.remove();
          const style = getComputedStyle(el);
          return {
            fontFamily: style.fontFamily,
            restColor: style.color,
            expectedMono,
            expectedPrimary,
          };
        });
        expect(pipeStyleRest.fontFamily).toBe(pipeStyleRest.expectedMono);
        expect(pipeStyleRest.restColor).not.toBe(pipeStyleRest.expectedPrimary);
        await pipeLink.hover();
        await expect.poll(async () => pipeLink.evaluate((el) => getComputedStyle(el).color)).toBe(pipeStyleRest.expectedPrimary);

        // Clicking opens externalUrl directly without opening any menu.
        await linearLink.click();
        await githubLink.click();
        await pipeLink.click();
        const opened = await page.evaluate(
          () => (window as unknown as { __openedUrls?: Array<[string, string, string]> }).__openedUrls ?? [],
        );
        expect(opened).toEqual([
          ["https://linear.app/pwrdrvr/issue/PWR-422", "_blank", "noopener,noreferrer"],
          ["https://github.com/pwrdrvr/PwrAgnt/issues/123", "_blank", "noopener,noreferrer"],
          ["https://linear.app/pwrdrvr/issue/PWR-418", "_blank", "noopener,noreferrer"],
        ]);
        await expect(page.locator(".factory-brow-menu")).toHaveCount(0);

        // Zero overlap, zero unintended clipping, zero horizontal overflow.
        const check = await page.evaluate(
          (surface) => window.factoryInvariants!.checkSurface({ surface }),
          `factory-backlog-tracker-links-${theme}-${width}`,
        );
        expect(check.violations, `Backlog tracker links ${theme} at ${width}px`).toEqual([]);

        const audit = await runAxeAudit(page, "[data-testid='factory-backlog']");
        expect(audit.violations, `Backlog axe ${theme} at ${width}px`).toEqual([]);
      }
    }
  });
});
