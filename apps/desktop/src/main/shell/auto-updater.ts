import { app, autoUpdater as electronNativeUpdater, BrowserWindow, ipcMain } from "electron";
import electronUpdater from "electron-updater";
import { relaunchDesktop } from "./desktop-relaunch";
import {
  createLinuxPackageUpdater,
  installLinuxPackageUpdate,
  isLinuxPackageUpdateInstalled,
  type LinuxPackageInstallPhase,
} from "./linux-package-updater";
import { describePackageLockHolder, waitForPackageLocksReleased } from "./linux-package-locks";
const autoUpdater = createLinuxPackageUpdater(electronUpdater.autoUpdater);
import {
  APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL,
  APP_UPDATE_CANCEL_INSTALL_CHANNEL,
  APP_UPDATE_CHECK_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL,
  APP_UPDATE_RELEASES_READ_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APP_UPDATE_STATUS_READ_CHANNEL,
} from "../../shared/ipc";
import type {
  AppUpdateCancelResult,
  AppUpdateCheckResult,
  AppUpdateDirection,
  AppUpdateInstallProgress,
  AppUpdateInstallResult,
  AppUpdateNotice,
  AppManualUpdateInstructions,
  AppUpdateReleaseInfo,
  AppUpdateReleaseVersions,
  AppUpdateStatus,
} from "../../shared/app-metadata";
import {
  DESKTOP_UPDATE_CHANNEL_DEFAULT,
  DESKTOP_UPDATE_TRAIN_DEFAULT,
  resolveDesktopUpdateSelection,
  type DesktopUpdateChannel,
  type DesktopUpdateSelection,
  type DesktopUpdateTrain,
} from "@pwragent/shared/contracts/settings";
import { getMainLogger } from "../log";
import { getDesktopConfigStore } from "../settings/desktop-settings-singleton";
import {
  markUpdateInstallInProgress,
  markUpdateInstallUpdaterQuitReady,
  prepareForUpdateInstall,
} from "./update-install-state";
import { isFederationWindowWebContents } from "./federation-window-registry";
import { hasRegisteredWindows, subscribersForChannel } from "./window-channels";

import { fetchGitHubReleaseMetadata, reserveAppReleaseCheck, ReleaseCheckDeferredError } from "../github-release-cache";

const log = getMainLogger("pwragent:updater");
const GITHUB_RELEASES_URL =
  "https://api.github.com/repos/pwrdrvr/PwrAgent/releases?per_page=30";
const RELEASE_FETCH_TIMEOUT_MS = 5_000;
export const APP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1_000;
// The GitHub REST API allows 60 anonymous requests per hour per IP, shared by
// every process on the machine. The renderer reads release versions on every
// Settings mount, so main caches the release list and serves those reads from
// memory instead of spending a request each time.
export const APP_UPDATE_RELEASE_CACHE_TTL_MS = 15 * 60 * 1_000;
const RATE_LIMIT_FALLBACK_BACKOFF_MS = 15 * 60 * 1_000;
/** How long a superseding macOS download may wait for Squirrel.Mac to stage
 *  it before the older staged update is offered again. Squirrel re-fetches the
 *  whole zip from electron-updater's loopback proxy, unpacks it and checks its
 *  signature, so this is sized like a download rather than a request. */
const SQUIRREL_STAGE_TIMEOUT_MS = 5 * 60 * 1_000;

/**
 * Electron's own `autoUpdater`: on macOS, the Squirrel.Mac wrapper that
 * electron-updater drives. Read defensively because test suites mock
 * `electron` without it, and a missing export on a mock throws on access.
 */
function optionalNativeUpdater():
  | (Pick<NodeJS.EventEmitter, "once" | "removeListener">
    & Pick<typeof electronNativeUpdater, "checkForUpdates">)
  | undefined {
  try {
    return typeof electronNativeUpdater?.once === "function"
      ? electronNativeUpdater
      : undefined;
  } catch {
    return undefined;
  }
}

let initialized = false;
let updateStatus: AppUpdateStatus = { status: "idle" };
let deferredUpdateCheckTimer: ReturnType<typeof setTimeout> | undefined;
let periodicUpdateCheckTimer: ReturnType<typeof setInterval> | undefined;
let updateCheckInFlight: Promise<AppUpdateCheckResult> | undefined;
type UpdateSelectionKey = `${DesktopUpdateTrain}:${DesktopUpdateChannel}`;

let updateCheckChannelInFlight: UpdateSelectionKey | undefined;
type HeldDownloadedUpdate = { selection: UpdateSelectionKey; version: string; replaces?: string };
let heldDownloadedUpdate: HeldDownloadedUpdate | undefined;
let stagedMacDownload: HeldDownloadedUpdate | undefined;
let disposeFirstSquirrelNotice: (() => void) | undefined;
let unsubscribeUpdateSelectionSettings: (() => void) | undefined;
/**
 * The downloaded update a newer release is downloading over.
 *
 * A downloaded update used to end every later check, so an operator who left
 * the app open across two releases restarted into the older one only to be
 * offered the newer one straight away. A forward update now keeps reading the
 * feed and is replaced by a newer release on its track.
 *
 * What the replaced update is still good for differs by platform, and that is
 * the reason this is tracked:
 *
 * - macOS: Squirrel.Mac keeps the older build staged until the newer one is
 *   staged in its place, and electron-updater's `squirrelDownloadedUpdate`
 *   never resets, so `quitAndInstall` installs the OLDER build until
 *   Squirrel's own `update-downloaded` fires. `heldDownloadedUpdate` stays on
 *   the older build until then (see `pendingSquirrelStage`), and a newer
 *   download that fails or is canceled puts its Restart offer back.
 * - Windows and Linux: starting the new download empties electron-updater's
 *   pending cache dir, which deletes the older installer while its
 *   `downloadedUpdateHelper.file` still points at it. The older offer is
 *   dropped when the download starts, and install-on-quit is held off until
 *   the newer installer exists.
 */
let supersedingDownload: HeldDownloadedUpdate | undefined;
/** macOS only: electron-updater has the newer build on disk and has asked
 *  Squirrel.Mac to stage it, but Squirrel has not confirmed. */
let pendingSquirrelStage:
  | (HeldDownloadedUpdate & { dispose: () => void; settled: Promise<void> })
  | undefined;
const pendingDownloadChannelsByVersion = new Map<string, UpdateSelectionKey>();
// A passive Settings read must not undo Cancel, even after another check
// changes the visible status. Explicit checks and track changes can retry.
const canceledReleaseVersions = new Set<string>();

/**
 * The download the operator can still stop.
 *
 * Held rather than derived, for two reasons. `cancel` has to reach
 * electron-updater's own cancellation token, and the rejection that token
 * produces is indistinguishable from a network failure's unless we remember
 * that we were the ones who asked.
 *
 * Registered as soon as the check reaches `autoUpdater.checkForUpdates()` —
 * NOT when the bytes start moving. `update-available` is emitted from inside
 * that call and is the status that puts Cancel on screen, so registering any
 * later leaves a window in which the button is visible and does nothing: the
 * click marks the renderer `canceling`, finds no download here, and the
 * update installs anyway. `cancel` is therefore a mutable slot, filled in
 * once the token exists, and a flag already set is applied the moment it is.
 */
type ActiveUpdateDownload = {
  version: string;
  releaseTag?: string;
  cancel: () => void;
  /** Set by `cancelAppUpdateDownload`, read wherever the download can stop. */
  canceled: boolean;
  settled?: Promise<void>;
};

let activeDownload: ActiveUpdateDownload | undefined;
let offeredDownload: {
  selection: UpdateSelectionKey;
  version: string;
  releaseTag: string;
  result: NonNullable<Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>>;
} | undefined;
// Error events may follow the rejected download promise. Keep its release
// until a new download takes ownership of updater events.
let lastDownloadReleaseTag: string | undefined;

function releaseActiveDownload(download: ActiveUpdateDownload): void {
  if (activeDownload === download) {
    activeDownload = undefined;
  }
}

/**
 * Take a cancel the operator asked for before there was anything to ask.
 * Called wherever a download becomes stoppable, so a click that landed early
 * is honored instead of dropped.
 */
function applyPendingUpdateCancel(download: ActiveUpdateDownload): boolean {
  if (!download.canceled) {
    return false;
  }
  try {
    download.cancel();
  } catch (err) {
    log.warn("failed to apply a cancel requested before the download started", {
      message: err instanceof Error ? err.message : String(err),
      version: download.version,
    });
  }
  return true;
}

type ReleaseCacheEntry = {
  releases: GitHubRelease[];
  etag?: string;
  fetchedAt: number;
};

let releaseCache: ReleaseCacheEntry | undefined;
let releaseFetchInFlight: Promise<GitHubRelease[]> | undefined;
let rateLimitResetAt: number | undefined;

type GitHubRelease = {
  assets?: GitHubReleaseAsset[];
  draft?: boolean;
  html_url?: string;
  name?: string;
  prerelease?: boolean;
  published_at?: string;
  tag_name?: string;
};

type GitHubReleaseAsset = {
  name?: string;
  state?: string;
};

const MAC_UPDATE_CHANNEL_FILE = "latest-mac.yml";

let updateStateGeneration = 0;
const updateNoticeListeners = new Set<(notice: AppUpdateNotice) => void>();

/** Process-local revision, including selection changes that leave the same version. */
export function readAppUpdateStateToken(): string {
  return JSON.stringify([updateStateGeneration, currentUpdateSelectionKey()]);
}

function broadcastUpdateEvent(channel: string, payload: unknown): void {
  if (hasRegisteredWindows()) {
    for (const webContents of subscribersForChannel(channel)) {
      if (!webContents.isDestroyed() && !isFederationWindowWebContents(webContents)) {
        webContents.send(channel, payload);
      }
    }
    return;
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || isFederationWindowWebContents(window.webContents)) {
      continue;
    }
    window.webContents.send(channel, payload);
  }
}

function setUpdateStatus(nextStatus: AppUpdateStatus): void {
  updateStateGeneration += 1;
  nextStatus = withLinuxUpdateHelp(nextStatus, activeDownload?.releaseTag ?? lastDownloadReleaseTag);
  updateStatus = nextStatus;
  broadcastUpdateEvent(APP_UPDATE_STATUS_EVENT_CHANNEL, nextStatus);
  publishAppUpdateNotice(nextStatus);
}

function publishAppUpdateNotice(status: AppUpdateStatus): void {
  if (!updateNoticeListeners.size || !productionUpdatesEnabled()) return;
  if ((status.status !== "available" && status.status !== "downloaded")
    || status.direction === "downgrade" || !parseSemver(status.version)) return;
  let selected: DesktopUpdateSelection;
  try {
    selected = currentUpdateSelection();
  } catch (error) {
    log.warn("could not resolve selection for app update notice", { error });
    return;
  }
  const { train, channel } = selected;
  const selection = updateSelectionKey(train, channel);
  const held = heldDownloadedUpdate;
  if (status.status === "available") {
    if (pendingDownloadChannelsByVersion.get(status.version) !== selection) return;
  } else if (held?.selection !== selection || held.version !== status.version
    || (process.platform === "darwin" && stagedMacDownload !== held)) {
    return;
  }
  const notice: AppUpdateNotice = {
    phase: status.status === "available" ? "available" : "ready",
    version: status.version,
    currentVersion: app.getVersion(),
    train: UPDATE_TRAIN_LABEL[train],
    ...(status.status === "downloaded" && held?.replaces ? { replaces: held.replaces } : {}),
  };
  for (const listener of updateNoticeListeners) {
    try {
      listener(notice);
    } catch (error) {
      log.warn("app update notice listener failed", { error });
    }
  }
}

/** Observe main-process status without a renderer or another update check. */
export function subscribeAppUpdateNotices(listener: (notice: AppUpdateNotice) => void): () => void {
  updateNoticeListeners.add(listener);
  return () => { updateNoticeListeners.delete(listener); };
}

export function readMessagingInstallTarget(): { version: string; selection: string } | undefined {
  if (!app.isPackaged || !productionUpdatesEnabled() || (process.platform !== "darwin" && process.platform !== "win32")) return undefined;
  const selection = currentUpdateSelectionKey();
  const held = heldDownloadedUpdate;
  if (!held || held.selection !== selection || updateStatus.status !== "downloaded"
    || updateStatus.version !== held.version || updateStatus.direction === "downgrade"
    || !parseSemver(held.version) || (process.platform === "darwin" && stagedMacDownload !== held)) return undefined;
  return { version: held.version, selection };
}

/**
 * Broadcast the outcome of a check the *operator* asked for.
 *
 * Deliberately a second channel rather than a richer status: every check
 * moves `APP_UPDATE_STATUS_EVENT_CHANNEL`, the hourly poll included, so the
 * status alone cannot tell a check someone is waiting on from one the hour
 * hand started. The live progress card is gated on this channel precisely so
 * a background download raises nothing.
 */
function emitUpdateCheckResult(result: AppUpdateCheckResult): void {
  broadcastUpdateEvent(APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL, result);
}

export function readAppUpdateStatus(): AppUpdateStatus {
  reconcileDownloadedUpdateEligibility();
  return updateStatus;
}

function currentUpdateChannel(): DesktopUpdateChannel {
  try {
    return currentUpdateSelection().channel;
  } catch (err) {
    log.warn("failed to read update channel setting", {
      message: err instanceof Error ? err.message : String(err),
    });
    return "latest";
  }
}

function currentUpdateTrain(): DesktopUpdateTrain {
  try {
    return currentUpdateSelection().train;
  } catch (err) {
    log.warn("failed to read update train setting", {
      message: err instanceof Error ? err.message : String(err),
    });
    return "stable";
  }
}

// The feed resolves through the SAME function as the Settings snapshot.
// This used to carry its own copy of the rule, and a copy is how the two
// come apart: fixing the half-pair case in the settings service alone left
// Settings showing Beta Prerelease on a 1.1.0-alpha install while this
// function still answered Stable Latest and polled that feed forever.
function currentUpdateSelection(): DesktopUpdateSelection {
  return resolveDesktopUpdateSelection(
    getDesktopConfigStore().read("updates"),
    app.getVersion(),
  );
}

function updateSelectionKey(
  updateTrain: DesktopUpdateTrain,
  updateChannel: DesktopUpdateChannel,
): UpdateSelectionKey {
  return `${updateTrain}:${updateChannel}`;
}

function currentUpdateSelectionKey(): UpdateSelectionKey {
  return updateSelectionKey(currentUpdateTrain(), currentUpdateChannel());
}

let lastLoggedUpdatePosture: string | null = null;

// `allowDowngrade` is the posture that lets an operator move *back* onto the
// channel they picked after ending up on a newer build than that channel
// serves. It stays alongside `allowPrerelease` so both halves of the feed
// posture are set — and logged — in one greppable place.
function configureAutoUpdaterChannel(
  updateChannel?: DesktopUpdateChannel,
  updateTrain?: DesktopUpdateTrain,
  options: { allowDowngrade?: boolean } = {},
): void {
  const current =
    updateChannel === undefined || updateTrain === undefined
      ? currentUpdateSelection()
      : undefined;
  updateChannel ??= current?.channel ?? DESKTOP_UPDATE_CHANNEL_DEFAULT;
  updateTrain ??= current?.train ?? DESKTOP_UPDATE_TRAIN_DEFAULT;
  autoUpdater.allowPrerelease =
    updateTrain === "beta" || updateChannel === "prerelease";
  autoUpdater.allowDowngrade = options.allowDowngrade === true;
  // Startup configures the channel and then every check reconfigures it, so
  // report the posture when it changes rather than once per update check. Both
  // halves are keyed: flipping `allowDowngrade` alone is a real posture change.
  const posture = `${updateSelectionKey(updateTrain, updateChannel)}:${autoUpdater.allowDowngrade}`;
  if (posture === lastLoggedUpdatePosture) {
    return;
  }

  lastLoggedUpdatePosture = posture;
  log.info("configured auto-update channel", {
    allowDowngrade: autoUpdater.allowDowngrade,
    allowPrerelease: autoUpdater.allowPrerelease,
    updateChannel,
    updateTrain,
  });
}

// Direction is derived from the running version rather than threaded through
// every call site, so the electron-updater event handlers — which only learn a
// version string — classify a build the same way the check flow does.
function updateDirectionForVersion(
  version: string | undefined,
): AppUpdateDirection | undefined {
  const currentVersion = autoUpdater.currentVersion?.version;
  // Both sides must parse. A placeholder such as the "unknown" the download
  // progress handler can carry sorts below every real version in
  // `compareSemver`, and must not be read as a downgrade.
  if (!parseSemver(version) || !parseSemver(currentVersion)) {
    return undefined;
  }
  return compareSemver(version, currentVersion) < 0 ? "downgrade" : undefined;
}

function withDirection<T extends { version: string }>(
  result: T,
): T & { direction?: AppUpdateDirection } {
  const direction = updateDirectionForVersion(result.version);
  return direction ? { ...result, direction } : result;
}

// Only an operator-initiated check may offer a downgrade. A background poll
// that nagged someone back down every hour would fight an operator who
// deliberately installed a newer build and left their channel alone; the
// Settings "Check for updates" button, the app menu item, and the app
// management tool are all explicit asks.
function downgradeOfferAllowed(trigger: UpdateCheckTrigger): boolean {
  return trigger === "manual" || trigger === "menu";
}

const UPDATE_TRAIN_LABEL: Record<DesktopUpdateTrain, string> = {
  stable: "Stable",
  beta: "Beta",
};

const UPDATE_CHANNEL_LABEL: Record<DesktopUpdateChannel, string> = {
  latest: "Latest",
  prerelease: "Prerelease",
};

/** Longest error we will put on screen. Past this the operator is reading
 *  diagnostics, not a report they can act on. */
const UPDATE_ERROR_MESSAGE_MAX = 200;

/**
 * electron-updater reports a failed feed read as ONE multi-kilobyte string:
 * the request URL, every response header, and a stack of packaged file
 * paths. Settings renders that message verbatim, so a single 404 filled the
 * pane with a wall of text an operator cannot act on — and response headers
 * are not ours to put on screen either. The whole error still goes to the
 * log; this is what the UI gets.
 */
function summarizeUpdateError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  // Both suffixes are appended to the same single line as the message, so a
  // plain first-line cut is not enough to drop them.
  const head = raw.split("\n")[0].split(" Headers: ")[0].trim();
  // A thrown `new Error()` carries an empty message, and returning it would
  // render "Update check failed:" with nothing after the colon. This is the
  // one choke point every update error passes through, so the fallback
  // belongs here rather than at each call site.
  if (head.length === 0) {
    return "The update check failed without reporting a reason.";
  }
  if (head.length <= UPDATE_ERROR_MESSAGE_MAX) {
    return head;
  }
  return `${head.slice(0, UPDATE_ERROR_MESSAGE_MAX - 1).trimEnd()}…`;
}

/**
 * The 404 above is worth naming rather than truncating, because it is not a
 * transport failure and a shorter version of the raw text would not say so.
 * `Cannot find channel "<file>" update info` means the GitHub release we
 * pointed the feed at carries no update manifest for THIS platform: the
 * release exists, the Settings matrix shows its version, and there is still
 * nothing installable in that slot. Saying which manifest is missing is the
 * one detail that makes the gap fixable.
 */
function describeUpdateCheckFailure(
  err: unknown,
  context: {
    channel: DesktopUpdateChannel;
    train: DesktopUpdateTrain;
    tag?: string;
  },
): string {
  // Trimmed before matching: `summarizeUpdateError` trims and this must
  // agree with it, or a message that arrives with a leading newline falls
  // through to the raw-text branch this function exists to avoid.
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  const missingManifest = /^Cannot find channel "([^"]+)" update info/.exec(
    raw,
  )?.[1];
  if (!missingManifest) {
    return summarizeUpdateError(err);
  }
  const slot = `${UPDATE_TRAIN_LABEL[context.train]} ${UPDATE_CHANNEL_LABEL[context.channel]}`;
  const release = context.tag === undefined ? "" : ` (${context.tag})`;
  return `The ${slot} release${release} publishes no ${missingManifest} for this platform, so there is nothing to install from it yet.`;
}

function configureAutoUpdaterFeedForRelease(release: GitHubRelease): void {
  const tag = release.tag_name;
  if (!tag) {
    return;
  }
  autoUpdater.setFeedURL({
    provider: "generic",
    url: `https://github.com/pwrdrvr/PwrAgent/releases/download/${encodeURIComponent(tag)}/`,
  });
  log.info("configured auto-update feed for GitHub release", { tag });
}

// E2E launches the app with NODE_ENV=production, which would otherwise arm the
// startup check, the hourly timer, and the Settings release read against the
// live GitHub API. Every spinup would spend requests from the 60-per-hour
// anonymous budget shared by the whole runner IP, and the release list would
// make the UI depend on what happens to be published.
function e2eUpdateChecksDisabled(): boolean {
  return process.env.PWRAGENT_E2E === "1" && !app.isPackaged;
}

function productionUpdatesEnabled(): boolean {
  return process.env.NODE_ENV === "production" && !e2eUpdateChecksDisabled();
}

function developmentUpdateCheckResult(): AppUpdateCheckResult {
  return {
    status: "skipped",
    reason: "auto-update disabled in development",
  };
}

/** Dev-only opt-in for the fake update walk below. Listed in
 *  `rejectDevOnlyEnvVarsInProduction`, so a packaged build unsets it. */
export const PWRAGENT_DEV_FAKE_UPDATE_ENV = "PWRAGENT_DEV_FAKE_UPDATE";
/** Milliseconds per step of the fake. The Cancel button only exists
 *  mid-download, and at the default pace that window is a couple of seconds —
 *  comfortable by hand, a race on a loaded CI runner. */
export const PWRAGENT_DEV_FAKE_UPDATE_STEP_MS_ENV =
  "PWRAGENT_DEV_FAKE_UPDATE_STEP_MS";
/** Far enough above any real version that a previewed offer can never be
 *  mistaken for a genuine one. */
const DEV_FAKE_UPDATE_VERSION = "420.0.0";
/** Long enough to watch each transition land, short enough not to feel hung. */
const DEV_FAKE_UPDATE_DEFAULT_STEP_MS = 300;
/** Percent ticks the fake download reports. Enough of them that the meter is
 *  visibly a meter and Cancel has a window to be pressed in. */
const DEV_FAKE_UPDATE_PERCENT_STEPS = [0, 15, 34, 58, 79, 93, 100];
/** A plausible universal-mac zip, so the byte line is exercised too. */
const DEV_FAKE_UPDATE_TOTAL_BYTES = 118_000_000;

/**
 * Whether an operator-initiated check should walk the fake update machine
 * instead of answering `skipped`.
 *
 * Opt-in rather than "any unpackaged build" (which is how PwrGit gates its
 * own fake) for two PwrAgent-specific reasons. `pnpm dev` and the Playwright
 * harness both run unpackaged, and Settings → Updates is a real diagnostic
 * surface here — a fake v420.0.0 arriving unasked would sit on top of the
 * release matrix an operator is reading. And `checkForAppUpdatesNow("manual")`
 * is reachable from the app-management agent tool, which would otherwise
 * report a fabricated update to the user as fact.
 */
function devFakeUpdateCheckEnabled(): boolean {
  return (
    process.env[PWRAGENT_DEV_FAKE_UPDATE_ENV] === "1"
    && !app.isPackaged
  );
}

function devFakeUpdateStepMs(): number {
  const raw = Number(process.env[PWRAGENT_DEV_FAKE_UPDATE_STEP_MS_ENV]);
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEV_FAKE_UPDATE_DEFAULT_STEP_MS;
}

function devFakeUpdateDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

/**
 * Dev/QA stand-in for a real update check.
 *
 * Real auto-update only runs in packaged production builds — the dev binary
 * is unsigned and has no release feed — so the progress card, its byte meter,
 * and Cancel could not otherwise be seen without cutting a release. A
 * *user-initiated* check therefore walks the whole status machine to a fake
 * `downloaded@420.0.0`, broadcasting each transition.
 *
 * It ramps rather than emitting one sample because a meter cannot be judged
 * against a single frozen percent, and it honors Cancel at the same cadence a
 * real download does — otherwise the button is only ever exercised against
 * production code nobody can run in `pnpm dev`.
 *
 * Startup and periodic triggers stay silent so an opted-in dev launch never
 * raises a card on its own. Restart on the fake update is a no-op; see
 * `installDownloadedAppUpdate`.
 */
async function simulateDevUpdateCheck(
  trigger: UpdateCheckTrigger,
): Promise<AppUpdateCheckResult> {
  if (trigger !== "manual" && trigger !== "menu") {
    const skipped = developmentUpdateCheckResult();
    setUpdateStatus(skipped);
    return skipped;
  }
  // Join an in-flight simulation so mashing the menu item does not stack
  // overlapping walks racing on setUpdateStatus.
  if (updateCheckInFlight) {
    return await updateCheckInFlight;
  }
  // The fake only ever offers one version, so a held fake download is never
  // superseded: answer as the real check does when the feed has nothing newer.
  // Walking again would tear the offer down to `checking` and rebuild it,
  // which production never does.
  const alreadyOffered = downloadedUpdateMatchesChannel(
    currentUpdateSelectionKey(),
  );
  if (alreadyOffered) {
    return alreadyOffered;
  }
  const version = DEV_FAKE_UPDATE_VERSION;
  log.info("simulating dev update check", { trigger });
  updateCheckInFlight = (async (): Promise<AppUpdateCheckResult> => {
    const stepMs = devFakeUpdateStepMs();
    const canceled = { status: "canceled", version } as const;
    setUpdateStatus({ status: "checking" });
    await devFakeUpdateDelay(stepMs);
    // The fake has no request to abort, so its cancel is the flag alone — but
    // it is registered at the same point and read at the same cadence a real
    // download's is. Registered before `available`, the status that puts the
    // button on screen.
    const download: ActiveUpdateDownload = {
      version,
      cancel: () => {},
      canceled: false,
    };
    activeDownload = download;
    try {
      setUpdateStatus({ status: "available", version });
      await devFakeUpdateDelay(stepMs);
      for (const percent of DEV_FAKE_UPDATE_PERCENT_STEPS) {
        if (download.canceled) {
          setUpdateStatus(canceled);
          return canceled;
        }
        setUpdateStatus({
          status: "downloading",
          version,
          percent,
          transferred: Math.round(
            (DEV_FAKE_UPDATE_TOTAL_BYTES * percent) / 100,
          ),
          total: DEV_FAKE_UPDATE_TOTAL_BYTES,
        });
        await devFakeUpdateDelay(stepMs);
      }
      // Once more after the loop: a cancel pressed during the last step would
      // otherwise be dropped, and the preview would offer a Restart for an
      // update the operator had just declined.
      if (download.canceled) {
        setUpdateStatus(canceled);
        return canceled;
      }
    } finally {
      releaseActiveDownload(download);
      updateCheckInFlight = undefined;
    }
    heldDownloadedUpdate = {
      selection: currentUpdateSelectionKey(),
      version,
    };
    const downloaded = { status: "downloaded", version } as const;
    setUpdateStatus(downloaded);
    return downloaded;
  })();
  return await updateCheckInFlight;
}

// Use the updater electron-updater selected from electron-builder's packaged
// `resources/package-type`, rather than treating every Linux installation alike.
function linuxPackageUpdater() {
  if (process.platform !== "linux") return undefined;
  if (
    autoUpdater instanceof electronUpdater.DebUpdater
    || autoUpdater instanceof electronUpdater.RpmUpdater
    || autoUpdater instanceof electronUpdater.PacmanUpdater
  ) return autoUpdater;
  return undefined;
}

function linuxUpdateFormat(): "deb" | "rpm" | "pacman" | "AppImage" | undefined {
  if (process.platform !== "linux") return undefined;
  if (autoUpdater instanceof electronUpdater.DebUpdater) return "deb";
  if (autoUpdater instanceof electronUpdater.RpmUpdater) return "rpm";
  if (autoUpdater instanceof electronUpdater.PacmanUpdater) return "pacman";
  if (autoUpdater instanceof electronUpdater.AppImageUpdater && process.env.APPIMAGE) {
    return "AppImage";
  }
  return undefined;
}

function linuxManualUpdateCheckResult(): AppUpdateCheckResult {
  return {
    status: "skipped",
    reason: "This portable Linux build cannot update itself. Download a newer tar.gz from https://github.com/pwrdrvr/PwrAgent/releases and replace the extracted directory. DEB, RPM, and pacman installations support in-app updates.",
  };
}

function linuxManualUpdatesRequired(): boolean {
  return process.platform === "linux" && linuxUpdateFormat() === undefined;
}

function linuxUpdateArtifactSuffix(format: string): string {
  const arch = process.arch === "x64"
    ? (format === "deb" ? "amd64" : format === "rpm" ? "x86_64" : "x64")
    : (format === "rpm" || format === "pacman" ? "aarch64" : process.arch);
  return `-linux-${arch}.${format}`;
}

function linuxManualUpdateInstructions(tag?: string): AppManualUpdateInstructions | undefined {
  const format = linuxUpdateFormat();
  if (!format || format === "AppImage" || !["x64", "arm64"].includes(process.arch)) return undefined;
  const filename = `PwrAgent-linux-${process.arch}.${format}`;
  const source = tag
    ? `download/${encodeURIComponent(tag)}/PwrAgent-${encodeURIComponent(tag.replace(/^v/i, ""))}${linuxUpdateArtifactSuffix(format)}`
    : `latest/download/${filename}`;
  const install = format === "deb" ? "apt install" : format === "rpm" ? "rpm -Uvh --oldpackage" : "pacman -U";
  return {
    description: `To install ${tag ? tag : "the latest stable release"} manually, close PwrAgent and run this command in a terminal. Installation requires administrator authorization.`,
    command: `curl -fL -o "${filename}" "https://github.com/pwrdrvr/PwrAgent/releases/${source}" && sudo ${install} "./${filename}"`,
  };
}

function withLinuxUpdateHelp<T extends AppUpdateCheckResult | AppUpdateStatus>(result: T, tag?: string): T {
  if (result.status !== "error" && result.status !== "skipped") return result;
  const manualUpdate = linuxManualUpdateInstructions(tag);
  return manualUpdate ? { manualUpdate, ...result } : result;
}

function preserveDownloadedStatus(nextStatus: AppUpdateStatus): boolean {
  if (updateStatus.status !== "downloaded") {
    return false;
  }
  return (
    nextStatus.status === "checking" ||
    nextStatus.status === "no-update" ||
    nextStatus.status === "canceled" ||
    nextStatus.status === "error"
  );
}

function setUpdateStatusUnlessDownloaded(nextStatus: AppUpdateStatus): void {
  const eligibleDownload = downloadedUpdateMatchesChannel(
    currentUpdateSelectionKey(),
  );
  if (eligibleDownload && preserveDownloadedStatus(nextStatus)) {
    log.info("keeping downloaded update status during follow-up check", {
      currentVersion: eligibleDownload.version,
      nextStatus: nextStatus.status,
    });
    return;
  }
  setUpdateStatus(nextStatus);
}

function downloadedUpdateMatchesChannel(
  updateSelection: UpdateSelectionKey,
): Extract<AppUpdateCheckResult, { status: "downloaded" }> | undefined {
  if (heldDownloadedUpdate?.selection !== updateSelection) {
    return undefined;
  }
  return withDirection({
    status: "downloaded" as const,
    version: heldDownloadedUpdate.version,
  });
}

function syncAutoInstallOnAppQuit(updateSelection: UpdateSelectionKey): void {
  const eligibleDownload = downloadedUpdateMatchesChannel(updateSelection);
  if (process.platform === "linux" || eligibleDownload?.direction === "downgrade") {
    // A Linux privilege prompt and a move back down a channel both require
    // the explicit Restart action, never an ordinary quit.
    autoUpdater.autoInstallOnAppQuit = false;
    return;
  }
  // Windows: the replaced installer is already gone from the pending cache,
  // but electron-updater still points at it, so quitting must not try to run
  // it. macOS keeps this on: MacUpdater reads it when the newer download
  // lands, and it is what makes Squirrel stage that build at all.
  if (supersedingDownload !== undefined && process.platform !== "darwin") {
    autoUpdater.autoInstallOnAppQuit = false;
    return;
  }
  autoUpdater.autoInstallOnAppQuit =
    eligibleDownload !== undefined || heldDownloadedUpdate === undefined;
}

function reconcileDownloadedUpdateEligibility(
  updateSelection: UpdateSelectionKey = currentUpdateSelectionKey(),
): void {
  const eligibleDownload = downloadedUpdateMatchesChannel(updateSelection);
  syncAutoInstallOnAppQuit(updateSelection);
  // The status is reporting the newer download. Every status read reconciles,
  // so without this a Settings mount would put the older Restart offer back
  // over the progress the operator is watching.
  if (supersedingDownload !== undefined) {
    return;
  }
  if (eligibleDownload) {
    if (
      updateStatus.status !== "downloaded"
      || updateStatus.version !== eligibleDownload.version
    ) {
      setUpdateStatus(eligibleDownload);
    }
    return;
  }
  if (updateStatus.status === "downloaded") {
    const currentVersion = autoUpdater.currentVersion?.version ?? "unknown";
    log.info("hiding downloaded update from the unselected train", {
      currentVersion,
      heldSelection: heldDownloadedUpdate?.selection,
      heldVersion: heldDownloadedUpdate?.version,
      updateSelection,
    });
    setUpdateStatus({ status: "no-update", version: currentVersion });
  }
}

function recordPendingDownloadChannel(
  version: string | undefined,
  updateSelection: UpdateSelectionKey | undefined,
): void {
  if (!version || !updateSelection) {
    return;
  }
  pendingDownloadChannelsByVersion.set(version, updateSelection);
}

/** The newer release is installable: it becomes the Restart offer. */
function promoteSupersede(next: HeldDownloadedUpdate): void {
  if (supersedingDownload && supersedingDownload.version !== next.version) {
    next.replaces = supersedingDownload.version;
  }
  heldDownloadedUpdate = next;
  supersedingDownload = undefined;
  reconcileDownloadedUpdateEligibility();
}

/** The first Mac offer reaches the banner when the zip is on disk.
 * Messaging waits for the native staged event without delaying the banner. */
function observeFirstSquirrelNotice(next: HeldDownloadedUpdate): void {
  disposeFirstSquirrelNotice?.();
  const native = optionalNativeUpdater();
  if (!native) return;
  const dispose = (): void => {
    native.removeListener("update-downloaded", onStaged);
    native.removeListener("error", dispose);
    disposeFirstSquirrelNotice = undefined;
  };
  const onStaged = (): void => {
    dispose();
    if (heldDownloadedUpdate !== next) return;
    stagedMacDownload = next;
    publishAppUpdateNotice(updateStatus);
  };
  disposeFirstSquirrelNotice = dispose;
  native.once("update-downloaded", onStaged);
  native.once("error", dispose);
}

/** The newer release did not arrive: the check found nothing to download, the
 *  download failed or was canceled, or Squirrel.Mac never staged it. On macOS
 *  the older staged update is still installable and its Restart offer comes
 *  back; elsewhere it was deleted when the download started. */
function abandonSupersede(reason: string): void {
  pendingSquirrelStage?.dispose();
  if (supersedingDownload === undefined) {
    return;
  }
  const replaced = supersedingDownload;
  supersedingDownload = undefined;
  log.info("newer update did not replace the downloaded one", {
    reason,
    replacedVersion: replaced.version,
    stillInstallable: heldDownloadedUpdate !== undefined,
  });
  reconcileDownloadedUpdateEligibility();
}

/**
 * macOS: offer the newer build only once Squirrel.Mac has staged it.
 *
 * electron-updater emits `update-downloaded` as soon as the zip is on disk,
 * BEFORE Squirrel has fetched it from the loopback proxy, and its
 * `squirrelDownloadedUpdate` flag is still true from the build being replaced.
 * A Restart clicked in that gap would install the OLDER build while the offer
 * named the newer one. Squirrel's own `update-downloaded` is the signal that
 * `quitAndInstall` now means the newer build.
 */
function awaitSquirrelStage(next: HeldDownloadedUpdate): void {
  const native = optionalNativeUpdater();
  disposeFirstSquirrelNotice?.();
  if (native === undefined) {
    log.warn("cannot observe Squirrel.Mac staging; offering the newer update now", {
      version: next.version,
    });
    promoteSupersede(next);
    return;
  }
  pendingSquirrelStage?.dispose();
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const dispose = (): void => {
    clearTimeout(timer);
    native.removeListener("update-downloaded", onStaged);
    native.removeListener("error", onFailed);
    if (pendingSquirrelStage === stage) pendingSquirrelStage = undefined;
    finish();
  };
  const settle = (staged: boolean, reason: string): void => {
    if (pendingSquirrelStage !== stage) return;
    dispose();
    if (!staged) {
      abandonSupersede(reason);
      return;
    }
    log.info("Squirrel.Mac staged the newer update", { version: next.version });
    stagedMacDownload = next;
    promoteSupersede(next);
  };
  const onStaged = (): void => settle(true, "staged");
  const onFailed = (): void =>
    settle(false, "Squirrel.Mac failed to stage the newer update");
  const stage = { ...next, dispose, settled };
  pendingSquirrelStage = stage;
  // Armed before the listeners, so `dispose` never reaches it uninitialized.
  const timer = setTimeout(
    () => settle(false, "timed out waiting for Squirrel.Mac to stage the newer update"),
    SQUIRREL_STAGE_TIMEOUT_MS,
  );
  timer.unref?.();
  native.once("update-downloaded", onStaged);
  native.once("error", onFailed);
  if (!autoUpdater.autoInstallOnAppQuit) {
    // A held update on another track must stay disarmed. MacUpdater only
    // starts Squirrel after this event when auto-install is enabled, so
    // request staging directly without rearming the unselected installer.
    try {
      native.checkForUpdates();
    } catch (err) {
      log.warn("failed to start Squirrel.Mac staging", {
        message: err instanceof Error ? err.message : String(err),
        version: next.version,
      });
      onFailed();
    }
  }
}

type UpdateCheckTrigger = "startup" | "periodic" | "manual" | "menu" | "selection" | "discovery";

// A track change must outlive an old track's check/download or reserved quit,
// not merely join it. Coalesce changes and keep the updater on one feed at a time.
let selectionCheckGeneration = 0;
async function checkChangedUpdateSelection(): Promise<void> {
  const generation = ++selectionCheckGeneration;
  while (updateInstallReserved || updateCheckInFlight || activeDownload?.settled || pendingSquirrelStage) {
    await (updateInstallReserved ?? updateCheckInFlight ?? activeDownload?.settled ?? pendingSquirrelStage?.settled);
    if (generation !== selectionCheckGeneration) return;
  }
  if (generation === selectionCheckGeneration) {
    await checkForAppUpdatesNow("selection");
  }
}

/**
 * Run a check and, when the operator asked for it by name, narrate it.
 *
 * Only the app-menu item reports on `APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL`.
 * Settings answers its own `manual` check inline beside the button, the
 * app-management tool answers the agent that called it, and background polls
 * have nobody waiting — so each of those would be a card raised at someone
 * who did not ask.
 */
export async function checkForAppUpdatesNow(
  trigger: UpdateCheckTrigger = "manual",
): Promise<AppUpdateCheckResult> {
  if (trigger !== "menu") {
    return await runAppUpdateCheck(trigger);
  }
  // The one mid-flight tick on this channel; everything after it is an
  // outcome. It arms the live card, which the status channel then drives.
  emitUpdateCheckResult({ status: "checking" });
  try {
    const result = await runAppUpdateCheck(trigger);
    emitUpdateCheckResult(result);
    return result;
  } catch (err) {
    // `runAppUpdateCheck` answers its own failures, so reaching here means
    // something outside its try threw. An outcome still has to go out: the
    // card is armed and nothing else will ever disarm it, leaving the
    // operator on an indeterminate sweep that cannot end. The menu call site
    // is `void`-ed, so swallowing the throw also keeps it from becoming an
    // unhandled rejection in main.
    const message = err instanceof Error ? err.message : String(err);
    const failed = { status: "error", message } as const;
    log.warn("update check threw outside its own error handling", {
      message,
      trigger,
    });
    setUpdateStatusUnlessDownloaded(failed);
    emitUpdateCheckResult(failed);
    return failed;
  }
}

async function runAppUpdateCheck(
  trigger: UpdateCheckTrigger,
): Promise<AppUpdateCheckResult> {
  if (updateInstallReserved) {
    return { status: "skipped", reason: "An update restart is already in progress." };
  }
  if (!productionUpdatesEnabled()) {
    if (devFakeUpdateCheckEnabled()) {
      return await simulateDevUpdateCheck(trigger);
    }
    const result = developmentUpdateCheckResult();
    setUpdateStatus(result);
    return result;
  }

  if (linuxManualUpdatesRequired()) {
    const result = linuxManualUpdateCheckResult();
    setUpdateStatus(result);
    return result;
  }

  if (updateCheckInFlight) {
    log.info("joining in-flight update check", { trigger });
    return updateCheckInFlight;
  }
  if (activeDownload && (updateStatus.status !== "downloaded" || supersedingDownload || pendingSquirrelStage)) {
    return pendingDownloadChannelsByVersion.get(activeDownload.version) === currentUpdateSelectionKey()
      ? withDirection({ status: activeDownload.canceled ? "canceled" as const : "available" as const, version: activeDownload.version })
      : { status: "skipped", reason: "Another track's download is in progress. Read status before checking again." };
  }

  // What the catch below needs to name the slot it failed on, filled in as
  // the check learns each part. It reuses the selection the check already
  // read rather than reading settings a second time — one settings read per
  // check is an invariant the suite asserts.
  let failureContext:
    | {
        channel: DesktopUpdateChannel;
        train: DesktopUpdateTrain;
        tag?: string;
      }
    | undefined;
  // The update this check starts from, if one is already downloaded for the
  // selected track. A check that found nothing newer answers with it.
  let downloadedResult:
    | Extract<AppUpdateCheckResult, { status: "downloaded" }>
    | undefined;

  updateCheckInFlight = (async (): Promise<AppUpdateCheckResult> => {
    try {
      const {
        channel: updateChannel,
        train: updateTrain,
      } = currentUpdateSelection();
      failureContext = { channel: updateChannel, train: updateTrain };
      const updateSelection = updateSelectionKey(updateTrain, updateChannel);
      reconcileDownloadedUpdateEligibility(updateSelection);
      if (pendingSquirrelStage?.selection === updateSelection) {
        // Downloaded, and Squirrel.Mac is staging it: the outcome is on its way.
        log.info("skipping app update check; newer update is being staged", {
          trigger,
          version: pendingSquirrelStage.version,
        });
        return withDirection({
          status: "available" as const,
          version: pendingSquirrelStage.version,
        });
      }
      // A downloaded update no longer ends the check. A newer release on the
      // same track replaces it, so the Restart offer names the newest build
      // rather than one the operator restarts into only to be offered another.
      // A held switch back is the exception: the operator asked for that move,
      // and it is not quietly replaced with a different one.
      downloadedResult = downloadedUpdateMatchesChannel(updateSelection);
      if (downloadedResult?.direction === "downgrade") {
        log.info("skipping app update check; switch back already downloaded", {
          trigger,
          updateChannel,
          updateTrain,
          version: downloadedResult.version,
        });
        return downloadedResult;
      }
      reserveAppReleaseCheck(trigger === "manual" || trigger === "menu" || trigger === "selection");
      log.info("checking for app updates", {
        trigger,
        ...(downloadedResult ? { downloadedVersion: downloadedResult.version } : {}),
      });
      configureAutoUpdaterChannel(updateChannel, updateTrain);
      const release = await readAppUpdateReleaseForChannel(
        updateChannel,
        updateTrain,
        trigger === "manual" || trigger === "menu" || trigger === "selection"
          ? 0 : undefined,
      );
      const currentVersion = autoUpdater.currentVersion?.version ?? "unknown";
      if (!release?.tag_name) {
        const result = { status: "no-update", version: currentVersion } as const;
        setUpdateStatusUnlessDownloaded(result);
        log.info("skipping app update check; no valid GitHub release found", {
          trigger,
          updateChannel,
          updateTrain,
        });
        return downloadedResult ?? result;
      }
      const selectedVersion = release.tag_name.replace(/^v/i, "");
      if (downloadedResult) {
        // `compareSemver` sorts an unparseable version below every real one.
        // A tag we cannot read keeps the update we already have, and so does
        // a held version we cannot read, or every check would download again.
        if (
          parseSemver(downloadedResult.version) === undefined
          || compareSemver(selectedVersion, downloadedResult.version) <= 0
        ) {
          log.info("keeping downloaded update; selected release is not newer", {
            downloadedVersion: downloadedResult.version,
            selectedRelease: release.tag_name,
            trigger,
          });
          return downloadedResult;
        }
        log.info("replacing downloaded update with a newer release", {
          downloadedVersion: downloadedResult.version,
          selectedRelease: release.tag_name,
          trigger,
        });
      }
      const selectedOrder = compareSemver(selectedVersion, currentVersion);
      // `compareSemver` sorts a tag it cannot parse below every real version,
      // so an unreadable tag looks identical to a deliberate downgrade. The
      // `<= 0` guard this replaced declined both; keep declining the tag we
      // cannot read rather than pointing the update feed at it.
      const selectedIsOlder =
        selectedOrder < 0 && parseSemver(selectedVersion) !== undefined;
      if (selectedOrder <= 0 && !selectedIsOlder) {
        const result = { status: "no-update", version: currentVersion } as const;
        setUpdateStatusUnlessDownloaded(result);
        log.info("skipping app update check; selected release is not newer", {
          currentVersion,
          selectedRelease: release.tag_name,
          trigger,
          updateChannel,
          updateTrain,
        });
        return result;
      }
      // A selection that resolves *older* than the running build means the
      // operator is on a build their own channel no longer serves — the
      // stranding this branch exists to undo. Offer the switch back rather
      // than reporting "up to date" on a version they did not pick.
      if (selectedIsOlder) {
        if (!downgradeOfferAllowed(trigger)) {
          const result = {
            status: "no-update",
            version: currentVersion,
          } as const;
          setUpdateStatusUnlessDownloaded(result);
          log.info("skipping background downgrade offer; selection is older", {
            currentVersion,
            selectedRelease: release.tag_name,
            trigger,
            updateChannel,
            updateTrain,
          });
          return result;
        }
        configureAutoUpdaterChannel(updateChannel, updateTrain, {
          allowDowngrade: true,
        });
        log.info("offering a switch back to the selected channel", {
          currentVersion,
          selectedRelease: release.tag_name,
          trigger,
          updateChannel,
          updateTrain,
        });
      }
      configureAutoUpdaterFeedForRelease(release);
      failureContext = { ...failureContext, tag: release.tag_name };
      updateCheckChannelInFlight = updateSelection;
      // Registered before the call, not after it: `checkForUpdates` emits
      // `update-available` — the status that puts Cancel on screen — from
      // inside itself, and with `autoDownload` on it has already started
      // fetching by the time it resolves.
      const download: ActiveUpdateDownload = {
        version: selectedVersion,
        releaseTag: release.tag_name,
        cancel: () => {},
        canceled: false,
      };
      activeDownload = download;
      lastDownloadReleaseTag = download.releaseTag;
      // The pending installer cache belongs to electron-updater, not to a
      // selected track. A different track's download deletes the held file
      // too, even though downloadedResult only matches the selected track.
      if (heldDownloadedUpdate && heldDownloadedUpdate.version !== selectedVersion) {
        supersedingDownload = {
          selection: heldDownloadedUpdate.selection,
          version: heldDownloadedUpdate.version,
        };
        syncAutoInstallOnAppQuit(updateSelection);
      }
      let result: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;
      offeredDownload = undefined;
      try {
        result = await autoUpdater.checkForUpdates();
      } catch (err) {
        releaseActiveDownload(download);
        abandonSupersede("update check failed");
        throw err;
      }
      adoptUpdateDownload(download, result);
      if (result?.updateInfo?.version === selectedVersion) {
        offeredDownload = { selection: updateSelection, version: selectedVersion, releaseTag: release.tag_name, result };
      }
      if (result?.updateInfo?.version !== currentVersion) {
        recordPendingDownloadChannel(result?.updateInfo?.version, updateSelection);
      }
      const matchingDownloadedResult = downloadedUpdateMatchesChannel(updateSelection);
      // While a newer release is replacing it, the held update is the one
      // being replaced, not this check's outcome.
      if (matchingDownloadedResult && supersedingDownload === undefined) {
        return matchingDownloadedResult;
      }
      if (!result || !result.updateInfo) {
        return {
          status: "no-update",
          version: result?.updateInfo?.version ?? "unknown",
        };
      }
      if (result.updateInfo.version === currentVersion) {
        return { status: "no-update", version: currentVersion };
      }
      return withDirection({
        status: "available" as const,
        version: result.updateInfo.version,
      });
    } catch (err) {
      if (err instanceof ReleaseCheckDeferredError) {
        if (trigger === "startup" || trigger === "periodic" || trigger === "discovery") {
          if (!deferredUpdateCheckTimer) {
            deferredUpdateCheckTimer = setTimeout(() => {
              deferredUpdateCheckTimer = undefined;
              void checkForAppUpdatesNow("periodic");
            }, Math.max(1_000, err.retryAt - Date.now()));
            deferredUpdateCheckTimer.unref?.();
          }
        }
        // Still `skipped` with a download held, never the held result:
        // "downloaded" would claim this check looked for something newer,
        // and a caller that sees it has no reason to look again.
        return withLinuxUpdateHelp({ status: "skipped" as const, reason: err.message });
      }
      const result = withLinuxUpdateHelp({
        status: "error",
        message:
          failureContext === undefined
            // Reading the selection itself failed, so there is no slot to
            // name — the generic summary is all the truth there is.
            ? summarizeUpdateError(err)
            : describeUpdateCheckFailure(err, failureContext),
      } as const, failureContext?.tag);
      setUpdateStatusUnlessDownloaded(result);
      // The log keeps the whole error — URL, headers, stack. `result.message`
      // is only what Settings shows, and diagnosing a feed failure from the
      // truncated copy would be worse than having no summary at all.
      log.warn("checkForUpdates failed", {
        message: err instanceof Error ? err.message : String(err),
        reported: result.message,
        trigger,
        updateChannel: failureContext?.channel,
        updateTrain: failureContext?.train,
      });
      // A failed look for something newer does not undo the download we
      // have. Looked up again rather than reusing `downloadedResult`: on
      // Windows a download that started has already deleted it.
      const stillDownloaded = failureContext === undefined
        ? undefined
        : downloadedUpdateMatchesChannel(
            updateSelectionKey(failureContext.train, failureContext.channel),
          );
      return stillDownloaded ?? result;
    }
  })().finally(() => {
    updateCheckChannelInFlight = undefined;
    updateCheckInFlight = undefined;
  });

  return updateCheckInFlight;
}

/**
 * Hand the check's cancellation token to the download it belongs to, and
 * watch that download settle.
 *
 * The check itself returns at `available` — PwrAgent reports the download
 * through updater events rather than blocking the check on it — so nothing
 * else ever observes `downloadPromise`. Two things need this handler:
 *
 *  - A rejection nobody reads is an unhandled rejection in main, and cancel
 *    makes one on purpose. electron-updater deliberately does *not* dispatch
 *    its `error` event for a cancellation (it emits `update-cancelled`), so
 *    the rejection would arrive with no handler at all.
 *  - The rejection a cancel produces is byte-identical to a network
 *    failure's. Only our own flag separates "the operator stopped it" from
 *    "the download broke", and dressing the first as a failure would put an
 *    error card in front of someone who got exactly what they asked for.
 */
function adoptUpdateDownload(
  download: ActiveUpdateDownload,
  result: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>,
): void {
  if (!result?.downloadPromise) {
    releaseActiveDownload(download);
    abandonSupersede("no download started");
    return;
  }
  if (supersedingDownload !== undefined && process.platform !== "darwin") {
    // Starting this download empties electron-updater's pending cache dir,
    // and the replaced installer with it. Do not offer what is gone.
    heldDownloadedUpdate = undefined;
  }
  download.version = result.updateInfo?.version ?? download.version;
  const token = result.cancellationToken;
  download.cancel = () => token?.cancel();
  // A cancel that arrived while the token did not yet exist: honor it now
  // rather than letting the download it asked to stop run to completion.
  applyPendingUpdateCancel(download);
  download.settled = result.downloadPromise.then(
    () => {
      releaseActiveDownload(download);
    },
    (err: unknown) => {
      releaseActiveDownload(download);
      abandonSupersede(download.canceled ? "download canceled" : "download failed");
      if (download.canceled) {
        log.info("update download canceled", { version: download.version });
        // Only when electron-updater did not already report it. It emits
        // `update-cancelled` for every abort it recognizes, and settling the
        // same status twice broadcasts a transition that did not happen.
        if (updateStatus.status !== "canceled") {
          setUpdateStatusUnlessDownloaded(
            withDirection({
              status: "canceled" as const,
              version: download.version,
            }),
          );
        }
        return;
      }
      // Preserve the selected release even if the error event arrived after
      // this promise settled, or the updater did not emit one.
      setUpdateStatusUnlessDownloaded(withLinuxUpdateHelp({
        status: "error" as const,
        message: summarizeUpdateError(err instanceof Error ? err : new Error(String(err))),
      }, download.releaseTag));
      log.warn("update download failed", {
        message: err instanceof Error ? err.message : String(err),
        version: download.version,
      });
    },
  );
}

/**
 * Stop the download the update card is reporting.
 *
 * `canceled: false` is the ordinary race, not a fault: the download finished,
 * or never started, while the click was in flight. The card has a status
 * change coming either way, so there is nothing for the caller to do about it.
 */
export function cancelAppUpdateDownload(expectedVersion?: string): AppUpdateCancelResult {
  const download = activeDownload;
  if (!download || download.canceled || (expectedVersion !== undefined && download.version !== expectedVersion)) {
    return { canceled: false };
  }
  download.canceled = true;
  canceledReleaseVersions.add(download.version);
  log.info("canceling update download", { version: download.version });
  // The flag is set first and unconditionally: `cancel` may still be the
  // empty slot an offered-but-not-yet-started download carries, and it may
  // throw (the token is electron-updater's). Either way the download's own
  // rejection must still read as a cancel rather than as a network failure.
  applyPendingUpdateCancel(download);
  return { canceled: true };
}

/** Start or reuse only the verified offer held by this updater's current feed. */
export async function downloadAppUpdate(options: { expectedVersion: string }): Promise<AppUpdateStatus> {
  const version = options.expectedVersion;
  if (updateInstallReserved || updateCheckInFlight) {
    return { status: "error", message: "An update check or lifecycle operation is in progress. Read status and retry." };
  }
  const selection = currentUpdateSelectionKey();
  const ready = downloadedUpdateMatchesChannel(selection);
  if (ready?.version === version && !supersedingDownload && !pendingSquirrelStage) return ready;
  if (activeDownload) {
    return activeDownload.version === version && pendingDownloadChannelsByVersion.get(version) === selection && !activeDownload.canceled
      ? readAppUpdateStatus()
      : { status: "error", message: "Another download or cancellation is in progress. Read status before retrying." };
  }
  if (pendingSquirrelStage) {
    return pendingSquirrelStage.version === version && pendingSquirrelStage.selection === selection
      ? withDirection({ status: "available" as const, version })
      : { status: "error", message: "Another update is being staged. Read status before retrying." };
  }
  const offer = offeredDownload;
  if (!offer || offer.version !== version || offer.selection !== selection) {
    return { status: "error", message: "The requested version is not the checked offer for the selected track. Check updates again." };
  }
  if (!(updateStatus.status === "available" || updateStatus.status === "canceled" || updateStatus.status === "error")) {
    return { status: "error", message: "The requested download is not ready to start. Read status and retry." };
  }
  const token = new electronUpdater.CancellationToken();
  const download: ActiveUpdateDownload = { version, releaseTag: offer.releaseTag, cancel: () => token.cancel(), canceled: false };
  activeDownload = download;
  lastDownloadReleaseTag = offer.releaseTag;
  canceledReleaseVersions.delete(version);
  recordPendingDownloadChannel(version, selection);
  if (heldDownloadedUpdate && heldDownloadedUpdate.version !== version) {
    supersedingDownload = heldDownloadedUpdate;
    syncAutoInstallOnAppQuit(selection);
  }
  setUpdateStatus(withDirection({ status: "downloading" as const, version, percent: 0 }));
  try {
    // electron-updater retains provider metadata and performs its existing package verification.
    const downloadPromise = autoUpdater.downloadUpdate(token);
    adoptUpdateDownload(download, { ...offer.result, cancellationToken: token, downloadPromise });
  } catch (error) {
    releaseActiveDownload(download);
    abandonSupersede("download failed to start");
    setUpdateStatusUnlessDownloaded({ status: "error", message: error instanceof Error ? error.message : String(error) });
  }
  return readAppUpdateStatus();
}

function startPeriodicUpdateChecks(): void {
  if (periodicUpdateCheckTimer) {
    return;
  }
  periodicUpdateCheckTimer = setInterval(() => {
    void checkForAppUpdatesNow("periodic");
  }, APP_UPDATE_CHECK_INTERVAL_MS);
  periodicUpdateCheckTimer.unref?.();
}

function releaseInfoFromGitHubRelease(
  release: GitHubRelease | undefined,
  unavailableReason: string,
): AppUpdateReleaseInfo {
  if (!release?.tag_name) {
    return { unavailableReason };
  }
  return {
    version: release.tag_name,
    ...(release.name ? { name: release.name } : {}),
    ...(release.html_url ? { url: release.html_url } : {}),
    ...(release.published_at ? { publishedAt: release.published_at } : {}),
  };
}

type ParsedSemver = {
  core: [number, number, number];
  pre: Array<string | number>;
};

function parseSemver(tag: string | undefined): ParsedSemver | undefined {
  if (!tag) return undefined;
  const trimmed = tag.trim().replace(/^v/i, "");
  const match = trimmed.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) return undefined;
  const [, maj, min, patch, pre] = match;
  return {
    core: [Number(maj), Number(min), Number(patch)],
    pre: pre
      ? pre.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
      : [],
  };
}

// Semver 2.0.0 precedence. Returns positive if a > b, negative if a < b.
// Unparseable tags sort below any valid version so they cannot win a "highest"
// selection over a real release.
export function compareSemver(a: string | undefined, b: string | undefined): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  // A version without prerelease identifiers has higher precedence than one
  // with them (SemVer rule 11).
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (typeof ai === "number" && typeof bi === "number") {
      if (ai !== bi) return ai - bi;
    } else if (typeof ai === "number") {
      return -1;
    } else if (typeof bi === "number") {
      return 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function compareSemverCore(
  a: [number, number, number],
  b: [number, number, number],
): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function firstPrereleaseId(tag: string | undefined): string | undefined {
  const parsed = parseSemver(tag);
  if (!parsed || parsed.pre.length === 0) {
    return undefined;
  }
  return typeof parsed.pre[0] === "string" ? parsed.pre[0] : undefined;
}

// Stable Latest is the one slot every Stable operator is pushed onto, so it
// must not depend on a checkbox a human sets by hand. A `main` tag that
// shipped without its GitHub Pre-release flag looks exactly like a stable
// release to `prerelease !== true`; the `-alpha.N` / `-beta.N` /
// `-prerelease.N` suffix in the tag is the part the release process actually
// controls, so a suffix-free tag is what qualifies for the slot.
function isSuffixFreeStableTag(tag: string | undefined): boolean {
  const parsed = parseSemver(tag);
  return parsed !== undefined && parsed.pre.length === 0;
}

function isBetaTrainIdentifier(tag: string | undefined): boolean {
  const id = firstPrereleaseId(tag);
  return id === "alpha" || id === "beta";
}

// Beta slots must never advertise a downgrade from Stable Latest. Historical
// `v1.0.0-beta.N` tags, leftover `v1.1.0-beta.N` after `v1.1.0` is promoted,
// and same-core alphas all lose to the current Latest and stay off the Beta
// train. If there is not yet a GitHub Latest, only an alpha (or a beta that
// has a same-core alpha) counts — a lone `-beta.N` line is the old 1.0 train.
function isBetaTrainRelease(
  release: GitHubRelease,
  stableLatest: GitHubRelease | undefined,
  releases: GitHubRelease[],
): boolean {
  if (release.prerelease !== true || !isBetaTrainIdentifier(release.tag_name)) {
    return false;
  }
  if (stableLatest) {
    const releaseParsed = parseSemver(release.tag_name);
    const stableParsed = parseSemver(stableLatest.tag_name);
    return (
      releaseParsed !== undefined
      && stableParsed !== undefined
      && compareSemverCore(releaseParsed.core, stableParsed.core) > 0
    );
  }
  if (firstPrereleaseId(release.tag_name) === "alpha") {
    return true;
  }
  const parsed = parseSemver(release.tag_name);
  if (!parsed) {
    return false;
  }
  return releases.some((candidate) => {
    if (candidate.draft === true || candidate.prerelease !== true) {
      return false;
    }
    const other = parseSemver(candidate.tag_name);
    return (
      other !== undefined
      && compareSemverCore(other.core, parsed.core) === 0
      && other.pre[0] === "alpha"
    );
  });
}

function isBetaLatestRelease(
  release: GitHubRelease,
  stableLatest: GitHubRelease | undefined,
  releases: GitHubRelease[],
): boolean {
  return (
    firstPrereleaseId(release.tag_name) === "beta"
    && isBetaTrainRelease(release, stableLatest, releases)
  );
}

// A Stable RC that outranks Stable Latest is newer than anything the Beta
// train has shipped whenever no alpha or beta is ahead of it. Beta ·
// Prerelease is the most adventurous slot, so it must not sit on Stable
// Latest while Stable · Prerelease already offers a newer build.
function isStableCandidateAheadOfLatest(
  release: GitHubRelease,
  stableLatest: GitHubRelease | undefined,
): boolean {
  return (
    release.prerelease === true
    && firstPrereleaseId(release.tag_name) === "prerelease"
    && (stableLatest === undefined
      || compareSemver(release.tag_name, stableLatest.tag_name) > 0)
  );
}

export type SelectedUpdateReleases = {
  latest: GitHubRelease | undefined;
  prerelease: GitHubRelease | undefined;
  stableLatest: GitHubRelease | undefined;
  stablePrerelease: GitHubRelease | undefined;
  betaLatest: GitHubRelease | undefined;
  betaPrerelease: GitHubRelease | undefined;
};

// Resolve slots by semver identifier and GitHub Latest, not publish order:
//   - stable latest      → highest suffix-free GitHub non-prerelease (the 1.0
//                          / normie feed), falling back to the highest GitHub
//                          non-prerelease when no suffix-free tag exists
//   - stable prerelease  → max(stable latest, 1.0 `-prerelease` / legacy `-beta`)
//   - beta latest        → highest `-beta` whose core is ahead of Stable Latest
//   - beta prerelease    → max(beta latest, highest `-alpha` on a newer core,
//                          suffix-free release staged as GitHub prerelease,
//                          `-prerelease` Stable RC ahead of Stable Latest)
// Both Beta slots fall back to Stable Latest so installed alphas and betas
// can upgrade to their final release. The saved selection stays on Beta to
// follow the next eligible `main` tag after a Stable promotion.
export function selectChannelReleases(
  releases: GitHubRelease[],
): SelectedUpdateReleases {
  const publicReleases = releases.filter((release) => release.draft !== true);
  const byPrecedenceDesc = [...publicReleases].sort((a, b) =>
    compareSemver(b.tag_name, a.tag_name),
  );
  // Two tiers, not one predicate: a suffix-free stable wins outright, so a
  // mistagged `v1.1.0-alpha.1` cannot take the slot on precedence. The
  // fallback only matters for a release set with no suffix-free tag at all —
  // the pre-`v1.0.0` world, where every stable was a `v1.0.0-beta.N` tag
  // published as GitHub Latest — and preserves the behavior those trains had.
  const stableLatest =
    byPrecedenceDesc.find(
      (release) =>
        release.prerelease !== true && isSuffixFreeStableTag(release.tag_name),
    )
    ?? byPrecedenceDesc.find((release) => release.prerelease !== true);
  const betaLatest = byPrecedenceDesc.find((release) =>
    isBetaLatestRelease(release, stableLatest, publicReleases),
  ) ?? stableLatest;
  const stablePrerelease = byPrecedenceDesc.find((release) => {
    if (release === stableLatest) {
      return true;
    }
    if (release.prerelease !== true) {
      return false;
    }
    if (firstPrereleaseId(release.tag_name) === "alpha") {
      return false;
    }
    return !isBetaLatestRelease(release, stableLatest, publicReleases);
  });
  // A final version can still be staged as a GitHub prerelease for smoke
  // testing. Prerelease followers must see it before promotion, while the
  // Latest slots continue to wait for their smoke-checked release.
  const betaPrerelease = byPrecedenceDesc.find((release) =>
    release === stableLatest
    || (release.prerelease === true && isSuffixFreeStableTag(release.tag_name))
    || isBetaTrainRelease(release, stableLatest, publicReleases)
    || isStableCandidateAheadOfLatest(release, stableLatest),
  );
  return {
    latest: stableLatest,
    prerelease: stablePrerelease,
    stableLatest,
    stablePrerelease,
    betaLatest,
    betaPrerelease,
  };
}

function hasUploadedReleaseAsset(
  release: GitHubRelease,
  predicate: (assetName: string) => boolean,
): boolean {
  return (
    release.assets?.some((asset) => {
      if (!asset.name || asset.state === "deleted") {
        return false;
      }
      return predicate(asset.name);
    }) ?? false
  );
}

function hasMacUpdateAssets(release: GitHubRelease): boolean {
  const hasChannelFile = hasUploadedReleaseAsset(
    release,
    (name) => name === MAC_UPDATE_CHANNEL_FILE,
  );
  const hasZip = hasUploadedReleaseAsset(release, (name) => name.endsWith(".zip"));
  return hasChannelFile && hasZip;
}

export function selectAppUpdateReleases(
  releases: GitHubRelease[],
): SelectedUpdateReleases {
  if (process.platform === "linux") {
    const updateFormat = linuxUpdateFormat();
    const format = updateFormat ?? "tar.gz";
    const channelFile = process.arch === "x64" ? "latest-linux.yml" : `latest-linux-${process.arch}.yml`;
    return selectChannelReleases(releases.filter((release) =>
      (updateFormat === undefined || hasUploadedReleaseAsset(release, (name) => name === channelFile))
      && hasUploadedReleaseAsset(release, (name) => name.endsWith(linuxUpdateArtifactSuffix(format))),
    ));
  }
  return selectChannelReleases(releases.filter(hasMacUpdateAssets));
}

function releaseForSelection(
  selected: SelectedUpdateReleases,
  updateChannel: DesktopUpdateChannel,
  updateTrain: DesktopUpdateTrain,
): GitHubRelease | undefined {
  if (updateTrain === "beta") {
    return updateChannel === "prerelease"
      ? selected.betaPrerelease
      : selected.betaLatest;
  }
  return updateChannel === "prerelease"
    ? selected.stablePrerelease
    : selected.stableLatest;
}

function githubReleaseHeaders(etag?: string): HeadersInit {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "PwrAgent",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    // GitHub exempts a 304 from the primary quota only when authenticated.
    // Anonymous conditional requests still need the persistent request budget.
    ...(etag ? { "If-None-Match": etag } : {}),
  };
}

function readResponseHeader(
  response: Response,
  name: string,
): string | undefined {
  return response.headers?.get?.(name) ?? undefined;
}

function rateLimitedError(resetAt: number): Error {
  const resumesAt = new Date(resetAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  return new Error(`GitHub rate limit reached. Update checks resume at ${resumesAt}.`);
}

/**
 * The reset instant to back off until, or undefined when the failure is not a
 * rate limit. A reset that is not in the future cannot be trusted — a skewed
 * local clock would otherwise leave the backoff permanently disarmed — so it
 * falls back to a fixed window.
 */
function rateLimitResetFromResponse(response: Response): number | undefined {
  const status = response.status;
  const rateLimited =
    (status === 403 || status === 429)
    && readResponseHeader(response, "x-ratelimit-remaining") === "0";
  if (!rateLimited) {
    return undefined;
  }
  const now = Date.now();
  const resetAt =
    Number(readResponseHeader(response, "x-ratelimit-reset")) * 1_000;
  return Number.isFinite(resetAt) && resetAt > now
    ? resetAt
    : now + RATE_LIMIT_FALLBACK_BACKOFF_MS;
}

async function fetchGitHubReleases(manual: boolean): Promise<GitHubRelease[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RELEASE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetchGitHubReleaseMetadata(GITHUB_RELEASES_URL, {
      headers: githubReleaseHeaders(releaseCache?.etag),
      signal: controller.signal,
    }, { manual });
    if (response.status === 304 && releaseCache) {
      releaseCache = { ...releaseCache, fetchedAt: Date.now() };
      rateLimitResetAt = undefined;
      return releaseCache.releases;
    }
    if (!response.ok) {
      const resetAt = rateLimitResetFromResponse(response);
      if (resetAt === undefined) {
        throw new Error(
          `GitHub releases request failed with ${response.status}`,
        );
      }
      rateLimitResetAt = resetAt;
      log.warn("GitHub release rate limit reached", {
        resetAt: new Date(resetAt).toISOString(),
        status: response.status,
      });
      throw rateLimitedError(resetAt);
    }
    const payload = await response.json();
    const releases = Array.isArray(payload)
      ? payload.filter((release): release is GitHubRelease =>
          typeof release === "object" && release !== null,
        )
      : [];
    releaseCache = {
      etag: readResponseHeader(response, "etag"),
      fetchedAt: Date.now(),
      releases,
    };
    rateLimitResetAt = undefined;
    return releases;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Single owner of the GitHub release list. Every caller in main goes through
 * this cache, and the renderer only ever reads it over IPC, so a Settings
 * mount costs no network request.
 */
async function readGitHubReleases(
  maxAgeMs = APP_UPDATE_RELEASE_CACHE_TTL_MS,
): Promise<GitHubRelease[]> {
  const now = Date.now();
  const cacheAgeMs = releaseCache ? now - releaseCache.fetchedAt : undefined;
  // A negative age means the wall clock moved backwards. Treat that entry as
  // stale rather than fresh for the size of the jump.
  if (
    releaseCache
    && cacheAgeMs !== undefined
    && cacheAgeMs >= 0
    && cacheAgeMs < maxAgeMs
  ) {
    return releaseCache.releases;
  }
  if (rateLimitResetAt !== undefined && now < rateLimitResetAt) {
    // Spending a request that GitHub will reject only deepens the hole. Serve
    // the last good list when we have one.
    if (releaseCache) {
      return releaseCache.releases;
    }
    throw rateLimitedError(rateLimitResetAt);
  }
  if (!releaseFetchInFlight) {
    releaseFetchInFlight = fetchGitHubReleases(maxAgeMs === 0).finally(() => {
      releaseFetchInFlight = undefined;
    });
  }
  try {
    return await releaseFetchInFlight;
  } catch (err) {
    // The request that discovers the limit degrades the same way every later
    // one does: last good list first, error only when there is none.
    if (
      releaseCache
      && rateLimitResetAt !== undefined
      && Date.now() < rateLimitResetAt
    ) {
      return releaseCache.releases;
    }
    throw err;
  }
}

async function readAppUpdateReleaseForChannel(
  updateChannel: DesktopUpdateChannel,
  updateTrain: DesktopUpdateTrain,
  maxAgeMs?: number,
): Promise<GitHubRelease | undefined> {
  const releases = await readGitHubReleases(maxAgeMs);
  return releaseForSelection(
    selectAppUpdateReleases(releases),
    updateChannel,
    updateTrain,
  );
}

export async function readAppUpdateReleaseVersions(): Promise<AppUpdateReleaseVersions> {
  if (e2eUpdateChecksDisabled()) {
    const unavailable = { unavailableReason: "Update checks are disabled." };
    return {
      fetchedAt: Date.now(),
      stable: { latest: unavailable, prerelease: unavailable },
      beta: { latest: unavailable, prerelease: unavailable },
    };
  }
  try {
    const releases = await readGitHubReleases();
    const selected = selectAppUpdateReleases(releases);
    // Settings already fetched the feed. Use the ordinary background path
    // with that cache, leaving the finished-download notification in charge.
    const selection = currentUpdateSelection();
    const release = releaseForSelection(selected, selection.channel, selection.train);
    const version = release?.tag_name?.replace(/^v/i, "");
    // A downloaded update only yields to a release newer than itself, and a
    // held switch back only to a check the operator asks for.
    const held = downloadedUpdateMatchesChannel(
      updateSelectionKey(selection.train, selection.channel),
    );
    if (
      initialized
      && productionUpdatesEnabled()
      && !linuxManualUpdatesRequired()
      && !updateCheckInFlight
      && !activeDownload
      && !pendingSquirrelStage
      && version
      && !canceledReleaseVersions.has(version)
      && compareSemver(version, autoUpdater.currentVersion?.version ?? "unknown") > 0
      && held?.direction !== "downgrade"
      && (
        held === undefined
        || (parseSemver(held.version) !== undefined
          && compareSemver(version, held.version) > 0)
      )
    ) {
      void checkForAppUpdatesNow("discovery");
    }
    return {
      fetchedAt: releaseCache?.fetchedAt ?? Date.now(),
      stable: {
        latest: releaseInfoFromGitHubRelease(
          selected.stableLatest,
          "No stable release found.",
        ),
        prerelease: releaseInfoFromGitHubRelease(
          selected.stablePrerelease,
          "No stable prerelease found.",
        ),
      },
      beta: {
        latest: releaseInfoFromGitHubRelease(
          selected.betaLatest,
          "No beta release found.",
        ),
        prerelease: releaseInfoFromGitHubRelease(
          selected.betaPrerelease,
          "No beta prerelease found.",
        ),
      },
    };
  } catch (err) {
    // Rendered inside a release slot tile, which has room for a sentence —
    // so the log has to keep the rest. Without this the summary destroys the
    // only copy of a long GitHub error instead of relocating it, which the
    // other two `summarizeUpdateError` call sites are careful not to do.
    log.warn("failed to read app update release versions", {
      message: err instanceof Error ? err.message : String(err),
    });
    const unavailable = { unavailableReason: summarizeUpdateError(err) };
    return {
      fetchedAt: Date.now(),
      stable: { latest: unavailable, prerelease: unavailable },
      beta: { latest: unavailable, prerelease: unavailable },
    };
  }
}

function subscribeAutoUpdaterConfigStore(): void {
  unsubscribeUpdateSelectionSettings?.();
  unsubscribeUpdateSelectionSettings = undefined;
  try {
    let previousSelection = currentUpdateSelectionKey();
    unsubscribeUpdateSelectionSettings = getDesktopConfigStore().subscribe(["updates"], () => {
      const selection = currentUpdateSelectionKey();
      reconcileDownloadedUpdateEligibility(selection);
      if (selection !== previousSelection) {
        previousSelection = selection;
        void checkChangedUpdateSelection();
      }
    });
  } catch (err) {
    log.warn("failed to subscribe to update-selection setting changes", {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Re-subscribe the updater's `updates` settings listener to the current
 * `DesktopConfigStore` after in-process bootstrap graduation replaces the
 * throwaway `.bootstrap/` config store with the graduated profile's store.
 */
export function rebindAutoUpdaterConfigStoreSubscription(): void {
  if (!initialized || !productionUpdatesEnabled() || linuxManualUpdatesRequired()) {
    return;
  }
  configureAutoUpdaterChannel();
  subscribeAutoUpdaterConfigStore();
}

export function initAutoUpdater(): void {
  if (initialized) {
    return;
  }
  initialized = true;

  // Skip in development. The dev binary isn't signed and Squirrel.Mac would
  // refuse to apply any update anyway. Skipping cleanly avoids spurious
  // 404s when running `pnpm dev` without a release feed.
  if (!productionUpdatesEnabled()) {
    log.info("auto-update disabled in non-production");
    setUpdateStatus(developmentUpdateCheckResult());
    return;
  }

  if (linuxManualUpdatesRequired()) {
    log.info("auto-update disabled for portable Linux builds");
    setUpdateStatus(linuxManualUpdateCheckResult());
    return;
  }

  // Phase 1: rely on a runtime GH_TOKEN. The shipped binary deliberately does
  // NOT bake a token; the user (just one person during solo dogfooding)
  // launches the app with GH_TOKEN exported. Phase 2 distribution channel
  // migration removes the token entirely. See
  // docs/desktop-release-runbook.md.
  autoUpdater.logger = log as unknown as Console;
  autoUpdater.autoDownload = true;
  // Native Linux packages elevate through the package manager. Only the
  // explicit Restart action may prompt for authorization, never ordinary quit.
  autoUpdater.autoInstallOnAppQuit = process.platform !== "linux";
  configureAutoUpdaterChannel();
  subscribeAutoUpdaterConfigStore();

  autoUpdater.on("checking-for-update", () => {
    log.info("checking-for-update");
    setUpdateStatusUnlessDownloaded({ status: "checking" });
  });
  autoUpdater.on("update-available", (info) => {
    log.info("update-available", { version: info.version });
    recordPendingDownloadChannel(info.version, updateCheckChannelInFlight);
    setUpdateStatus(
      withDirection({ status: "available" as const, version: info.version }),
    );
  });
  autoUpdater.on("update-not-available", (info) => {
    log.info("update-not-available", { version: info.version });
    setUpdateStatusUnlessDownloaded({ status: "no-update", version: info.version });
  });
  autoUpdater.on("download-progress", (progress) => {
    log.info("download-progress", {
      percent: Math.round(progress.percent),
      transferred: progress.transferred,
      total: progress.total,
    });
    // `update-available` has already put the manifest's own version on the
    // status by the time bytes move, and that is the version
    // `update-downloaded` will offer. `activeDownload.version` is only the
    // fallback because it starts life as the GitHub tag, which a release can
    // spell differently from its manifest.
    const version =
      updateStatus.status === "available"
      || updateStatus.status === "downloading"
        ? updateStatus.version
        : activeDownload?.version ?? "unknown";
    // The bytes come along for the card's meter, not just the log: a percent
    // alone cannot tell a 4 MB delta apart from a 120 MB full download, and
    // on a slow link that is the whole question of whether waiting is worth
    // it.
    setUpdateStatus(
      withDirection({
        status: "downloading" as const,
        version,
        percent: Math.round(progress.percent),
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond,
      }),
    );
  });
  // electron-updater reports its own aborts here and, deliberately, not
  // through `error`. Settling on `canceled` rather than back on `available`
  // keeps Settings from promising a download that is no longer running.
  autoUpdater.on("update-cancelled", (info) => {
    const version = info?.version ?? activeDownload?.version ?? "unknown";
    canceledReleaseVersions.add(version);
    log.info("update-cancelled", { version });
    if (info?.version) {
      pendingDownloadChannelsByVersion.delete(info.version);
    }
    setUpdateStatusUnlessDownloaded(
      withDirection({ status: "canceled" as const, version }),
    );
  });
  autoUpdater.on("update-downloaded", (info) => {
    log.info("update-downloaded", { version: info.version });
    const selection = info.version
      ? pendingDownloadChannelsByVersion.get(info.version)
        ?? currentUpdateSelectionKey()
      : undefined;
    if (info.version) {
      pendingDownloadChannelsByVersion.delete(info.version);
    }
    if (info.version && selection) {
      const next: HeldDownloadedUpdate = { selection, version: info.version };
      if (supersedingDownload !== undefined && process.platform === "darwin") {
        awaitSquirrelStage(next);
        return;
      }
      if (process.platform === "darwin") observeFirstSquirrelNotice(next);
      promoteSupersede(next);
      return;
    }
    supersedingDownload = undefined;
    reconcileDownloadedUpdateEligibility();
  });
  autoUpdater.on("error", (err: Error) => {
    // Same multi-kilobyte shape as a failed check — this handler is where a
    // download failure arrives, and it reaches the same Settings row.
    log.warn("auto-update error", { message: err.message });
    setUpdateStatusUnlessDownloaded({
      status: "error",
      message: summarizeUpdateError(err),
    });
  });

  startPeriodicUpdateChecks();
  void checkForAppUpdatesNow("startup");
}

// Reserve the updater before opening any asynchronous confirmation. A check
// may replace electron-updater's single installer cache, even on another track.
let updateInstallReserved: Promise<void> | undefined;

/** Hold the single updater payload stable during an ordinary restart or quit. */
export function reserveAppUpdateQuit(): () => void {
  if (updateInstallReserved || updateCheckInFlight || activeDownload || pendingSquirrelStage || supersedingDownload) {
    throw new Error("An update check, download, staging, or lifecycle request is in progress. Read status and retry.");
  }
  let release!: () => void;
  const reservation = new Promise<void>((resolve) => { release = resolve; });
  updateInstallReserved = reservation;
  return () => {
    if (updateInstallReserved !== reservation) return;
    updateInstallReserved = undefined;
    release();
  };
}

let installProgress: AppUpdateInstallProgress | null = null;
let installLockWait: AbortController | undefined;

function setInstallProgress(next: AppUpdateInstallProgress | null): void {
  if (JSON.stringify(next) === JSON.stringify(installProgress)) return;
  installProgress = next;
  broadcastUpdateEvent(APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL, next);
}

/** The Linux install progress now, for a window that opens mid-install. */
export function readAppUpdateInstallProgress(): AppUpdateInstallProgress | null {
  return installProgress;
}

function linuxInstallProgress(version: string, phase: LinuxPackageInstallPhase): AppUpdateInstallProgress {
  return phase.phase === "waiting-for-package-manager"
    ? { version, phase: phase.phase, lockHolder: describePackageLockHolder(phase.holder), cancelable: false }
    : { version, phase: phase.phase, cancelable: false };
}

/**
 * Stops waiting for the system package manager before a Linux install asks
 * for a password. Once authorization is requested the install is the root
 * package manager's, and there is nothing left here to cancel.
 */
export function cancelAppUpdateInstallWait(): boolean {
  if (!installLockWait || installLockWait.signal.aborted) return false;
  installLockWait.abort();
  return true;
}

/**
 * Debian packages install under the dpkg lock, which Ubuntu's automatic
 * updates hold for minutes at a time. Wait for it here, cancelably and before
 * any password prompt, rather than inside the quit decision.
 */
async function waitForDebianPackageLocks(version: string): Promise<"released" | "canceled"> {
  const controller = new AbortController();
  installLockWait = controller;
  try {
    return await waitForPackageLocksReleased({
      signal: controller.signal,
      onWaiting: (holder) => {
        log.info("waiting for the system package manager before installing", { version, holderPid: holder.pid, holderName: holder.name });
        setInstallProgress({
          version,
          phase: "waiting-for-package-manager",
          lockHolder: describePackageLockHolder(holder),
          cancelable: true,
        });
      },
    });
  } finally {
    if (installLockWait === controller) installLockWait = undefined;
    setInstallProgress(null);
  }
}

export async function installDownloadedAppUpdate(options?: {
  expectedVersion?: string;
  requestQuit?: (performQuit: () => void, beforeQuit?: () => boolean | Promise<boolean>) => Promise<boolean>;
}): Promise<AppUpdateInstallResult> {
  if (updateInstallReserved) {
    return { status: "error", message: "An update restart is already in progress." };
  }
  if (updateCheckInFlight || activeDownload || pendingSquirrelStage || supersedingDownload) {
    return { status: "error", message: "An update check, download, or staging operation is still in progress. Retry when it finishes." };
  }
  const release = reserveAppUpdateQuit();
  let accepted = false;
  try {
    const result = await runDownloadedAppUpdateInstall(options);
    accepted = result.status === "restarting";
    return result;
  } finally {
    if (!accepted) {
      release();
      // Even a package that installed must not leave the card claiming an
      // install is still running once the restart was refused.
      setInstallProgress(null);
    }
  }
}

async function runDownloadedAppUpdateInstall(options?: {
  expectedVersion?: string;
  requestQuit?: (performQuit: () => void, beforeQuit?: () => boolean | Promise<boolean>) => Promise<boolean>;
}): Promise<AppUpdateInstallResult> {
  const eligibleDownload = downloadedUpdateMatchesChannel(
    currentUpdateSelectionKey(),
  );
  const version = eligibleDownload?.version;
  if (!version) {
    return {
      status: "error",
      message: heldDownloadedUpdate
        ? "The downloaded update is not for the selected channel."
        : "No downloaded update is ready to install.",
    };
  }
  if (options?.expectedVersion !== undefined && options.expectedVersion !== version) {
    return { status: "error", message: "The downloaded update changed. Read update status and request the intended version again." };
  }
  const selectedDownload = heldDownloadedUpdate;
  const stillEligible = (): boolean => heldDownloadedUpdate === selectedDownload
    && downloadedUpdateMatchesChannel(currentUpdateSelectionKey())?.version === version;
  // Nothing was downloaded: this offer is the dev/QA fake, and there is no
  // payload for Squirrel to apply. Say so rather than quitting the app the
  // operator is previewing in. Keyed on the fake's own version rather than on
  // the build type, so a dev or E2E path that ever holds a real download is
  // not refused with a reason that does not apply to it.
  if (version === DEV_FAKE_UPDATE_VERSION && !productionUpdatesEnabled()) {
    log.info("declining to install the dev fake update", { version });
    return {
      status: "error",
      message: "This is the dev preview update. Nothing was downloaded to install.",
    };
  }
  try {
    log.info("installing downloaded update", { version });
    let updateHandoffPromise: Promise<void> | undefined;
    let installFailure: Extract<AppUpdateInstallResult, { status: "error" }> | undefined;
    const linuxUpdater = linuxPackageUpdater();
    // A package that already installed, its restart refused, needs neither
    // the lock nor another password.
    if (linuxUpdater && linuxUpdateFormat() === "deb" && !isLinuxPackageUpdateInstalled(linuxUpdater)) {
      if (await waitForDebianPackageLocks(version) === "canceled") {
        return { status: "error", message: "Update installation canceled.", canceled: true };
      }
      if (!stillEligible()) {
        return { status: "error", message: "The downloaded update or selected channel changed. Restart cancelled." };
      }
    }
    let packageAuthorized = false;
    let packageInstall: Promise<boolean> | undefined;
    const beforeQuit = (): boolean | Promise<boolean> => {
      // Once the package is on disk the restart must go ahead, whatever
      // changed while it installed.
      if (packageAuthorized) return true;
      if (packageInstall) return packageInstall;
      if (!stillEligible()) {
        installFailure = { status: "error", message: "The downloaded update or selected channel changed. Restart cancelled." };
        return false;
      }
      if (!linuxUpdater) return true;
      // The password prompt and the install run in the background; the quit
      // decision stays open until they finish.
      packageInstall = installLinuxPackageUpdate(linuxUpdater, {
        downgrade: eligibleDownload.direction === "downgrade",
        onPhase: (phase) => setInstallProgress(linuxInstallProgress(version, phase)),
      })
        .catch((error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }))
        .then((result) => {
          if (!result.ok) {
            log.warn("Linux package install failed", { version, message: result.message });
            installFailure = withLinuxUpdateHelp({
              status: "error" as const,
              message: `Could not install v${version}. ${result.message}`,
            }, `v${version}`);
            setInstallProgress(null);
          }
          packageAuthorized = result.ok;
          packageInstall = undefined;
          return result.ok;
        });
      return packageInstall;
    };
    const performQuit = (): void => {
      // The accepted update is now irreversible. Latch immediately so a user
      // closing the last window while teardown runs cannot start another quit.
      markUpdateInstallInProgress();
      updateHandoffPromise ??= prepareForUpdateInstall()
        .catch((error: unknown) => {
          // Teardown is bounded and normally resolves with phase outcomes, but
          // never strand an accepted update if an unexpected synchronous
          // cleanup error escapes. The updater still owns the eventual quit.
          log.warn("update-install preparation failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        })
        .then(() => {
          // From this point onward the updater owns before-quit. Set the ready
          // latch immediately before the synchronous native handoff.
          markUpdateInstallUpdaterQuitReady();
          if (linuxUpdater) {
            // Authorization and installation succeeded before quit state was
            // committed. Arm relaunch only after teardown is complete.
            relaunchDesktop();
            app.quit();
          } else if (process.platform === "win32") {
            // NSIS defaults to its visible wizard. Install silently and
            // have the installer relaunch the updated app when it finishes.
            autoUpdater.quitAndInstall(true, true);
          } else {
            autoUpdater.quitAndInstall();
          }
        });
    };
    if (options?.requestQuit) {
      const quitAccepted = await options.requestQuit(performQuit, beforeQuit);
      if (!quitAccepted) {
        if (installFailure) return installFailure;
        // Work started while the package installed and the operator kept
        // it: the new version is on disk and applies at the next restart.
        if (packageAuthorized) {
          return {
            status: "error",
            message: `v${version} is installed. Restart PwrAgent to finish updating.`,
            canceled: true,
            installed: true,
          };
        }
        return {
          status: "error",
          message: "Update restart cancelled.",
        };
      }
    } else {
      const authorized = beforeQuit();
      if (typeof authorized === "boolean" ? authorized : await authorized) performQuit();
    }
    return installFailure ?? { status: "restarting" };
  } catch (err) {
    return withLinuxUpdateHelp({
      status: "error" as const,
      message: err instanceof Error ? err.message : String(err),
    }, `v${version}`);
  }
}

export function registerAppUpdateIpcHandlers(options?: {
  requestQuit?: (performQuit: () => void, beforeQuit?: () => boolean | Promise<boolean>) => Promise<boolean>;
}): void {
  ipcMain.removeHandler(APP_UPDATE_CHECK_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_STATUS_READ_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_INSTALL_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_RELEASES_READ_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_CANCEL_INSTALL_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL);
  ipcMain.handle(
    APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL,
    async (event): Promise<AppUpdateInstallProgress | null> =>
      isFederationWindowWebContents(event?.sender) ? null : readAppUpdateInstallProgress(),
  );
  ipcMain.handle(
    APP_UPDATE_CANCEL_INSTALL_CHANNEL,
    async (event): Promise<boolean> => {
      if (isFederationWindowWebContents(event?.sender)) return false;
      return cancelAppUpdateInstallWait();
    },
  );
  ipcMain.handle(
    APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL,
    async (event): Promise<AppUpdateCancelResult> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { canceled: false };
      }
      return cancelAppUpdateDownload();
    },
  );
  ipcMain.handle(
    APP_UPDATE_STATUS_READ_CHANNEL,
    async (event): Promise<AppUpdateStatus> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { status: "idle" };
      }
      reconcileDownloadedUpdateEligibility();
      return updateStatus;
    },
  );
  ipcMain.handle(
    APP_UPDATE_RELEASES_READ_CHANNEL,
    async (event): Promise<AppUpdateReleaseVersions> => {
      if (isFederationWindowWebContents(event?.sender)) {
        const unavailable = {
          unavailableReason: "A remote window cannot read update releases for this instance.",
        };
        return {
          fetchedAt: Date.now(),
          stable: { latest: unavailable, prerelease: unavailable },
          beta: { latest: unavailable, prerelease: unavailable },
        };
      }
      return await readAppUpdateReleaseVersions();
    },
  );
  ipcMain.handle(
    APP_UPDATE_INSTALL_CHANNEL,
    async (event): Promise<AppUpdateInstallResult> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return {
          status: "error",
          message: "A remote window cannot update this instance.",
        };
      }
      return await installDownloadedAppUpdate(options);
    },
  );
  ipcMain.handle(
    APP_UPDATE_CHECK_CHANNEL,
    async (event): Promise<AppUpdateCheckResult> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return {
          status: "skipped",
          reason: "A remote window cannot check for updates on this instance.",
        };
      }
      return await checkForAppUpdatesNow("manual");
    },
  );
}

export function disposeAppUpdateIpcHandlers(): void {
  disposeFirstSquirrelNotice?.();
  ipcMain.removeHandler(APP_UPDATE_CHECK_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_STATUS_READ_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_INSTALL_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_RELEASES_READ_CHANNEL);
  ipcMain.removeHandler(APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL);
}
