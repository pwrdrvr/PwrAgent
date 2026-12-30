import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type ElectronApplication, type Locator, type Page } from "./fixtures/electron-test";
import {
  bringToFront,
  captureOwnerPidArg,
  captureWhileFocused,
} from "./fixtures/capture-window-placement";
import { launchElectronApp } from "./fixtures/electron-app";
import { expectTerminalText } from "./fixtures/terminal-text";
import {
  startInProcessFederationGateway,
  type InProcessFederationGateway,
} from "./fixtures/federation-gateway";
import { resolveScreenshotAppearance } from "./fixtures/screenshot-appearance";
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
import { focusStarMapWindow, openStarMapWindow } from "./fixtures/star-map-window";

// Resolved once per spec module from PWRAGENT_SCREENSHOT_THEME /
// PWRAGENT_SCREENSHOT_DENSITY env vars (both optional). Defaults match
// the production E2E defaults (theme=dark, density=mission-control) so
// the committed PNGs stay pixel-stable when neither variable is set.
// See `fixtures/screenshot-appearance.ts` for the env-var contract.
const SCREENSHOT_APPEARANCE = resolveScreenshotAppearance();
import {
  findLatestPairingEntryId,
  markPairingObserved,
  seedActivityEntries,
  seedTelegramBinding,
  seedTelegramEnabledConfig,
  stateDbPathForHomeRoot,
  type SeedActivityEntry,
} from "./fixtures/readme-state-seeding";

// README screenshot capture spec.
//
// Produces the native PNGs the top-level README references under
// `docs/assets/screenshots/`. Each test drives one fixture into a stable
// UI state and then shells out to `apps/desktop/scripts/capture-window.swift`
// — a Swift helper that resolves the Electron window's CGWindowID and
// calls `/usr/sbin/screencapture -l <wid>`. We can't use Playwright's
// `Page.screenshot()` here because it only captures the rendered DOM
// inside the BrowserWindow — no stoplights, no rounded corners, no drop
// shadow. The README's whole point is to look like a real macOS app, so
// native capture is the only option.
//
// Run with:
//   pnpm --filter @pwragent/desktop screenshot:readme
//
// The script gates itself behind PWRAGENT_SCREENSHOT_CAPTURE=1 so it
// doesn't run in the normal test suite (each test launches a full
// Electron app and writes binary files into the docs tree). Screen
// Recording permission must be granted to whatever terminal/IDE runs
// this; macOS prompts on first invocation.

const specDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(specDir, "../../..");
const screenshotDir = path.join(repoRoot, "docs/assets/screenshots");
const captureScript = path.resolve(
  specDir,
  "../scripts/capture-window.swift",
);

const WINDOW_SIZE = { width: 1440, height: 900 } as const;

/**
 * Synthetic personas used across the screenshot captures. Everything
 * here is deliberately invented — no real Telegram peer IDs, no real
 * Slack workspace IDs, no real human names. The numeric and opaque
 * IDs follow each platform's format closely enough to look plausible
 * but include obvious tells:
 *   - Telegram peer ids use the 555-prefixed phone-number-style block
 *     reserved for fiction.
 *   - Telegram supergroup ids preserve the `-100xxx` format but use
 *     a synthetic body.
 *   - Slack workspace/channel ids embed "FAKE" so screenshot viewers
 *     can tell at a glance that nothing here points at a real
 *     workspace.
 * Reusing these constants across tests keeps the captures coherent —
 * the "bound thread" chip and the "Inbound from ..." activity rows
 * reference the same fake user.
 */
const PERSONA_OWNER = {
  displayName: "Riley Chen",
  username: "rileychen",
  telegramPeerId: "5550199999",
} as const;

const PERSONA_REJECTED = {
  displayName: "Casey Wong",
  slackUserId: "U0FAKE001",
  slackChannelId: "C0FAKE002",
  slackChannelTitle: "design-chat",
} as const;

const SYNTHETIC_TELEGRAM_SUPERGROUP_ID = "-1009990000001";
const SYNTHETIC_TELEGRAM_TOPIC_ID_PRIMARY = "42";
const SYNTHETIC_TELEGRAM_TOPIC_ID_SECONDARY = "108";

test.skip(
  process.env.PWRAGENT_SCREENSHOT_CAPTURE !== "1",
  "Set PWRAGENT_SCREENSHOT_CAPTURE=1 via the package script to capture README screenshots.",
);

async function captureNative(
  electronApp: ElectronApplication,
  outputBasename: string,
  options?: { titleSubstring?: string; outputDir?: string; noShadow?: boolean },
): Promise<void> {
  const outputDir = options?.outputDir ?? screenshotDir;
  mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, outputBasename);
  const args = ["Electron", outputPath, await captureOwnerPidArg(electronApp)];
  if (options?.titleSubstring) {
    args.push(`--title=${options.titleSubstring}`);
  }
  if (options?.noShadow) {
    args.push("--no-shadow");
  }
  // The Swift script refuses a sub-Retina capture and tells the operator to
  // "Pass --allow-low-dpi" — which is only actionable if something here can
  // pass it. On a 1x-only machine (external-display-only desk, a VM, the
  // Tart lab guest) this is the difference between a documented override
  // and one that requires editing the spec.
  if (process.env.PWRAGENT_SCREENSHOT_ALLOW_LOW_DPI === "1") {
    args.push("--allow-low-dpi");
  }
  await captureWhileFocused(
    () => execFileSync(captureScript, args, { stdio: "inherit" }),
    () => bringToFront(electronApp, options?.titleSubstring),
  );
}

test("recents-hero — populated Recents lens", async () => {
  test.setTimeout(120_000);

  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/readme-recents-hero/replay.fixture.json",
    ),
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
  });

  try {
    // Wait for the Recents sidebar to be populated with the fixture's
    // threads — the hero shot only works once the list has rendered.
    await expect(
      app.window.getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      app.window.getByRole("button", {
        name: "Wire ship-changelog window",
        exact: true,
      }),
    ).toBeVisible();

    // Auto-select the primary thread so the right pane shows a real
    // transcript rather than an empty welcome state.
    await app.window
      .getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      })
      .click();
    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Migrate auth from JWT to session cookies",
      }),
    ).toBeVisible();

    await bringToFront(app.electronApp);
    await captureNative(app.electronApp, "screenshot-recents-hero.png");
  } finally {
    await app.close();
  }
});

test("closed-by-default — Messaging Activity rejecting unauthorized inbound", async () => {
  test.setTimeout(120_000);

  // Boot any fixture that gets the app to a stable shell — the
  // Messaging Activity surface is renderer-routed and reads from
  // sqlite (`messaging_activity_log`), not from protocol replay.
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/readme-recents-hero/replay.fixture.json",
    ),
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
  });

  try {
    // Wait for the main shell so we know the schema has been migrated.
    await expect(
      app.window.getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      }),
    ).toBeVisible();

    const stateDbPath = stateDbPathForHomeRoot(app.homeRoot);

    // Seed a binding row first so the routed entries can reference it
    // (binding_id is otherwise nullable but the chip looks more honest
    // when the routed entry has somewhere to point).
    const bindingId = seedTelegramBinding({
      stateDbPath,
      threadId: "thread-recents-hero-primary",
      conversationTitle: PERSONA_OWNER.displayName.split(" ")[0],
      conversationId: PERSONA_OWNER.telegramPeerId,
    });

    // Seed activity rows that mirror the user's reference screenshot:
    // two routed Telegram inbound events (so the "Bound activity"
    // section is populated), one rejected Slack inbound (so the
    // "Attention" section shows the closed-by-default story), and one
    // diagnostic event (Slow Mode dropped) for color.
    const now = Date.now();
    const minute = 60_000;
    const hour = 60 * minute;
    const entries: SeedActivityEntry[] = [
      {
        platform: "telegram",
        kind: "inbound-routed",
        threadId: "thread-recents-hero-primary",
        bindingId,
        conversationId: SYNTHETIC_TELEGRAM_TOPIC_ID_PRIMARY,
        actorId: PERSONA_OWNER.telegramPeerId,
        actorDisplayName: PERSONA_OWNER.displayName,
        summary: `Inbound from ${PERSONA_OWNER.displayName}`,
        createdAt: now - 19 * hour,
        payload: {
          conversationKind: "topic",
          conversationParentId: SYNTHETIC_TELEGRAM_SUPERGROUP_ID,
          conversationBucketId: SYNTHETIC_TELEGRAM_SUPERGROUP_ID,
        },
      },
      {
        platform: "telegram",
        kind: "inbound-routed",
        threadId: "thread-recents-hero-primary",
        bindingId,
        conversationId: SYNTHETIC_TELEGRAM_TOPIC_ID_SECONDARY,
        actorId: PERSONA_OWNER.telegramPeerId,
        actorDisplayName: PERSONA_OWNER.displayName,
        summary: `Inbound from ${PERSONA_OWNER.displayName}`,
        createdAt: now - 20 * hour,
        payload: {
          conversationKind: "topic",
          conversationParentId: SYNTHETIC_TELEGRAM_SUPERGROUP_ID,
          conversationBucketId: SYNTHETIC_TELEGRAM_SUPERGROUP_ID,
        },
      },
      {
        platform: "slack",
        kind: "inbound-rejected",
        conversationId: PERSONA_REJECTED.slackChannelId,
        conversationTitle: PERSONA_REJECTED.slackChannelTitle,
        actorId: PERSONA_REJECTED.slackUserId,
        actorDisplayName: PERSONA_REJECTED.displayName,
        summary: `Rejected inbound from ${PERSONA_REJECTED.displayName}`,
        createdAt: now - 4 * hour,
        payload: { conversationKind: "channel" },
      },
      {
        platform: "telegram",
        kind: "diagnostic",
        summary: "Slow Mode dropped routine_status: slow-mode",
        createdAt: now - 4 * hour - 3 * minute,
        payload: {},
      },
      {
        platform: "telegram",
        kind: "diagnostic",
        summary: "Slow Mode dropped stream_partial: budget-exhausted",
        createdAt: now - 4 * hour - 6 * minute,
        payload: {},
      },
    ];
    seedActivityEntries(stateDbPath, entries);

    // Open the Messaging Activity window via the preload bridge. The
    // bridge is exposed as `window.pwragent` (see preload/index.ts).
    await app.window.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (window as any).pwragent.openMessagingActivityWindow();
    });

    // The activity window loads the same renderer bundle with a
    // `#messaging-activity` hash. Poll the electronApp's open windows
    // until that one shows up (Playwright's "window" event fires on
    // creation but `BrowserWindow` is created with `show: false` and
    // shown later on `ready-to-show`, so wait for the page that's
    // actually displaying the activity surface).
    let activityWindow: import("@playwright/test").Page | undefined;
    for (let i = 0; i < 30; i++) {
      for (const candidate of app.electronApp.windows()) {
        const url = candidate.url();
        if (url.includes("messaging-activity")) {
          activityWindow = candidate;
          break;
        }
      }
      if (activityWindow) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!activityWindow) {
      throw new Error(
        `messaging activity window did not open; current windows: ${app.electronApp
          .windows()
          .map((w) => w.url())
          .join(", ")}`,
      );
    }
    await activityWindow.waitForLoadState("load");

    // Diagnostic: confirm the activity window actually mounted its
    // hash-routed surface (and not the full app shell). Poll rather than
    // sample once: `main.tsx` mounts every auxiliary window's root through
    // `React.lazy`, so at `load` #root still holds the empty Suspense
    // fallback and the surface lands a couple hundred ms later, once its
    // chunk resolves. On timeout the last snapshot prints in the failure
    // diff — an empty root means the route never resolved, `hasApp`
    // means the hash fell through to the main shell.
    await expect
      .poll(
        () =>
          activityWindow.evaluate(() => ({
            hash: window.location.hash,
            title: document.title,
            hasActivityScreen: !!document.querySelector(".activity-screen"),
            hasApp: !!document.querySelector(".app"),
            bodyChildren: document.body.children.length,
            rootHTML: document
              .getElementById("root")
              ?.innerHTML.slice(0, 200),
          })),
        {
          message: "activity window did not mount the activity surface",
          timeout: 15_000,
        },
      )
      .toMatchObject({ hasActivityScreen: true, hasApp: false });

    // Place and raise the activity window. The BrowserWindow was created
    // with `show: false` and is normally shown on `ready-to-show`, but
    // during automated capture we want to be explicit so `toBeVisible`
    // checks succeed and `screencapture -l` finds it in the on-screen
    // list. The title is the same one `captureNative` passes as
    // `--title=` below, so placement and capture act on one window.
    await bringToFront(app.electronApp, "Messaging Activity");

    // The Activity screen polls `listMessagingActivity` on mount, so
    // the seeded rows land on the first frame. Two nested sections
    // share `aria-label="Messaging activity"` (the outer
    // MessagingActivityWindow shell and the inner MessagingActivityScreen)
    // so `.first()` is required to pin to the outermost.
    await expect(
      activityWindow
        .getByRole("region", { name: "Messaging activity" })
        .first(),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      activityWindow
        .getByText(new RegExp(`Inbound from ${PERSONA_OWNER.displayName}`))
        .first(),
    ).toBeVisible();
    await expect(
      activityWindow.getByText(
        new RegExp(`Rejected inbound from ${PERSONA_REJECTED.displayName}`),
      ),
    ).toBeVisible();

    await captureNative(app.electronApp, "screenshot-closed-by-default.png", {
      titleSubstring: "Messaging Activity",
    });
  } finally {
    await app.close();
  }
});

test("messenger-status — Settings → Messaging surface", async () => {
  test.setTimeout(120_000);

  // Reuse the smoke fixture — Settings is renderer-routed and doesn't
  // depend on protocol replay state. Any fixture that gets the app to
  // a stable boot is fine.
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/smoke/replay.fixture.json",
    ),
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
  });

  try {
    // Wait for the main shell to render before navigating into Settings.
    await expect(
      app.window.getByRole("button", { name: "Open settings" }),
    ).toBeVisible();
    await app.window.getByRole("button", { name: "Open settings" }).click();

    // Settings nav: click the Messaging row. Exact, so the group's
    // "Expand Messaging" caret toggle doesn't also match.
    const messagingNav = app.window
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Messaging", exact: true });
    await expect(messagingNav).toBeVisible();
    await messagingNav.click();

    // Wait for the Messaging panel itself, identified by its labeled
    // SettingsSectionStack region.
    await expect(
      app.window.getByRole("region", { name: "Messaging settings" }),
    ).toBeVisible();

    await bringToFront(app.electronApp);
    await captureNative(app.electronApp, "screenshot-messenger-status.png");
  } finally {
    await app.close();
  }
});

/**
 * Drive the renderer from the main shell into Settings → Messaging
 * with the Telegram Pairing field scrolled into the center of the
 * viewport. Used for every frame of the pairing GIF so each frame
 * frames the same surface area.
 */
async function navigateToTelegramPairing(
  app: Awaited<ReturnType<typeof launchElectronApp>>,
): Promise<void> {
  await expect(
    app.window.getByRole("button", { name: "Open settings" }),
  ).toBeVisible();
  await app.window.getByRole("button", { name: "Open settings" }).click();

  const messagingNav = app.window
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Messaging", exact: true });
  await messagingNav.click();
  await expect(
    app.window.getByRole("region", { name: "Messaging settings" }),
  ).toBeVisible();

  // Pairing lives on Telegram's focused screen behind the hub index.
  await app.window
    .getByRole("button", { name: "Open Telegram settings" })
    .click();
  await expect(
    app.window.getByRole("region", { name: "Telegram messaging settings" }),
  ).toBeVisible();

  const pairingTarget = app.window
    .getByRole("radiogroup", { name: /^Telegram pairing target$/i })
    .first();
  await pairingTarget.waitFor({ state: "visible" });
  await pairingTarget.evaluate((node) => {
    node.scrollIntoView({ behavior: "instant", block: "center" });
  });
  await expect(pairingTarget).toBeInViewport();
}

/**
 * Stitch a sequence of PNG frames into a looping GIF with a numbered
 * step-indicator overlay (so viewers can tell which frame of the
 * sequence they're on). The actual stitcher + overlay renderer live
 * in sibling `scripts/` files so they can be reused for any future
 * demo GIF — this function is a thin wrapper that runs the script
 * via `pnpm exec tsx`.
 *
 * We invoke through `pnpm exec` (rather than reaching directly into
 * `node_modules/.bin/tsx`) so the resolution survives changes to
 * pnpm's hoisting layout. Cost is one extra process spawn per stitch,
 * which is rounding error against the GIF-encode time.
 */
function stitchGif(params: {
  framePaths: string[];
  outputPath: string;
  /** Milliseconds per frame; default 1500. */
  frameDurationMs?: number;
}): void {
  const desktopPackageDir = path.resolve(specDir, "..");
  const stitcher = path.join(
    desktopPackageDir,
    "scripts/stitch-demo-gif.ts",
  );
  execFileSync(
    "pnpm",
    [
      "exec",
      "tsx",
      stitcher,
      "--output",
      params.outputPath,
      "--frame-duration-ms",
      String(params.frameDurationMs ?? 1500),
      ...params.framePaths,
    ],
    { stdio: "inherit", cwd: desktopPackageDir },
  );
}

test("pairing — Generate → observe → approve sequence (animated GIF)", async () => {
  test.setTimeout(180_000);

  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/readme-recents-hero/replay.fixture.json",
    ),
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
    // Pre-launch hook seeds a config.toml with `[messaging.telegram]
    // enabled = true` so the renderer's "Telegram → Enabled" toggle
    // reads as on and the Pairing field's Generate button isn't
    // disabled. No bot token required — `generatePairingToken` is a
    // local HMAC + sqlite write (see MessagingRuntime.generatePairingToken).
    preLaunchHook: seedTelegramEnabledConfig,
  });

  const stateDbPath = stateDbPathForHomeRoot(app.homeRoot);
  // Frame paths land in docs/assets/screenshots/ alongside the final
  // GIF — useful for archival and for re-stitching with different
  // frame timings without rerunning the whole test.
  const frame1Path = path.join(screenshotDir, "screenshot-pairing-frame-1.png");
  const frame2Path = path.join(screenshotDir, "screenshot-pairing-frame-2.png");
  const frame3Path = path.join(screenshotDir, "screenshot-pairing-frame-3.png");
  const gifPath = path.join(screenshotDir, "screenshot-pairing.gif");
  mkdirSync(screenshotDir, { recursive: true });

  try {
    // The app stays up for all three frames, so one PID serves them all.
    const ownerPidArg = await captureOwnerPidArg(app.electronApp);

    // ──────── FRAME 1: Generate clicked, pair code visible ────────
    await navigateToTelegramPairing(app);

    // The Telegram section's Generate button. Two `Generate` buttons
    // exist in the panel (one per platform pairing field that's in
    // view); scope to the Telegram section by anchoring on the
    // Telegram pairing target radiogroup's parent.
    const telegramGenerateButton = app.window
      .locator(".settings-pairing")
      .filter({
        has: app.window.getByRole("radiogroup", {
          name: /^Telegram pairing target$/i,
        }),
      })
      .getByRole("button", { name: /^Generate$/ });
    await telegramGenerateButton.click();

    // Wait for the pair code to render. The renderer renders the
    // generated token inside a `<code>` element under the Pairing
    // field's `.settings-pairing__message` row.
    const pairCode = app.window
      .locator(".settings-pairing__message code")
      .first();
    await expect(pairCode).toBeVisible({ timeout: 10_000 });

    await bringToFront(app.electronApp);
    await captureWhileFocused(
      () => execFileSync(captureScript, ["Electron", frame1Path, ownerPidArg], { stdio: "inherit" }),
      () => bringToFront(app.electronApp),
    );

    // ──────── FRAME 2: observed entry, approval prompt visible ────────
    // Look up the row the renderer just generated and mutate it to
    // status="observed" with a populated observedActor. The renderer
    // doesn't re-poll on direct sqlite mutation, so reload the window
    // to remount PairingTokenField, which calls `refresh()` on mount.
    const entryId = findLatestPairingEntryId(stateDbPath, "telegram");
    if (!entryId) {
      throw new Error(
        "no telegram pairing entry found after Generate click — runtime may not have written to sqlite",
      );
    }
    markPairingObserved(stateDbPath, entryId, {
      observedActor: {
        id: PERSONA_OWNER.telegramPeerId,
        username: PERSONA_OWNER.username,
        displayName: PERSONA_OWNER.displayName,
      },
      observedChat: {
        id: PERSONA_OWNER.telegramPeerId,
        kind: "dm",
        title: PERSONA_OWNER.displayName,
      },
    });

    await app.window.reload();
    await navigateToTelegramPairing(app);

    // The approval prompt — observedEntries are filtered by
    // status === "observed" in PairingTokenField. The Approve button
    // appears next to the row.
    const telegramApproveButton = app.window
      .locator(".settings-pairing")
      .filter({
        has: app.window.getByRole("radiogroup", {
          name: /^Telegram pairing target$/i,
        }),
      })
      .getByRole("button", { name: "Approve" });
    await expect(telegramApproveButton).toBeVisible({ timeout: 10_000 });

    await bringToFront(app.electronApp);
    await captureWhileFocused(
      () => execFileSync(captureScript, ["Electron", frame2Path, ownerPidArg], { stdio: "inherit" }),
      () => bringToFront(app.electronApp),
    );

    // ──────── FRAME 3: approved — user lands in Authorized Users ────────
    // Click Approve. This triggers `approveMessagingPairing` IPC,
    // which patches config.toml to add the user to
    // `[messaging.telegram] authorized_users`, marks the pairing
    // entry consumed, and refreshes the settings snapshot. The
    // approval prompt vanishes (status no longer "observed") and the
    // user appears in the Authorized User IDs field below.
    await telegramApproveButton.click();

    // Wait for the Authorized User IDs row to display the user id
    // input populated with our seeded user. The MessagingSettings
    // renders a row per authorized user with the numeric peer id in
    // a text input and the display name beside it.
    await expect(
      app.window
        .locator(`input[value="${PERSONA_OWNER.telegramPeerId}"]`)
        .first(),
    ).toBeVisible({ timeout: 10_000 });

    // Re-scroll so the Pairing field stays at center (the Authorized
    // User IDs field is just below it).
    await app.window
      .getByRole("radiogroup", { name: /^Telegram pairing target$/i })
      .first()
      .evaluate((node) => {
        node.scrollIntoView({ behavior: "instant", block: "center" });
      });

    await bringToFront(app.electronApp);
    await captureWhileFocused(
      () => execFileSync(captureScript, ["Electron", frame3Path, ownerPidArg], { stdio: "inherit" }),
      () => bringToFront(app.electronApp),
    );

    // ──────── Stitch into a looping GIF ────────
    stitchGif({
      framePaths: [frame1Path, frame2Path, frame3Path],
      outputPath: gifPath,
    });
  } finally {
    await app.close();
  }
});

test("bound-thread — thread row + detail with messenger chip", async () => {
  test.setTimeout(120_000);

  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/readme-recents-hero/replay.fixture.json",
    ),
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
  });

  try {
    // Wait for the app to finish migrating its schema (the replay
    // driver is bootstrapped only after main has initialized).
    await expect(
      app.window.getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      }),
    ).toBeVisible();

    // Seed the binding row.
    seedTelegramBinding({
      stateDbPath: stateDbPathForHomeRoot(app.homeRoot),
      threadId: "thread-recents-hero-primary",
      conversationTitle: PERSONA_OWNER.displayName.split(" ")[0],
      conversationId: PERSONA_OWNER.telegramPeerId,
    });

    // Reload the renderer so it re-fetches `thread/list` with the new
    // binding. The main process re-reads sqlite per request so the
    // fresh `messagingBindings` summary lands on the next mount.
    await app.window.reload();
    await expect(
      app.window.getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      }),
    ).toBeVisible();

    // Select the primary thread so the detail pane is in view.
    await app.window
      .getByRole("button", {
        name: "Migrate auth from JWT to session cookies",
        exact: true,
      })
      .click();
    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Migrate auth from JWT to session cookies",
      }),
    ).toBeVisible();

    await bringToFront(app.electronApp);
    await captureNative(app.electronApp, "screenshot-bound-thread.png");
  } finally {
    await app.close();
  }
});

// ──────── pwragent.ai / README WebP captures ────────
//
// `star-map.webp` and `backends.webp` in docs/assets/screenshots (also used
// on pwragent.ai). Both run on invented showcase data from
// `fixtures/showcase-screenshots.ts`: replayed Codex threads over real Git
// checkouts under a fixed fake HOME, one in-process federated machine, and a
// fake signed-in Claude Code CLI. No real agent runs. Each test captures the
// native window to a temp PNG, then encodes it with
// `cwebp -q 82 -m 6 -resize 1600 0`, so the WebP is 1600x1000.
//
// Run just these two with:
//   PWRAGENT_SCREENSHOT_CAPTURE=1 pnpm --filter @pwragent/desktop exec \
//     playwright test -c playwright.inspect.config.ts \
//     e2e/readme-screenshots.inspect.spec.ts -g "webp" --headed
//
// The Agents capture lists the AI providers this Mac has installed, plus
// the fake Claude; everything else is fixed. OCR-check every WebP before
// publishing it (see apps/desktop/docs/screenshots.md).

const STAR_MAP_WINDOW_TITLE = "Federation Star Map";
const SHOWCASE_GATEWAY_INSTANCE_ID = "e2e_gateway_riley0ws";

function encodeReadmeWebp(pngPath: string, webpBasename: string): void {
  mkdirSync(screenshotDir, { recursive: true });
  try {
    execFileSync(
      "cwebp",
      [
        "-quiet",
        "-q", "82",
        "-m", "6",
        "-resize", "1600", "0",
        pngPath,
        "-o", path.join(screenshotDir, webpBasename),
      ],
      { stdio: "inherit" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("cwebp was not found on PATH; install it with `brew install webp`.", { cause: error });
    }
    throw error;
  }
}

/** Capture a window to a temp PNG and publish it as a README WebP. */
async function captureReadmeWebp(
  electronApp: ElectronApplication,
  webpBasename: string,
  options?: { titleSubstring?: string },
): Promise<void> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-readme-webp-"));
  try {
    const pngBasename = webpBasename.replace(/\.webp$/, ".png");
    // No shadow: the window alone is 2880x1800, which encodes to exactly
    // 1600x1000.
    await captureNative(electronApp, pngBasename, {
      ...options,
      outputDir: tempDir,
      noShadow: true,
    });
    encodeReadmeWebp(path.join(tempDir, pngBasename), webpBasename);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function launchShowcaseApp() {
  const homeRoot = resetShowcaseHomeRoot();
  const repos = createShowcaseRepos(homeRoot);
  writeShowcaseShellProfile(homeRoot);
  writeShowcaseConfig({
    homeRoot,
    instanceLabel: SHOWCASE_PERSONA.localMachine,
    // Later builds leave ACP agents off until they are turned on.
    extraToml: ["antigravity", "gemini", "grok", "kimi", "qwen"]
      .map((agent) => `[acp_agents.${agent}]\nenabled = true\n`)
      .join("\n"),
  });
  const claude = writeShowcaseClaudeCli(homeRoot);
  const acp = writeShowcaseAcpAgents(homeRoot);
  const fixturePath = writeShowcaseReplayFixture({ homeRoot, repos });
  return await launchElectronApp({
    fixturePath,
    homeRoot,
    windowSize: WINDOW_SIZE,
    appearance: SCREENSHOT_APPEARANCE,
    secretStorage: "memory",
    env: {
      PATH: [claude.binDir, acp.binDir, path.dirname(process.execPath), process.env.PATH]
        .filter(Boolean)
        .join(path.delimiter),
      CLAUDE_CONFIG_DIR: claude.configDir,
      // Later builds confine E2E ACP discovery to this root's .local/bin.
      PWRAGENT_E2E_ACP_DISCOVERY_ROOT: acp.root,
      // The fixture HOME holds a .zshrc whose prompt is the directory name
      // only, so the terminal shows no user, host, or path.
      SHELL: "/bin/zsh",
    },
  });
}

async function enrollFederationGateway(
  window: Page,
  gateway: InProcessFederationGateway,
): Promise<void> {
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
    window
      .getByRole("region", { name: "Connection" })
      .getByText("Connected", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await window.getByRole("button", { name: "Exit Settings" }).click();
}

/**
 * Set the chat card's access to Auto. v1.5.x puts access in the Thread
 * settings menu; later builds give the card its own Access picker, a
 * stepped level bar.
 */
async function chooseChatCardAutoAccess(map: Page, chat: Locator): Promise<void> {
  const settingsMenu = chat.getByRole("button", { name: /^Thread settings:/ });
  if ((await settingsMenu.count()) > 0) {
    await settingsMenu.click();
    // v1.5.x anchors this menu inside the card, so it is scoped to it.
    await chat.getByRole("menuitem", { name: /^Access/ }).click();
    await chat.getByRole("menuitemradio", { name: "Auto", exact: true }).click();
    await expect(chat.getByRole("button", { name: /^Thread settings: Auto/ })).toBeVisible();
    return;
  }
  await chat.getByRole("button", { name: /^Access:/ }).click();
  const level = map.getByRole("slider", { name: "Access level" });
  await level.focus();
  await level.press("ArrowRight");
  await expect(chat.getByRole("button", { name: /^Access: Auto/ })).toBeVisible();
  await map.keyboard.press("Escape");
}

/** Center of an element's box, in the map window's CSS pixels. */
async function centerOf(page: Page, selector: string, hasText: string) {
  const box = await page.locator(selector, { hasText }).first().boundingBox();
  if (!box) throw new Error(`No box for ${selector} "${hasText}"`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("star-map webp — Orbit layout with a chat card and its terminal", async () => {
  test.setTimeout(240_000);

  const gateway = await startInProcessFederationGateway({
    instanceId: SHOWCASE_GATEWAY_INSTANCE_ID,
    instanceLabel: SHOWCASE_PERSONA.remoteMachine,
    announceInstanceLabel: true,
    threads: showcaseRemoteThreads(),
    directories: showcaseRemoteDirectories(),
  });
  let app: Awaited<ReturnType<typeof launchShowcaseApp>> | undefined;
  try {
    app = await launchShowcaseApp();
    await enrollFederationGateway(app.window, gateway);

    const map = await openStarMapWindow(app, { viaPreload: true });
    await app.electronApp.evaluate(({ BrowserWindow }, title) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.getTitle().includes(title),
      );
      if (!win) throw new Error("Expected the Star Map window");
      win.setSize(1440, 900);
    }, STAR_MAP_WINDOW_TITLE);
    await focusStarMapWindow(app, map);
    await holdMotionStill(map);

    const starMap = map.getByRole("region", { name: "Star Map", exact: true });
    // Orbit is the default layout; both machines' cards must be laid out.
    await expect(
      starMap.getByRole("button", { name: `Open thread: ${SHOWCASE_CHAT_THREAD.title}` }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      starMap.getByRole("button", { name: "Open thread: Cache thumbnails at the edge" }),
    ).toBeAttached({ timeout: 30_000 });
    await expect(
      map.locator(".star-map-instance", { hasText: SHOWCASE_PERSONA.remoteMachine }),
    ).toBeAttached();

    // Zoom to 75% (Control+wheel is the pinch gesture), then pan so this
    // machine sits top right and the federated one below it.
    await map.mouse.move(720, 450);
    await map.keyboard.down("Control");
    await map.mouse.wheel(0, 60);
    await map.keyboard.up("Control");
    await map.waitForTimeout(600);
    const local = await centerOf(map, ".star-map-instance", SHOWCASE_PERSONA.localMachine);
    await map.mouse.wheel(local.x - 1010, local.y - 175);
    await map.waitForTimeout(600);

    // Open the thread as a floating chat card and park it top left.
    await starMap
      .getByRole("button", { name: `Open thread: ${SHOWCASE_CHAT_THREAD.title}` })
      .click();
    const chat = map.getByRole("region", { name: `Chat: ${SHOWCASE_CHAT_THREAD.title}` });
    await expect(chat).toBeVisible();
    await expect(chat.getByText("Auto-fix PR started")).toBeVisible();
    const header = await chat.locator(".star-map-chat-card__header, header").first().boundingBox();
    if (!header) throw new Error("Chat card header has no box");
    await map.mouse.move(header.x + 60, header.y + header.height / 2);
    await map.mouse.down();
    await map.mouse.move(150 + 60, 92 + header.height / 2, { steps: 12 });
    await map.mouse.up();

    // Auto access, as the thread ran.
    await chooseChatCardAutoAccess(map, chat);

    // The chat card's integrated terminal, in the thread's checkout.
    await chat
      .getByRole("button", { name: `Open terminal for ${SHOWCASE_CHAT_THREAD.title}` })
      .click();
    const terminal = map.locator(".star-map-terminal-card");
    await expectTerminalText(terminal, "storefront $", { timeout: 30_000 });
    await terminal.locator(".integrated-terminal__viewport").click();
    for (const command of SHOWCASE_TERMINAL_COMMANDS) {
      await map.keyboard.type(command);
      await map.keyboard.press("Enter");
      await map.waitForTimeout(500);
    }
    await expectTerminalText(terminal, "Expose cart readiness");
    await expectTerminalText(terminal, "package.json");
    await map.waitForTimeout(800);

    await bringToFront(app.electronApp, STAR_MAP_WINDOW_TITLE);
    await captureReadmeWebp(app.electronApp, "star-map.webp", {
      titleSubstring: STAR_MAP_WINDOW_TITLE,
    });
  } finally {
    try {
      await app?.close();
    } finally {
      await gateway.close();
    }
  }
});

test("backends webp — new thread with the agent menu open", async () => {
  test.setTimeout(180_000);

  const app = await launchShowcaseApp();
  try {
    await holdMotionStill(app.window);
    // Wait for provider discovery: the fake Claude CLI reports its catalog.
    await expect
      .poll(
        async () =>
          await app.window.evaluate(async () => {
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

    await app.window
      .getByRole("button", { name: SHOWCASE_CHAT_THREAD.title, exact: true })
      .first()
      .click();
    await app.window.getByRole("button", { name: "New thread", exact: true }).first().click();
    const picker = app.window.getByRole("button", { name: /^Model settings:/ });
    await expect(picker).toBeVisible();
    await picker.click();
    const menu = app.window.locator(".model-settings__menu, [role=menu], [role=dialog]").last();
    await expect(menu.getByText("Claude", { exact: true })).toBeVisible();
    await expect(menu.getByText("Antigravity", { exact: true })).toBeVisible();
    await menu.getByText("OpenAI", { exact: true }).click();
    await menu.getByText("GPT-6.2-Astra", { exact: true }).click();
    await expect(picker).toHaveAccessibleName(/GPT-6\.2-Astra/);
    if (!(await menu.isVisible())) await picker.click();
    await expect(menu.getByText("GPT-6.2-Sol", { exact: true })).toBeVisible();
    await app.window.waitForTimeout(400);

    await bringToFront(app.electronApp);
    await captureReadmeWebp(app.electronApp, "backends.webp");
  } finally {
    await app.close();
  }
});

/**
 * Park animations, as the docs-site captures do, so a capture does not
 * catch a scanner mid-sweep. Unlike those captures, the caret stays: the
 * Star Map frame shows the terminal's cursor on purpose.
 */
async function holdMotionStill(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: "reduce" });
}
