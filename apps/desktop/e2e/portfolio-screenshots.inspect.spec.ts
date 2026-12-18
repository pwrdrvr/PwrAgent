import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyDesktopSettingsPatch } from "../src/main/settings/desktop-config";
import { expect, test, type ElectronApplication, type Locator, type Page } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";
import { serveFactoryTimelineBoard } from "./fixtures/factory-timeline-board";
import {
  startInProcessFederationGateway,
  type InProcessFederationGateway,
} from "./fixtures/federation-gateway";
import {
  createPortfolioWorktrees,
  PORTFOLIO_REVIEW_FINDINGS,
  PORTFOLIO_REVIEW_THREAD,
  seedPortfolioState,
  writePortfolioReplayFixture,
} from "./fixtures/portfolio-screenshots";
import {
  createShowcaseRepos,
  resetShowcaseHomeRoot,
  SHOWCASE_CHAT_THREAD,
  SHOWCASE_PERSONA,
  SHOWCASE_TERMINAL_COMMANDS,
  showcaseRemoteDirectories,
  showcaseRemoteThreads,
  writeShowcaseAcpAgents,
  writeShowcaseClaudeCli,
  writeShowcaseConfig,
  writeShowcaseReplayFixture,
  writeShowcaseShellProfile,
} from "./fixtures/showcase-screenshots";
import { resolveScreenshotAppearance } from "./fixtures/screenshot-appearance";
import { focusStarMapWindow, openStarMapWindow } from "./fixtures/star-map-window";
import { expectTerminalText } from "./fixtures/terminal-text";

// Print-portfolio captures: 1600x1000 logical windows rendered at a device
// scale factor of 2, so every PNG is 3200x2000 and holds up at 300 dpi.
// Light theme unless PWRAGENT_SCREENSHOT_THEME says otherwise.
//
// Unlike the README spec, this one does not use `capture-window.swift`. The
// lab's E2E guest has a 1x display, where a native window capture is 1x, and
// Electron ignores an emulated device scale factor when it reads a frame
// back. So each view is driven at 1600x1000 and zoom 100%, and for the frame
// itself the window is resized to 3200x2000 at zoom 200%. The CSS viewport
// stays 1600x1000, the renderer paints two device pixels per CSS pixel, and
// the frame is read back at its real size. That is a real 2x render, not an
// upscale. It has no OS chrome: no traffic lights, no rounded corners.
//
//   pnpm --filter @pwragent/desktop screenshot:portfolio
//
// PNGs land in test-results/portfolio/ (or PWRAGENT_PORTFOLIO_OUTPUT_DIR),
// named for the print set. Per-step notes and accessibility snapshots go to
// its diagnostics/ folder. See docs/screenshots.md, "Portfolio captures".

const specDir = path.dirname(fileURLToPath(import.meta.url));
const outputDir = process.env.PWRAGENT_PORTFOLIO_OUTPUT_DIR
  ? path.resolve(process.env.PWRAGENT_PORTFOLIO_OUTPUT_DIR)
  : path.resolve(specDir, "../test-results/portfolio");
const diagnosticsDir = path.join(outputDir, "diagnostics");

const WINDOW_SIZE = { width: 1600, height: 1000 } as const;
const SCALE = 2;
const APPEARANCE = {
  ...resolveScreenshotAppearance(),
  // The shared resolver defaults to dark for the README captures; print
  // wants light unless the run asks for something else.
  ...(process.env.PWRAGENT_SCREENSHOT_THEME ? {} : { theme: "light" as const }),
};
const SHOWCASE_GATEWAY_INSTANCE_ID = "e2e_gateway_riley0ws";

test.skip(
  process.env.PWRAGENT_PORTFOLIO_CAPTURE !== "1",
  "Set PWRAGENT_PORTFOLIO_CAPTURE=1 to capture the portfolio screenshots.",
);

function note(line: string): void {
  mkdirSync(diagnosticsDir, { recursive: true });
  writeFileSync(path.join(diagnosticsDir, "notes.txt"), `${line}\n`, { flag: "a" });
}

type AppHandle = { electronApp: ElectronApplication };

async function setWindowScale(app: AppHandle, page: Page, scale: number): Promise<void> {
  const browserWindow = await app.electronApp.browserWindow(page);
  await browserWindow.evaluate((win, next) => {
    win.setMinimumSize(0, 0);
    win.setContentSize(next.width, next.height);
    win.webContents.setZoomFactor(next.zoom);
  }, { width: WINDOW_SIZE.width * scale, height: WINDOW_SIZE.height * scale, zoom: scale });
  await expect
    .poll(
      () => page.evaluate(() => `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}`),
      { timeout: 15_000 },
    )
    .toBe(`${WINDOW_SIZE.width}x${WINDOW_SIZE.height}@${scale}`);
}

/** Size a window for driving: 1600x1000 at zoom 100%, motion parked. */
async function prepareWindow(app: AppHandle, page: Page): Promise<void> {
  await setWindowScale(app, page, 1);
  await page.emulateMedia({ reducedMotion: "reduce" });
}

function pngSize(file: string): { width: number; height: number } {
  const header = readFileSync(file).subarray(0, 24);
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

/**
 * What the running test owes and what went wrong so far. A test calls
 * `beginCaptures` with the frames it writes and `expectCleanCaptures` at the
 * end, so a frame that was not written, a frame of the wrong size, or an
 * optional step that failed fails the test once its other frames are taken.
 */
const run = {
  expected: [] as string[],
  written: new Set<string>(),
  problems: [] as string[],
};

/**
 * Start a test: forget the last test's state, and delete this test's frames
 * so a frame it fails to write is not left over from an earlier run.
 */
function beginCaptures(files: string[]): void {
  run.expected = files;
  run.written.clear();
  run.problems = [];
  for (const file of files) rmSync(path.join(outputDir, file), { force: true });
  note(`--- ${test.info().title} at ${new Date().toISOString()}`);
}

/**
 * Write the window's current frame as a lossless 2x PNG, then put the window
 * back at zoom 100% so the test can keep driving it with the pointer.
 * `ensure` runs at 200%, for state a resize can dismiss. It may use the
 * keyboard and DOM clicks, but not pointer coordinates.
 */
async function capture(
  app: AppHandle,
  page: Page,
  basename: string,
  ensure?: () => Promise<void>,
): Promise<void> {
  mkdirSync(outputDir, { recursive: true });
  await page.mouse.move(-10, -10);
  await setWindowScale(app, page, SCALE);
  try {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.waitForTimeout(1_200);
    if (ensure) {
      await ensure();
      await page.waitForTimeout(600);
    }
    const state = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      dpr: window.devicePixelRatio,
      inner: `${window.innerWidth}x${window.innerHeight}`,
    }));
    const file = path.join(outputDir, basename);
    const browserWindow = await app.electronApp.browserWindow(page);
    const png = await browserWindow.evaluate(async (win) => {
      const image = await win.webContents.capturePage();
      return image.toPNG().toString("base64");
    });
    writeFileSync(file, Buffer.from(png, "base64"));
    run.written.add(basename);
    const size = pngSize(file);
    note(`${basename}: ${size.width}x${size.height} ${JSON.stringify(state)}`);
    if (size.width !== WINDOW_SIZE.width * SCALE || size.height !== WINDOW_SIZE.height * SCALE) {
      run.problems.push(`${basename} is ${size.width}x${size.height}`);
    }
  } finally {
    // Put the window back even when the frame failed, so later steps drive
    // it at the scale they expect.
    await setWindowScale(app, page, 1);
    await page.waitForTimeout(400);
  }
}

function expectCleanCaptures(): void {
  const missing = run.expected.filter((file) => !run.written.has(file));
  const problems = [
    ...run.problems,
    ...missing.map((file) => `${file} was not written`),
  ];
  expect(problems).toEqual([]);
}

/** What the page looked like and exposed, for working out the next step. */
async function dump(page: Page, name: string): Promise<void> {
  mkdirSync(diagnosticsDir, { recursive: true });
  try {
    const snapshot = await page.locator("body").ariaSnapshot({ timeout: 10_000 });
    writeFileSync(path.join(diagnosticsDir, `${name}.aria.yml`), snapshot, "utf8");
  } catch (error) {
    note(`${name}: aria snapshot failed: ${String(error)}`);
  }
}

/**
 * Run one step whose failure should not stop the test's other frames. A
 * failure is noted and recorded, and fails the test at `expectCleanCaptures`.
 */
async function attempt(name: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    const message = `step failed: ${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    note(message);
    run.problems.push(message);
  }
}

async function onFailure(page: Page | undefined, name: string, error: unknown): Promise<never> {
  note(`TEST FAILED: ${name}: ${error instanceof Error ? error.message : String(error)}`);
  if (page) {
    await dump(page, `failed-${name}`);
    await page.screenshot({ path: path.join(diagnosticsDir, `failed-${name}.png`) }).catch(() => undefined);
  }
  throw error;
}

function showcaseEnv(homeRoot: string) {
  const claude = writeShowcaseClaudeCli(homeRoot);
  const acp = writeShowcaseAcpAgents(homeRoot);
  return {
    PATH: [claude.binDir, acp.binDir, path.dirname(process.execPath), process.env.PATH]
      .filter(Boolean)
      .join(path.delimiter),
    CLAUDE_CONFIG_DIR: claude.configDir,
    PWRAGENT_E2E_ACP_DISCOVERY_ROOT: acp.root,
    SHELL: "/bin/zsh",
  };
}

function writeConfig(homeRoot: string): void {
  writeShowcaseConfig({
    homeRoot,
    instanceLabel: SHOWCASE_PERSONA.localMachine,
    extraToml: ["antigravity", "gemini", "grok", "kimi", "qwen"]
      .map((agent) => `[acp_agents.${agent}]\nenabled = true\n`)
      .join("\n"),
  });
}

/** The README showcase, unchanged but for the window size and theme. */
async function launchShowcaseApp() {
  const homeRoot = resetShowcaseHomeRoot();
  const repos = createShowcaseRepos(homeRoot);
  writeShowcaseShellProfile(homeRoot);
  writeConfig(homeRoot);
  const env = showcaseEnv(homeRoot);
  const fixturePath = writeShowcaseReplayFixture({ homeRoot, repos });
  return await launchElectronApp({
    fixturePath,
    homeRoot,
    windowSize: WINDOW_SIZE,
    appearance: APPEARANCE,
    secretStorage: "memory",
    env,
  });
}

/** The showcase with worktrees, a plan, diffs, a review and PR state. */
async function launchPortfolioApp(options: { reviewThreadActive: boolean }) {
  const homeRoot = resetShowcaseHomeRoot();
  const repos = createShowcaseRepos(homeRoot, { portfolio: true });
  const worktrees = createPortfolioWorktrees(homeRoot, repos);
  writeShowcaseShellProfile(homeRoot);
  writeConfig(homeRoot);
  const env = showcaseEnv(homeRoot);
  const fixturePath = writePortfolioReplayFixture({
    homeRoot,
    repos,
    worktrees,
    reviewThreadActive: options.reviewThreadActive,
  });
  return await launchElectronApp({
    fixturePath,
    homeRoot,
    windowSize: WINDOW_SIZE,
    appearance: APPEARANCE,
    secretStorage: "memory",
    env: {
      ...env,
      // The seeded pull requests are invented; nothing may ask a forge CLI.
      PWRAGENT_GH_ENABLED: "false",
      PWRAGENT_GLAB_ENABLED: "false",
    },
    preLaunchHook: async (root: string) => {
      applyDesktopSettingsPatch(
        path.join(root, ".pwragent/profiles/default/config.toml"),
        { experimental: { threadPricingSummary: true } },
      );
      await seedPortfolioState(root);
    },
  });
}

async function openDirectoriesLens(page: Page): Promise<void> {
  await page.getByRole("complementary", { name: "Threads" })
    .getByRole("tablist", { name: "Thread lenses" })
    .getByRole("tab", { name: "Directories", exact: true })
    .click();
  const header = (repo: string) =>
    page.getByRole("button", { name: new RegExp(`^${repo}(,|$)`) }).first();
  for (const repo of ["billing-service", "infra", "mobile-app"]) {
    await attempt(`expand ${repo}`, async () => {
      await expect(header(repo)).toBeVisible({ timeout: 5_000 });
      if ((await header(repo).getAttribute("aria-expanded")) === "false") await header(repo).click();
    });
  }
  // A click on a project's header selects that project and outlines it, and
  // selecting a thread does not clear that. Click the open thread's own
  // project last, so the outline sits above the open thread: once to select
  // it (which collapses it) and again to expand it.
  await attempt("select storefront", async () => {
    await header("storefront").click({ timeout: 5_000 });
    if ((await header("storefront").getAttribute("aria-expanded")) === "false") await header("storefront").click();
    await expect(header("storefront")).toHaveAttribute("aria-expanded", "true");
  });
  const pressed = await page
    .locator('[aria-expanded][aria-pressed="true"]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label") ?? element.textContent ?? ""));
  note(`directories: selected ${JSON.stringify(pressed)}`);
  await blur(page);
}

/** Drop keyboard focus, so no focus ring is in the frame. */
async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

test("01 main window, 06 turn usage, 07 Decisions — Directories lens, task plan, transcript and changes", async () => {
  test.setTimeout(240_000);
  beginCaptures([
    "01b-main-window-turn-collapsed.png",
    "01-main-window.png",
    "06-turn-usage-pricing.png",
    "07-decisions-tab.png",
  ]);
  const app = await launchPortfolioApp({ reviewThreadActive: true });
  const page = app.window;
  try {
    await prepareWindow(app, page);
    await page.getByRole("button", { name: SHOWCASE_CHAT_THREAD.title, exact: true }).first().click();
    await expect(page.getByRole("heading", { level: 2, name: SHOWCASE_CHAT_THREAD.title })).toBeVisible();
    const edits = page.getByRole("complementary", { name: /^Edited 2 files/ });
    await expect(edits).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Transcript" }).getByText("4 out of 5 tasks completed", { exact: true }),
    ).toBeVisible();
    await openDirectoriesLens(page);
    await page.waitForTimeout(1_000);
    await expect(page.getByRole("heading", { level: 2, name: SHOWCASE_CHAT_THREAD.title })).toBeVisible();

    // The Edits panel starts docked above the composer. Move it to the rail's
    // Changes view and open the spec's diff there.
    const rail = page.getByRole("complementary", { name: "Thread context" });
    const details = rail.getByRole("tablist", { name: "Details" });
    await details.getByRole("tab", { name: /^Changes/ }).click();
    await edits.getByRole("button", { name: "Move edited files to the sidebar Edits panel", exact: true }).click();
    await rail.getByRole("button", { name: /^Update cart\.spec\.ts/ }).first().click();
    await expect(rail.getByText("waitForPaymentFrame").first()).toBeVisible();
    await page.waitForTimeout(1_500);
    await blur(page);
    await dump(page, "01b");
    await capture(app, page, "01b-main-window-turn-collapsed.png");

    await page.getByRole("button", { name: /^Worked for/ }).first().click();
    await page.waitForTimeout(1_500);
    await blur(page);
    await dump(page, "01a");
    await capture(app, page, "01-main-window.png");

    // The same thread's turn usage and cost, then the Decisions tab.
    const panels = rail.getByRole("tablist", { name: "Context panels" });
    for (const tab of [
      { name: "Pricing", file: "06-turn-usage-pricing.png" },
      { name: "Decisions", file: "07-decisions-tab.png" },
    ]) {
      await attempt(`rail ${tab.name} tab`, async () => {
        await panels.getByRole("tab", { name: tab.name }).click({ timeout: 5_000 });
        await page.waitForTimeout(1_500);
        await blur(page);
        await dump(page, tab.file.replace(/\.png$/, ""));
        await capture(app, page, tab.file);
      });
    }
    expectCleanCaptures();
  } catch (error) {
    await onFailure(page, "01-main-window", error);
  } finally {
    await app.close();
  }
});

async function enrollFederationGateway(window: Page, gateway: InProcessFederationGateway): Promise<void> {
  await window.getByRole("button", { name: "Open settings" }).click();
  await window
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Federation", exact: true })
    .click();
  await window.getByText("Full invites", { exact: true }).click();
  await window.getByLabel("Import invite").fill(gateway.invite);
  await window.getByRole("button", { name: "Import invite" }).click();
  await gateway.waitForConnection(30_000);
  await expect(
    window.getByRole("region", { name: "Connection" }).getByText("Connected", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await window.getByRole("button", { name: "Exit Settings" }).click();
}

async function chooseChatCardAutoAccess(map: Page, chat: Locator): Promise<void> {
  await chat.getByRole("button", { name: /^Access:/ }).click();
  const level = map.getByRole("slider", { name: "Access level" });
  await level.focus();
  await level.press("ArrowRight");
  await expect(chat.getByRole("button", { name: /^Access: Auto/ })).toBeVisible();
  await map.keyboard.press("Escape");
}

test("02 star map — Orbit layout, two machines, a chat card and its terminal", async () => {
  test.setTimeout(300_000);
  beginCaptures([
    "02-star-map.png",
    "02b-star-map-closer.png",
  ]);
  // The README capture's pointer targets are for a 1440x900 window.
  const k = WINDOW_SIZE.width / 1440;
  const gateway = await startInProcessFederationGateway({
    instanceId: SHOWCASE_GATEWAY_INSTANCE_ID,
    instanceLabel: SHOWCASE_PERSONA.remoteMachine,
    announceInstanceLabel: true,
    threads: showcaseRemoteThreads(),
    directories: showcaseRemoteDirectories(),
  });
  let app: Awaited<ReturnType<typeof launchShowcaseApp>> | undefined;
  let map: Page | undefined;
  try {
    app = await launchShowcaseApp();
    await enrollFederationGateway(app.window, gateway);

    const launched = app;
    const mapWindow = await openStarMapWindow(app, { viaPreload: true });
    map = mapWindow;
    await focusStarMapWindow(app, map);
    await prepareWindow(app, map);

    const starMap = mapWindow.getByRole("region", { name: "Star Map", exact: true });
    await expect(
      starMap.getByRole("button", { name: `Open thread: ${SHOWCASE_CHAT_THREAD.title}` }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      starMap.getByRole("button", { name: "Open thread: Cache thumbnails at the edge" }),
    ).toBeAttached({ timeout: 30_000 });
    await expect(
      mapWindow.locator(".star-map-instance", { hasText: SHOWCASE_PERSONA.remoteMachine }),
    ).toBeAttached();

    // Zoom out (Control+wheel is the pinch gesture) until both machines and
    // their threads fit beside the chat card, then center them there.
    const stage = { x: 420, y: 62, width: WINDOW_SIZE.width - 420 - 30, height: WINDOW_SIZE.height - 62 - 70 };
    const center = { x: WINDOW_SIZE.width / 2, y: WINDOW_SIZE.height / 2 };
    const extent = async () => {
      const boxes = [];
      const items = [
        ...await mapWindow.locator(".star-map-instance").all(),
        ...await starMap.getByRole("button", { name: /^Open thread:/ }).all(),
      ];
      for (const item of items) {
        const box = await item.boundingBox();
        if (box) boxes.push(box);
      }
      if (boxes.length === 0) throw new Error("The Star Map has nothing laid out");
      const left = Math.min(...boxes.map((box) => box.x));
      const top = Math.min(...boxes.map((box) => box.y));
      const right = Math.max(...boxes.map((box) => box.x + box.width));
      const bottom = Math.max(...boxes.map((box) => box.y + box.height));
      return { left, top, width: right - left, height: bottom - top };
    };
    // The map multiplies its scale by (1 - deltaY / 240) per wheel event.
    const zoomBy = async (factor: number) => {
      await mapWindow.mouse.move(center.x, center.y);
      await mapWindow.keyboard.down("Control");
      await mapWindow.mouse.wheel(0, 240 * (1 - factor));
      await mapWindow.keyboard.up("Control");
      await mapWindow.waitForTimeout(600);
    };
    const frame = async (target: { x: number; y: number }, of: () => Promise<{ x: number; y: number }>) => {
      const at = await of();
      await mapWindow.mouse.move(center.x, center.y);
      await mapWindow.mouse.wheel(at.x - target.x, at.y - target.y);
      await mapWindow.waitForTimeout(600);
    };
    const extentCenter = async () => {
      const size = await extent();
      return { x: size.left + size.width / 2, y: size.top + size.height / 2 };
    };
    let mapScale = 1;
    for (let step = 0; step < 4; step += 1) {
      const size = await extent();
      const factor = Math.min(1, stage.width / size.width, stage.height / size.height);
      note(`star map extent ${step}: ${Math.round(size.width)}x${Math.round(size.height)} scale ${mapScale.toFixed(3)}`);
      if (factor > 0.995) break;
      await zoomBy(factor * 0.99);
      mapScale *= factor * 0.99;
    }
    await frame({ x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 }, extentCenter);

    await starMap
      .getByRole("button", { name: `Open thread: ${SHOWCASE_CHAT_THREAD.title}` })
      .click();
    const chat = mapWindow.getByRole("region", { name: `Chat: ${SHOWCASE_CHAT_THREAD.title}` });
    await expect(chat).toBeVisible();
    await expect(chat.getByText("Auto-fix PR started")).toBeVisible();
    // Park the chat card top left. A drag can snap, so measure and repeat.
    const parkChat = async (target: { x: number; y: number }) => {
      for (let pass = 0; pass < 4; pass += 1) {
        const box = await chat.boundingBox();
        const header = await chat.locator(".star-map-chat-card__header, header").first().boundingBox();
        if (!box || !header) throw new Error("Chat card has no box");
        const dx = target.x - box.x;
        const dy = target.y - box.y;
        note(`chat card pass ${pass}: at ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`);
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        const grab = { x: header.x + Math.min(60, header.width * 0.2), y: header.y + header.height / 2 };
        await mapWindow.mouse.move(grab.x, grab.y);
        await mapWindow.mouse.down();
        await mapWindow.mouse.move(grab.x + dx, grab.y + dy, { steps: 12 });
        await mapWindow.mouse.up();
        await mapWindow.waitForTimeout(400);
      }
    };
    await parkChat({ x: 28, y: 78 });

    await chooseChatCardAutoAccess(mapWindow, chat);

    await chat
      .getByRole("button", { name: `Open terminal for ${SHOWCASE_CHAT_THREAD.title}` })
      .click();
    const terminal = mapWindow.locator(".star-map-terminal-card");
    await expectTerminalText(terminal, "storefront $", { timeout: 30_000 });
    await terminal.locator(".integrated-terminal__viewport").click();
    for (const command of SHOWCASE_TERMINAL_COMMANDS) {
      await mapWindow.keyboard.type(command);
      await mapWindow.keyboard.press("Enter");
      await mapWindow.waitForTimeout(500);
    }
    await expectTerminalText(terminal, "Expose cart readiness");
    await expectTerminalText(terminal, "package.json");
    await mapWindow.waitForTimeout(800);

    await dump(mapWindow, "02-star-map");
    await capture(app, mapWindow, "02-star-map.png");

    // A second framing at the README's 75%: larger cards, and the federated
    // machine only as far as the window reaches.
    await attempt("star map at 75%", async () => {
      await zoomBy(0.75 / mapScale);
      await frame({ x: 1010 * k, y: 175 * k }, async () => {
        const box = await mapWindow
          .locator(".star-map-instance", { hasText: SHOWCASE_PERSONA.localMachine })
          .first()
          .boundingBox();
        if (!box) throw new Error("No box for the local machine");
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
      await parkChat({ x: 28, y: 78 });
      await mapWindow.waitForTimeout(800);
      await capture(launched, mapWindow, "02b-star-map-closer.png");
    });
    expectCleanCaptures();
  } catch (error) {
    await onFailure(map ?? app?.window, "02-star-map", error);
  } finally {
    try {
      await app?.close();
    } finally {
      await gateway.close();
    }
  }
});

test("03 new thread — provider and model picker open", async () => {
  test.setTimeout(180_000);
  beginCaptures([
    "03-new-thread-model-picker.png",
  ]);
  const app = await launchShowcaseApp();
  const page = app.window;
  try {
    await prepareWindow(app, page);
    await expect
      .poll(
        async () =>
          await page.evaluate(async () => {
            const api = (window as unknown as {
              pwragent: {
                listBackends?: (request: object) => Promise<{
                  backends: { kind: string; available?: boolean; launchpadOptions?: { models?: { label: string }[] } }[];
                  providerRefresh?: { state: string };
                }>;
              };
            }).pwragent;
            const response = await api.listBackends?.({});
            const claude = response?.backends.find((backend) => backend.kind === "claude");
            return response?.providerRefresh?.state === "ready"
              && claude?.available === true
              && claude.launchpadOptions?.models?.some((model) => model.label.includes("Opus 5.5")) === true;
          }),
        { message: "provider discovery did not report Claude with its catalog", timeout: 60_000 },
      )
      .toBe(true);

    await page.getByRole("button", { name: SHOWCASE_CHAT_THREAD.title, exact: true }).first().click();
    await page.getByRole("button", { name: "New thread", exact: true }).first().click();
    const picker = page.getByRole("button", { name: /^Model settings:/ });
    await expect(picker).toBeVisible();
    await picker.click();
    const menu = page.locator(".model-settings__menu, [role=menu], [role=dialog]").last();
    // Every agent provider the showcase fakes must be listed. Qwen dropped
    // out once before, when discovery began requiring "Qwen Code" in its help.
    for (const provider of ["OpenAI", "Claude", "Gemini", "Kimi", "Grok", "Qwen", "Antigravity"]) {
      await expect(menu.getByText(provider, { exact: true })).toBeVisible();
    }
    await menu.getByText("OpenAI", { exact: true }).click();
    await menu.getByText("GPT-6.2-Astra", { exact: true }).click();
    await expect(picker).toHaveAccessibleName(/GPT-6\.2-Astra/);
    if (!(await menu.isVisible())) await picker.click();
    await expect(menu.getByText("GPT-6.2-Sol", { exact: true })).toBeVisible();
    await page.waitForTimeout(400);

    await dump(page, "03-model-picker");
    await capture(app, page, "03-new-thread-model-picker.png", async () => {
      // A resize can dismiss the menu. Reopen it without pointer coordinates.
      if (!(await menu.getByText("GPT-6.2-Sol", { exact: true }).isVisible())) {
        note("03: the model menu closed on resize; reopening");
        await picker.evaluate((element) => (element as HTMLElement).click());
        await expect(menu.getByText("GPT-6.2-Sol", { exact: true })).toBeVisible();
      }
    });
    expectCleanCaptures();
  } catch (error) {
    await onFailure(page, "03-model-picker", error);
  } finally {
    await app.close();
  }
});

test("04 code review — findings by priority, with PR status", async () => {
  test.setTimeout(240_000);
  beginCaptures([
    "04-code-review.png",
    "04b-code-review-auto-fix-card.png",
  ]);
  const app = await launchPortfolioApp({ reviewThreadActive: false });
  const page = app.window;
  try {
    await prepareWindow(app, page);
    await page.getByRole("button", { name: PORTFOLIO_REVIEW_THREAD.title, exact: true }).first().click();
    await expect(page.getByRole("heading", { level: 2, name: PORTFOLIO_REVIEW_THREAD.title })).toBeVisible();
    const transcript = page.getByRole("region", { name: "Transcript" });
    const card = transcript.getByRole("group", { name: "Code review" }).last();
    await expect(card).toBeVisible();
    await expect(card).toContainText(PORTFOLIO_REVIEW_FINDINGS[0].title);
    await expect(card).toContainText(PORTFOLIO_REVIEW_FINDINGS[3].title);
    await openDirectoriesLens(page);
    const rail = page.getByRole("complementary", { name: "Thread context" });
    await rail.getByRole("tablist", { name: "Details" }).getByRole("tab", { name: /^PRs/ }).click();
    const todos = page.getByRole("region", { name: "To-dos for this thread" });
    await todos.getByRole("button", { name: "Collapse to-dos", exact: true }).click();
    await page.waitForTimeout(1_500);
    await blur(page);
    await dump(page, "04");
    await capture(app, page, "04-code-review.png");

    // With the thread's to-do card open: it carries the Auto-fix button, and
    // it covers the end of the review summary's first line.
    await attempt("expand to-dos", async () => {
      await todos.getByRole("button").first().click({ timeout: 5_000 });
      await page.waitForTimeout(1_000);
      await blur(page);
      await dump(page, "04b");
      await capture(app, page, "04b-code-review-auto-fix-card.png");
    });
    expectCleanCaptures();
  } catch (error) {
    await onFailure(page, "04-code-review", error);
  } finally {
    await app.close();
  }
});

test("05 factory — board, timeline and decision drawer", async () => {
  test.setTimeout(240_000);
  beginCaptures([
    "05c-factory-kanban-board.png",
    "05-factory-timeline.png",
    "05b-factory-decision-drawer.png",
  ]);
  const app = await launchElectronApp({
    fixturePath: path.resolve(specDir, "fixtures/smoke/replay.fixture.json"),
    appearance: APPEARANCE,
    contextRailPinned: false,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
  });
  let factory: Page | undefined;
  try {
    factory = await openFactoryBoard(app);
    await prepareWindow(app, factory);
    await serveFactoryTimelineBoard(app.electronApp);
    await factory.evaluate(() => window.dispatchEvent(new Event("focus")));
    const refresh = factory.getByRole("button", { name: "Refresh pull requests", exact: true });
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await factory.waitForTimeout(1_500);
    await factory.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await dump(factory, "05-board");
    await capture(app, factory, "05c-factory-kanban-board.png");

    await factory.getByRole("group", { name: "Board view", exact: true })
      .getByRole("button", { name: "Timeline", exact: true }).click();
    const timeline = factory.getByTestId("factory-timeline-view");
    await expect(timeline).toBeVisible();
    await factory.waitForTimeout(1_000);
    await factory.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await dump(factory, "05-timeline");
    await capture(app, factory, "05-factory-timeline.png");

    await attempt("timeline decision drawer", async () => {
      // A row's title band is its select button; the row itself is not
      // focusable.
      const row = timeline.locator(".factory-timeline__row-open").nth(1);
      await row.focus();
      await row.press("Enter");
      await expect(factory!.getByRole("complementary")).toBeVisible();
      await factory!.waitForTimeout(1_000);
      const drawer = factory!.getByRole("complementary");
      await dump(factory!, "05-drawer");
      // The drawer narrows the canvas, and a resize puts its scroll back.
      // So bring the newest hours into view after the resize to 200%.
      await capture(app, factory!, "05b-factory-decision-drawer.png", async () => {
        const scrolled = await factory!.evaluate(() => {
          const moved: string[] = [];
          const view = document.querySelector<HTMLElement>('[data-testid="factory-timeline-view"]');
          for (const element of view?.querySelectorAll<HTMLElement>("*") ?? []) {
            if (!element.classList.contains("factory-timeline__grid")) continue;
            if (element.scrollWidth - element.clientWidth < 200) continue;
            if (!/(auto|scroll)/.test(getComputedStyle(element).overflowX)) continue;
            element.scrollLeft = element.scrollWidth;
            moved.push(`${element.className}:${element.scrollLeft}/${element.scrollWidth - element.clientWidth}`);
          }
          return moved;
        });
        note(`05 drawer: scrolled ${JSON.stringify(scrolled)}`);
        await expect(drawer).toBeVisible();
      });
    });
    expectCleanCaptures();
  } catch (error) {
    await onFailure(factory ?? app.window, "05-factory", error);
  } finally {
    await app.close();
  }
});
