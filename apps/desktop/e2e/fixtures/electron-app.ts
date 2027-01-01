import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type {
  DesktopAppearanceDensity,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
} from "@pwragent/shared/contracts/settings";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { _electron as electron, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import {
  assertUnreachableProfileBootDecision,
  bootstrapProfileExists,
  PWRAGENT_HOME_ENV,
  PWRAGENT_PROFILE_AUTO_CREATE_ENV,
  PWRAGENT_PROFILE_ENV,
  resolveActiveProfileName,
  resolveProfileBootDecision,
  resolveProfileDir,
  type ProfileBootDecision,
} from "../../src/main/profile";
import {
  applyDesktopSettingsPatch,
  readDesktopSettingsConfig,
} from "../../src/main/settings/desktop-config";
import {
  E2E_EPHEMERAL_SECRET_STORAGE_ENV,
  E2E_MEMORY_SECRET_STORAGE_ENV,
  SECRET_STORAGE_DISABLED_ENV,
} from "../../src/main/settings/desktop-secret-store";
import { E2E_ACP_DISCOVERY_ROOT_ENV } from "../../src/main/settings/desktop-settings-env";
import {
  E2E_SHUTDOWN_DIAGNOSTICS_FILE_ENV,
  E2E_SHUTDOWN_LAUNCH_ID_ENV,
  readE2eShutdownPhaseEvents,
} from "../../src/main/e2e-shutdown-diagnostics";
import {
  appendElectronShutdownSummary,
  assertElectronCloseCompleted,
  assertElectronShutdownCircuitClosed,
  buildElectronShutdownSummary,
  classifyElectronClose,
  E2E_SHUTDOWN_CIRCUIT_BREAKER_ENV,
  E2E_SHUTDOWN_CIRCUIT_STATE_FILE_ENV,
  ElectronShutdownCircuitOpenError,
  executeElectronClose,
  finalizeElectronFixtureTeardown,
  memoizeElectronClose,
  observedOverallShutdownDuration,
  recordElectronShutdownCircuit,
  waitForBootstrapClose,
  type ElectronCloseExecution,
  type ElectronShutdownSummary,
} from "./electron-shutdown-policy";
import type { BoundaryTripwireSnapshot } from "@pwragent/shared/boundary-tripwire";
import {
  assertNoUnexpectedBoundaryTripwires,
  resolveBoundaryTripwireGateOptions,
  type E2eBoundaryTripwireGateConfig,
  type E2eBoundaryTripwireSnapshots,
  type ResolvedBoundaryTripwireGateOptions,
} from "./boundary-tripwire-gate";
import { removeTempRoot } from "./temp-root-cleanup";
import { tolerateTransientRpcFailure } from "./transient-rpc-poll";
import { registerBoundaryTripwireGate, registerMainProcessTiming } from "./electron-test";
import { configureReplayCodexDiscovery } from "./replay-codex-discovery";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));

/** The launch entry also identifies detached profile instances during cleanup. */
export const ELECTRON_E2E_ENTRY = path.join(fixtureDir, "electron-bootstrap.mjs");

/** Apply after spec overrides; profile helper processes inherit both values. */
export function configureElectronE2eReleaseEnv(env: Record<string, string>): void {
  env.PWRAGENT_E2E = "1";
  const preload = path.join(fixtureDir, "github-release-stubs.cjs");
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`]
    .filter(Boolean).join(" ");
}

/**
 * The built main-process entry imported by the E2E bootstrap. Exported so callers
 * that need to check for a build (the pre-flight canary) cannot drift from
 * the path the harness actually launches — a stale copy would silently turn
 * such a check into a no-op that reports success.
 */
export const DESKTOP_MAIN_ENTRY = path.resolve(
  fixtureDir,
  "../../out/main/index.js",
);
/**
 * Round-trip budget for asking the app to quit. This only has to reach the
 * main process and call `app.quit()`; a healthy app usually drops the
 * Playwright connection before the evaluate even resolves, so the wait that
 * matters is the close below, not this one.
 */
const ELECTRON_EVALUATE_QUIT_TIMEOUT_MS = 1_000;
const ELECTRON_DIAGNOSTICS_TIMEOUT_MS = 1_000;
/**
 * How long the app gets to shut down on its own before the process tree is
 * force-killed.
 *
 * Was 1s, which is shorter than the app's own shutdown: `app.quit()` runs
 * `disposeMainProcessResources`, whose before-quit phases are budgeted at 12s
 * globally in `main/index.ts` (app-server alone may take 7.5s). A one-second
 * window meant a loaded runner SIGKILLed apps that were draining correctly,
 * which is how profile processes and their open handles leak past teardown and
 * turn the subsequent `rm` into EBUSY on Windows.
 *
 * 6s does not cover that 12s worst case, and deliberately so: `close()` spends
 * the test's own 30s budget (see ELECTRON_TEARDOWN_TIMEOUT_MS), so the ceiling
 * here is what fits beside the other teardown steps, not what the main process
 * is theoretically allowed. It covers every shutdown observed in practice —
 * the E2E app runs with no real messaging or federation adapters — while
 * leaving the force-kill as a genuine last resort rather than a routine step.
 */
const ELECTRON_CLOSE_TIMEOUT_MS = 6_000;
/** After SIGKILL the exit is immediate; this only absorbs reaping latency. */
const ELECTRON_FORCE_EXIT_TIMEOUT_MS = 1_000;
/**
 * Hard ceiling on everything `close()` does.
 *
 * Specs call `close()` from their own `try`/`finally`, so it spends the
 * test's budget, not a fixture's: an unbounded stall shows up as the
 * test timing out at 30s, which replaces whatever the test actually
 * found with a timeout that names nothing. (Playwright's separate 30s
 * *worker* teardown timeout is what collects an Electron process no one
 * closed at all — see the catch in `launchElectronApp`.) The ceiling leaves
 * time to report a cleanup failure from the owning test.
 *
 * The Windows fallback also queries process identity and may run taskkill.
 * If those steps exhaust the ceiling, reject from the owning test rather than
 * treating an incomplete close as a warning.
 */
const ELECTRON_TEARDOWN_TIMEOUT_MS = 20_000;
const DETACHED_PROFILE_SWEEP_MS = 4_000;
/**
 * How long teardown waits for a leftover profile process to exit after
 * SIGTERM before giving up and letting the rm report the leak. Sits inside
 * ELECTRON_TEARDOWN_TIMEOUT_MS alongside the Electron close budget.
 */
const PROFILE_PROCESS_EXIT_TIMEOUT_MS = 5_000;
/** Liveness re-check interval while waiting out PROFILE_PROCESS_EXIT_TIMEOUT_MS. */
const PROFILE_PROCESS_EXIT_POLL_MS = 100;

/**
 * Root element of the first-run overlay (`GetStarted.tsx`). It is also
 * `role="dialog"` / `aria-label="Get started"`, but the class is the
 * element the component itself roots on and does not move when the
 * accessible name is reworded.
 */
const ONBOARDING_WIZARD_SELECTOR = ".get-started-overlay";

/**
 * Env vars that redirect which PwrAgent root and profile the launched
 * app opens into. The harness inherits the full ambient environment
 * (below), so any of these left exported in the runner's shell — the
 * `pwragent-dev-profile` skill exports `PWRAGENT_PROFILE`, for one —
 * would silently point Electron at a different profile than the one the
 * harness seeds `onboarding.completed = true` into. The wizard then
 * fires over every spec. Strip them from the inherited copy BEFORE
 * per-spec `params.env` is applied, so a spec that deliberately sets one
 * (see `get-started.spec.ts`) still gets it.
 */
const PROFILE_RESOLUTION_ENV_VARS = [
  PWRAGENT_HOME_ENV,
  PWRAGENT_PROFILE_ENV,
  PWRAGENT_PROFILE_AUTO_CREATE_ENV,
] as const;

const ACP_CLI_OVERRIDE_ENV_PATTERN = /^PWRAGENT_ACP_AGENTS_.*_CLI_PATH$/i;

function normalizeReplayEnvKey(key: string): string {
  if (process.platform !== "win32") return key;
  const name = key.toUpperCase();
  return name === "PWRAGENT_REPLAY_FIXTURE_PATH"
    || name === E2E_ACP_DISCOVERY_ROOT_ENV
    || ACP_CLI_OVERRIDE_ENV_PATTERN.test(name)
    ? name
    : key;
}

type ElectronChildProcess = ReturnType<ElectronApplication["process"]>;
type ElectronMainProcess = { pid: number; startedAt: number };
const electronMainProcesses = new WeakMap<ElectronApplication, ElectronMainProcess>();
type CloseResult = "closed" | "rejected" | "timeout";
type RendererViewport = {
  innerHeight: number;
  innerWidth: number;
};
type NativeContentSize = {
  height: number;
  width: number;
};

type LaunchResult = {
  electronApp: ElectronApplication;
  homeRoot: string;
  window: Page;
  getClipboardSnapshot: () => Promise<{
    html?: string;
    text: string;
  } | undefined>;
  getIntegratedTerminalQuitSnapshot: () => Promise<{
    count: number;
    sessionIds: string[];
  } | undefined>;
  getBoundaryTripwireSnapshots: () => Promise<E2eBoundaryTripwireSnapshots>;
  advance: (params?: {
    executionMode?: ThreadExecutionMode;
    stepId?: string;
    override?: Record<string, unknown>;
  }) => Promise<void>;
  getPendingRequest: (params?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<unknown>;
  getLastStartTurn: (params?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<unknown>;
  getLastStartReview: (params?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<unknown>;
  getLastRenameThread: (params?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<unknown>;
  getInterruptTurnCalls: (params?: {
    executionMode?: ThreadExecutionMode;
  }) => Promise<unknown>;
  respondToPendingRequest: (params: {
    executionMode?: ThreadExecutionMode;
    requestId: string;
  }) => Promise<void>;
  closeApplication: () => Promise<void>;
  close: () => Promise<void>;
};

type ElectronCloseOptions = {
  circuitEnabled?: boolean;
  circuitStateFile?: string;
  diagnosticsFile?: string;
  launchId?: string;
  reapDetachedProfiles?: () => Promise<void>;
};

type LaunchElectronAppParams = {
  /** Path to a replay-driver fixture JSON. Required for tests that
   *  exercise thread replay (most specs); omit it for tests that
   *  only need wizard / pre-thread UI (set `requiresReplayDriver:
   *  false` to skip the driver install wait too). */
  fixturePath?: string;
  /** Replay selects its own version-only CLI for settings discovery. Use
   * `host` to exercise ambient discovery. Explicit per-launch CLI env/config
   * still wins, including an undefined env override for PATH-discovery tests. */
  replayCodexDiscovery?: "fixture" | "host";
  /** Replay scopes automatic ACP discovery to its own root. Specs can seed
   * another fixture root or supply an explicit CLI override here. */
  env?: Record<string, string | undefined>;
  homeRoot?: string;
  windowSize?: {
    width: number;
    height: number;
  };
  /** Additional Chromium arguments appended after the shared E2E switches. */
  extraArgs?: readonly string[];
  /** Reap fixture-owned detached processes that may have failed before writing a runtime marker. */
  cleanupDetachedProcesses?: (deadline: number) => Promise<void>;
  /**
   * Runs after the tmp `homeRoot` is created but before Electron
   * launches. Use this to seed
   * `<homeRoot>/.pwragent/profiles/default/config.toml` or any other
   * on-disk state the app reads at startup. Everything underneath
   * `<homeRoot>/` is cleaned up on `close()`.
   *
   * `default` is right for every caller today, but it is hardcoded here
   * while the onboarding seed resolves its profile from the launch env
   * (see `resolveSeedConfigPath`). A spec that also passed
   * `env.PWRAGENT_PROFILE` would have its hook and the seed writing to
   * two different profiles — resolve the name the same way if you ever
   * need that combination.
   */
  preLaunchHook?: (homeRoot: string) => void | Promise<void>;
  /**
   * Theme + density to seed into the per-test profile's `config.toml`
   * `[general.appearance]` block. Defaults to `{ theme: "dark" }` so
   * tests that assert specific colors are deterministic regardless of
   * the CI runner's `prefers-color-scheme` (which would otherwise let
   * `theme: "system"` resolve to light on most Linux runners and break
   * dark-theme color assertions). Pass `{ theme: "light" }` or
   * `{ theme: "system" }` from tests that need to validate other
   * appearance modes.
   */
  appearance?: {
    theme?: DesktopAppearanceTheme;
    darkTheme?: DesktopDarkTheme;
    lightTheme?: DesktopLightTheme;
    density?: DesktopAppearanceDensity;
  };
  /**
   * Seed `ui.context_rail_pinned` into the per-test profile's
   * `config.toml` before launch. The rail defaults to pinned-open (for
   * discoverability), which narrows the transcript content area; specs
   * that assert on the full-width transcript layout pass `false` to run
   * against an unpinned (hover-reveal) rail. Left unset, the app default
   * (pinned-open) applies. Only seeded when `suppressOnboarding` is true
   * (every replay-backed spec).
   */
  contextRailPinned?: boolean;
  /**
   * Secret-store presentation for the launched E2E app. The default reports
   * storage as unavailable while preventing native keychain access. `memory`
   * keeps storage writable without safeStorage for production-facing captures.
   * `ephemeral` uses a process-ephemeral in-memory AES-256-GCM key so
   * encrypted production paths (including shipping PWF3) run without Keychain
   * UI or writing a key file to disk.
   */
  secretStorage?: "disabled" | "memory" | "ephemeral";
  /**
   * Whether to seed `onboarding.completed = true` into the config.toml
   * of the profile this launch will actually open — resolved from the
   * launch environment by `resolveSeedConfigPath`, not assumed to be
   * `default`. Defaults to `true` so the wizard doesn't intercept
   * clicks in most specs, and the seed is verified before launch (see
   * `assertOnboardingSeedTook`).
   *
   * Wizard specs pass `false` to let the wizard fire — combined
   * with NOT pre-creating any profile dir (skip the appearance
   * seed and any preLaunchHook profile-creation), this lets the
   * boot decision return `no-profile-configured`. Passing `false`
   * also disables every onboarding assertion, pre- and post-launch.
   */
  suppressOnboarding?: boolean;
  /**
   * Whether to wait for `globalThis.__PWRAGENT_REPLAY_DRIVER__` to
   * be installed before returning. Defaults to `true` for specs
   * that use thread replay. Wizard specs pass `false` (and omit
   * `fixturePath`) — the replay driver isn't needed pre-thread.
   */
  requiresReplayDriver?: boolean;
  /**
   * Controls the teardown runtime boundary tripwire gate. Defaults to
   * `"enforce"` for replay-backed launches (`fixturePath` set) and `"ignore"`
   * for non-replay launches. Specs that intentionally trigger a specific
   * boundary tripwire can pass `{ allowedKinds: [...] }` or `"ignore"`.
   */
  boundaryTripwireGate?: E2eBoundaryTripwireGateConfig;
};

export async function launchElectronApp(
  params: LaunchElectronAppParams,
): Promise<LaunchResult> {
  const circuitEnabled =
    process.env[E2E_SHUTDOWN_CIRCUIT_BREAKER_ENV] === "1";
  const circuitStateFile =
    process.env[E2E_SHUTDOWN_CIRCUIT_STATE_FILE_ENV];
  assertElectronShutdownCircuitClosed({
    enabled: circuitEnabled,
    stateFile: circuitStateFile,
  });
  const diagnosticsFile =
    process.env[E2E_SHUTDOWN_DIAGNOSTICS_FILE_ENV];
  const launchId = randomUUID();
  const homeRoot =
    params.homeRoot ??
    await mkdtemp(path.join(os.tmpdir(), "pwragent-desktop-e2e-home-"));
  if (params.preLaunchHook) {
    await params.preLaunchHook(homeRoot);
  }
  // Build the launch environment BEFORE seeding config.toml. The seed
  // has to land in the profile directory the launched process will
  // actually open, and that is a function of the final environment
  // (`PWRAGENT_HOME`, `PWRAGENT_PROFILE`, `HOME`), not of `homeRoot`
  // alone — see `resolveSeedConfigPath` below.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[normalizeReplayEnvKey(key)] = value;
    }
  }
  for (const key of PROFILE_RESOLUTION_ENV_VARS) {
    delete env[key];
  }
  Object.assign(env, {
    HOME: homeRoot,
    NODE_ENV: "production",
    PWRAGENT_E2E: "1",
    // Keep the main window at its 1440x960 default, and let it grow past a
    // small screen, as on Linux. A hosted macOS runner's 1024x768 display
    // would otherwise shrink it to 1024x677. A spec that checks the
    // work-area fit passes this as undefined.
    PWRAGENT_E2E_LARGER_THAN_SCREEN: "1",
    PWRAGENT_CODEX_ENVIRONMENT_SETUP_TIMEOUT_MS: "15000",
    ...(params.fixturePath
      ? { PWRAGENT_REPLAY_FIXTURE_PATH: params.fixturePath }
      : {}),
  });
  delete env.ELECTRON_RENDERER_URL;
  const overrides = Object.fromEntries(Object.entries(params.env ?? {}).map(([key, value]) =>
    [normalizeReplayEnvKey(key), value],
  ));
  const replayFixturePath = Object.hasOwn(overrides, "PWRAGENT_REPLAY_FIXTURE_PATH")
    ? overrides.PWRAGENT_REPLAY_FIXTURE_PATH
    : env.PWRAGENT_REPLAY_FIXTURE_PATH;
  if (replayFixturePath) {
    // Strip ambient ACP selections before applying the spec's own overrides.
    // Environment key names are case-insensitive on Windows.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === E2E_ACP_DISCOVERY_ROOT_ENV
        || ACP_CLI_OVERRIDE_ENV_PATTERN.test(key)) {
        delete env[key];
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  if (replayFixturePath && !env[E2E_ACP_DISCOVERY_ROOT_ENV]) {
    env[E2E_ACP_DISCOVERY_ROOT_ENV] = path.join(homeRoot, "replay-acp-discovery");
  }
  configureElectronE2eReleaseEnv(env);
  anchorWindowsPwragentRoot(env);
  // Native Chromium storage must be owned by this fixture, including any
  // detached profile helpers that inherit its environment.
  env.PWRAGENT_E2E_CHROMIUM_ROOT = path.join(homeRoot, "chromium");
  env[E2E_SHUTDOWN_LAUNCH_ID_ENV] = launchId;
  if (diagnosticsFile) {
    env[E2E_SHUTDOWN_DIAGNOSTICS_FILE_ENV] = diagnosticsFile;
  } else {
    delete env[E2E_SHUTDOWN_DIAGNOSTICS_FILE_ENV];
  }
  // Every desktop E2E runs an unsigned development Electron binary. On
  // macOS, allowing that binary to reach safeStorage can open a native
  // "Keychain Not Found" modal that Playwright cannot observe or dismiss.
  // Apply the documented dev-only escape hatch after per-spec overrides so
  // no E2E can accidentally re-enable OS keychain UI. Profile instances
  // spawned during onboarding graduation inherit this environment through
  // openDesktopPwrAgentProfile(), covering both Electron processes.
  configureElectronE2eSecretStorageEnv(env, params.secretStorage);

  // Seed `[general.appearance]` AFTER the preLaunchHook so hooks that
  // write the whole config.toml don't clobber the appearance keys. The
  // patch path edits the file in place, preserving anything the hook
  // wrote, and creates the file if the hook didn't write one. Defaults
  // to dark so color-assertion tests don't pick up the runner's OS
  // theme through `theme: "system"`.
  const seedConfigPath = resolveSeedConfigPath(env);
  const suppressOnboarding = params.suppressOnboarding ?? true;
  if (suppressOnboarding) {
    applyDesktopSettingsPatch(seedConfigPath, {
      general: {
        confirmQuitWithInProgressThreads: false,
        appearance: {
          theme: params.appearance?.theme ?? "dark",
          darkTheme: params.appearance?.darkTheme ?? "tangerine-dark",
          lightTheme: params.appearance?.lightTheme ?? "tangerine-light",
          density: params.appearance?.density ?? "mission-control",
        },
      },
      // Suppress the first-run onboarding wizard for every replay-backed
      // test. The wizard's modal scrim auto-fires on profiles with
      // `onboarding.completed === false` (see App.tsx), and the per-test
      // home root is always fresh, so without this seed the wizard would
      // intercept clicks in every spec. Wizard specs explicitly pass
      // `suppressOnboarding: false` to let the wizard fire.
      onboarding: { completed: true },
      ...(params.contextRailPinned !== undefined
        ? { ui: { contextRailPinned: params.contextRailPinned } }
        : {}),
    });
    // Prove the seed took before paying for an Electron boot. Both
    // checks reuse the production resolvers/parser, so they cannot
    // drift from what the launched process does with the same env.
    assertOnboardingSeedTook({ env, seedConfigPath });
  }

  if (env.PWRAGENT_REPLAY_FIXTURE_PATH && params.replayCodexDiscovery !== "host") {
    await configureReplayCodexDiscovery({
      env,
      homeRoot,
      configuredCommand: readDesktopSettingsConfig(seedConfigPath).models?.codex?.path,
      explicitEnv: params.env,
    });
  }

  const electronApp = await electron.launch({
    args: [
      ELECTRON_E2E_ENTRY,
      // Hardware video codecs leak kernel objects inside a
      // Virtualization.framework guest (the Tart macOS VMs): every
      // VideoToolbox init creates an
      // AppleVideoToolboxParavirtualizationUserClient that the vmapple
      // paravirt driver never frees, even at process death. Chromium
      // initializes them once per app launch, so a suite run leaks
      // roughly one per spec. Past ~1.1k live clients the driver's
      // IOService::newUserClient wedges, every new Electron helper
      // hangs at birth in-kernel, and app teardown blocks ~6s per spec
      // until the guest is rebooted. --disable-gpu and
      // disableHardwareAcceleration() do NOT cover media codecs, so
      // the codec switches have to be explicit. Harmless elsewhere:
      // no spec plays video.
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(params.extraArgs ?? []),
    ],
    cwd: path.resolve(fixtureDir, "../.."),
    env,
  });
  // Everything from here on can throw on a sick guest — `firstWindow()` is
  // the observed one: it never returns when the window layer is wedged. The
  // launched process is ours the moment `electron.launch()` resolves, so a
  // failure past this point has to close it rather than leave an orphan for
  // the next job on a persistent runner to inherit. That now includes the
  // first-run overlay check inside `finishElectronLaunch`, which throws by
  // design.
  let captureMainProcessTiming: () => Promise<unknown> = async () => undefined;
  const tripwireGateOptions = resolveBoundaryTripwireGateOptions(
    params.boundaryTripwireGate,
    Boolean(env.PWRAGENT_REPLAY_FIXTURE_PATH),
  );
  const readBoundaryTripwireSnapshots = async (): Promise<E2eBoundaryTripwireSnapshots> => {
    const main = await withTimeout(
      electronApp.evaluate(() => globalThis.__PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__?.()),
      ELECTRON_DIAGNOSTICS_TIMEOUT_MS,
      "Main-process boundary tripwire snapshot did not respond",
    ).catch(() => undefined);
    const renderers: BoundaryTripwireSnapshot[] = [];
    for (const page of electronApp.windows()) {
      if (page.isClosed()) continue;
      const snapshot = await withTimeout(
        page.evaluate(() =>
          (globalThis as unknown as {
            __pwragentBoundaryTripwires?: { snapshot: () => BoundaryTripwireSnapshot };
          }).__pwragentBoundaryTripwires?.snapshot(),
        ),
        ELECTRON_DIAGNOSTICS_TIMEOUT_MS,
        "Renderer boundary tripwire snapshot did not respond",
      ).catch(() => undefined);
      if (snapshot) {
        renderers.push(snapshot);
      }
    }
    return {
      ...(main ? { main } : {}),
      renderers,
    };
  };
  let registeredTripwireGate: {
    capture: () => Promise<E2eBoundaryTripwireSnapshots>;
    managedByTestFixture: boolean;
  } = {
    capture: async () => ({ renderers: [] }),
    managedByTestFixture: false,
  };
  try {
    captureMainProcessTiming = registerMainProcessTiming(async () => {
      if (!env.PWRAGENT_REPLAY_FIXTURE_PATH) return undefined;
      return await withTimeout(
        electronApp.evaluate(() => globalThis.__PWRAGENT_E2E_MAIN_PROCESS_TIMING__?.()),
        ELECTRON_DIAGNOSTICS_TIMEOUT_MS,
        "Main-process timing snapshot did not respond",
      );
    });
    registeredTripwireGate = registerBoundaryTripwireGate(
      readBoundaryTripwireSnapshots,
      tripwireGateOptions,
    );
    // Onboarding may quit before teardown. Preserve Windows ownership while
    // the main-process RPC is alive; cmd.exe's exit alone does not close pipes
    // inherited by Electron descendants.
    await captureElectronMainProcess(electronApp);
    return await finishElectronLaunch({
      captureMainProcessTiming,
      circuitEnabled,
      circuitStateFile,
      diagnosticsFile,
      electronApp,
      env,
      homeRoot,
      launchId,
      params,
      readBoundaryTripwireSnapshots,
      registeredTripwireGate,
      seedConfigPath,
      suppressOnboarding,
      tripwireGateOptions,
    });
  } catch (error) {
    await captureMainProcessTiming();
    if (tripwireGateOptions.enabled) {
      await registeredTripwireGate.capture();
    }
    await closeElectronApplication(electronApp, {
      circuitEnabled,
      circuitStateFile,
      diagnosticsFile,
      launchId,
    }).catch(() => undefined);
    await params.cleanupDetachedProcesses?.(performance.now() + DETACHED_PROFILE_SWEEP_MS).catch(() => undefined);
    await killSpawnedProfileProcessesUnder(homeRoot).catch(() => undefined);
    // Deliberately NOT removing `homeRoot`: on a launch failure the
    // seeded config.toml and whatever profile state exists are the
    // evidence, and the dir sits under the OS tmpdir either way.
    throw error;
  }
}

async function finishElectronLaunch(args: {
  captureMainProcessTiming: () => Promise<unknown>;
  circuitEnabled: boolean;
  circuitStateFile?: string;
  diagnosticsFile?: string;
  electronApp: ElectronApplication;
  env: Record<string, string>;
  homeRoot: string;
  launchId: string;
  params: LaunchElectronAppParams;
  readBoundaryTripwireSnapshots: () => Promise<E2eBoundaryTripwireSnapshots>;
  registeredTripwireGate: {
    capture: () => Promise<E2eBoundaryTripwireSnapshots>;
    managedByTestFixture: boolean;
  };
  seedConfigPath: string;
  suppressOnboarding: boolean;
  tripwireGateOptions: ResolvedBoundaryTripwireGateOptions;
}): Promise<LaunchResult> {
  const {
    captureMainProcessTiming,
    circuitEnabled,
    circuitStateFile,
    diagnosticsFile,
    electronApp,
    env,
    homeRoot,
    launchId,
    params,
    readBoundaryTripwireSnapshots,
    registeredTripwireGate,
    seedConfigPath,
    suppressOnboarding,
    tripwireGateOptions,
  } = args;
  let teardownDeadline = Infinity;
  let detachedCleanup: Promise<void> | undefined;
  const reapDetachedProfiles = (): Promise<void> => {
    // Reserve time for the launcher drain, runtime-marker sweep, and root removal.
    const deadline = Math.min(
      performance.now() + DETACHED_PROFILE_SWEEP_MS,
      teardownDeadline - PROFILE_PROCESS_EXIT_TIMEOUT_MS - 3_000,
    );
    return detachedCleanup ??= params.cleanupDetachedProcesses?.(deadline) ?? Promise.resolve();
  };
  const closeApplicationOnce = memoizeElectronClose(async () => {
    // Specs usually close in finally, before Playwright records a hard failure.
    // Retain bounded copies until the shared fixture knows the outcome.
    await captureMainProcessTiming();
    if (tripwireGateOptions.enabled) {
      await registeredTripwireGate.capture();
    }
    return await closeElectronApplication(electronApp, {
      circuitEnabled,
      circuitStateFile,
      diagnosticsFile,
      launchId,
      reapDetachedProfiles: params.cleanupDetachedProcesses ? reapDetachedProfiles : undefined,
    });
  });
  // Bound every action on every window this app opens.
  //
  // Playwright leaves actions unbounded by default, so a click that never
  // becomes actionable waits out the whole test budget and reports a bare
  // "Test timeout of 30000ms exceeded" — no call log, no "resolved to N
  // elements", no "intercepts pointer events", and Electron traces carry no
  // DOM snapshots to fall back on. Two Windows transcript hangs cost three
  // CI cycles between them and produced no evidence at all.
  //
  // It has to be set HERE and not as `actionTimeout` in `playwright.config.ts`.
  // That option is applied by the fixtures that build a browser context;
  // `_electron.launch()` makes its own, so the config value silently reaches
  // nothing — which is exactly how those two hangs survived a config that
  // claimed to bound them. Setting it on the context rather than the first
  // page also covers the Star Map and federation windows opened later.
  //
  // This shortens an unbounded wait; it extends nothing. No action in this
  // suite legitimately runs for twenty seconds, every `waitFor*` call here
  // already passes its own explicit timeout (which overrides this), and
  // `expect` polling has its own budget entirely.
  electronApp.context().setDefaultTimeout(20_000);

  const window = await electronApp.firstWindow();

  await waitForRendererReady({
    electronApp,
    env,
    requiresReplayDriver: params.requiresReplayDriver ?? true,
    seedConfigPath,
    suppressOnboarding,
    window,
  });

  if (params.windowSize) {
    await applyRendererViewport({
      electronApp,
      target: params.windowSize,
      window,
    });
  }

  return {
    electronApp,
    homeRoot,
    window,
    getClipboardSnapshot: async () =>
      await electronApp.evaluate(() => globalThis.__PWRAGENT_E2E_CLIPBOARD__),
    getIntegratedTerminalQuitSnapshot: async () =>
      await electronApp.evaluate(() =>
        globalThis.__PWRAGENT_E2E_GET_INTEGRATED_TERMINAL_QUIT_SNAPSHOT__?.()
      ),
    getBoundaryTripwireSnapshots: readBoundaryTripwireSnapshots,
    advance: async (advanceParams) => {
      await electronApp.evaluate(async (_electron, value) => {
        await globalThis.__PWRAGENT_REPLAY_DRIVER__?.advance(value);
      }, advanceParams);
    },
    getPendingRequest: async (requestParams) =>
      await electronApp.evaluate(
        (_electron, value) =>
          globalThis.__PWRAGENT_REPLAY_DRIVER__?.getPendingRequest(value),
        requestParams
      ),
    getLastStartTurn: async (requestParams) =>
      await electronApp.evaluate(
        (_electron, value) =>
          globalThis.__PWRAGENT_REPLAY_DRIVER__?.getLastStartTurn(value),
        requestParams
      ),
    getLastStartReview: async (requestParams) =>
      await electronApp.evaluate(
        (_electron, value) =>
          globalThis.__PWRAGENT_REPLAY_DRIVER__?.getLastStartReview(value),
        requestParams
      ),
    getLastRenameThread: async (requestParams) =>
      await electronApp.evaluate(
        (_electron, value) =>
          globalThis.__PWRAGENT_REPLAY_DRIVER__?.getLastRenameThread(value),
        requestParams
      ),
    getInterruptTurnCalls: async (requestParams) =>
      await electronApp.evaluate(
        (_electron, value) =>
          globalThis.__PWRAGENT_REPLAY_DRIVER__?.getInterruptTurnCalls(value),
        requestParams
      ),
    respondToPendingRequest: async (requestParams) => {
      await electronApp.evaluate(async (_electron, value) => {
        await globalThis.__PWRAGENT_REPLAY_DRIVER__?.respondToPendingRequest(value);
      }, requestParams);
    },
    closeApplication: async () => {
      const summary = await closeApplicationOnce();
      if (summary.circuit.tripped) {
        throw new ElectronShutdownCircuitOpenError();
      }
      assertElectronCloseCompleted(summary);
    },
    close: async () => {
      // Bound the whole teardown. `closeElectronApplication` is already
      // internally bounded, but the profile-process sweep and the `rm`
      // both touch the filesystem, and on a degraded shared runner either
      // can stall. Specs call this from their own `finally`, so an
      // unbounded stall burns the rest of the 30s test budget and reports
      // as the test timing out — which buries whatever the test actually
      // found. A stalled cleanup is a failure of this test; withTimeout
      // observes any late rejection from the still-running teardown.
      await withTimeout(
        teardown(),
        ELECTRON_TEARDOWN_TIMEOUT_MS,
        `[pwragent-e2e-teardown] teardown exceeded ${ELECTRON_TEARDOWN_TIMEOUT_MS}ms`,
      );
    },
  };

  async function teardown(): Promise<void> {
    teardownDeadline = performance.now() + ELECTRON_TEARDOWN_TIMEOUT_MS;
    await finalizeElectronFixtureTeardown({
      closeApplication: closeApplicationOnce,
      cleanupProfileProcesses: async () => {
        await reapDetachedProfiles();
        await killSpawnedProfileProcessesUnder(homeRoot);
      },
      removeHomeRoot: async () => {
        // Retries past Windows' asynchronous handle release; see
        // `temp-root-cleanup.ts` for why that is not a substitute for the
        // ownership work above.
        await removeTempRoot(homeRoot);
      },
    });
    if (tripwireGateOptions.enabled && !registeredTripwireGate.managedByTestFixture) {
      const snapshots = await registeredTripwireGate.capture();
      assertNoUnexpectedBoundaryTripwires(snapshots, tripwireGateOptions);
    }
  }
}

/**
 * Anchor the PwrAgent root to the per-test home on Windows.
 *
 * Everywhere else the harness relies on `HOME`: `resolvePwragentRoot` falls
 * back to `os.homedir()`, which on POSIX honors `HOME`, so the app lands in
 * the same `<homeRoot>/.pwragent` that `resolveSeedConfigPath` seeds. On
 * Windows `os.homedir()` reads `USERPROFILE` and ignores `HOME` outright, so
 * the launched app read `C:\Users\<runner>\.pwragent` instead, found no
 * profile, and dropped into the first-run wizard — whose modal scrim then
 * swallowed the spec's first click. Playwright reports that as a bare test
 * timeout with no call log: 73 of them on this suite's first Windows run,
 * against zero on Linux and macOS.
 *
 * `PWRAGENT_HOME` rather than a mirrored `USERPROFILE`. The env var is the
 * root override this project documents for exactly this case, it outranks
 * `os.homedir()` in `resolvePwragentRoot` instead of racing it, and it moves
 * only PwrAgent's own root. Repointing `USERPROFILE` moves the home every
 * Windows library derives paths from, and the desktop app died on the runner
 * before it wrote a line of stderr when this harness tried it.
 *
 * Scoped to win32 so POSIX keeps resolving through `HOME` exactly as before,
 * and skipped when a spec set its own — `get-started.spec.ts` drives
 * these resolvers deliberately. The seed follows along on its own:
 * `resolveSeedConfigPath` reads `PWRAGENT_HOME` from this same environment
 * first, so it and the app agree, which is what the pre-flight
 * `assertOnboardingSeedTook` could not otherwise prove.
 */
function anchorWindowsPwragentRoot(env: Record<string, string>): void {
  if (process.platform !== "win32") {
    return;
  }
  if (env[PWRAGENT_HOME_ENV] || !env.HOME) {
    return;
  }
  env[PWRAGENT_HOME_ENV] = path.join(env.HOME, ".pwragent");
}

/**
 * Path of the `config.toml` the launched process will read, resolved
 * through the SAME production resolvers the app uses at boot rather than
 * a hand-built `<home>/.pwragent/profiles/default/` string.
 *
 * That distinction is the whole point. The app's root is
 * `PWRAGENT_HOME` when set and `<HOME>/.pwragent` otherwise, and its
 * profile is `PWRAGENT_PROFILE` → `profiles.toml::default_profile` →
 * `default`. A hardcoded path silently seeds the wrong directory the
 * moment a spec (or the ambient environment) moves either one, and the
 * only symptom is the first-run wizard taking over every surface.
 *
 * Following the resolvers means inheriting their production fallback:
 * with no `PWRAGENT_HOME` and no `HOME`, `resolvePwragentRoot` lands on
 * `os.homedir()` — the operator's REAL `~/.pwragent`, which the seed
 * would then rewrite. Right for the app, catastrophic for a test
 * fixture, so an absent `HOME` is refused rather than resolved.
 */
export function resolveSeedConfigPath(env: Record<string, string>): string {
  const homeDir = env.HOME;
  if (!homeDir) {
    throw new Error(
      [
        "PwrAgent E2E launch environment has no HOME.",
        "  The profile resolvers would fall back to os.homedir(), so the",
        "  onboarding seed would be written into the operator's real",
        "  ~/.pwragent profile. Pass `homeRoot`, or an explicit `env.HOME`,",
        "  rather than deleting HOME from the launch environment.",
      ].join("\n"),
    );
  }
  const resolverOptions = { argv: [], env, homeDir } as const;
  const profileName = resolveActiveProfileName(resolverOptions);
  return path.join(
    resolveProfileDir(profileName, resolverOptions),
    "config.toml",
  );
}

/**
 * Fail before paying for an Electron boot if the onboarding seed will
 * not actually suppress the wizard.
 *
 * There are exactly two ways the wizard fires, and this covers both:
 *
 *  1. The boot decision is not `open` — no profile dir where the app
 *     looks, or a named/registry profile that doesn't exist. The app
 *     drops into bootstrap mode and runs the wizard before committing to
 *     a profile (see `resolveProfileBootDecision`).
 *  2. The profile opens, but `onboarding.completed` doesn't read back as
 *     `true`. `App.tsx` auto-opens the wizard on the first snapshot
 *     where it is `false`. (A malformed `config.toml` does NOT quietly
 *     fall back to defaults here — `parseDesktopSettingsToml` is strict
 *     and throws — but that throw says "Invalid TOML" and nothing about
 *     onboarding, so it gets the same context attached below.)
 *
 * Both are checked with production code (`resolveProfileBootDecision`,
 * `readDesktopSettingsConfig`) so the harness cannot drift from the app.
 */
export function assertOnboardingSeedTook(params: {
  env: Record<string, string>;
  seedConfigPath: string;
}): void {
  const decision = resolveProfileBootDecision({
    argv: [],
    env: params.env,
    homeDir: params.env.HOME,
  });
  if (decision.kind !== "open") {
    throw new Error(
      [
        "PwrAgent E2E launch would open the first-run onboarding wizard:",
        `  boot decision:    ${describeBootDecision(decision)}`,
        "  The app boots into bootstrap mode and the wizard's modal scrim",
        "  intercepts every click, so no spec assertion can run.",
        describeProfileEnvironment(params),
      ].join("\n"),
    );
  }

  let completed: boolean | undefined;
  try {
    completed = readDesktopSettingsConfig(params.seedConfigPath)
      .onboarding?.completed;
  } catch (error) {
    throw new Error(
      [
        "PwrAgent E2E onboarding seed did not take: the seeded config.toml",
        `  is unreadable — ${error instanceof Error ? error.message : String(error)}`,
        describeProfileEnvironment(params),
      ].join("\n"),
      { cause: error },
    );
  }
  if (completed !== true) {
    throw new Error(
      [
        "PwrAgent E2E onboarding seed did not take:",
        `  onboarding.completed read back as ${JSON.stringify(completed)},`,
        "  expected true. The wizard auto-opens on the first settings",
        "  snapshot where it is not true, and its scrim intercepts every",
        "  click, so no spec assertion can run.",
        describeProfileEnvironment(params),
      ].join("\n"),
    );
  }
}

/**
 * Wait for the launched app to be driveable, failing fast and by name if
 * the first-run wizard takes the window instead.
 *
 * The wizard is worth catching by name because of how badly it presents
 * otherwise. Its overlay is a SIBLING of the app shell, so the sidebar
 * and its rows stay in the DOM: a spec either fails
 * `expect(row).toBeVisible()` with a bare "element(s) not found", or
 * watches a `.click()` retry against the scrim until the 30s Playwright
 * test timeout. Neither mentions onboarding.
 *
 * Two checks, in order of certainty:
 *
 *  - `bootstrapProfileExists` is the deterministic one.
 *    `initializeAppState("bootstrap")` materializes `<root>/.bootstrap/`
 *    during `app.whenReady()`, before any BrowserWindow exists, so by
 *    the time `firstWindow()` has resolved the directory is either there
 *    or the app is not in bootstrap mode. No polling, no race.
 *  - The overlay racer is a net for a wizard that opens some other way
 *    (`onboarding.completed` flipping to false under a live profile).
 *    It can lose — the replay driver installs from the `BackendRegistry`
 *    constructor, which runs in bootstrap mode too, so readiness can
 *    resolve before the renderer has mounted the overlay — which is why
 *    it is not the thing being relied on.
 */
export async function waitForRendererReady(params: {
  electronApp: ElectronApplication;
  env: Record<string, string>;
  requiresReplayDriver: boolean;
  seedConfigPath: string;
  suppressOnboarding: boolean;
  window: Page;
}): Promise<void> {
  if (
    params.suppressOnboarding
    && bootstrapProfileExists({
      env: params.env,
      homeDir: params.env.HOME,
    })
  ) {
    throw onboardingWizardError({
      ...params,
      detail: "the app booted into bootstrap mode (`.bootstrap/` exists)",
    });
  }

  const wizardWatch = params.suppressOnboarding
    ? watchForOnboardingWizard(params.window, params)
    : undefined;
  // Wrapped because `expect.poll` does not retry a THROWING callback, and
  // this callback crosses the Electron RPC boundary: one
  // `electronApplication.evaluate: Resulting promise was garbage collected`
  // ended this poll on its first tick and, through the pre-flight canary,
  // took down an entire E2E shard before any test ran. See
  // `tolerateTransientRpcFailure` for the run and the Playwright source.
  const replayDriverInstalled = tolerateTransientRpcFailure(async () =>
    await params.electronApp.evaluate(() =>
      Boolean(globalThis.__PWRAGENT_REPLAY_DRIVER__)
    )
  );
  try {
    const ready = params.requiresReplayDriver
      ? expect
        .poll(replayDriverInstalled.read, {
          message:
            "the replay driver never appeared on the main-process global,"
            + " so no spec could have driven a turn",
        })
        .toBe(true)
        .catch(replayDriverInstalled.rethrowWithLastFailure)
      // Wizard specs: just wait for the renderer to mount. We don't
      // care about the replay driver — there's no thread to replay.
      : params.window.waitForLoadState("domcontentloaded");
    await Promise.race(wizardWatch ? [ready, wizardWatch.detected] : [ready]);
    if (wizardWatch) {
      await wizardWatch.assertAbsent();
    }
  } finally {
    await wizardWatch?.disarm();
  }
}

function watchForOnboardingWizard(
  window: Page,
  context: { env: Record<string, string>; seedConfigPath: string },
): {
  detected: Promise<never>;
  assertAbsent: () => Promise<void>;
  disarm: () => Promise<void>;
} {
  let disarmed = false;
  const watchId = randomUUID();
  const overlay = window.locator(ONBOARDING_WIZARD_SELECTOR);
  const never = new Promise<never>(() => undefined);
  // Own the DOM observer and its completion promise. Locator.waitFor cannot
  // be cancelled: disarming its result left the RPC alive after launch, where
  // a deliberately terminated renderer rejected it with "Target crashed".
  const installed = window.evaluate(({ watchId, selector }) => {
    type Watch = { detected: Promise<boolean>; stop: () => void };
    const host = globalThis as typeof globalThis & { __PWRAGENT_ONBOARDING_WATCHES__?: Map<string, Watch> };
    const watches = host.__PWRAGENT_ONBOARDING_WATCHES__ ??= new Map();
    let answer!: (present: boolean) => void;
    const detected = new Promise<boolean>((resolve) => { answer = resolve; });
    const observer = new MutationObserver(() => {
      if (document.querySelector(selector)) {
        observer.disconnect();
        answer(true);
      }
    });
    watches.set(watchId, {
      detected,
      stop: () => {
        observer.disconnect();
        answer(false);
        watches.delete(watchId);
      },
    });
    if (document.querySelector(selector)) answer(true);
    else observer.observe(document, { childList: true, subtree: true });
  }, { watchId, selector: ONBOARDING_WIZARD_SELECTOR });
  const answered = installed.then(() => window.evaluate(async (watchId) => {
    const host = globalThis as typeof globalThis & {
      __PWRAGENT_ONBOARDING_WATCHES__?: Map<string, { detected: Promise<boolean> }>;
    };
    return await host.__PWRAGENT_ONBOARDING_WATCHES__?.get(watchId)?.detected ?? false;
  }, watchId));
  const detected = answered.then(
    (present) => (disarmed || !present ? never : Promise.reject(onboardingWizardError(context))),
    // A launch failure may destroy the document. Preserve that launch error.
    () => never,
  );
  detected.catch(() => undefined);
  return {
    detected,
    assertAbsent: async () => {
      if (await overlay.count() > 0) {
        throw onboardingWizardError(context);
      }
    },
    disarm: async () => {
      disarmed = true;
      await installed;
      await window.evaluate((watchId) => {
        const host = globalThis as typeof globalThis & {
          __PWRAGENT_ONBOARDING_WATCHES__?: Map<string, { stop: () => void }>;
        };
        host.__PWRAGENT_ONBOARDING_WATCHES__?.get(watchId)?.stop();
      }, watchId);
      await answered.catch(() => undefined);
    },
  };
}

function onboardingWizardError(context: {
  detail?: string;
  env: Record<string, string>;
  seedConfigPath: string;
}): Error {
  return new Error(
    [
      "PwrAgent first-run onboarding wizard is showing, but this app was",
      "launched with suppressOnboarding: true. Its modal scrim intercepts",
      "every click, so no assertion in this spec can run.",
      ...(context.detail ? [`Detected because ${context.detail}.`] : []),
      "",
      `The \`onboarding.completed = true\` seed at ${context.seedConfigPath}`,
      "did not take effect for the profile this Electron process opened.",
      describeProfileEnvironment(context),
    ].join("\n"),
  );
}

function describeProfileEnvironment(context: {
  env: Record<string, string>;
  seedConfigPath: string;
}): string {
  const show = (key: string): string => context.env[key] ?? "(unset)";
  return [
    `  seeded config:    ${context.seedConfigPath}`,
    `  HOME:             ${show("HOME")}`,
    `  ${PWRAGENT_HOME_ENV}:    ${show(PWRAGENT_HOME_ENV)}`,
    `  ${PWRAGENT_PROFILE_ENV}: ${show(PWRAGENT_PROFILE_ENV)}`,
  ].join("\n");
}

function describeBootDecision(decision: ProfileBootDecision): string {
  switch (decision.kind) {
    case "open":
      return `open (${decision.profileName} via ${decision.source})`;
    case "missing-named-profile":
      return `missing-named-profile (${decision.requestedName} via ${decision.source})`;
    case "missing-default-profile":
      return `missing-default-profile (${decision.configuredName})`;
    case "no-profile-configured":
      return "no-profile-configured (fresh PWRAGENT_HOME, nothing to open)";
    default:
      // A new `ProfileBootDecision` variant should be a compile error
      // here, not a decision this harness silently describes by name.
      assertUnreachableProfileBootDecision(decision);
  }
}

async function applyRendererViewport(params: {
  electronApp: ElectronApplication;
  target: NativeContentSize;
  window: Page;
}): Promise<void> {
  const { electronApp, target: targetSize, window } = params;
  const windowId = await electronApp.evaluate(
    ({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) {
        throw new Error("Expected an Electron BrowserWindow for replay E2E sizing");
      }

      window.setMinimumSize(0, 0);
      window.setContentSize(size.width, size.height);
      return window.id;
    },
    targetSize
  );

  let attempt = 0;
  let previousRequest: NativeContentSize | null = null;
  // Same RPC tolerance as `waitForRendererReady`, and for the same reason:
  // each attempt is three round trips, any of which can fail transiently,
  // and an aborted poll here fails the launch rather than the assertion.
  // The one behavior this trades away is instant reporting of the
  // window-destroyed check below. That check is deliberate, not an RPC
  // failure, so it is retried like one and then surfaces verbatim at the
  // poll deadline through `rethrowWithLastFailure` — later, still by name.
  const resizedViewport = tolerateTransientRpcFailure(async () => {
    const observed = await window.evaluate(() => ({
      innerHeight: globalThis.innerHeight,
      innerWidth: globalThis.innerWidth,
    }));
    if (
      observed.innerHeight === targetSize.height
      && observed.innerWidth === targetSize.width
    ) {
      return observed;
    }

    const request = nextRendererViewportRequest({
      attempt,
      observed,
      previousRequest,
      target: targetSize,
    });
    previousRequest = request;
    attempt += 1;

    await electronApp.evaluate(
      ({ BrowserWindow }, resize) => {
        const window = BrowserWindow.fromId(resize.windowId);
        if (!window || window.isDestroyed()) {
          throw new Error(
            "Expected the replay E2E BrowserWindow to remain live while resizing",
          );
        }
        window.setContentSize(resize.request.width, resize.request.height);
      },
      { request, windowId },
    );

    return await window.evaluate(() => ({
      innerHeight: globalThis.innerHeight,
      innerWidth: globalThis.innerWidth,
    }));
  });
  await expect
    .poll(resizedViewport.read)
    .toMatchObject({
      innerHeight: targetSize.height,
      innerWidth: targetSize.width,
    })
    .catch(resizedViewport.rethrowWithLastFailure);
}

/**
 * Keep exact renderer layout contracts while compensating the native content
 * request that produces them. Under platform scaling, Electron can turn a
 * 1440x900 setContentSize request into a 1439x901 Chromium viewport. Feeding a
 * small observed error back into the previous native request reaches the exact
 * renderer dimensions without weakening layout assertions. Far-from-target
 * observations get only a 1px height nudge so a stale/coalesced native resize
 * cannot cause an unbounded correction.
 */
export function nextRendererViewportRequest(params: {
  attempt: number;
  observed: RendererViewport;
  previousRequest: NativeContentSize | null;
  target: NativeContentSize;
}): NativeContentSize {
  const widthError = params.target.width - params.observed.innerWidth;
  const heightError = params.target.height - params.observed.innerHeight;
  const nearTarget = (error: number): boolean => Math.abs(error) <= 2;
  const previous = params.previousRequest ?? params.target;
  // Preserve compensation on an axis that has already converged while the
  // other axis settles. Recalculating from target undoes that correction.
  // Bound accumulated feedback in case Chromium is still showing an old frame.
  const compensate = (target: number, requested: number, error: number): number =>
    Math.max(target - 4, Math.min(target + 4, requested + error));
  const request = {
    width:
      nearTarget(widthError) ? compensate(params.target.width, previous.width, widthError) : params.target.width,
    height:
      nearTarget(heightError) ? compensate(params.target.height, previous.height, heightError) : params.target.height + params.attempt % 2,
  };

  if (
    params.previousRequest !== null
    && request.width === params.previousRequest.width
    && request.height === params.previousRequest.height
  ) {
    request.height += params.attempt % 2 === 0 ? 1 : -1;
  }
  return request;
}

/**
 * The `.thread-row` card that carries the named open-thread button.
 *
 * The open-thread control is an EMPTY overlay button whose SIBLINGS
 * (title line, status indicator, chip flow) carry the row's visible
 * content, so status/chip assertions must scope to the card, not the
 * button. Anchor on `.thread-row` + `has:` rather than a bare
 * `.locator("..")` hop: the hop encodes "the button's direct parent is
 * the card", which the next DOM restructure silently breaks — and a
 * `toHaveCount(0)` against a mis-resolved parent passes vacuously
 * forever. (`federation-remote-window.spec.ts` established the idiom.)
 */
export function threadRowCard(
  scope: Page | Locator,
  name: string | RegExp,
): Locator {
  // The `has:` locator is evaluated RELATIVE to each `.thread-row`
  // candidate, so it must carry no scoping prefix of its own: a
  // scope-rooted inner locator (`scope.getByRole(...)`) would look for
  // the scope element INSIDE each row and match nothing, and every
  // assertion against the card would time out (or a `toHaveCount(0)`
  // would pass vacuously). Root it at the page, whose selector chain
  // is just the role engine.
  const page =
    typeof (scope as Locator).page === "function"
      ? (scope as Locator).page()
      : (scope as Page);
  return scope
    .locator(".thread-row")
    .filter({ has: page.getByRole("button", { name }) });
}

/**
 * Right-click a thread row to open its context menu.
 *
 * Do NOT right-click the open-thread button for this: on a PINNED row
 * the in-title unpin button can sit exactly at the open button's
 * center-x — it depends on title width, AND on hover state: the
 * `--pinned` heading reserve re-truncates a long title the moment the
 * approach hover lands, shifting the pin left of where rest-state
 * geometry puts it. Since the pin is a SIBLING of the open button,
 * Playwright's hit-target check reports "subtree intercepts pointer
 * events" and times out — while the real app is fine, because
 * contextmenu bubbles from any row element to the shell's
 * onContextMenu. Clicking the CARD instead always passes the
 * hit-target check (everything at the point is a card descendant).
 * The fixed position keeps the point in the title band, above the chip
 * flow, so a PR chip's own context menu can never swallow it.
 */
export async function rightClickThreadRow(
  scope: Page | Locator,
  name: string | RegExp,
  options?: { exact?: boolean },
): Promise<void> {
  const page =
    typeof (scope as Locator).page === "function"
      ? (scope as Locator).page()
      : (scope as Page);
  const card = scope
    .locator(".thread-row")
    .filter({ has: page.getByRole("button", { name, exact: options?.exact }) });
  await card.click({
    button: "right",
    position: { x: 40, y: 10 },
  });
}

export function configureElectronE2eSecretStorageEnv(
  env: Record<string, string>,
  mode: "disabled" | "memory" | "ephemeral" = "disabled",
): void {
  if (mode === "ephemeral") {
    delete env[SECRET_STORAGE_DISABLED_ENV];
    delete env[E2E_MEMORY_SECRET_STORAGE_ENV];
    env[E2E_EPHEMERAL_SECRET_STORAGE_ENV] = "1";
    return;
  }
  delete env[E2E_EPHEMERAL_SECRET_STORAGE_ENV];
  env[SECRET_STORAGE_DISABLED_ENV] = "1";
  if (mode === "memory") {
    env[E2E_MEMORY_SECRET_STORAGE_ENV] = "1";
  } else {
    // Do not inherit a screenshot process's memory mode into normal E2Es.
    delete env[E2E_MEMORY_SECRET_STORAGE_ENV];
  }
}

/**
 * Close a Playwright-owned Electron app without letting a degraded persistent
 * runner turn one teardown into a 15-second tax. The normal path still asks
 * Electron to exit first. If the main event loop or Playwright connection is
 * wedged, the fallback snapshots and kills the complete process tree so helper
 * processes cannot accumulate across jobs in the shared macOS VM.
 */
export async function closeElectronApplication(
  electronApp: ElectronApplication,
  options: ElectronCloseOptions = {},
): Promise<ElectronShutdownSummary> {
  let child: ElectronChildProcess | undefined;
  try {
    child = electronApp.process();
  } catch {
    // A graduation flow can quit the Playwright-owned bootstrap process
    // before the test reaches finally. Once Playwright has disposed its
    // Electron connection, process() throws while resolving the remote
    // object; there is no remaining process tree for this helper to close.
    return recordElectronCloseSummary(
      alreadyExitedCloseExecution(),
      options,
    );
  }
  if (!child) {
    // Depending on the Playwright client version and disposal timing,
    // `process()` can return undefined rather than throw after the channel is
    // released. That has the same no-process-left-to-clean-up meaning.
    return recordElectronCloseSummary(
      alreadyExitedCloseExecution(),
      options,
    );
  }
  await captureElectronMainProcess(electronApp);
  const mainProcess = electronMainProcesses.get(electronApp);
  const quitStartedAt = Date.now();
  const snapshotDirectory = process.env.PWRAGENT_WINDOWS_PIPE_REQUESTS;
  const snapshotTimer = process.platform === "win32" && snapshotDirectory
    ? setTimeout(() => {
      try {
        mkdirSync(snapshotDirectory, { recursive: true });
        const filename = path.join(snapshotDirectory, `${randomUUID()}-stalled`);
        writeFileSync(`${filename}.tmp`, JSON.stringify({
          kind: "stalled", workerPid: process.pid, pid: child.pid, at: Date.now(), closeStartedAt: quitStartedAt,
        }));
        renameSync(`${filename}.tmp`, `${filename}.json`);
      } catch {
        // Diagnostic capture cannot change close ownership or its deadline.
      }
    }, 3_000)
    : undefined;
  const execution = await executeElectronClose({
    now: performance.now.bind(performance),
    observeLauncherExit: () => child.pid === undefined ? undefined : hasExited(child),
    requestQuit: async () => {
      await withTimeout(
        electronApp.evaluate(({ app }) => {
          // Let Playwright flush its context before app.quit() removes the
          // renderer and stops the inspector. Starting shutdown in this RPC
          // races that preparation and can strand electronApp.close().
          // Authorize immediate quit ahead of the product's before-quit
          // listener so connected peers cannot open a confirmation dialog.
          app.prependOnceListener("before-quit", () => {
            if (process.listenerCount("SIGTERM") > 0) {
              process.emit("SIGTERM", "SIGTERM");
            }
            // Before startup installs the signal handler, Playwright's own
            // app.quit() supplies the normal native shutdown path.
          });
        }),
        ELECTRON_EVALUATE_QUIT_TIMEOUT_MS,
        "Electron quit evaluation timed out",
      );
    },
    startClose: () => {
      const closePromise = process.platform === "win32" && !hasExited(child)
        ? closeElectronWithSessionDrain(electronApp, options)
        : electronApp.close();
      closePromise.catch(() => undefined);
      return closePromise;
    },
    waitForGracefulClose: async (closePromise) => {
      if (!mainProcess || !options.reapDetachedProfiles) {
        return await waitForClose(closePromise, ELECTRON_CLOSE_TIMEOUT_MS);
      }
      return await waitForBootstrapClose({
        bootstrapExited: () => !isPidAlive(mainProcess.pid),
        waitForHandshake: () => waitForClose(closePromise, ELECTRON_CLOSE_TIMEOUT_MS),
        reapDetachedProfiles: options.reapDetachedProfiles,
        drainLauncher: () => waitForClose(closePromise, ELECTRON_FORCE_EXIT_TIMEOUT_MS),
      });
    },
    forceKillTree: async () => {
      await killProcessTree(child, mainProcess, quitStartedAt);
    },
    waitForPostKillClose: async (closePromise) => await waitForClose(
      closePromise,
      ELECTRON_FORCE_EXIT_TIMEOUT_MS,
    ),
  }).finally(() => clearTimeout(snapshotTimer));
  return recordElectronCloseSummary(execution, options);
}

export async function closeElectronWithSessionDrain(
  electronApp: ElectronApplication,
  options: ElectronCloseOptions = {},
): Promise<void> {
  const child = electronApp.process();
  const errorPrefix = `[pwragent-e2e-session-drain:${randomUUID()}]`;
  let rejectDrain: (error: Error) => void = () => undefined;
  const drainFailed = new Promise<never>((_resolve, reject) => { rejectDrain = reject; });
  drainFailed.catch(() => undefined);
  let buffered = "";
  const onStderr = (chunk: Buffer | string) => {
    buffered += chunk.toString();
    for (;;) {
      const start = buffered.indexOf(errorPrefix);
      const end = start < 0 ? -1 : buffered.indexOf("\n", start);
      if (end < 0) break;
      try {
        const message: unknown = JSON.parse(buffered.slice(start + errorPrefix.length, end));
        if (typeof message === "object" && message !== null) {
          if ("error" in message && typeof message.error === "string") {
            rejectDrain(new Error(message.error));
          }
          if (options.diagnosticsFile) {
            appendFileSync(options.diagnosticsFile, `${JSON.stringify({
              kind: "session-drain",
              launchId: options.launchId,
              ...message,
            })}\n`);
          }
        }
      } catch {
        // Other app stderr cannot change the owned close result.
      }
      buffered = buffered.slice(end + 1);
    }
    buffered = buffered.slice(-16_384);
  };
  child.stderr?.on("data", onStderr);
  try {
    await electronApp.evaluate(({ app, session, webContents }, errorPrefix) => {
      const record = (stage: string, index?: number, error?: string) => {
        process.stderr.write(`${errorPrefix}${JSON.stringify({
          stage, index, error, at: Date.now(), pid: process.pid,
        })}\n`);
      };
      record("installed");
      const contents = webContents.getAllWebContents();
      const sessions = new Set([
        session.defaultSession,
        ...contents.map((contents) => contents.session),
      ]);
      let released = false;
      let draining = false;
      const holdNativeQuit = (event: Electron.Event) => {
        record("before-quit");
        // The product listener runs first and prevents quit until renderer
        // closure and resource disposal finish. Its final allowed pass is the
        // boundary before native quit, not the first before-quit notification.
        if (released || event.defaultPrevented) return;
        event.preventDefault();
        if (draining) return;
        if (contents.some((contents) => !contents.isDestroyed())) {
          record("failed", undefined, "Native quit allowed before renderer disposal completed");
          return;
        }
        draining = true;
        // Renderer unload can produce final storage writes. Drain only once
        // its producers have closed, before native window/context shutdown
        // starts. Holding will-quit is too late for Windows cache callbacks.
        // The callback belongs to the app, not the detached inspector RPC.
        void Promise.all([...sessions].map(async (ownedSession, index) => {
          record("close-connections-start", index);
          await ownedSession.closeAllConnections();
          record("close-connections-complete", index);
          await ownedSession.cookies.flushStore();
          record("flush-cookies-complete", index);
          await ownedSession.clearData({ dataTypes: ["cache"] });
          record("clear-cache-complete", index);
        })).then(() => {
          released = true;
          record("released");
          // Native event dispatch performs a microtask checkpoint before
          // resetting is_quitting_. Reenter only after that dispatch returns.
          setImmediate(() => { record("retry-quit"); app.quit(); });
        }).catch((error: unknown) => {
          record("failed", undefined, error instanceof Error ? error.message : String(error));
        });
      };
      app.on("before-quit", holdNativeQuit);
      app.once("will-quit", () => record("will-quit"));
      app.once("quit", () => {
        app.removeListener("before-quit", holdNativeQuit);
        record("quit");
      });
    }, errorPrefix).catch((error: unknown) => {
      const mainProcess = electronMainProcesses.get(electronApp);
      // A self-quitting bootstrap can disappear during session preparation.
      // Still start the launcher close so the detached sweep can drain it.
      if (!options.reapDetachedProfiles || !mainProcess || isPidAlive(mainProcess.pid)) {
        throw error;
      }
    });
    // Session preparation and application disposal share the close deadline.
    await Promise.race([electronApp.close(), drainFailed]);
  } finally {
    child.stderr?.removeListener("data", onStderr);
  }
}
export async function captureElectronMainProcess(electronApp: ElectronApplication): Promise<void> {
  if (process.platform !== "win32" || electronMainProcesses.has(electronApp)) {
    return;
  }
  const mainProcess = await withTimeout(
    electronApp.evaluate(() => ({
      pid: process.pid,
      startedAt: Date.now() - process.uptime() * 1000,
    })),
    ELECTRON_EVALUATE_QUIT_TIMEOUT_MS,
    "Electron main PID evaluation timed out",
  ).catch(() => undefined);
  if (mainProcess) {
    electronMainProcesses.set(electronApp, mainProcess);
  }
}

function alreadyExitedCloseExecution(): ElectronCloseExecution {
  return {
    elapsedMs: 0,
    forceExitOutcome: "not-needed",
    forced: false,
    gracefulCloseOutcome: "closed",
    quitRequestOutcome: "completed",
  };
}

function recordElectronCloseSummary(
  execution: ElectronCloseExecution,
  options: ElectronCloseOptions,
): ElectronShutdownSummary {
  const diagnosticsFile = options.diagnosticsFile
    ?? process.env[E2E_SHUTDOWN_DIAGNOSTICS_FILE_ENV];
  const launchId = options.launchId ?? "untracked";
  const events = readE2eShutdownPhaseEvents(diagnosticsFile, launchId);
  const classification = classifyElectronClose({
    ...execution,
    shutdownElapsedMs: observedOverallShutdownDuration(events),
  });
  const circuit = recordElectronShutdownCircuit({
    classification,
    enabled: options.circuitEnabled
      ?? process.env[E2E_SHUTDOWN_CIRCUIT_BREAKER_ENV] === "1",
    stateFile: options.circuitStateFile
      ?? process.env[E2E_SHUTDOWN_CIRCUIT_STATE_FILE_ENV],
  });
  const summary = buildElectronShutdownSummary({
    circuit,
    classification,
    events,
    execution,
    launchId,
  });
  appendElectronShutdownSummary(diagnosticsFile, summary);
  if (classification !== "healthy") {
    console.log(`[pwragent-e2e-shutdown] ${JSON.stringify(summary)}`);
  }
  return summary;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  promise.catch(() => undefined);
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<T>([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

async function waitForClose(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<CloseResult> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<CloseResult>([
      promise.then(
        () => "closed",
        () => "rejected",
      ),
      new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function hasExited(child: ElectronChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function killProcessTree(
  child: ElectronChildProcess,
  mainProcess?: { pid: number; startedAt: number },
  quitStartedAt?: number,
): Promise<void> {
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined && !hasExited(child)) {
      await taskkillTree(pid);
    }
    if (mainProcess && quitStartedAt !== undefined) {
      // A custom Windows batch launcher can exit before its Electron
      // descendants have released the launcher's inherited pipes.
      const rows = await listWindowsMainAndChildren(mainProcess.pid);
      const pids = selectWindowsElectronCleanupPids(
        rows,
        mainProcess,
        quitStartedAt,
      );
      await Promise.all(pids.map(taskkillTree));
    }
    return;
  }
  if (hasExited(child)) {
    return;
  }
  if (pid === undefined) {
    if (!child.killed) child.kill("SIGKILL");
    return;
  }

  // Snapshot descendants before the root exits and they reparent to launchd.
  const descendants = await listDescendantPids(pid);
  if (!child.killed) {
    child.kill("SIGKILL");
  }
  for (const descendant of descendants) {
    try {
      process.kill(descendant, "SIGKILL");
    } catch {
      // The descendant already exited between the ps snapshot and this kill.
    }
  }
}

async function taskkillTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    execFile(
      "taskkill",
      ["/pid", String(pid), "/T", "/F"],
      { timeout: 5_000, windowsHide: true },
      () => resolve(),
    );
  });
}

type WindowsProcessIdentity = {
  pid: number;
  parentPid: number;
  startedAt: number;
};

export function selectWindowsElectronCleanupPids(
  rows: WindowsProcessIdentity[],
  mainProcess: { pid: number; startedAt: number },
  quitStartedAt: number,
): number[] {
  const liveMain = rows.find((row) =>
    row.pid === mainProcess.pid
    && Math.abs(row.startedAt - mainProcess.startedAt) < 2_000,
  );
  if (liveMain) {
    return [liveMain.pid];
  }
  // A replacement process can already own this PID. Its children have the
  // same parent PID as Electron's former children, so the timestamp filter
  // alone cannot establish ownership of any row in this snapshot.
  if (rows.some((row) => row.pid === mainProcess.pid)) {
    return [];
  }
  return rows.filter((row) =>
    row.parentPid === mainProcess.pid
    && row.startedAt >= mainProcess.startedAt - 2_000
    && row.startedAt <= quitStartedAt + 3_000,
  ).map((row) => row.pid);
}

async function listWindowsMainAndChildren(mainPid: number): Promise<WindowsProcessIdentity[]> {
  const stdout = await new Promise<string>((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter 'ProcessId=${mainPid} OR ParentProcessId=${mainPid}'`
          + " -Property ProcessId,ParentProcessId,CreationDate"
          + ' | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }',
      ],
      { timeout: 3_000, windowsHide: true },
      (_error, output) => resolve(output ?? ""),
    );
  });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [pid, parentPid, startedAt] = line.trim().split("\t").map(Number);
    return Number.isInteger(pid) && pid > 0
      && Number.isInteger(parentPid) && parentPid >= 0
      && Number.isFinite(startedAt)
      ? [{ pid, parentPid, startedAt }]
      : [];
  });
}

async function listDescendantPids(rootPid: number): Promise<number[]> {
  const stdout = await new Promise<string>((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid="],
      { timeout: 5_000 },
      (_error, output) => resolve(output ?? ""),
    );
  });
  const childrenByParent = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) {
      continue;
    }
    const childPid = Number(match[1]);
    const parentPid = Number(match[2]);
    const children = childrenByParent.get(parentPid);
    if (children) {
      children.push(childPid);
    } else {
      childrenByParent.set(parentPid, [childPid]);
    }
  }

  const descendants: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parentPid = queue.shift();
    if (parentPid === undefined) {
      break;
    }
    for (const childPid of childrenByParent.get(parentPid) ?? []) {
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

async function killSpawnedProfileProcessesUnder(homeRoot: string): Promise<void> {
  const profilesDir = path.join(homeRoot, ".pwragent", "profiles");
  let profileEntries: string[];
  try {
    profileEntries = await readdir(profilesDir);
  } catch {
    return; // No profiles ever created; nothing to clean up.
  }
  const pids = new Set<number>();
  for (const profile of profileEntries) {
    const markerDir = path.join(
      profilesDir,
      profile,
      "state",
      "runtime-instances",
    );
    let markers: string[];
    try {
      markers = await readdir(markerDir);
    } catch {
      continue;
    }
    for (const marker of markers) {
      try {
        const raw = await readFile(path.join(markerDir, marker), "utf8");
        const parsed = JSON.parse(raw) as { processId?: number };
        if (typeof parsed.processId === "number" && parsed.processId > 0) {
          pids.add(parsed.processId);
        }
      } catch {
        // Markers can be mid-write (atomic rename in progress) or
        // already removed; skip.
      }
    }
  }
  // Only signal what is actually still running. A marker can outlive its
  // process (crash, force-kill, an interrupted run), and signalling a dead pid
  // would otherwise make us wait on nothing.
  const livePids = [...pids].filter(isPidAlive);
  if (livePids.length === 0) {
    return;
  }
  // Snapshot the helper processes before signalling, while the parent is still
  // around to be walked. `HOME` is `homeRoot` for these runs, so an Electron
  // instance's renderer and GPU helpers hold cache handles under the very tree
  // the rm is about to remove — waiting only for the marker pid would declare
  // victory while its children still had the directory open.
  //
  // They are watched, not signalled: on POSIX the main process takes its
  // helpers down as it exits, so this is a wait, not a second kill, and the
  // force-kill stays `closeElectronApplication`'s alone. `listDescendantPids`
  // shells out to `ps`, so on Windows it yields nothing and the watch set
  // stays the marker pids — no worse than before, but not the fix there.
  const watched = new Set(livePids);
  for (const pid of livePids) {
    for (const descendant of await listDescendantPids(pid)) {
      watched.add(descendant);
    }
  }

  for (const pid of livePids) {
    try {
      // NB: on Windows there is no SIGTERM. Node maps it to TerminateProcess,
      // so this is an abrupt kill with no chance to flush — the wait below is
      // then for the OS to finish tearing the process down and release its
      // handles, not for a graceful drain. Nothing here can make Windows
      // graceful; a real quit would need an IPC path rather than a signal.
      process.kill(pid, "SIGTERM");
    } catch {
      // Exited between the liveness check and the signal.
    }
  }

  // Wait for the processes to actually exit rather than sleeping a fixed
  // interval and hoping. These children are mid-write to `<homeRoot>`, and the
  // rm below races their open handles — ENOTEMPTY on POSIX, EBUSY/EPERM on
  // Windows.
  //
  // The budget is generous on purpose. This path only runs when a runtime
  // marker OUTLIVED its process's own cleanup (`stop()` in `main/profile.ts`
  // removes the marker on a clean exit), so reaching here already means
  // something abnormal — exactly when patience beats a deadline. In the
  // ordinary teardown there are no live pids and this returns immediately,
  // which is faster than the fixed 500ms sleep it replaces.
  const deadline = Date.now() + PROFILE_PROCESS_EXIT_TIMEOUT_MS;
  let remaining = [...watched].filter(isPidAlive);
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, PROFILE_PROCESS_EXIT_POLL_MS),
    );
    remaining = remaining.filter(isPidAlive);
  }

  if (remaining.length > 0) {
    // Deliberately no SIGKILL here. Process-tree force-kill is the last-resort
    // hammer that `closeElectronApplication` owns; a survivor at this point is
    // a real leak, and letting the rm below fail reports it instead of hiding
    // it behind a kill.
    console.warn(
      `[pwragent-e2e-teardown] profile processes still alive ${PROFILE_PROCESS_EXIT_TIMEOUT_MS}ms after SIGTERM: ${remaining.join(", ")}`,
    );
  }
}

/**
 * Whether `pid` is still running.
 *
 * `EPERM` means the process exists but is not ours to signal, so it counts as
 * alive — treating it as gone would race the rm against a live writer, the
 * exact failure this check exists to prevent.
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
