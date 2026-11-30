import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const themeSpecDir = path.dirname(fileURLToPath(import.meta.url));

type Rgb = {
  blue: number;
  green: number;
  red: number;
};

function parseRgb(value: string): Rgb {
  const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) {
    throw new Error(`Expected CSS rgb() color, got: ${value}`);
  }

  return {
    red: Number.parseInt(match[1], 10),
    green: Number.parseInt(match[2], 10),
    blue: Number.parseInt(match[3], 10),
  };
}

function relativeLuminance(color: Rgb): number {
  const [red, green, blue] = [color.red, color.green, color.blue].map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground: Rgb, background: Rgb): number {
  const [lighter, darker] = [
    relativeLuminance(foreground),
    relativeLuminance(background),
  ].sort((left, right) => right - left);

  return (lighter + 0.05) / (darker + 0.05);
}

async function computedStyle(locator: Locator, property: string): Promise<string> {
  return await locator.evaluate((element, styleProperty) =>
    getComputedStyle(element).getPropertyValue(styleProperty).trim(),
  property);
}

async function computedPseudoStyle(
  locator: Locator,
  pseudoElement: string,
  property: string
): Promise<string> {
  return await locator.evaluate(
    (element, params) =>
      getComputedStyle(element, params.pseudoElement)
        .getPropertyValue(params.property)
        .trim(),
    { property, pseudoElement }
  );
}

async function assertReadableText(params: {
  background: Locator;
  foreground: Locator;
  label: string;
  minimum?: number;
}) {
  const foregroundColor = parseRgb(await computedStyle(params.foreground, "color"));
  const backgroundColor = parseRgb(
    await computedStyle(params.background, "background-color")
  );

  expect(
    contrastRatio(foregroundColor, backgroundColor),
    params.label
  ).toBeGreaterThanOrEqual(params.minimum ?? 4.5);
}

async function assertTangerineFocusRing(locator: Locator, focusTarget = locator) {
  await expect
    .poll(async () => {
      await focusTarget.focus();
      const [isActive, outline] = await Promise.all([
        focusTarget.evaluate((element) => document.activeElement === element),
        locator.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            outlineColor: style.outlineColor,
            outlineStyle: style.outlineStyle,
          };
        }),
      ]);
      return {
        isActive,
        ...outline,
      };
    })
    .toEqual({
      isActive: true,
      outlineColor: "rgb(255, 138, 31)",
      outlineStyle: "solid",
    });
}

async function openTodoThread(page: Page) {
  await page
    .getByRole("button", { name: /Add AGENTS docs for media VCL/i })
    .first()
    .click();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Add AGENTS docs for media VCL",
    })
  ).toBeVisible();
}

test("renders the desktop shell with the black-first Tangerine Terminal theme", async ({ browserName: _browserName }, testInfo) => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      themeSpecDir,
      "fixtures/codex-todo-list/replay.fixture.json"
    ),
    windowSize: {
      height: 920,
      width: 1440,
    },
  });

  try {
    await openTodoThread(app.window);

    const shell = app.window.locator(".app-shell");
    const sidebar = app.window.locator(".sidebar");
    const transcriptPanel = app.window.locator(".transcript-panel");
    const composer = app.window.locator(".composer");
    const activeLens = app.window.locator(".lens-switch__button.is-active");
    const selectedRow = app.window.locator(".thread-row.is-selected").first();
    const primaryButton = app.window.locator(".composer__send-split-pill").first();
    const composerInput = app.window.getByRole("textbox", { name: "Reply", exact: true });
    // The editor fills its scroller edge to edge, which clipped all of its
    // own outline, so the box around it draws the ring: the composer box
    // that holds the input and its control row.
    const composerBox = app.window.locator(".composer__box", {
      has: composerInput,
    });
    const sendButton = app.window.getByRole("button", { name: "Send" });

    await expect(shell).toHaveCSS("background-color", "rgb(0, 0, 0)");
    await expect(sidebar).toHaveCSS("background-color", "rgb(5, 5, 5)");
    // Issue #240: the transcript and composer panes are both
    // transparent — they ride the app-shell's `--bg-app` background.
    // The textarea / picker buttons inside the composer carry their
    // own bg-input + border styling, which is enough visual
    // differentiation without tinting the whole composer surface.
    await expect(transcriptPanel).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect(composer).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(activeLens).toHaveCSS("background-color", "rgb(18, 8, 0)");
    await expect(activeLens).toHaveCSS("color", "rgb(255, 179, 92)");
    await expect(primaryButton).toHaveCSS("background-color", "rgb(18, 8, 0)");
    await expect(sendButton).toHaveCSS("color", "rgb(255, 179, 92)");
    // --accent-border now derives via color-mix(in srgb, var(--accent) 42%,
    // transparent). Chromium serializes the computed value as either
    // `rgba(...)` (older versions) or `color(srgb r g b / a)` (newer
    // versions, including the CI runner) — both forms are
    // mathematically the same color. Match either.
    await expect(selectedRow).toHaveCSS(
      "border-left-color",
      /^(?:rgba\(255, 138, 31, 0\.42\)|color\(srgb 1 0\.541176 0\.121569 \/ 0\.42\))$/,
    );
    // The selected-row marker is an inset accent edge on the row itself,
    // not a ::before bar inside it.
    await expect(selectedRow).toHaveCSS(
      "box-shadow",
      "rgb(255, 138, 31) 2px 0px 0px 0px inset",
    );
    expect(await computedPseudoStyle(selectedRow, "::before", "content")).toBe("none");

    await assertReadableText({
      background: sidebar,
      foreground: app.window.locator(".thread-row__title").first(),
      label: "thread row title on sidebar",
    });
    // Issue #240: transcript-panel is transparent now, so its
    // `background-color` reads as `rgba(0, 0, 0, 0)` and would defeat
    // the contrast calculation. The actual visible surface behind
    // transcript text is the app-shell's `--bg-app`. Use that as the
    // readability reference.
    await assertReadableText({
      background: shell,
      foreground: app.window.locator(".transcript-message__text").first(),
      label: "transcript body on app shell",
    });
    // Issue #240: the "Reply" / "New thread" eyebrow was removed
    // from the composer. The input's own `aria-label` and placeholder
    // already convey what the row is for, so there's no longer a
    // text node sitting directly on the composer's bg-panel surface
    // to assert contrast against. The textarea / picker children all
    // carry their own bg-input or button styling.
    await app.window.screenshot({
      path: testInfo.outputPath("tangerine-terminal-wide.png"),
    });

    await assertTangerineFocusRing(activeLens);
    await assertTangerineFocusRing(composerBox, composerInput);
    await composerInput.fill("Focus ring check");
    await expect(sendButton).toBeEnabled();
    await assertTangerineFocusRing(primaryButton, sendButton);
  } finally {
    await app.close();
  }
});

test("keeps workflow states, scanner phases, and narrow desktop layout stable", async ({ browserName: _browserName }, testInfo) => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      themeSpecDir,
      "fixtures/approval-pending/replay.fixture.json"
    ),
    windowSize: {
      height: 760,
      width: 980,
    },
  });

  try {
    await app.window
      .getByRole("button", { name: /Approval pending replay/i })
      .first()
      .click();
    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Approval pending replay",
      })
    ).toBeVisible();

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("Read /etc/hosts and tell me the first three lines.");
    await app.window.getByRole("button", { name: "Send" }).click();
    await app.advance({ stepId: "status-active-1" });
    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "request-approval-1" });

    const transcriptPanel = app.window.locator(".transcript-panel");
    const contextRail = app.window.locator(".context-rail");
    const composer = app.window.locator(".composer");
    const shell = app.window.locator(".app-shell");
    const approval = app.window.getByRole("group", { name: "Pending approval" });

    await expect(transcriptPanel).toBeVisible();
    await expect(contextRail).toBeVisible();
    await expect(composer).toBeVisible();
    await expect(approval).toContainText("Run command");
    await expect(approval).not.toContainText("item/commandExecution/requestApproval");
    await expect(approval).toContainText(
      "Do you want to allow a read-only agent instruction discovery command outside the sandbox?"
    );
    await expect(approval.getByText("Command:")).toHaveCount(0);
    await expect(approval.locator("pre code")).toHaveText(
      "Get-ChildItem -Force | Select-Object Name,Mode; Get-ChildItem -Recurse -Filter AGENTS.md -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName"
    );
    await approval.getByRole("button", { name: "More" }).click();
    const allowPrefix = app.window
      .getByRole("menu", { name: "More approval choices" })
      .getByRole("menuitem", {
        name: /Always allow prefix: C:\\Program Files\\WindowsApps\\Microsoft\.PowerShell_.*\\pwsh\.exe -Command Get-ChildItem/,
      });
    await expect(allowPrefix).toBeVisible();
    await expect(allowPrefix.locator("code")).toContainText(
      "Get-ChildItem -Force"
    );
    await app.window.keyboard.press("Escape");
    await expect(app.window.getByRole("status")).toContainText("Waiting for approval");
    await expect(app.window.locator(".thinking-scanner").first()).toBeVisible();
    const scannerStartTimes = await app.window
      .locator(".thinking-scanner__beam")
      .evaluateAll((elements) =>
        elements.flatMap((element) =>
          element.getAnimations().map((animation) => animation.startTime)
        )
      );
    expect(scannerStartTimes.length).toBeGreaterThan(1);
    expect(new Set(scannerStartTimes)).toEqual(new Set([0]));

    // Issue #240: transcript-panel is transparent — read against the
    // app-shell `--bg-app` for the readability calc.
    await assertReadableText({
      background: shell,
      foreground: approval.locator(".transcript-request__prompt"),
      label: "approval prompt on app shell",
    });

    const transcriptBox = await transcriptPanel.boundingBox();
    const composerBox = await composer.boundingBox();
    expect(transcriptBox?.width ?? 0, "narrow transcript width").toBeGreaterThan(320);
    expect(composerBox?.width ?? 0, "narrow composer width").toBeGreaterThan(320);

    await app.window.screenshot({
      path: testInfo.outputPath("tangerine-terminal-narrow-approval.png"),
    });
  } finally {
    await app.close();
  }
});
