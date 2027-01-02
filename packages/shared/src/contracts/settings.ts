import type { ThreadArtifactDocument } from "../artifact-review";
import type { EmbeddingSettings } from "../embeddings";
import type { CodexSkillProfile } from "./codex-skill-profiles";
import type { HotCpuCaptureRules, HotCpuRulePlan } from "../hot-cpu-rules";
import type { DesktopThreadArchivePolicy } from "../thread-archive-policy";
import type { DesktopCheckoutHibernationPolicy } from "../checkout-hibernation-policy";
import type { MessagingToolUpdateMode } from "./messaging";
import type { AppServerBackendKind, ThreadExecutionMode } from "./normalized-app-server";
import type { FederationPeerRole, FederationRemoteTarget, FederationTarget } from "./federation";
import type {
  DesktopHelperModelSettings,
  DesktopTaskMonitorModelChoice,
} from "../helper-models";
import type { DesktopDecisionModelSettings } from "../decision-models";
import type { DesktopAutoCompactionRule } from "../auto-compaction";
import type { ProviderEnvOverlays } from "../provider-env-overlays";
import type { DesktopTurnRecoverySettings } from "../turn-recovery";
import type { NetworkProxyKind, NetworkProxyMode } from "../network-proxy";
import type {
  AntigravityApiBillingAttestation,
  AntigravityBillingDetectionStatus,
} from "../antigravity-billing";
import type {
  DesktopProviderAutomationPolicyEntry,
  DesktopProviderAutomationStatus,
  ProviderAutomationGlobalDefaultMode,
} from "../provider-automation-policy";
import type { ResearchHarnessConfig, ResearchHarnessSource, ResearchMathosConfig } from "../research-harness";
import type {
  CodexModelProviderSettings,
  DesktopCodexModelProvider,
} from "../codex-model-providers";
import type {
  DesktopOutpostModelProxySnapshotEntry,
  OutpostModelProxyConfig,
} from "../outpost-model-proxy";
import type { ThreadTodoMergeMethod } from "./thread-todos";
import type {
  DiscoveredForgeHost,
  ForgeHostDiscoverySnapshot,
  ForgeHostSelectionMode,
} from "../forge-hosts";
import type {
  ForgeAgentToolAccess,
  ForgeAgentToolGroup,
  ForgeAgentToolRule,
} from "./forge-agent-tools";
import {
  isApiKeySecretName,
  type ApiKeyExpiresAtSource,
  type ApiKeyFeatureId,
  type ApiKeyProvider,
  type ApiKeyRecord,
  type ApiKeySecretName,
  type DesktopApiKeySnapshotEntry,
  type DesktopApiKeysSnapshot,
} from "../api-keys";
import {
  TOOL_OUTPUT_WARNING_INVOCATIONS,
  TOOL_OUTPUT_WARNING_PERCENT,
} from "./tool-output-incidents";

export const DESKTOP_CHAT_REPLY_COMPOSERS = [
  "tiptap-wysiwyg-markdown-chips",
] as const;

export type DesktopChatReplyComposer =
  (typeof DESKTOP_CHAT_REPLY_COMPOSERS)[number];

export const DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT: DesktopChatReplyComposer =
  "tiptap-wysiwyg-markdown-chips";

export const DESKTOP_WORKTREE_STORAGE_LOCATIONS = [
  "in-repo",
  "user-home",
] as const;

export type DesktopWorktreeStorageLocation =
  (typeof DESKTOP_WORKTREE_STORAGE_LOCATIONS)[number];

export const DESKTOP_WORKTREE_STORAGE_DEFAULT: DesktopWorktreeStorageLocation =
  "user-home";

/**
 * The operator's worktree folder for `user-home` worktrees. Every backend's
 * worktrees go straight into `<directory>`.
 */
export type DesktopWorktreeFolder = {
  directory: string;
};

/**
 * Whether the configured worktree folder can be used right now, checked on
 * demand off the settings snapshot. `not-responding`: the check timed out,
 * as on a stale network mount.
 */
/** `in-use`: the folder holds other files and is not marked as PwrAgent's. */
export type DesktopWorktreeFolderStatus = "available" | "missing" | "not-responding" | "in-use";

export type DesktopWorktreeFolderCheck = {
  /** The configured folder that was checked; absent when none is set. */
  directory?: string;
  status?: DesktopWorktreeFolderStatus;
};

/**
 * Background PR status polling is enabled by default. An explicit false value
 * remains a kill switch for operators who need to disable the poller.
 */
export const DEFAULT_BACKGROUND_PR_POLLING = true;

/**
 * Automatic pull-request repair is available by default whenever background
 * PR monitoring is enabled. An explicit false value is a separate operator
 * kill switch that preserves each thread's saved preference.
 */
export const DEFAULT_PR_AUTO_DISPATCH_ALLOWED = true;

/**
 * New ordinary threads and launchpads start with Auto-fix PR enabled by
 * default. Existing threads retain their saved per-thread preference.
 */
export const DEFAULT_PR_AUTO_DISPATCH_ENABLED_FOR_NEW_THREADS = true;
/**
 * When a thread's PR merges, watch its merge build on the target branch and
 * wake the thread only if it fails. A pass ends the watch quietly.
 */
export const DEFAULT_WATCH_MERGE_BUILDS = true;

export type MergeConflictWorkflowModel = {
  backend: AppServerBackendKind;
  model: string;
  reasoningEffort?: string;
};

export type MergeConflictWorkflowSettings = {
  enabled: boolean;
  workflowSlug: string;
  modelPlan: {
    classifier: "default" | "none";
    judge: "default" | "lowRisk";
    /** Missing tiers are selected at run time from the available model catalog. */
    lowRisk?: MergeConflictWorkflowModel;
    highRisk?: MergeConflictWorkflowModel;
    testRunner?: MergeConflictWorkflowModel;
  };
  thresholds: {
    lowRiskMaxFiles: number;
    lowRiskMaxConflictLines: number;
    maxFixIterations: number;
    maxCostUsd: number;
    highRiskPathPatterns: string[];
  };
  verificationPolicy: "auto" | "always" | "never";
};

export const DEFAULT_MERGE_CONFLICT_WORKFLOW: MergeConflictWorkflowSettings = {
  enabled: false,
  workflowSlug: "pr-merge-conflict-resolution",
  modelPlan: { classifier: "default", judge: "default" },
  thresholds: {
    lowRiskMaxFiles: 3,
    lowRiskMaxConflictLines: 80,
    maxFixIterations: 2,
    maxCostUsd: 1.5,
    highRiskPathPatterns: ["**/migrations/**", "**/auth/**", ".github/workflows/**", "**/*lock*"],
  },
  verificationPolicy: "auto",
};

export const DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY = 30;
export const DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE = 1;
export const DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY = true;
export const MIN_PR_AUTO_DISPATCH_BUDGET_CAPACITY = 1;
export const MAX_PR_AUTO_DISPATCH_BUDGET_CAPACITY = 1_000;
export const MIN_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE = 1;
export const MAX_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE = 60;

export const DESKTOP_UPDATE_CHANNELS = ["latest", "prerelease"] as const;

export type DesktopUpdateChannel = (typeof DESKTOP_UPDATE_CHANNELS)[number];

export const DESKTOP_UPDATE_CHANNEL_DEFAULT: DesktopUpdateChannel = "latest";

/**
 * PwrAgent's managed Codex build follows the same two tracks, for the same
 * reason: pwrdrvr/codex publishes a build for testing as a GitHub pre-release,
 * and an operator has to opt in to run one.
 */
export const MANAGED_CODEX_BUILD_CHANNEL_DEFAULT: DesktopUpdateChannel =
  "latest";

/**
 * PwrDrvr Git releases follow the same two tracks. huntharo/git publishes a
 * build for testing as a GitHub pre-release; Latest offers only promoted ones.
 */
export const MANAGED_GIT_BUILD_CHANNEL_DEFAULT: DesktopUpdateChannel =
  "latest";

export const DESKTOP_UPDATE_TRAINS = ["stable", "beta"] as const;

export type DesktopUpdateTrain = (typeof DESKTOP_UPDATE_TRAINS)[number];

export const DESKTOP_UPDATE_TRAIN_DEFAULT: DesktopUpdateTrain = "stable";

export const DESKTOP_UPDATE_SELECTION_SOURCES = ["inferred", "user"] as const;

/**
 * Where the persisted train/track pair came from.
 *
 * `"inferred"` means nobody has picked a slot yet, so the pair is derived
 * from the RUNNING BINARY's version on every settings read — install an
 * alpha and you follow the alpha feed, install a stable build and you
 * follow Stable Latest. `"user"` means somebody picked a slot in Settings
 * and the pair is pinned until they pick another one.
 *
 * Without this flag the two states are indistinguishable on disk, and a
 * pre-`train` config carrying only `channel = "latest"` read as a
 * deliberate Stable pin. That is what stranded 1.1.0-alpha installs on the
 * Stable Latest feed: PwrAgent offered them the last stable release and
 * never mentioned the newer alpha their own binary came from.
 *
 * Main-owned. It is not part of `DesktopSettingsConfigPatch`, and the write
 * path derives it from whether a patch named either axis.
 */
export type DesktopUpdateSelectionSource =
  (typeof DESKTOP_UPDATE_SELECTION_SOURCES)[number];

export const DESKTOP_UPDATE_SELECTION_SOURCE_DEFAULT: DesktopUpdateSelectionSource =
  "inferred";

export function isDesktopUpdateSelectionSource(
  value: unknown,
): value is DesktopUpdateSelectionSource {
  return (
    typeof value === "string"
    && (DESKTOP_UPDATE_SELECTION_SOURCES as readonly string[]).includes(value)
  );
}

// Last 1.0 core that used `-beta.N` as the Stable prerelease line. Builds
// at this core stay on Stable so a website Beta download cannot be confused
// with `v1.0.0-beta.50`.
const LEGACY_STABLE_BETA_CORE: [number, number, number] = [1, 0, 0];

function parseDesktopUpdateVersion(
  version: string,
): { core: [number, number, number]; pre: string[] } | undefined {
  const trimmed = version.trim().replace(/^v/i, "");
  const match = trimmed.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) {
    return undefined;
  }
  const [, maj, min, patch, pre] = match;
  return {
    core: [Number(maj), Number(min), Number(patch)],
    pre: pre ? pre.split(".") : [],
  };
}

/**
 * Map an installed desktop app version onto the Settings update
 * train/track, so a GitHub or website download follows the feed it came
 * from. This is the whole rule for a selection whose
 * {@link DesktopUpdateSelectionSource} is still `"inferred"`: an `-alpha`
 * binary is evidence of Beta/Prerelease, a `-beta` binary is evidence of
 * Beta/Latest, an `-rc` / `-prerelease` binary is evidence of
 * Stable/Prerelease, and a plain release means Stable/Latest. Once an
 * operator picks a slot in Settings the source flips to `"user"` and this
 * function is no longer consulted.
 *
 * `v1.0.0-beta.N` is the one exception: those tags were the STABLE
 * prerelease line before the trains split, so they stay on Stable.
 */
export function inferDesktopUpdateSelection(version: string): {
  channel: DesktopUpdateChannel;
  train: DesktopUpdateTrain;
} {
  const parsed = parseDesktopUpdateVersion(version);
  if (!parsed || parsed.pre.length === 0) {
    return {
      channel: DESKTOP_UPDATE_CHANNEL_DEFAULT,
      train: DESKTOP_UPDATE_TRAIN_DEFAULT,
    };
  }
  const id = parsed.pre[0];
  if (id === "alpha") {
    return { channel: "prerelease", train: "beta" };
  }
  if (id === "prerelease" || id === "rc") {
    return { channel: "prerelease", train: "stable" };
  }
  if (id === "beta") {
    const isLegacyStableBeta =
      parsed.core[0] === LEGACY_STABLE_BETA_CORE[0]
      && parsed.core[1] === LEGACY_STABLE_BETA_CORE[1]
      && parsed.core[2] === LEGACY_STABLE_BETA_CORE[2];
    if (isLegacyStableBeta) {
      return {
        channel: DESKTOP_UPDATE_CHANNEL_DEFAULT,
        train: DESKTOP_UPDATE_TRAIN_DEFAULT,
      };
    }
    return { channel: "latest", train: "beta" };
  }
  return { channel: "prerelease", train: DESKTOP_UPDATE_TRAIN_DEFAULT };
}

/** The pair every pre-`selection_source` config landed on when nobody had
 *  chosen: the shape the defaults shipped as, and what the old resolver
 *  filled a missing axis with. This is a HISTORICAL FACT about files already
 *  on disk, so it is frozen here rather than read from
 *  `DESKTOP_UPDATE_*_DEFAULT` — moving the shipped default later must not
 *  retroactively reclassify those files as deliberate pins and freeze that
 *  population on Stable Latest forever. */
const LEGACY_UNCHOSEN_UPDATE_PAIR: {
  channel: DesktopUpdateChannel;
  train: DesktopUpdateTrain;
} = {
  channel: "latest",
  train: "stable",
};

/** Classify an `[updates]` table written before `selection_source` existed.
 *  A complete pair that is NOT the historical unchosen pair could only have
 *  been written by a deliberate click, and that means "leave it alone" — so
 *  it reads as `"user"`. Everything else (no pair, a half pair, or that
 *  pair) is indistinguishable from "never chose", so it reads as
 *  `"inferred"` and gets re-derived from the running binary.
 *
 *  A half pair is the case this exists for: `channel` shipped before `train`
 *  did, so every config written by an older build carries `channel` alone.
 *  Reading that as a Stable pin is what offered a 1.1.0-alpha install the
 *  last stable release forever and never told it about the newer alpha it
 *  came from.
 *
 *  The one behavior change this can produce: an operator who deliberately
 *  pinned Stable/Latest while running an alpha is moved back onto
 *  Beta/Prerelease once. That is the same state as the bug it fixes, and
 *  nothing on disk separates the two. Their next click writes `"user"` and
 *  pins for good. */
export function legacyDesktopUpdateSelectionSource(
  channel: DesktopUpdateChannel | undefined,
  train: DesktopUpdateTrain | undefined,
): DesktopUpdateSelectionSource {
  if (channel === undefined || train === undefined) {
    return "inferred";
  }
  if (
    channel === LEGACY_UNCHOSEN_UPDATE_PAIR.channel
    && train === LEGACY_UNCHOSEN_UPDATE_PAIR.train
  ) {
    return "inferred";
  }
  return "user";
}

export type DesktopUpdateSelection = {
  channel: DesktopUpdateChannel;
  train: DesktopUpdateTrain;
  selectionSource: DesktopUpdateSelectionSource;
};

/**
 * Turn a persisted `[updates]` table plus the running binary's version into
 * the train/track pair the app should follow.
 *
 * This is THE resolver — the settings snapshot and the auto-updater's feed
 * both go through it. They must not each carry their own copy: when they did,
 * fixing the half-pair rule in one of them left the other offering a
 * 1.1.0-alpha install the last stable release while Settings showed Beta,
 * which is worse than the original bug because the two now disagree.
 *
 * A pin is honored per axis, so a pin whose other axis did not survive the
 * round trip (a truncated write, a hand edit that misspelled a value) keeps
 * the axis that IS valid instead of being silently un-pinned onto the feed
 * the binary happens to come from.
 */
export function resolveDesktopUpdateSelection(
  stored:
    | {
        channel?: DesktopUpdateChannel;
        train?: DesktopUpdateTrain;
        selectionSource?: DesktopUpdateSelectionSource;
      }
    | undefined,
  appVersion: string,
): DesktopUpdateSelection {
  const selectionSource =
    stored?.selectionSource
    ?? legacyDesktopUpdateSelectionSource(stored?.channel, stored?.train);
  if (selectionSource === "user") {
    return {
      channel: stored?.channel ?? DESKTOP_UPDATE_CHANNEL_DEFAULT,
      train: stored?.train ?? DESKTOP_UPDATE_TRAIN_DEFAULT,
      selectionSource: "user",
    };
  }
  // An inferred selection is RE-DERIVED on every read from the version of the
  // binary doing the reading, so installing an alpha over a stable build (or
  // the reverse) moves the feed with it instead of stranding the install on a
  // slot it can never advance from.
  return {
    ...inferDesktopUpdateSelection(appVersion),
    selectionSource: "inferred",
  };
}

export const DESKTOP_APPEARANCE_THEMES = ["system", "dark", "light"] as const;
export type DesktopAppearanceTheme = (typeof DESKTOP_APPEARANCE_THEMES)[number];
/**
 * Window layout defaults, shared by everything that has to agree on them
 * before the settings snapshot exists.
 *
 * Four places decide these: `DesktopSettingsService` when it resolves the
 * snapshot, `main/layout-prefs-bootstrap.ts` when it reads the profile
 * config synchronously for the window's `additionalArguments`, the
 * preload's argv decoder, and the renderer's fallback when the hint is
 * missing. They exist to remove a first-paint reflow, so the moment any two
 * disagree the reflow comes back — silently, because each of them is
 * individually correct. Import this rather than restating the value, the
 * way the preload already imports `DEFAULT_NAVIGATION_BROWSE_MODE`.
 *
 * The rail defaults to pinned-open so a fresh operator discovers it exists.
 * The sidebar's project index defaults to shown, as PwrGit's repo index does.
 * Its width is `null` until the operator drags it: the column then sizes to
 * its longest project name.
 */
export const DESKTOP_UI_LAYOUT_DEFAULTS: {
  readonly contextRailPinned: boolean;
  readonly sidebarHidden: boolean;
  readonly projectIndexHidden: boolean;
  readonly projectIndexWidth: number | null;
} = {
  contextRailPinned: true,
  sidebarHidden: false,
  projectIndexHidden: false,
  projectIndexWidth: null,
};

/** Help → Logs: what a search does to the lines it does not match. */
export type DesktopLogsSearchMode = "filter" | "highlight";
/** The log levels the Logs window remembers. Debug is never stored. */
export type DesktopLogsStoredLevel = "error" | "warn" | "info";

export const DESKTOP_LOGS_CONTEXT_LINE_OPTIONS = [0, 1, 3, 5] as const;
export type DesktopLogsContextLines =
  (typeof DESKTOP_LOGS_CONTEXT_LINE_OPTIONS)[number];

/**
 * Help → Logs viewer preferences, stored in the profile's `[ui.logs]` table.
 * Debug is deliberately absent: turning it on starts debug collection in the
 * main process, so it always opens off.
 */
export type DesktopLogsViewerPreferences = {
  wrap: boolean;
  searchMode: DesktopLogsSearchMode;
  contextLines: DesktopLogsContextLines;
  includeDiagnostics: boolean;
  levels: DesktopLogsStoredLevel[];
};

export const DESKTOP_LOGS_VIEWER_DEFAULTS: Readonly<DesktopLogsViewerPreferences> = {
  wrap: true,
  searchMode: "filter",
  contextLines: 0,
  includeDiagnostics: true,
  levels: ["error", "warn", "info"],
};

export function isDesktopLogsSearchMode(value: unknown): value is DesktopLogsSearchMode {
  return value === "filter" || value === "highlight";
}

export function isDesktopLogsContextLines(value: unknown): value is DesktopLogsContextLines {
  return (DESKTOP_LOGS_CONTEXT_LINE_OPTIONS as readonly unknown[]).includes(value);
}

export function isDesktopLogsStoredLevel(value: unknown): value is DesktopLogsStoredLevel {
  return value === "error" || value === "warn" || value === "info";
}

/** Fill unset `[ui.logs]` keys with the defaults. */
export function resolveDesktopLogsViewerPreferences(
  stored: Partial<DesktopLogsViewerPreferences> | undefined,
): DesktopLogsViewerPreferences {
  return {
    wrap: stored?.wrap ?? DESKTOP_LOGS_VIEWER_DEFAULTS.wrap,
    searchMode: stored?.searchMode ?? DESKTOP_LOGS_VIEWER_DEFAULTS.searchMode,
    contextLines: stored?.contextLines ?? DESKTOP_LOGS_VIEWER_DEFAULTS.contextLines,
    includeDiagnostics:
      stored?.includeDiagnostics ?? DESKTOP_LOGS_VIEWER_DEFAULTS.includeDiagnostics,
    levels: stored?.levels ? [...stored.levels] : [...DESKTOP_LOGS_VIEWER_DEFAULTS.levels],
  };
}

export const DESKTOP_APPEARANCE_THEME_DEFAULT: DesktopAppearanceTheme = "system";

/**
 * Color themes, chosen per scheme. `theme` above picks the scheme (dark,
 * light, or follow the OS); the dark and light theme pick the colors each
 * scheme renders in, independently, so "system" can follow the OS between
 * any dark theme and any light theme. Tangerine is PwrAgent's own pair and
 * the default for both.
 */
export const DESKTOP_DARK_THEMES = [
  "tangerine-dark",
  "catppuccin-mocha",
  "solarized-dark",
  "gray-dark",
  "blue-dark",
  "phosphor-dark",
] as const;
export type DesktopDarkTheme = (typeof DESKTOP_DARK_THEMES)[number];
export const DESKTOP_DARK_THEME_DEFAULT: DesktopDarkTheme = "tangerine-dark";

export const DESKTOP_LIGHT_THEMES = [
  "tangerine-light",
  "catppuccin-latte",
  "solarized-light",
  "gray-light",
  "blue-light",
] as const;
export type DesktopLightTheme = (typeof DESKTOP_LIGHT_THEMES)[number];
export const DESKTOP_LIGHT_THEME_DEFAULT: DesktopLightTheme = "tangerine-light";

export type DesktopColorTheme = DesktopDarkTheme | DesktopLightTheme;

export const DESKTOP_APPEARANCE_DENSITIES = [
  "mission-control",
  "compact",
  "minimal",
] as const;
export type DesktopAppearanceDensity =
  (typeof DESKTOP_APPEARANCE_DENSITIES)[number];
export const DESKTOP_APPEARANCE_DENSITY_DEFAULT: DesktopAppearanceDensity =
  "mission-control";

/**
 * Text-size notches shared by every per-surface text-size axis (sidebar
 * titles, transcript body, editor text, interface menus). "md" is each
 * surface's tuned default; each
 * notch moves that surface's text by 1px in either direction.
 * Deliberately a discrete scale rather than a free pixel value so every
 * notch is a size the surface was actually designed and reviewed at.
 */
export const DESKTOP_TEXT_SIZES = [
  "xs",
  "sm",
  "md",
  "lg",
  "xl",
] as const;
export type DesktopTextSize = (typeof DESKTOP_TEXT_SIZES)[number];
export const DESKTOP_TEXT_SIZE_DEFAULT: DesktopTextSize = "md";

/**
 * The weight a font role's regular text draws at. "bold" lifts that text to
 * 600; text that already carries a heavier weight (titles, labels) keeps it,
 * so the hierarchy above body text survives. A list rather than a boolean so
 * another weight can join without a config shape change.
 */
export const DESKTOP_FONT_WEIGHTS = ["regular", "bold"] as const;
export type DesktopFontWeight = (typeof DESKTOP_FONT_WEIGHTS)[number];
export const DESKTOP_FONT_WEIGHT_DEFAULT: DesktopFontWeight = "regular";

/**
 * The operator's font choices for the app's two type roles, from fonts
 * installed on their machine. PwrAgent ships no font for this: a family is
 * a name `queryLocalFonts()` lists, and an empty one keeps the bundled
 * default.
 *
 * - Interface: menus, the sidebar, Settings and transcript prose, every
 *   surface that reads `--font-sans`. Code, paths and the terminal keep
 *   `--font-mono`. Sizes come from the per-surface text-size axes.
 * - Editor: the markdown editors a prompt is written in. An empty family
 *   follows the interface font.
 *
 * Persisted flat in `[general.appearance]` as `interface_font`,
 * `interface_font_weight`, `interface_text_size`, `editor_font`,
 * `editor_font_weight` and `editor_text_size`; a default value is never
 * written.
 */
export type DesktopAppearanceFonts = {
  interfaceFamily: string;
  interfaceWeight: DesktopFontWeight;
  /** Same notches again, for the text of menus, select lists, context
   *  menus and popovers; "md" draws each at the size it was tuned at. */
  interfaceTextSize: DesktopTextSize;
  editorFamily: string;
  editorWeight: DesktopFontWeight;
  /** Same notches as the other text-size axes; "md" is the editor's 14px. */
  editorTextSize: DesktopTextSize;
};

export const DESKTOP_APPEARANCE_FONTS_DEFAULT: Readonly<DesktopAppearanceFonts> = {
  interfaceFamily: "",
  interfaceWeight: DESKTOP_FONT_WEIGHT_DEFAULT,
  interfaceTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
  editorFamily: "",
  editorWeight: DESKTOP_FONT_WEIGHT_DEFAULT,
  editorTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
};

/** Longer than any family name an OS ships; a longer value is not a font. */
export const DESKTOP_FONT_FAMILY_MAX_LENGTH = 128;

/** Characters that would let a family name end its CSS string or rule. */
const DESKTOP_FONT_FAMILY_RESERVED = "\"'\\;{}<>";

/**
 * The family name, trimmed, when it is one CSS can quote as-is and Chromium
 * can match; otherwise `""`, which keeps the bundled default.
 *
 * The family travels from a hand-editable TOML file into a CSS custom
 * property and, before first paint, an inline script, so this is the one
 * gate: no quote, backslash, rule punctuation or control character gets
 * through, and the CSS string is then just the name in double quotes.
 * macOS lists its private system faces with a leading dot (`.SF NS`);
 * Chromium will not match those by name, so they are refused too.
 */
export function normalizeDesktopFontFamily(value: unknown): string {
  if (typeof value !== "string") return "";
  const family = value.trim();
  if (
    family.length === 0
    || family.length > DESKTOP_FONT_FAMILY_MAX_LENGTH
    || family.startsWith(".")
  ) {
    return "";
  }
  for (const char of family) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code < 0x20
      || (code >= 0x7f && code <= 0x9f)
      || code === 0x2028
      || code === 0x2029
      || DESKTOP_FONT_FAMILY_RESERVED.includes(char)
    ) {
      return "";
    }
  }
  return family;
}

/**
 * Fill every font field from an untrusted value (a bridged bootstrap
 * argument, an IPC payload), keeping only what each field accepts.
 */
export function normalizeDesktopAppearanceFonts(
  value: unknown,
): DesktopAppearanceFonts {
  const raw = (
    value && typeof value === "object" ? value : {}
  ) as Partial<Record<keyof DesktopAppearanceFonts, unknown>>;
  const weight = (candidate: unknown): DesktopFontWeight =>
    typeof candidate === "string" && isDesktopFontWeight(candidate)
      ? candidate
      : DESKTOP_FONT_WEIGHT_DEFAULT;
  const textSize = (candidate: unknown): DesktopTextSize =>
    typeof candidate === "string" && isDesktopTextSize(candidate)
      ? candidate
      : DESKTOP_TEXT_SIZE_DEFAULT;
  return {
    interfaceFamily: normalizeDesktopFontFamily(raw.interfaceFamily),
    interfaceWeight: weight(raw.interfaceWeight),
    interfaceTextSize: textSize(raw.interfaceTextSize),
    editorFamily: normalizeDesktopFontFamily(raw.editorFamily),
    editorWeight: weight(raw.editorWeight),
    editorTextSize: textSize(raw.editorTextSize),
  };
}

export function sameDesktopAppearanceFonts(
  left: DesktopAppearanceFonts,
  right: DesktopAppearanceFonts,
): boolean {
  return (
    left.interfaceFamily === right.interfaceFamily
    && left.interfaceWeight === right.interfaceWeight
    && left.interfaceTextSize === right.interfaceTextSize
    && left.editorFamily === right.editorFamily
    && left.editorWeight === right.editorWeight
    && left.editorTextSize === right.editorTextSize
  );
}

/**
 * How the composer's context-window moon tracks usage. "wax" fills from a
 * new moon at 0% to a full moon at 100%. "lunar-cycle" runs one whole
 * lunar month across the window: full at 50%, then waning toward a new
 * moon as the window runs out.
 */
export const DESKTOP_CONTEXT_MOON_STYLES = ["wax", "lunar-cycle"] as const;
export type DesktopContextMoonStyle =
  (typeof DESKTOP_CONTEXT_MOON_STYLES)[number];
export const DESKTOP_CONTEXT_MOON_STYLE_DEFAULT: DesktopContextMoonStyle =
  "wax";

/** What a message sent while a turn runs does. ⌘/Ctrl+Enter does the other. */
export const DESKTOP_FOLLOW_UP_BEHAVIORS = ["queue", "steer"] as const;
export type DesktopFollowUpBehavior = (typeof DESKTOP_FOLLOW_UP_BEHAVIORS)[number];
export const DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT: DesktopFollowUpBehavior = "steer";

/**
 * Where the thread terminal docks in the thread column. "bottom" stacks it
 * under the composer; "right" puts it beside the chat column, left of the
 * context rail. A window too narrow to keep the chat readable beside a right
 * terminal shows it at the bottom instead, without changing this setting.
 */
export const DESKTOP_TERMINAL_DOCKS = ["bottom", "right"] as const;
export type DesktopTerminalDock = (typeof DESKTOP_TERMINAL_DOCKS)[number];
export const DESKTOP_TERMINAL_DOCK_DEFAULT: DesktopTerminalDock = "bottom";

export type DesktopToolOutputAlertPolicy = {
  outputCapHitsEnabled: boolean;
  repeatedLargeOutputsEnabled: boolean;
  repeatedLargeOutputMinimumCalls: number;
  repeatedLargeOutputMinimumPercent: number;
  repeatedQueuedChecksEnabled: boolean;
  /** Default-on active-turn guidance, independent of operator-facing alerts. */
  monitorJobSuggestionsEnabled?: boolean;
};

export const MIN_REPEATED_LARGE_OUTPUT_CALLS = 2;
export const MAX_REPEATED_LARGE_OUTPUT_CALLS = 100;
export const MIN_REPEATED_LARGE_OUTPUT_PERCENT = 1;
export const MAX_REPEATED_LARGE_OUTPUT_PERCENT = 100;

/**
 * Tool-output accounting remains available in thread diagnostics without
 * interrupting every operator by default. Operators who want live warnings
 * can opt into each trigger independently.
 */
export const DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT: DesktopToolOutputAlertPolicy = {
  outputCapHitsEnabled: false,
  repeatedLargeOutputsEnabled: false,
  repeatedLargeOutputMinimumCalls: TOOL_OUTPUT_WARNING_INVOCATIONS,
  repeatedLargeOutputMinimumPercent: TOOL_OUTPUT_WARNING_PERCENT,
  repeatedQueuedChecksEnabled: false,
  monitorJobSuggestionsEnabled: true,
};

export type DesktopSpendAlertPolicy = {
  activeTurnSpendEnabled: boolean;
  activeTurnSpendThresholdUsd: number;
  threadSpendEnabled: boolean;
  threadSpendThresholdUsd: number;
};

/** The shape of `[general.agent_notifications]`; zero turns a bound off. */
export type DesktopAgentNotificationPolicy = {
  maxPerThreadPerDay: number;
  maxPerProfilePerDay: number;
  maxScheduledPerThread: number;
};

/** A ceiling on what a bound can be set to, so a typo cannot overflow it. */
export const MAX_AGENT_NOTIFICATION_BOUND = 100_000;

export const MIN_SPEND_ALERT_THRESHOLD_USD = 0.01;
export const MAX_SPEND_ALERT_THRESHOLD_USD = 10_000;

export const DESKTOP_SPEND_ALERT_POLICY_DEFAULT: DesktopSpendAlertPolicy = {
  activeTurnSpendEnabled: false,
  activeTurnSpendThresholdUsd: 5,
  threadSpendEnabled: false,
  threadSpendThresholdUsd: 25,
};

export const DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELLS = [
  "auto",
  "pwsh",
  "powershell",
  "cmd",
] as const;
export type DesktopIntegratedTerminalWindowsShell =
  (typeof DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELLS)[number];
export const DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELL_DEFAULT: DesktopIntegratedTerminalWindowsShell =
  "auto";

export const DESKTOP_CODEX_PROFILE_MODELS = [
  "shared",
  "isolated",
  "multiple",
] as const;
export type DesktopCodexProfileModel =
  (typeof DESKTOP_CODEX_PROFILE_MODELS)[number];
export const DESKTOP_CODEX_PROFILE_MODEL_DEFAULT: DesktopCodexProfileModel =
  "shared";

export const DESKTOP_HOT_CPU_PROFILE_START_DELAYS_MS = [
  0,
  5_000,
  10_000,
] as const;
export type DesktopHotCpuProfileStartDelayMs =
  (typeof DESKTOP_HOT_CPU_PROFILE_START_DELAYS_MS)[number];
export const DESKTOP_HOT_CPU_PROFILE_START_DELAY_DEFAULT_MS: DesktopHotCpuProfileStartDelayMs =
  0;

export const DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODES = [
  "spike",
  "sustained",
  "slowburn",
] as const;
export type DesktopHotCpuProfileTriggerMode =
  (typeof DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODES)[number];
export const DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODE_DEFAULT: DesktopHotCpuProfileTriggerMode =
  "sustained";
export const DESKTOP_HOT_CPU_PROFILE_SLOWBURN_THRESHOLD_DEFAULT_PERCENT = 15;

export const DESKTOP_FEDERATION_PROTOCOL_MODES = ["legacy", "experimental_v3", "auto", "force_legacy"] as const;
export type DesktopFederationProtocolMode = (typeof DESKTOP_FEDERATION_PROTOCOL_MODES)[number];
export const DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT: DesktopFederationProtocolMode = "legacy";

export function isDesktopFederationProtocolMode(value: unknown): value is DesktopFederationProtocolMode {
  return DESKTOP_FEDERATION_PROTOCOL_MODES.some(mode => mode === value);
}

export const DESKTOP_PWRDRVR_CONNECT_ROUTES = ["fallback", "first"] as const;
export type DesktopPwrDrvrConnectRoute = (typeof DESKTOP_PWRDRVR_CONNECT_ROUTES)[number];

export function isDesktopPwrDrvrConnectRoute(value: unknown): value is DesktopPwrDrvrConnectRoute {
  return DESKTOP_PWRDRVR_CONNECT_ROUTES.some(route => route === value);
}

export const DESKTOP_FEDERATION_VPN_PREFERENCES = ["avoid", "prefer"] as const;
export type DesktopFederationVpnPreference = (typeof DESKTOP_FEDERATION_VPN_PREFERENCES)[number];

export function isDesktopFederationVpnPreference(value: unknown): value is DesktopFederationVpnPreference {
  return DESKTOP_FEDERATION_VPN_PREFERENCES.some(preference => preference === value);
}

export const DESKTOP_FEDERATION_MODES = [
  "disabled",
  "gateway",
  "client",
  "dual",
] as const;

export type DesktopFederationMode = (typeof DESKTOP_FEDERATION_MODES)[number];

export const DESKTOP_FEDERATION_MODE_DEFAULT: DesktopFederationMode =
  "disabled";

/**
 * Why a messaging write was refused without an acknowledgement on record.
 * Electron IPC keeps only an error's message, so the message is the contract:
 * recognize it with `isMessagingAcknowledgmentRequired`.
 */
export const MESSAGING_ACKNOWLEDGMENT_REQUIRED_MESSAGE =
  "Review and acknowledge the messaging safety principles in Settings → Messaging before enabling a provider or saving messaging credentials.";

/** Whether a rejected write can go ahead once the operator acknowledges. */
export function isMessagingAcknowledgmentRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.endsWith(MESSAGING_ACKNOWLEDGMENT_REQUIRED_MESSAGE);
}

/**
 * Persisted record that the operator acknowledged the messaging-safety
 * preamble in the first-run wizard. Audit-trail oriented: timestamp + the
 * provider keys the operator chose to set up. `null` means the preamble
 * was never accepted (Skip path or wizard not yet run).
 */
export type DesktopMessagingAcknowledgment = {
  acknowledgedAt: string;
  providers: readonly string[];
};

export type DesktopSettingsNonSecretSource = "default" | "config" | "env";
export type DesktopSettingsSecretSource = "unset" | "keychain" | "env";
export type DesktopSettingsSource =
  | DesktopSettingsNonSecretSource
  | DesktopSettingsSecretSource;

export const TOKEN_MISER_GATE_PROVIDERS = ["none", "openai", "jev", "local"] as const;
export type TokenMiserGateProvider = (typeof TOKEN_MISER_GATE_PROVIDERS)[number];
/**
 * `helper` summarizes every thread type with the Helper model; `configured`
 * also lets a thread type name its own model, and one that names none uses
 * the Helper model.
 */
export const TOKEN_MISER_SUMMARIZER_MODES = ["off", "helper", "configured"] as const;
export type TokenMiserSummarizerMode = (typeof TOKEN_MISER_SUMMARIZER_MODES)[number];

/** Legacy excerpt selection. Its consent covered only ambiguous large captures. */
export const BOUNDED_COMMAND_HELPER_MODES = ["deterministic", "configured", "openai", "jev", "local", "codex", "decision"] as const;
export type BoundedCommandHelperMode = (typeof BOUNDED_COMMAND_HELPER_MODES)[number];

export type DesktopSettingsValue<T> = {
  value: T;
  source: DesktopSettingsNonSecretSource;
  overriddenByEnv?: boolean;
  error?: string;
};

/**
 * `[experimental].codex_agent_tools_native_ipc`. The owner reads it once at
 * startup, so a saved change applies after the owner restarts.
 */
export type DesktopCodexAgentToolsNativeIpcSetting = DesktopSettingsValue<boolean> & {
  /** The owner can run the native relay (macOS and Linux). */
  supported: boolean;
  /** The value the running owner started with; absent before it reads one. */
  active?: boolean;
};

export type DesktopGithubEnterpriseHostsSetting = DesktopSettingsValue<string[]> & {
  /** Identifies the saved field value the editor started from. */
  revision: string;
  /** A conflicting TOML table requires a manual edit. */
  repairable?: false;
};

export type DesktopGithubEnterpriseHostsPatch = {
  hosts: string[];
  expectedRevision: string;
};

export type GithubEnterpriseServer = {
  host: string;
  accounts: string[];
  activeLogin?: string;
  environmentToken?: "GH_ENTERPRISE_TOKEN" | "GITHUB_ENTERPRISE_TOKEN";
};

export type GithubEnterpriseDiscovery = {
  state: "ready" | "missing" | "upgrade" | "unavailable";
  servers: GithubEnterpriseServer[];
};

export type GithubEnterpriseAccountPin = { host: string; login: string };

export type PrAutoDispatchBudgetConfig = {
  capacity: number;
  refillPerMinute: number;
  pauseWhenEmpty: boolean;
};

export type PrAutoDispatchBudgetStatus = {
  availableTokens: number;
  capacity: number;
  refillPerMinute: number;
  paused: boolean;
  pausedAt?: number;
};

/**
 * Explicit launchpad baseline for one provider-picker identity in the active profile.
 * Reasoning is remembered per model so switching models never overwrites the
 * operator's preference for another model.
 */
export type DesktopProviderModelDefaults = {
  model?: string;
  reasoningEffortsByModel: Record<string, string>;
  /**
   * Access for new threads when a launchpad has none saved for this provider.
   * Absent means the built-in default (`resolveDefaultLaunchpadExecutionMode`:
   * Full Access for Codex, Claude, Antigravity, and Grok; Default Access for
   * other providers).
   */
  executionMode?: ThreadExecutionMode;
};

/**
 * One operator-created migration generation for existing threads belonging to
 * a provider. Threads acknowledge a revision once, when next opened.
 */
export type DesktopProviderThreadModelMigration = {
  revision: string;
  model: string;
  reasoningEffort?: string;
  /** Existing thread models eligible to adopt this migration. Missing = all. */
  sourceModels?: string[];
  /** Whether threads with no reported current model are eligible. */
  includeThreadsWithoutModel?: boolean;
  createdAt: number;
};

export type DesktopAuthorizedContact = {
  id: string;
  displayName: string;
  /** Provider username without presentation punctuation such as a leading `@`. */
  username?: string;
  fullAccessWarningDismissed?: boolean;
  fullAccessWarningOverride?: DesktopMessagingFullAccessWarningUserPolicy;
  responseMode?: DesktopMessagingResponseMode;
};

export type DesktopTelegramPairingGrants = {
  accountId: string;
  users: DesktopAuthorizedContact[];
  supergroups: DesktopAuthorizedContact[];
};

export type DesktopTelegramConnection = {
  id: string;
  displayName: string;
  botAccountId: string;
  enabled: boolean;
  /** The first bot keeps its historical unscoped route keys. */
  legacy: boolean;
  authorizedUserIds: string[];
  authorizedSupergroupIds: string[];
};

export type TelegramConnectionSecretName = `telegramBotToken:${string}`;

export type SaveTelegramConnectionRequest =
  | { kind: "add"; displayName: string; token: string }
  | { kind: "update"; id: string; displayName: string; enabled: boolean; token?: string }
  | { kind: "remove"; id: string };

export type TelegramConnectionStatus = Pick<DesktopTelegramConnection, "id" | "displayName" | "enabled" | "legacy">
  & { verified: boolean; startupError?: string };

export type DesktopMessagingResponseMode = "every_message" | "mention_only";
export type DesktopMessagingAuthorizationMode = "approved_only" | "allow_all";
export type DesktopMessagingSlackDmAccessMode =
  | "any_workspace_user"
  | "authorized_users"
  | "none";
export type DesktopMessagingSlackChannelUserAccessMode =
  | "any_channel_user"
  | "authorized_users"
  | "none";
export type DesktopMessagingSlackGroupDmAccessMode = "none" | "authorized_users";

export type DesktopMessagingFullAccessWarningGlobalPolicy =
  | "always"
  | "dismissable"
  | "never";

export type DesktopMessagingFullAccessWarningUserPolicy =
  | "default"
  | "always"
  | "dismissable"
  | "never";

export type DesktopMessagingContactLookupPlatform =
  | "telegram"
  | "discord"
  | "feishu"
  | "mattermost"
  | "slack"
  | "line";

export type DesktopMessagingContactLookupKind =
  | "user"
  | "supergroup"
  | "guild"
  | "workspace"
  | "channel"
  | "chat"
  | "tenant"
  | "group"
  | "room";

export type DesktopMessagingContactLookupRequest = {
  platform: DesktopMessagingContactLookupPlatform;
  kind: DesktopMessagingContactLookupKind;
  id: string;
};

export type DesktopMessagingContactLookupStatus =
  | "ok"
  | "failed"
  | "not_found"
  | "unset"
  | "unsupported";

export type DesktopMessagingContactLookupResponse = {
  status: DesktopMessagingContactLookupStatus;
  id: string;
  displayName?: string;
  handle?: string;
  detail?: string;
  errorMessage?: string;
};

export type DesktopSettingsSecretName =
  | "telegramBotToken"
  | TelegramConnectionSecretName
  | "discordBotToken"
  | "mattermostBotToken"
  | "mattermostHmacSecret"
  | "slackBotToken"
  | "slackAppToken"
  | "slackSigningSecret"
  | "feishuAppId"
  | "feishuAppSecret"
  | "feishuEncryptKey"
  | "feishuVerificationToken"
  | "lineChannelAccessToken"
  | "lineChannelSecret"
  | "federationInstancePrivateKey"
  | "federationNoiseStaticPrivateKey"
  | "federationCloudflareClientCertificate"
  | "federationCloudflareClientPrivateKey"
  | "federationCloudflareAccessClientId"
  | "federationCloudflareAccessClientSecret"
  | "mcpConnectionCredentials"
  | "mcpStdioConnectionSecrets"
  | "mcpRemoteConnectionSecrets"
  | "pwrsnapMcpCredential"
  | "pwrgitMcpCredential"
  | "decisionLocalApiKey"
  | "typesafeJevApiKey"
  /** OpenAI platform API key for registered OpenAI Decisions (POST /v1/decisions). */
  | "openaiDecisionsApiKey"
  /** OpenAI project key dedicated to recorded audio transcription. */
  | "openaiTranscriptionApiKey"
  /** Codex model provider API keys, one JSON object keyed by provider id. */
  | "codexModelProviderKeys"
  /** Host-owned Outpost model proxy placeholders, one JSON object keyed by proxy id. */
  | "outpostModelProxyPlaceholders"
  /** MathOS Platform API key. Only the owner's MathOS Platform client reads it, to sign in to the platform. */
  | "mathosPlatformApiKey"
  /** Passwords for `[network.proxy]` URLs, joined in only when a child environment is built. */
  | NetworkProxyPasswordSecretName
  /** Per-key encrypted vault slot (`apiKey:<id>`). Secret values live only in `state.db`. */
  | ApiKeySecretName;

/**
 * Predicate: does writing or clearing this secret affect the
 * messaging runtime? The runtime's "runnable adapters" check
 * combines `messaging.<provider>.enabled = true` with a present
 * bot token / per-provider auth secret, so changes to any of these
 * names need to re-evaluate the runtime (start, stop, or reload).
 *
 * Kept here in shared (not in main-process code) so the renderer's
 * onboarding wizard can reuse the same predicate when deciding
 * which secret fields must be persisted *live* during the wizard
 * vs. buffered for graduation-time write. The main process has its
 * own `messagingSecretTouchesRuntime()` for the IPC layer; they
 * must agree, and a unit test under shared keeps both honest.
 */
export function isMessagingRuntimeSecret(
  name: DesktopSettingsSecretName,
): boolean {
  if (name.startsWith("telegramBotToken:")) return true;
  if (isApiKeySecretName(name)) return false;
  switch (name) {
    case "telegramBotToken":
    case "discordBotToken":
    case "mattermostBotToken":
    case "mattermostHmacSecret":
    case "slackBotToken":
    case "slackAppToken":
    case "slackSigningSecret":
    case "feishuAppId":
    case "feishuAppSecret":
    case "feishuEncryptKey":
    case "feishuVerificationToken":
    case "lineChannelAccessToken":
    case "lineChannelSecret":
      return true;
    case "federationInstancePrivateKey":
    case "federationNoiseStaticPrivateKey":
    case "federationCloudflareClientCertificate":
    case "federationCloudflareClientPrivateKey":
    case "federationCloudflareAccessClientId":
    case "federationCloudflareAccessClientSecret":
    case "mcpConnectionCredentials":
    case "mcpStdioConnectionSecrets":
    case "mcpRemoteConnectionSecrets":
    case "pwrsnapMcpCredential":
    case "pwrgitMcpCredential":
    case "decisionLocalApiKey":
    case "typesafeJevApiKey":
    case "openaiDecisionsApiKey":
    case "openaiTranscriptionApiKey":
    case "codexModelProviderKeys":
    case "outpostModelProxyPlaceholders":
    case "mathosPlatformApiKey":
    case "networkHttpProxyPassword":
    case "networkHttpsProxyPassword":
    case "networkAllProxyPassword":
      return false;
    default:
      return false;
  }
}

/** Optional OpenAI dashboard ids sent as OpenAI-Organization / OpenAI-Project. Not keys. */
export type DesktopOpenAIDecisionsSettings = {
  /** Agents may run decisions on OpenAI. Absent = on. */
  enabled?: boolean;
  organizationId?: string;
  projectId?: string;
  /** Named API key id from `[[api_keys.keys]]`. */
  apiKeyId?: string;
};

export type DesktopOpenAIDecisionsSettingsSnapshot = DesktopOpenAIDecisionsSettings & {
  /** Presence only. The key never leaves the main process. */
  apiKey: DesktopSettingsSecretState;
};

export type DesktopSettingsSecretState = {
  configured: boolean;
  source: DesktopSettingsSecretSource;
  writable: boolean;
  overriddenByEnv?: boolean;
  unavailableReason?: string;
  error?: string;
};

export type DesktopSettingsSecretStorageState = {
  available: boolean;
  backend: "safeStorage" | "file-key" | "memory" | "unavailable";
  encrypted: boolean;
  unavailableReason?: string;
};

export type DesktopMessagingImageProfile = "low" | "medium" | "high" | "actual";

export type DesktopMessagingAttachmentSettingsSnapshot = {
  imageProfile: DesktopSettingsValue<DesktopMessagingImageProfile>;
  pdfProfile: DesktopSettingsValue<DesktopMessagingImageProfile>;
  maxAttachmentBytes: DesktopSettingsValue<number>;
  maxAttachmentCount: DesktopSettingsValue<number>;
};

export type DesktopImageUploadSettingsSnapshot = {
  pastedImageMaxPatches: DesktopSettingsValue<number>;
};

/**
 * Settings → Troubleshooting → Telemetry export: the saved choice for the
 * local OTLP exporter. `PWRAGENT_FEDERATION_OTLP_ENDPOINT` at launch takes
 * over all three values (source `env`); an agent's session choice is live
 * state, read through the telemetry export status, not part of settings.
 */
export type DesktopObservabilitySettingsSnapshot = {
  otlpEnabled: DesktopSettingsValue<boolean>;
  /** Collector base URL, kept while export is off; empty when never set. */
  otlpEndpoint: DesktopSettingsValue<string>;
  otlpIntervalMs: DesktopSettingsValue<number>;
};

export type DesktopUpdateSettingsSnapshot = {
  channel: DesktopSettingsValue<DesktopUpdateChannel>;
  train: DesktopSettingsValue<DesktopUpdateTrain>;
  /** Whether the pair above is a pin or a guess. A bare scalar rather than
   *  a `DesktopSettingsValue`: it has no provenance of its own to report —
   *  it IS the provenance, and main derives it on every read. The renderer
   *  uses it to say "following the build you installed" only while that
   *  claim is still true. */
  selectionSource: DesktopUpdateSelectionSource;
};

export type NetworkProxyPasswordSecretName =
  | "networkHttpProxyPassword"
  | "networkHttpsProxyPassword"
  | "networkAllProxyPassword";

export const NETWORK_PROXY_PASSWORD_SECRETS: Readonly<Record<NetworkProxyKind, NetworkProxyPasswordSecretName>> = {
  http: "networkHttpProxyPassword",
  https: "networkHttpsProxyPassword",
  all: "networkAllProxyPassword",
};

/** Settings → Network & Proxy. `[network.proxy]` as read, plus password presence. */
export type DesktopNetworkSettingsSnapshot = {
  proxy: {
    mode: DesktopSettingsValue<NetworkProxyMode>;
    /** Password-free URLs; blank is unset. */
    httpProxy: DesktopSettingsValue<string>;
    httpsProxy: DesktopSettingsValue<string>;
    allProxy: DesktopSettingsValue<string>;
    /** The operator's own entries; the protected loopback hosts are added at launch. */
    noProxy: DesktopSettingsValue<string[]>;
    passwords: Record<NetworkProxyKind, DesktopSettingsSecretState>;
    /**
     * URLs whose password was typed into config.toml by hand. Agents receive
     * it, but the snapshot's URL never carries it.
     */
    passwordInConfig?: Partial<Record<NetworkProxyKind, boolean>>;
    /** Proxy variables PwrAgent's login-shell environment carries, credentials hidden. */
    inherited: Array<{ name: string; value: string }>;
  };
};

export type DesktopIntegratedTerminalSettingsSnapshot = {
  windowsShell: DesktopSettingsValue<DesktopIntegratedTerminalWindowsShell>;
};

export type DesktopAppearanceSnapshot = {
  theme: DesktopSettingsValue<DesktopAppearanceTheme>;
  darkTheme: DesktopSettingsValue<DesktopDarkTheme>;
  lightTheme: DesktopSettingsValue<DesktopLightTheme>;
  /** macOS: a running instance's Dock icon follows its dark theme, so two
   *  profiles in two themes are told apart in the Dock. On by default. */
  themedDockIcon: DesktopSettingsValue<boolean>;
  /** The integrated terminal lifts text that falls below 4.5:1 on its
   *  background (xterm's `minimumContrastRatio`). Off by default, so each
   *  theme's own ANSI colors render as published. */
  terminalMinimumContrast: DesktopSettingsValue<boolean>;
  /** Looping status animations (the thinking scanner, spinners,
   *  indeterminate sweeps, status-dot pulses) run twice, then hold still.
   *  Sets `<html data-motion="calm">`. Off by default. */
  calmMotion: DesktopSettingsValue<boolean>;
  density: DesktopSettingsValue<DesktopAppearanceDensity>;
  sidebarTextSize: DesktopSettingsValue<DesktopTextSize>;
  transcriptTextSize: DesktopSettingsValue<DesktopTextSize>;
  /** `general.appearance.context_moon`. The settings service always fills
   *  it; a snapshot without it reads as `DESKTOP_CONTEXT_MOON_STYLE_DEFAULT`. */
  contextMoon?: DesktopSettingsValue<DesktopContextMoonStyle>;
  /** `general.appearance.terminal_dock`. The settings service always fills
   *  it; a snapshot without it reads as `DESKTOP_TERMINAL_DOCK_DEFAULT`. */
  terminalDock?: DesktopSettingsValue<DesktopTerminalDock>;
  /** Installed-font choices for the interface and the editor. The settings
   *  service always fills it; a snapshot without it reads as
   *  `DESKTOP_APPEARANCE_FONTS_DEFAULT`. The source is "config" when any
   *  font key is set. */
  fonts?: DesktopSettingsValue<DesktopAppearanceFonts>;
};

export type DesktopMarkdownRenderingPreferences = {
  incrementalRendering: boolean;
  mathRendering: boolean;
};

export const DESKTOP_MARKDOWN_RENDERING_DEFAULTS: Readonly<DesktopMarkdownRenderingPreferences> = {
  incrementalRendering: true,
  mathRendering: true,
};

export type DesktopGeneralSettingsSnapshot = {
  confirmQuitWithInProgressThreads: DesktopSettingsValue<boolean>;
  /**
   * Attention-lens ordering is pinned to the start of a thread's turn so a
   * streaming turn cannot re-sort the queue under the operator. This controls
   * the one exception: whether a finished turn earns one last move to the top.
   */
  attentionPromoteOnTurnEnd: DesktopSettingsValue<boolean>;
  /**
   * Show a notice, until it is closed or its thread is opened, when a thread
   * that others wait on asks the operator for something. The request itself
   * always stays on its thread and in Attention.
   */
  operatorRequestNotices: DesktopSettingsValue<boolean>;
  /**
   * Gather every pinned thread into one Pinned group, in the operator's own
   * pin order, above the Updated and Created lists. Off keeps both lenses
   * pure time sorts with each pin in its own slot. Directories is unaffected.
   */
  pinnedThreadsOnTop: DesktopSettingsValue<boolean>;
  /**
   * Whether a new review starts with the review panel's Auto-fix findings
   * switch on. The switch still applies to one review.
   */
  autoFixReviews: DesktopSettingsValue<boolean>;
  /** `general.follow_up_behavior`. The settings service always fills it; a
   *  snapshot without it reads as `DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT`. */
  followUpBehavior?: DesktopSettingsValue<DesktopFollowUpBehavior>;
  /**
   * Give agents the shell variables an environment's setup script captured
   * (PATH, NVM_DIR, ...; secrets are filtered out) when a thread or turn
   * starts. Off still runs setup, and Run actions still use the variables.
   */
  passSetupVariablesToAgents: DesktopSettingsValue<boolean>;
  /**
   * Skip the notice the image lightbox shows before an SVG's own scripts run
   * in its isolated frame. The notice's "Always Run" sets this.
   */
  interactiveSvgSkipNotice: DesktopSettingsValue<boolean>;
  /**
   * Open an SVG that has scripts or hover styles straight into its
   * interactive frame, instead of the static preview. Implies the notice was
   * accepted: the lightbox does not ask before running it.
   */
  interactiveSvgAutoOpen: DesktopSettingsValue<boolean>;
  /**
   * Run a previewed HTML file's own scripts as soon as it opens. Off shows
   * the page without scripts until the operator turns them on for that view.
   * Either way the page has no network access.
   */
  htmlPreviewRunScripts: DesktopSettingsValue<boolean>;
  /**
   * Whether the profile runs the PwrAgent-managed MCP connection gateway.
   *
   * Off stops the gateway, withholds every managed connection from new
   * turns, and leaves credentials encrypted at rest. Codex-managed MCP
   * servers are unaffected: they are the agent's own configuration, not
   * PwrAgent's to switch off.
   */
  mcpGatewayEnabled: DesktopSettingsValue<boolean>;
  /**
   * Prefer PwrAgent's bounded, visual PDF analysis flow over handing a raw
   * local PDF reference to the model.
   */
  pdfAnalysisEnabled: DesktopSettingsValue<boolean>;
  /** Automatic recovery for rate-limited and transient-error agent turns. */
  turnRecovery?: {
    rateLimitAutoContinue: DesktopSettingsValue<boolean>;
    transientErrorAutoRetry: DesktopSettingsValue<boolean>;
  };
  developerMode: DesktopSettingsValue<boolean>;
  hotCpuProfilingEnabled: DesktopSettingsValue<boolean>;
  hotCpuProfilingStartDelayMs: DesktopSettingsValue<DesktopHotCpuProfileStartDelayMs>;
  hotCpuProfilingCaptureRules: DesktopSettingsValue<HotCpuCaptureRules> & { effective: HotCpuRulePlan };
  hotCpuProfilingTriggerMode: DesktopSettingsValue<DesktopHotCpuProfileTriggerMode>;
  hotCpuProfilingSlowburnThresholdPercent: DesktopSettingsValue<number>;
  hotCpuProfilingCaptureChromiumTrace: DesktopSettingsValue<boolean>;
  hotCpuProfilingCaptureHeapSnapshot: DesktopSettingsValue<boolean>;
  hotCpuProfilingHeapSnapshotLimit: DesktopSettingsValue<number>;
  notificationsEnabled: DesktopSettingsValue<boolean>;
  toolOutputAlerts: {
    outputCapHitsEnabled: DesktopSettingsValue<boolean>;
    repeatedLargeOutputsEnabled: DesktopSettingsValue<boolean>;
    repeatedLargeOutputMinimumCalls: DesktopSettingsValue<number>;
    repeatedLargeOutputMinimumPercent: DesktopSettingsValue<number>;
    repeatedQueuedChecksEnabled: DesktopSettingsValue<boolean>;
    monitorJobSuggestionsEnabled?: DesktopSettingsValue<boolean>;
  };
  spendAlerts: {
    activeTurnSpendEnabled: DesktopSettingsValue<boolean>;
    activeTurnSpendThresholdUsd: DesktopSettingsValue<number>;
    threadSpendEnabled: DesktopSettingsValue<boolean>;
    threadSpendThresholdUsd: DesktopSettingsValue<number>;
  };
  /**
   * Bounds on agents' `notify_operator` notices, in
   * `[general.agent_notifications]`. Zero turns a bound off.
   */
  agentNotifications?: {
    maxPerThreadPerDay: DesktopSettingsValue<number>;
    maxPerProfilePerDay: DesktopSettingsValue<number>;
    maxScheduledPerThread: DesktopSettingsValue<number>;
  };
  appearance: DesktopAppearanceSnapshot;
  /**
   * How transcripts render Markdown, both on by default. Stored in
   * `[general.markdown]`; builds through 1.4.10 used `[experimental]`, which
   * is still read as a fallback and retired after the 1.5 series.
   */
  markdown?: {
    /** Reuse finished blocks while a response streams. */
    incrementalRendering: DesktopSettingsValue<boolean>;
    /** Typeset LaTeX delimiters with KaTeX, loaded only for likely math. */
    mathRendering: DesktopSettingsValue<boolean>;
  };
  codexProfileModel: DesktopSettingsValue<DesktopCodexProfileModel>;
  messagingAcknowledgment: DesktopSettingsValue<DesktopMessagingAcknowledgment | null>;
};

export const DESKTOP_ONBOARDING_COMPLETED_SOURCES = [
  "wizard",
  "migrated",
] as const;
export type DesktopOnboardingCompletedSource =
  (typeof DESKTOP_ONBOARDING_COMPLETED_SOURCES)[number];

/**
 * Per-profile onboarding state. `completed` gates the initial Codex
 * `listThreads` probe at app startup so a brand-new PwrAgent profile shows
 * an empty sidebar until the first-run wizard picks a Codex profile model
 * (Shared / Isolated / Multiple). `completedSource` distinguishes a profile
 * that ran the wizard from one that existed before this gate landed —
 * pre-existing profiles are treated as `"migrated"` so they keep loading
 * Codex threads on launch with no regression.
 */
export type DesktopOnboardingSnapshot = {
  completed: DesktopSettingsValue<boolean>;
  completedSource: DesktopSettingsValue<DesktopOnboardingCompletedSource | "">;
};

export function isDesktopOnboardingCompletedSource(
  value: string,
): value is DesktopOnboardingCompletedSource {
  return DESKTOP_ONBOARDING_COMPLETED_SOURCES.includes(
    value as DesktopOnboardingCompletedSource,
  );
}

export type DesktopCodexCandidateSource =
  | "env"
  | "config"
  | "path"
  | "application";

/** Who installed a Codex executable, as far as its path can tell. */
export type DesktopCodexInstaller =
  | "homebrew"
  | "npm"
  | "pnpm"
  | "bun"
  /** OpenAI's own installer (`install.sh` / `install.ps1`). */
  | "standalone"
  | "application"
  | "pwragent"
  /** OpenAI's Codex, installed and kept current by PwrAgent. */
  | "pwragent-openai"
  | "unknown";

/**
 * The Codex PwrAgent launches is older than the newest models need. Present
 * only then; a current or unidentifiable version carries none.
 */
export type DesktopCodexVersionAdvisory = {
  version: string;
  minimumVersion: string;
  command: string;
  installer: DesktopCodexInstaller;
  /** Shell command that updates this install, when the installer is one we can name. */
  upgradeCommand?: string;
};

export type DesktopCodexDiscoveryCandidate = {
  command: string;
  source: DesktopCodexCandidateSource;
  executable: boolean;
  selected: boolean;
  version?: string;
  versionFailureReason?: string;
  failureReason?: string;
};

/**
 * Whether a discovered command is safe to launch.
 *
 * `executable` alone is not that test. Discovery derives it from
 * `fs.access(X_OK)`, which succeeds for any existing file on Windows, so an
 * npm sh shim scores `true` while being unstartable. Selection in the main
 * process and the Use affordance in Settings must agree on this, so the
 * predicate lives beside the type both sides already import rather than being
 * hand-copied into each.
 */
export function isValidatedDiscoveryCandidate(candidate: {
  executable: boolean;
  failureReason?: string;
  version?: string;
  versionFailureReason?: string;
}): boolean {
  return (
    candidate.executable
    && Boolean(candidate.version)
    && !candidate.failureReason
    && !candidate.versionFailureReason
  );
}

export type DesktopCodexDiscoverySnapshot = {
  selectedCommand?: string;
  selectedSource?: DesktopCodexCandidateSource;
  candidates: DesktopCodexDiscoveryCandidate[];
  error?: string;
};

export type DesktopCodexAuthProfileSource = "default" | "directory" | "config";

export type DesktopCodexAuthProfileCandidate = {
  authenticationRequired?: boolean;
  name: string;
  displayName: string;
  codexHome: string;
  accountEmail?: string;
  source: DesktopCodexAuthProfileSource;
  exists: boolean;
  selected: boolean;
  hasAuthFile: boolean;
  hasConfigFile: boolean;
};

export type DesktopCodexAuthProfileDiscoverySnapshot = {
  profileRoot: string;
  effectiveCodexHome: string;
  profiles: DesktopCodexAuthProfileCandidate[];
  error?: string;
};

/**
 * What one shared folder looks like in a Codex auth profile's home when
 * shared history is on. `kept-*`: the folder slot holds something PwrAgent
 * did not make (that account's own history, a file, or a link elsewhere),
 * so PwrAgent leaves it alone.
 */
export type DesktopCodexAuthOverlayEntryState =
  | "linked"
  | "missing"
  | "kept-directory"
  | "kept-file"
  | "kept-link";

export type DesktopCodexAuthOverlayProfileStatus = {
  profile: string;
  displayName: string;
  codexHome: string;
  entries: Array<{ name: string; state: DesktopCodexAuthOverlayEntryState }>;
  /** Why the last link or unlink pass for this home failed, without secrets. */
  error?: string;
};

export type DesktopGhCandidateSource =
  | "env"
  | "config"
  | "path"
  | "homebrew"
  | "macports"
  | "user"
  | "windows";

export type DesktopGhDiscoveryCandidate = {
  command: string;
  source: DesktopGhCandidateSource;
  executable: boolean;
  selected: boolean;
  version?: string;
  versionFailureReason?: string;
  failureReason?: string;
};

export type DesktopGhDiscoverySnapshot = {
  selectedCommand?: string;
  selectedSource?: DesktopGhCandidateSource;
  candidates: DesktopGhDiscoveryCandidate[];
  error?: string;
};

export type DesktopGlabCandidateSource =
  | "env"
  | "config"
  | "path"
  | "homebrew"
  | "macports"
  | "user"
  | "windows";

export type DesktopGlabDiscoveryCandidate = {
  command: string;
  source: DesktopGlabCandidateSource;
  executable: boolean;
  selected: boolean;
  version?: string;
  versionFailureReason?: string;
  failureReason?: string;
};

export type DesktopGlabDiscoverySnapshot = {
  selectedCommand?: string;
  selectedSource?: DesktopGlabCandidateSource;
  candidates: DesktopGlabDiscoveryCandidate[];
  error?: string;
};

export type DesktopGitCandidateSource =
  | "bundled"
  /** A PwrDrvr Git release downloaded from Settings → Git → Updates. */
  | "managed"
  | "env"
  | "config"
  | "path"
  | "homebrew"
  | "xcode"
  | "user";

/**
 * `failureReason` for a git that runs but has no working Git LFS. The main
 * process writes it and the renderer matches it exactly, so Settings can
 * label the row instead of reporting a generic launch failure.
 */
export const GIT_LFS_UNAVAILABLE_REASON =
  "Git LFS is unavailable for this Git installation.";

export type DesktopGitDiscoveryCandidate = {
  command: string;
  source: DesktopGitCandidateSource;
  executable: boolean;
  selected: boolean;
  version?: string;
  lfsVersion?: string;
  versionFailureReason?: string;
  failureReason?: string;
  /** `managed` only: the release's generation id, `<version>-<rev7>`. */
  generation?: string;
};

export type DesktopGitDiscoverySnapshot = {
  selectedCommand?: string;
  selectedSource?: DesktopGitCandidateSource;
  candidates: DesktopGitDiscoveryCandidate[];
  error?: string;
  /**
   * Whether the operator's own `PATH` carries a git-lfs, which is the test
   * Git LFS hooks themselves run. False means Git outside PwrAgent cannot
   * push a repository the bundled runtime set Git LFS up in.
   */
  installedLfs?: boolean;
};

export type DesktopApplicationKind = "editor" | "terminal";

export type DesktopApplicationSource = "application" | "path";

export type DesktopApplicationDiscoveryCandidate = {
  id: string;
  kind: DesktopApplicationKind;
  name: string;
  source: DesktopApplicationSource;
  appPath?: string;
  executablePath?: string;
  iconDataUrl?: string;
  canOpenWorkspace: boolean;
};

export type {
  DiscoveredForgeHost,
  ForgeHostDiscoverySnapshot,
  ForgeHostSelectionMode,
};

export type DesktopApplicationsSnapshot = {
  editors: DesktopApplicationDiscoveryCandidate[];
  terminals: DesktopApplicationDiscoveryCandidate[];
  preferredEditorId: DesktopSettingsValue<string>;
  preferredTerminalId: DesktopSettingsValue<string>;
  gh: {
    /** Whether PwrAgent reads GitHub pull request status at all. Defaults
     *  to whether `gh` was discovered, so a machine without it reports a
     *  resting "off" rather than a failure for a forge it cannot use. */
    enabled: DesktopSettingsValue<boolean>;
    path: DesktopSettingsValue<string>;
    hostSelection?: DesktopSettingsValue<ForgeHostSelectionMode>;
    allowedHosts?: DesktopSettingsValue<string[]>;
    discovery: DesktopGhDiscoverySnapshot;
  };
  glab?: {
    /** See `gh.enabled`; defaults to whether `glab` was discovered. */
    enabled: DesktopSettingsValue<boolean>;
    path: DesktopSettingsValue<string>;
    /** Host the Settings connection check probes. Merge request reads
     *  themselves always follow the host in the thread's own remote. */
    host: DesktopSettingsValue<string>;
    hostSelection?: DesktopSettingsValue<ForgeHostSelectionMode>;
    allowedHosts?: DesktopSettingsValue<string[]>;
    discovery: DesktopGlabDiscoverySnapshot;
  };
  git: {
    path: DesktopSettingsValue<string>;
    discovery: DesktopGitDiscoverySnapshot;
    /** Settings snapshots only; the applications list leaves it out. */
    managed?: DesktopManagedGitSnapshot;
  };
};

/** A Git selection Settings can make, and the one Roll back returns to. */
export type DesktopGitRuntimeChoice =
  | { kind: "bundled" }
  | { kind: "managed"; generation: string }
  | { kind: "path"; path: string };

export type DesktopManagedGitRelease = {
  generation: string;
  version: string;
  tag: string;
  executable: string;
  lfsVersion?: string;
  installedAt: number;
  /** Set when the release failed a check in this run; it will not be run. */
  failure?: string;
};

export type DesktopManagedGitBlockedRelease = {
  version: string;
  reason: string;
};

/**
 * PwrDrvr Git releases downloaded after this build shipped. Absent on
 * platforms with no custom runtime (Windows keeps Dugite's MinGit).
 */
export type DesktopManagedGitSnapshot = {
  supported: boolean;
  bundledVersion: string;
  /** The build track this profile follows. */
  track: DesktopUpdateChannel;
  /** Installable and blocked releases newer than the bundle, by track. */
  tracks: {
    latestTag?: string;
    prereleaseTag?: string;
    latestBlocked?: DesktopManagedGitBlockedRelease;
    prereleaseBlocked?: DesktopManagedGitBlockedRelease;
  };
  /** The release chosen with Use, by generation id, when one is. */
  selected?: string;
  /** What Roll back returns to. */
  previous?: DesktopGitRuntimeChoice;
  releases: DesktopManagedGitRelease[];
  /** The last check's answer for `track`. */
  check?: {
    checkedAt: number;
    available?: {
      tag: string;
      version: string;
      generation: string;
      archiveBytes?: number;
    };
    /** A check-wide failure, such as being offline. */
    error?: string;
  };
  /** Tag downloading in this window, while one is. */
  installing?: string;
};

export type ManagedGitActionRequest =
  /** `ifStale`: Settings opening; asks GitHub only when the last check is old. */
  | { action: "check"; ifStale?: boolean }
  | { action: "install"; tag: string }
  | { action: "cancel" }
  | { action: "select"; choice: DesktopGitRuntimeChoice }
  | { action: "remove"; generation: string }
  /** Writes the track only: no network, no download, no change of Git. */
  | { action: "track"; track: DesktopUpdateChannel };

export type ManagedGitActionResponse = {
  snapshot: DesktopSettingsSnapshot;
  error?: string;
};

export type DesktopFederationSettingsSnapshot = {
  mode: DesktopSettingsValue<DesktopFederationMode>;
  protocolMode: DesktopSettingsValue<DesktopFederationProtocolMode>;
  /** `[federation] direct_connections`: native QUIC through Dormer, and PwrDrvr Connect. */
  directConnections: DesktopSettingsValue<boolean>;
  /** `[federation] pwrdrvr_connect_route`: when a client tries PwrDrvr Connect. */
  pwrdrvrConnectRoute: DesktopSettingsValue<DesktopPwrDrvrConnectRoute>;
  /** `[federation] pwrdrvr_connect_phones`: approved iPhones may use PwrDrvr Connect, without Cloudflare. */
  pwrdrvrConnectPhones: DesktopSettingsValue<boolean>;
  /** `[federation] vpn_preference`: whether native QUIC links rank split-tunnel VPN paths below (`avoid`) or above (`prefer`) direct WAN. */
  vpnPreference: DesktopSettingsValue<DesktopFederationVpnPreference>;
  /**
   * This instance's own containment, `[federation] member_role`. Contained
   * refuses the federation requests this instance would originate and gives
   * its models only read-only PwrAgent tools. A value this build does not
   * recognize reads as contained. Peers enforce the role they assigned at
   * enrollment either way.
   */
  memberRole: DesktopSettingsValue<FederationPeerRole>;
  /**
   * Human-readable name this instance advertises to federation peers.
   * Empty means "use the machine hostname" — peers should never have to
   * recognize a raw instance GUID.
   */
  instanceLabel: DesktopSettingsValue<string>;
  /**
   * Operator-written purpose notes for this instance ("Studio Mac — PwrSnap
   * dev + screen recording"). Advertised to federation peers and read by
   * orchestration agents when routing work to an instance. Empty means no
   * notes.
   */
  instanceNotes: DesktopSettingsValue<string>;
  listenHost: DesktopSettingsValue<string>;
  listenPort: DesktopSettingsValue<number>;
  compressionEnabled: DesktopSettingsValue<boolean>;
  /** Federation and local resource checkout tools for agents. Defaults to on. */
  resourceCheckoutsEnabled: DesktopSettingsValue<boolean>;
  allowRemoteShells: DesktopSettingsValue<boolean>;
  sharePhoneCapacity: DesktopSettingsValue<boolean>;
  sharePhoneConnection: DesktopSettingsValue<boolean>;
  allowPortForwarding: DesktopSettingsValue<boolean>;
  allowFilePush: DesktopSettingsValue<boolean>;
  allowFilePull: DesktopSettingsValue<boolean>;
  allowFilePullOutsideThreadDirectories: DesktopSettingsValue<boolean>;
  filePushDirectory: DesktopSettingsValue<string>;
  publicUrl: DesktopSettingsValue<string>;
  gatewayUrl: DesktopSettingsValue<string>;
  /**
   * Ordered client-mode gateway endpoints for one pinned gateway identity.
   * Resolved from `gateway_endpoints`, falling back to `[gateway_url]`.
   */
  gatewayEndpoints: DesktopSettingsValue<string[]>;
  /** Ordered endpoints a gateway advertises in enrollment invites. */
  advertisedEndpoints: DesktopSettingsValue<string[]>;
  /**
   * The one endpoint that is Cloudflare-fronted. Access tokens and mTLS client
   * keys are sent only to this host, because they travel in the WebSocket
   * upgrade before any pinned key is verified.
   */
  cloudflareEndpoint: DesktopSettingsValue<string>;
  cloudflareMtlsEnabled: DesktopSettingsValue<boolean>;
  cloudflareAccessServiceAuthEnabled: DesktopSettingsValue<boolean>;
  /**
   * Present a Cloudflare Access sign-in (Managed OAuth) on the Cloudflare
   * endpoint. The grant itself lives in this instance's encrypted state.
   */
  cloudflareAccessOAuthEnabled: DesktopSettingsValue<boolean>;
  instancePrivateKey: DesktopSettingsSecretState;
  noiseStaticPrivateKey: DesktopSettingsSecretState;
  cloudflareClientCertificate: DesktopSettingsSecretState;
  cloudflareClientPrivateKey: DesktopSettingsSecretState;
  cloudflareAccessClientId: DesktopSettingsSecretState;
  cloudflareAccessClientSecret: DesktopSettingsSecretState;
  /** Host-owned model proxies serving contained Outposts. Never carry raw keys or placeholders. */
  outpostModelProxies?: DesktopOutpostModelProxySnapshotEntry[];
};

/** Accounting is read on demand, independently of configuration snapshots. */
export type DesktopTokenMiserUsage = {
  interceptionCount: number;
  originalCharacters: number;
  baselineParentTokens: number;
  replacementTokens: number;
  retrievedTokens: number;
  estimatedParentTokensSaved: number;
};

export type ManagedCodexTrackTags = {
  /** Newest promoted tag observed in the release list. */
  latestTag?: string;
  /** Newest tag overall, promoted or not. */
  prereleaseTag?: string;
};

export type ManagedCodexTrackLookup = ManagedCodexTrackTags & {
  /** When GitHub last returned or revalidated the release list. */
  observedAt: number;
};

/** Which context window PwrAgent launches Claude models with. */
export type ClaudeContextWindowSetting = "1m" | "standard";

export type DesktopAudioTranscriptionProvider = "auto" | "apple" | "openai";

export type DesktopAppleSpeechAvailability =
  | "ready"
  | "assets-missing"
  | "needs-macos-26"
  | "unsupported"
  | "unavailable";

export type DesktopAppleSpeechStatus = {
  availability: DesktopAppleSpeechAvailability;
  locales: string[];
  supportedLocales: string[];
};

/**
 * `[factory]` in the profile's config.toml. `requireExactHeadReview`
 * (`require_exact_head_review`, default false) makes Factory and PR review
 * readiness accept only a review of the exact head commit. Off, a settled
 * review still covers a head whose change since the review keeps coverage
 * (rebase, tests, docs, or follow-up fixes inside the reviewed files). A
 * repository's `.pwragent/FACTORY.md` `review.coverage: exact_head`
 * is strict whatever this says.
 */
export type DesktopFactorySettingsSnapshot = {
  requireExactHeadReview: DesktopSettingsValue<boolean>;
};

export type DesktopSettingsSnapshot = {
  fetchedAt: number;
  configPath: string;
  configError?: string;
  /** Centralized provider-level named API key vault metadata. Never carries raw secrets. */
  apiKeys?: DesktopApiKeysSnapshot;
  runtime: {
    tokenMiser?: {
      boundedCommandsSupported?: boolean;
      managedCodex?: ManagedCodexTrackTags & {
        state: "pending-switch" | "ready" | "unavailable";
        reason?: string;
        version?: string;
        checkedAt?: number;
      };
      /**
       * Whether the Codex-side gate is actually installed. The feature fails
       * open by design, so an activation failure otherwise looks identical to
       * a thread that simply had nothing worth gating.
       */
      activation?: {
        state: "active" | "unavailable";
        reason?: string;
        observedAt: number;
      };
    };
    /**
     * Where opt-in Token Miser diagnostic samples are written. The folder
     * exists only after the first batch, and saved files outlive the switch,
     * so Settings shows it whether or not capture is on.
     */
    tokenMiserDiagnosticsDirectory?: string;
    messaging: {
      disabled: boolean;
      disabledReason?: string;
      disabledReasonKind?:
        | "explicit_override"
        | "lease_held"
        | "no_runnable_adapters"
        | "runtime_stopped"
        | "startup_error"
        | "saved_disabled";
      overrideActive?: boolean;
      leaseHolder?: {
        instanceId: string;
        processId?: number;
        cwdHint?: string;
        startedAt?: number;
      };
    };
  };
  secretStorage: DesktopSettingsSecretStorageState;
  general: DesktopGeneralSettingsSnapshot;
  onboarding: DesktopOnboardingSnapshot;
  /**
   * Open Math Harness for Research runs. `harness` is the profile's
   * `[research.harness]` table as read; the MathOS Platform key is presence
   * only. Absent from snapshots built before this setting existed.
   */
  research?: {
    /** The source in use, resolved as the owner resolves it. */
    source: ResearchHarnessSource;
    harness?: ResearchHarnessConfig;
    mathos?: ResearchMathosConfig;
    /** Whether the variable `harness.apiKeyEnv` names is set for PwrAgent. Never its value. */
    modelKeyEnvSet?: boolean;
    platformApiKey: DesktopSettingsSecretState;
  };
  experimental: {
    chatReplyComposer: DesktopSettingsValue<DesktopChatReplyComposer>;
    fullAccessRiskWarningDismissed: DesktopSettingsValue<boolean>;
    /**
     * Gates renderer-side live transcript event reductions. When disabled,
     * every thread event is handled as before. When enabled, unrelated
     * thread-local transcript events are ignored and duplicate live activity
     * updates become no-ops.
     */
    /**
     * Controls whether the released thread context-rail Pricing tab is visible.
     * The pricing ledger continues collecting usage while the tab is hidden.
     */
    threadPricingSummary?: DesktopSettingsValue<boolean>;
    /**
     * Shows provider API list-price estimates in USD when the thread Pricing
     * tab is visible.
     */
    threadPricingDisplayUsd?: DesktopSettingsValue<boolean>;
    /**
     * Shows Codex Credits estimates when the thread Pricing tab is visible.
     * Credits use Codex's token-based credit rate card rather than
     * a currency conversion from USD.
     */
    threadPricingDisplayCodexCredits?: DesktopSettingsValue<boolean>;
    /**
     * Replace oversized Codex tool results with a bounded summary and preserve
     * the exact model-facing response for deliberate retrieval. This is the
     * outer experiment gate; per-thread controls may only opt out while it is
     * enabled.
     */
    tokenMiserEnabled: DesktopSettingsValue<boolean>;
    tokenMiserBoundedCommands?: DesktopSettingsValue<boolean>;
    tokenMiserBoundedHelper?: DesktopSettingsValue<BoundedCommandHelperMode>;
    tokenMiserGate?: DesktopSettingsValue<TokenMiserGateProvider>;
    tokenMiserSummarizer?: DesktopSettingsValue<TokenMiserSummarizerMode>;
    /**
     * Inherited Token Miser state for Codex threads without a per-thread
     * override. This only has an effect while the experiment gate is enabled.
     */
    tokenMiserDefaultEnabled?: DesktopSettingsValue<boolean>;
    /** Load PwrAgent tool schemas on demand in Codex Code Mode. */
    codexAgentToolsMcp?: DesktopSettingsValue<boolean>;
    /** Deliver MCP PwrAgent tools to new Codex threads over private IPC. */
    codexAgentToolsNativeIpc?: DesktopCodexAgentToolsNativeIpcSetting;
    /** Opt-in native research UI and tools. Defaults to off. */
    researchEnabled?: DesktopSettingsValue<boolean>;
    fileOutlineEnabled?: DesktopSettingsValue<boolean>;
    /** Opt-in focused questions over retained output; independent of ordinary gating. */
    tokenMiserFocusedSummariesEnabled?: DesktopSettingsValue<boolean>;
    /** Opt-in helper review for ambiguous poll-shaped parent activity. */
    tokenMiserPollingReviewsEnabled?: DesktopSettingsValue<boolean>;
    tokenMiserDiagnosticsEnabled?: DesktopSettingsValue<boolean>;
    /**
     * Enables Codex's upstream default-mode request_user_input feature for
     * ordinary turns, allowing skills to pause and ask structured questions
     * outside Plan mode when the installed Codex build supports it.
     */
    codexDefaultModeRequestUserInput: DesktopSettingsValue<boolean>;
    /** Hide only Codex's default-mode request_user_input development warning toast. */
    codexSkillQuestionsWarningDismissed: DesktopSettingsValue<boolean>;
    /** Exact Codex config warning identities hidden in this PwrAgent profile. */
    codexConfigWarningsDismissed?: DesktopSettingsValue<string[]>;
    /** Legacy round-trip field; per-review runMode now selects the engine. */
    managedReview?: DesktopSettingsValue<boolean>;
  };
  imageUploads: DesktopImageUploadSettingsSnapshot;
  updates: DesktopUpdateSettingsSnapshot;
  integratedTerminal: DesktopIntegratedTerminalSettingsSnapshot;
  /** Settings → Network & Proxy. Absent from snapshots built before the section existed. */
  network?: DesktopNetworkSettingsSnapshot;
  /** Settings → Troubleshooting → Telemetry export. Absent from snapshots built before the section existed. */
  observability?: DesktopObservabilitySettingsSnapshot;
  /** Settings → Factory. Absent from snapshots built before the section existed. */
  factory?: DesktopFactorySettingsSnapshot;
  /**
   * Window-layout preferences remembered across launches: whether the
   * left sidebar is hidden, whether the right context rail is pinned
   * open, and which context-rail tab was last active. `activeContextTab`
   * is a plain string here; the renderer validates it against its known
   * tab ids and falls back to the default when unrecognized.
   * `editedFilesDock` and `actionRunsDock` follow the same plain-string +
   * renderer-validated
   * pattern: "above" (default, edited files render above the composer)
   * or "sidebar" (the content only shows in its context-rail tab).
   * `launchpadConnectionsDock` is the same idea for the new-thread
   * connection cards: "launchpad" (default) or "sidebar". `threadPortsDock`
   * is where a thread's Ports control sits: "header" (default) or "sidebar".
   */
  ui: {
    sidebarHidden: DesktopSettingsValue<boolean>;
    contextRailPinned: DesktopSettingsValue<boolean>;
    /** The sidebar's project index column, beside the thread list. */
    projectIndexHidden: DesktopSettingsValue<boolean>;
    /** A dragged index width in px; `null` sizes it to the longest name. */
    projectIndexWidth: DesktopSettingsValue<number | null>;
    activeContextTab: DesktopSettingsValue<string>;
    editedFilesDock: DesktopSettingsValue<string>;
    actionRunsDock: DesktopSettingsValue<string>;
    launchpadConnectionsDock: DesktopSettingsValue<string>;
    threadPortsDock: DesktopSettingsValue<string>;
  };
  federation: DesktopFederationSettingsSnapshot;
  messaging: {
    enabled: DesktopSettingsValue<boolean>;
    allowFullAccessEscalation: DesktopSettingsValue<boolean>;
    allowFullAccessThreadResume: DesktopSettingsValue<boolean>;
    fullAccessWarning: DesktopSettingsValue<DesktopMessagingFullAccessWarningGlobalPolicy>;
    inputDebounceMs: DesktopSettingsValue<number>;
    toolUpdateMode: DesktopSettingsValue<MessagingToolUpdateMode>;
    managerToolUpdateMode: DesktopSettingsValue<MessagingToolUpdateMode>;
    showStreamingOption: DesktopSettingsValue<boolean>;
    attachments: DesktopMessagingAttachmentSettingsSnapshot;
    telegram: {
      enabled: DesktopSettingsValue<boolean>;
      responseMode: DesktopSettingsValue<DesktopMessagingResponseMode>;
      streamingResponses: DesktopSettingsValue<boolean>;
      botToken: DesktopSettingsSecretState;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedSupergroups: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
    discord: {
      enabled: DesktopSettingsValue<boolean>;
      responseMode: DesktopSettingsValue<DesktopMessagingResponseMode>;
      responseModeOverrides: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      streamingResponses: DesktopSettingsValue<boolean>;
      botToken: DesktopSettingsSecretState;
      applicationId: DesktopSettingsValue<string>;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedGuilds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
    mattermost: {
      enabled: DesktopSettingsValue<boolean>;
      streamingResponses: DesktopSettingsValue<boolean>;
      botToken: DesktopSettingsSecretState;
      hmacSecret: DesktopSettingsSecretState;
      serverUrl: DesktopSettingsValue<string>;
      callbackBaseUrl: DesktopSettingsValue<string>;
      slashCommandPrefix: DesktopSettingsValue<string>;
      registerSlashCommands: DesktopSettingsValue<boolean>;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedTeams: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedConversations: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
    slack: {
      enabled: DesktopSettingsValue<boolean>;
      liveWorkingCards: DesktopSettingsValue<boolean>;
      responseMode: DesktopSettingsValue<DesktopMessagingResponseMode>;
      streamingResponses: DesktopSettingsValue<boolean>;
      botToken: DesktopSettingsSecretState;
      appToken: DesktopSettingsSecretState;
      signingSecret: DesktopSettingsSecretState;
      /**
       * The name Slack shows after @ and in the app list, written into both
       * name fields of the app manifest. The default is only a suggestion
       * (`PwrAgent - <OS user>`): a `"default"` source means the operator has
       * not chosen one, and Settings will not build a manifest until they do.
       */
      appName: DesktopSettingsValue<string>;
      workspaceUrl: DesktopSettingsValue<string>;
      inboundMode: DesktopSettingsValue<"socket" | "events">;
      teamAuthorizationMode: DesktopSettingsValue<DesktopMessagingAuthorizationMode>;
      channelAuthorizationMode: DesktopSettingsValue<DesktopMessagingAuthorizationMode>;
      dmAccessMode: DesktopSettingsValue<DesktopMessagingSlackDmAccessMode>;
      channelUserAccessMode: DesktopSettingsValue<DesktopMessagingSlackChannelUserAccessMode>;
      groupDmAccessMode: DesktopSettingsValue<DesktopMessagingSlackGroupDmAccessMode>;
      slashCommandPrefix: DesktopSettingsValue<string>;
      registerSlashCommands: DesktopSettingsValue<boolean>;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedWorkspaces: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedChannels: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
    feishu: {
      enabled: DesktopSettingsValue<boolean>;
      streamingResponses: DesktopSettingsValue<boolean>;
      appId: DesktopSettingsSecretState;
      appSecret: DesktopSettingsSecretState;
      encryptKey: DesktopSettingsSecretState;
      verificationToken: DesktopSettingsSecretState;
      inboundMode: DesktopSettingsValue<"persistent" | "webhook">;
      tenantRegion: DesktopSettingsValue<"feishu" | "lark">;
      tenantUrl: DesktopSettingsValue<string>;
      callbackBaseUrl: DesktopSettingsValue<string>;
      slashCommandPrefix: DesktopSettingsValue<string>;
      registerSlashCommands: DesktopSettingsValue<boolean>;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedChats: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedTenants: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
    line: {
      enabled: DesktopSettingsValue<boolean>;
      streamingResponses: DesktopSettingsValue<boolean>;
      channelAccessToken: DesktopSettingsSecretState;
      channelSecret: DesktopSettingsSecretState;
      webhookUrl: DesktopSettingsValue<string>;
      callbackBaseUrl: DesktopSettingsValue<string>;
      botUserId: DesktopSettingsValue<string>;
      authorizedUserIds: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedGroups: DesktopSettingsValue<DesktopAuthorizedContact[]>;
      authorizedRooms: DesktopSettingsValue<DesktopAuthorizedContact[]>;
    };
  };
  models: {
    /** Explicit account groups for providers without a stable protocol identity. */
    usageAccountGroups?: Record<string, string>;
    /** Usage Activity names, keyed `provider:accountKey`. Local to this profile. */
    usageAccountNames?: Record<string, string>;
    providerDefaults?: Record<string, DesktopProviderModelDefaults>;
    providerThreadMigrations?: Record<
      string,
      DesktopProviderThreadModelMigration
    >;
    /** Models for work PwrAgent starts on its own. Absent on older builds. */
    helperModels?: DesktopHelperModelSettings;
    /** Task monitor model per parent provider. Absent = Automatic for every provider. */
    taskMonitorModels?: Record<string, DesktopTaskMonitorModelChoice>;
    /**
     * Saved auto-compaction rules, built-in defaults excluded. Absent on older
     * builds. `effectiveAutoCompactionRules` merges the two.
     */
    autoCompaction?: DesktopAutoCompactionRule[];
    /**
     * Global default agent dispatch policy saved in
     * `[models] provider_automation_default`. Absent on older builds.
     */
    providerAutomationDefault?: DesktopSettingsValue<ProviderAutomationGlobalDefaultMode>;
    /**
     * Per-provider automated invocation restriction policies saved in
     * `[[models.provider_automation_policies]]`, keyed by backend id.
     */
    providerAutomationPolicies?: Record<string, DesktopProviderAutomationPolicyEntry>;
    /**
     * Main-evaluated effective automation restriction status per provider
     * (including conditional provider rules), keyed by backend id.
     */
    providerAutomationStatus?: Record<string, DesktopProviderAutomationStatus>;
    /** The decision model and its providers. Absent on older builds. */
    embeddings?: EmbeddingSettings;
    embeddingsKeyPresent?: boolean;
    embeddingsConfigurationId?: string;
    decisionModels?: DesktopDecisionModelSettings;
    decisionSecrets?: {
      /** Optional; sent as a bearer token to the local decision server. */
      localApiKey: DesktopSettingsSecretState;
      jevApiKey: DesktopSettingsSecretState;
    };
    /**
     * Registered OpenAI Decisions. Separate from decisionModels (Clef and
     * Jev): an OpenAI platform API key billed to an API project, never a
     * ChatGPT or Codex sign-in. Absent on older builds.
     */
    openaiDecisions?: DesktopOpenAIDecisionsSettingsSnapshot;
    audioTranscriptionEnabled?: DesktopSettingsValue<boolean>;
    /** Dictation backend selection (`[models] audio_transcription_provider`). */
    audioTranscriptionProvider?: DesktopSettingsValue<DesktopAudioTranscriptionProvider>;
    /** Local macOS on-device Speech availability (non-persistent host capability). */
    audioTranscriptionAppleStatus?: DesktopAppleSpeechStatus;
    /**
     * `[models.claude] context_window`: `1m` keeps Claude Code's default
     * (each model's 1M window when it has one); `standard` launches Claude
     * Code with `CLAUDE_CODE_DISABLE_1M_CONTEXT`. Absent on older owners.
     */
    claudeContextWindow?: DesktopSettingsValue<ClaudeContextWindowSetting>;
    /**
     * Environment rows and custom model IDs per agent (`claude`, `acp:<id>`).
     * Vault rows carry the key id only; no value ever reaches a window.
     * Absent on older owners and when nothing is saved.
     */
    providerEnvOverlays?: ProviderEnvOverlays;
    /** Credential presence only. The API key stays in the owner process. */
    audioTranscriptionApiKey?: DesktopSettingsSecretState;
    /** Named API key id bound to audio transcription (`[models] audio_transcription_api_key_id`). */
    audioTranscriptionApiKeyId?: string;
    codex: {
      path: DesktopSettingsValue<string>;
      profile: DesktopSettingsValue<string>;
      allowFast?: DesktopSettingsValue<boolean>;
      /**
       * The saved choice to use PwrAgent's own Codex build. It is not the whole
       * answer: `managedBuildsRequiredBy` names a feature that forces the build
       * on whatever this says.
       */
      managedBuilds?: DesktopSettingsValue<boolean>;
      /** Which pwrdrvr/codex track the managed runtime follows. */
      managedBuildChannel?: DesktopSettingsValue<DesktopUpdateChannel>;
      managedBuildsRequiredBy?: "token-miser";
      versionAdvisory?: DesktopCodexVersionAdvisory;
      configOverrides?: DesktopSettingsValue<string[]>;
      skillProfiles?: CodexSkillProfile[];
      localModelIds?: DesktopSettingsValue<string[]>;
      /** Endpoints Codex can run threads on besides its default provider. */
      providers?: DesktopCodexModelProvider[];
      discovery: DesktopCodexDiscoverySnapshot;
      profiles: DesktopCodexAuthProfileDiscoverySnapshot;
      /**
       * `[models.codex] auth_overlay`: auth-profile homes link their session
       * history and state folders to the default Codex home.
       */
      authOverlay?: DesktopSettingsValue<boolean>;
      /** One row per auth-profile home other than the default home. */
      authOverlayStatus?: DesktopCodexAuthOverlayProfileStatus[];
    };
  };
  acpAgents: {
    antigravity: {
      cliPath: DesktopSettingsValue<string>;
      enabled: boolean;
      /**
       * Legacy billing-policy preference retained for config compatibility.
       * It no longer restricts supported Antigravity harness invocations.
       */
      automationRestrictionDisabled?: boolean;
      /**
       * Legacy API-rate billing attestation, retained for config compatibility.
       * It is no longer required for supported Antigravity invocations.
       */
      apiBillingAttestation?: AntigravityApiBillingAttestation;
      /**
       * Main-process session-cached Antigravity billing mode detection status
       * (never persisted to disk; refreshed only on login change or Settings action).
       */
      billingStatus?: AntigravityBillingDetectionStatus;
    };
    gemini: {
      /**
       * Optional override for the Gemini CLI executable path. When empty,
       * the kit's discovery probes $PATH + well-known bin dirs.
       */
      cliPath: DesktopSettingsValue<string>;
      /**
       * Whether this agent is enabled as a chat backend. Defaults to `true`
       * (on-by-default); disabling hides it from the model picker and the
       * chat-launch discovery path.
       */
      enabled: boolean;
    };
    grok: {
      /**
       * Optional override for the Grok CLI executable path. When empty,
       * discovery probes the standard locations ($PATH, ~/.grok/bin/grok,
       * /opt/homebrew/bin/grok, /usr/local/bin/grok).
       */
      cliPath: DesktopSettingsValue<string>;
      /**
       * Whether this agent is enabled as a chat backend. Defaults to `true`
       * (on-by-default); disabling hides it from the model picker and the
       * chat-launch discovery path.
       */
      enabled: boolean;
    };
    kimi: {
      /**
       * Optional override for the Kimi Code executable path. When empty,
       * the kit's discovery probes $PATH + ~/.kimi-code/bin + well-known dirs.
       */
      cliPath: DesktopSettingsValue<string>;
      /**
       * Whether this agent is enabled as a chat backend. Defaults to `true`
       * (on-by-default); disabling hides it from the model picker and the
       * chat-launch discovery path.
       */
      enabled: boolean;
    };
    qwen: {
      /**
       * Optional override for the Qwen Code executable path. When empty,
       * discovery probes the standard locations ($PATH, ~/.qwen/bin/qwen,
       * /opt/homebrew/bin/qwen, /usr/local/bin/qwen).
       */
      cliPath: DesktopSettingsValue<string>;
      /**
       * Whether this agent is enabled as a chat backend. Defaults to `true`
       * (on-by-default); disabling hides it from the model picker and the
       * chat-launch discovery path.
       */
      enabled: boolean;
    };
    opencode: {
      /**
       * Optional override for the OpenCode executable path. When empty,
       * discovery probes PwrAgent's managed install, $PATH, ~/.opencode/bin,
       * ~/.local/bin, /opt/homebrew/bin, and /usr/local/bin.
       */
      cliPath: DesktopSettingsValue<string>;
      /**
       * Whether this agent is enabled as a chat backend. Defaults to `true`
       * (on-by-default); disabling hides it from the model picker and the
       * chat-launch discovery path.
       */
      enabled: boolean;
    };
  };
  git: {
    /**
     * Controls background pull-request status polling. When disabled, PR
     * chips refresh only on the pre-existing triggers (selecting a thread,
     * hovering a row, or a turn finishing). When enabled, a main-process
     * poller keeps every open project's non-terminal PRs fresh on a
     * priority-tiered cadence, and a slow rotation looks for newly opened
     * pull requests.
     */
    backgroundPrPolling: DesktopSettingsValue<boolean>;
    /**
     * Global permission for automatic repair turns. Background PR monitoring
     * remains the prerequisite kill switch for this behavior.
     */
    prAutoDispatchAllowed: DesktopSettingsValue<boolean>;
    /** Default Auto-fix PR preference seeded only onto newly created threads. */
    defaultPrAutoDispatchEnabled: DesktopSettingsValue<boolean>;
    /**
     * `[git] watch_merge_builds`: when a thread's PR merges, watch the build of
     * its merge commit on the target branch and wake the thread if it fails.
     */
    watchMergeBuilds?: DesktopSettingsValue<boolean>;
    mergeConflictWorkflow?: MergeConflictWorkflowSettings;
    /** Configured entries, including entries ignored by the CI run parser. */
    githubEnterpriseHosts?: DesktopGithubEnterpriseHostsSetting;
    githubEnterpriseAccounts?: GithubEnterpriseAccountPin[];
    prAutoDispatchBudgetCapacity: DesktopSettingsValue<number>;
    prAutoDispatchBudgetRefillPerMinute: DesktopSettingsValue<number>;
    pausePrAutoDispatchWhenBudgetEmpty: DesktopSettingsValue<boolean>;
    /**
     * What a to-do card's merge button does. A pick from the card's menu
     * overrides it for that project.
     */
    defaultMergeMethod: DesktopSettingsValue<ThreadTodoMergeMethod>;
    /**
     * PwrAgent's own forge tools for agents. `enabled` offers or hides the
     * whole family; each group sets how much of it runs without asking.
     */
    agentTools: {
      enabled: DesktopSettingsValue<boolean>;
      access: Record<ForgeAgentToolGroup, DesktopSettingsValue<ForgeAgentToolAccess>>;
      /**
       * Project rules from `[[git.agent_tools.rules]]`, validated and with
       * duplicates merged. The global `access` levels are their defaults.
       * Main always sends the list; absent reads as no rules.
       */
      rules?: ForgeAgentToolRule[];
      /**
       * Repositories named by a rule entry config.toml holds but PwrAgent
       * cannot read. Every agent asks before writing there until it is fixed.
       */
      unreadableRuleRepositories?: string[];
    };
  };
  applications: DesktopApplicationsSnapshot;
  worktrees: {
    archive?: DesktopThreadArchivePolicy;
    hibernate?: DesktopCheckoutHibernationPolicy;
    storage: DesktopSettingsValue<DesktopWorktreeStorageLocation>;
    effectivePath: string;
    /**
     * Folder that replaces the home folder for `user-home` worktrees, which
     * then live directly in `<baseDirectory>`. Absent: home folder.
     */
    baseDirectory?: string;
  };
};

export type DesktopSettingsConfigPatch = {
  general?: {
    confirmQuitWithInProgressThreads?: boolean;
    attentionPromoteOnTurnEnd?: boolean;
    operatorRequestNotices?: boolean;
    pinnedThreadsOnTop?: boolean;
    autoFixReviews?: boolean;
    followUpBehavior?: DesktopFollowUpBehavior;
    passSetupVariablesToAgents?: boolean;
    interactiveSvgSkipNotice?: boolean;
    interactiveSvgAutoOpen?: boolean;
    htmlPreviewRunScripts?: boolean;
    mcpGatewayEnabled?: boolean;
    pdfAnalysisEnabled?: boolean;
    turnRecovery?: Partial<DesktopTurnRecoverySettings>;
    developerMode?: boolean;
    hotCpuProfilingEnabled?: boolean;
    hotCpuProfilingStartDelayMs?: DesktopHotCpuProfileStartDelayMs;
    hotCpuProfilingCaptureRules?: HotCpuCaptureRules;
    hotCpuProfilingTriggerMode?: DesktopHotCpuProfileTriggerMode;
    hotCpuProfilingSlowburnThresholdPercent?: number;
    hotCpuProfilingCaptureChromiumTrace?: boolean;
    hotCpuProfilingCaptureHeapSnapshot?: boolean;
    hotCpuProfilingHeapSnapshotLimit?: number;
    notificationsEnabled?: boolean;
    toolOutputAlerts?: Partial<DesktopToolOutputAlertPolicy>;
    spendAlerts?: Partial<DesktopSpendAlertPolicy>;
    agentNotifications?: Partial<DesktopAgentNotificationPolicy>;
    appearance?: {
      theme?: DesktopAppearanceTheme;
      darkTheme?: DesktopDarkTheme;
      lightTheme?: DesktopLightTheme;
      themedDockIcon?: boolean;
      terminalMinimumContrast?: boolean;
      calmMotion?: boolean;
      density?: DesktopAppearanceDensity;
      sidebarTextSize?: DesktopTextSize;
      transcriptTextSize?: DesktopTextSize;
      contextMoon?: DesktopContextMoonStyle;
      terminalDock?: DesktopTerminalDock;
      /** Only the fields named are written, so one window's change cannot
       *  revert a field another window changed since it read. */
      fonts?: Partial<DesktopAppearanceFonts>;
    };
    markdown?: {
      incrementalRendering?: boolean;
      mathRendering?: boolean;
    };
    codexProfileModel?: DesktopCodexProfileModel;
    /** `null` clears the persisted acknowledgement. */
    messagingAcknowledgment?: DesktopMessagingAcknowledgment | null;
  };
  onboarding?: {
    completed?: boolean;
    completedSource?: DesktopOnboardingCompletedSource;
  };
  research?: {
    /** Written as `[research] harness_source`. */
    source?: ResearchHarnessSource;
    /** `null` removes the bridge: every `[research.harness]` key is deleted. */
    harness?: ResearchHarnessConfig | null;
    /** `[research.mathos]`; `null` deletes a key. The default origin is not written. */
    mathos?: { team?: string | null; origin?: string | null; apiKeyId?: string | null };
  };
  /** Non-secret named API key vault metadata (`[[api_keys.keys]]`). Never holds secret values. */
  apiKeys?: {
    keys?: ApiKeyRecord[];
  };
  experimental?: {
    fullAccessRiskWarningDismissed?: boolean;
    threadPricingSummary?: boolean;
    threadPricingDisplayUsd?: boolean;
    threadPricingDisplayCodexCredits?: boolean;
    tokenMiserEnabled?: boolean;
    tokenMiserBoundedCommands?: boolean;
    tokenMiserBoundedHelper?: BoundedCommandHelperMode;
    tokenMiserGate?: TokenMiserGateProvider;
    tokenMiserSummarizer?: TokenMiserSummarizerMode;
    tokenMiserDefaultEnabled?: boolean;
    codexAgentToolsMcp?: boolean;
    codexAgentToolsNativeIpc?: boolean;
    researchEnabled?: boolean;
    fileOutlineEnabled?: boolean;
    tokenMiserFocusedSummariesEnabled?: boolean;
    tokenMiserPollingReviewsEnabled?: boolean;
    tokenMiserDiagnosticsEnabled?: boolean;
    codexDefaultModeRequestUserInput?: boolean;
    codexSkillQuestionsWarningDismissed?: boolean;
    codexConfigWarningsDismissed?: string[];
    /** Add one dismissal to the saved list at the write boundary. */
    addCodexConfigWarningDismissal?: string;
    /** Legacy round-trip field; per-review runMode now selects the engine. */
    managedReview?: boolean;
  };
  imageUploads?: {
    pastedImageMaxPatches?: number;
  };
  /** Telemetry export. Only loopback collectors can be saved. */
  observability?: {
    otlpEnabled?: boolean;
    /** An empty string clears the saved collector. */
    otlpEndpoint?: string;
    otlpIntervalMs?: number;
  };
  /** Only the two selectable axes. `selectionSource` is main-owned derived
   *  state: the write path sets it to `"user"` whenever a patch names
   *  either axis, so a renderer can neither forget to send it nor forge
   *  it. Leaving it off the patch type is what enforces that — the TOML
   *  writer only emits the keys it names explicitly, so an extra field on
   *  a patch object reaches no file. */
  updates?: {
    channel?: DesktopUpdateChannel;
    train?: DesktopUpdateTrain;
  };
  integratedTerminal?: {
    windowsShell?: DesktopIntegratedTerminalWindowsShell;
  };
  /**
   * `[network.proxy]`. A URL of `""` or a `noProxy` of `[]` removes the key.
   * URLs must carry no password: passwords go through `replaceSecret` with
   * the `network*ProxyPassword` names, and the writer refuses one in a URL.
   */
  network?: {
    proxy?: {
      mode?: NetworkProxyMode;
      httpProxy?: string;
      httpsProxy?: string;
      allProxy?: string;
      noProxy?: string[];
    };
  };
  /** `[factory]`; see `DesktopFactorySettingsSnapshot`. */
  factory?: {
    requireExactHeadReview?: boolean;
    projectPolicy?: { projectKey: string; patch: import("../factory-autopilot").FactoryLocalProjectPolicy };
    projectTracking?: { projectKey: string; tracked: boolean };
    projectWorkflow?: { projectKey: string; assignment: import("../factory-workflow").FactoryProjectWorkflowAssignment };
    workflowLibrary?: import("../factory-workflow").FactoryWorkflowLibrarySnapshot;
    refineryAssignment?: import("../factory-refinery").FactoryRefineryAssignment;
    availability?: import("../factory-availability").FactoryAvailabilityPlan;
    /** `null` ends enrollment, so managers can no longer change anything here. */
    enrollment?: import("../factory-fleet").FactoryFleetEnrollment | null;
    fleetRecord?: import("../factory-fleet").FactoryFleetRecord;
  };
  ui?: {
    sidebarHidden?: boolean;
    contextRailPinned?: boolean;
    projectIndexHidden?: boolean;
    /** `null` removes a dragged width, returning to the natural width. */
    projectIndexWidth?: number | null;
    activeContextTab?: string;
    editedFilesDock?: string;
    actionRunsDock?: string;
    launchpadConnectionsDock?: string;
    threadPortsDock?: string;
    logs?: Partial<DesktopLogsViewerPreferences>;
  };
  federation?: {
    mode?: DesktopFederationMode;
    protocolMode?: DesktopFederationProtocolMode;
    directConnections?: boolean;
    pwrdrvrConnectRoute?: DesktopPwrDrvrConnectRoute;
    pwrdrvrConnectPhones?: boolean;
    vpnPreference?: DesktopFederationVpnPreference;
    /** `full` is the default, so it deletes `member_role`. */
    memberRole?: FederationPeerRole;
    instanceLabel?: string;
    instanceNotes?: string;
    listenHost?: string;
    listenPort?: number;
    compressionEnabled?: boolean;
    resourceCheckoutsEnabled?: boolean;
    allowRemoteShells?: boolean;
    sharePhoneCapacity?: boolean;
    sharePhoneConnection?: boolean;
    allowPortForwarding?: boolean;
    allowFilePush?: boolean;
    allowFilePull?: boolean;
    allowFilePullOutsideThreadDirectories?: boolean;
    filePushDirectory?: string;
    publicUrl?: string;
    gatewayUrl?: string;
    gatewayEndpoints?: string[];
    advertisedEndpoints?: string[];
    cloudflareEndpoint?: string;
    cloudflareMtlsEnabled?: boolean;
    cloudflareAccessServiceAuthEnabled?: boolean;
    cloudflareAccessOAuthEnabled?: boolean;
    cloudflareGatewayEnabled?: boolean;
    outpostModelProxies?: OutpostModelProxyConfig[];
  };
  messaging?: {
    enabled?: boolean;
    allowFullAccessEscalation?: boolean;
    allowFullAccessThreadResume?: boolean;
    fullAccessWarning?: DesktopMessagingFullAccessWarningGlobalPolicy;
    inputDebounceMs?: number;
    toolUpdateMode?: MessagingToolUpdateMode;
    managerToolUpdateMode?: MessagingToolUpdateMode;
    showStreamingOption?: boolean;
    attachments?: {
      imageProfile?: DesktopMessagingImageProfile;
      pdfProfile?: DesktopMessagingImageProfile;
      maxAttachmentBytes?: number;
      maxAttachmentCount?: number;
    };
    telegram?: {
      enabled?: boolean;
      responseMode?: DesktopMessagingResponseMode;
      streamingResponses?: boolean;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedSupergroups?: DesktopAuthorizedContact[];
      connections?: DesktopTelegramConnection[];
    };
    discord?: {
      enabled?: boolean;
      responseMode?: DesktopMessagingResponseMode;
      responseModeOverrides?: DesktopAuthorizedContact[];
      streamingResponses?: boolean;
      applicationId?: string;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedGuilds?: DesktopAuthorizedContact[];
    };
    mattermost?: {
      enabled?: boolean;
      streamingResponses?: boolean;
      serverUrl?: string;
      callbackBaseUrl?: string;
      slashCommandPrefix?: string;
      registerSlashCommands?: boolean;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedTeams?: DesktopAuthorizedContact[];
      authorizedConversations?: DesktopAuthorizedContact[];
    };
    slack?: {
      enabled?: boolean;
      liveWorkingCards?: boolean;
      responseMode?: DesktopMessagingResponseMode;
      streamingResponses?: boolean;
      appName?: string;
      workspaceUrl?: string;
      inboundMode?: "socket" | "events";
      teamAuthorizationMode?: DesktopMessagingAuthorizationMode;
      channelAuthorizationMode?: DesktopMessagingAuthorizationMode;
      dmAccessMode?: DesktopMessagingSlackDmAccessMode;
      channelUserAccessMode?: DesktopMessagingSlackChannelUserAccessMode;
      groupDmAccessMode?: DesktopMessagingSlackGroupDmAccessMode;
      slashCommandPrefix?: string;
      registerSlashCommands?: boolean;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedWorkspaces?: DesktopAuthorizedContact[];
      authorizedChannels?: DesktopAuthorizedContact[];
    };
    feishu?: {
      enabled?: boolean;
      streamingResponses?: boolean;
      inboundMode?: "persistent" | "webhook";
      tenantRegion?: "feishu" | "lark";
      tenantUrl?: string;
      callbackBaseUrl?: string;
      slashCommandPrefix?: string;
      registerSlashCommands?: boolean;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedChats?: DesktopAuthorizedContact[];
      authorizedTenants?: DesktopAuthorizedContact[];
    };
    line?: {
      enabled?: boolean;
      streamingResponses?: boolean;
      webhookUrl?: string;
      callbackBaseUrl?: string;
      botUserId?: string;
      authorizedUserIds?: DesktopAuthorizedContact[];
      authorizedGroups?: DesktopAuthorizedContact[];
      authorizedRooms?: DesktopAuthorizedContact[];
    };
  };
  models?: {
    /** Replaces account groups; blank/omitted entries use protocol identity. */
    usageAccountGroups?: Record<string, string>;
    /** Replaces Usage Activity account names; an omitted account uses its default name. */
    usageAccountNames?: Record<string, string>;
    providerDefaults?: Record<string, DesktopProviderModelDefaults>;
    providerThreadMigrations?: Record<
      string,
      DesktopProviderThreadModelMigration
    >;
    /** Replaces every helper model choice; omit a helper to use Helper default. */
    helperModels?: DesktopHelperModelSettings;
    /** Replaces every provider's task monitor choice; omit a provider for Automatic. */
    taskMonitorModels?: Record<string, DesktopTaskMonitorModelChoice>;
    /** Replaces every saved auto-compaction rule. An empty list keeps only the defaults. */
    autoCompaction?: DesktopAutoCompactionRule[];
    /** Global default agent dispatch policy (`[models] provider_automation_default`). */
    providerAutomationDefault?: ProviderAutomationGlobalDefaultMode;
    /** Replaces the saved per-provider automation policy table (`[[models.provider_automation_policies]]`). */
    providerAutomationPolicies?: Record<string, DesktopProviderAutomationPolicyEntry>;
    /** Replaces the whole decision model section. */
    embeddings?: EmbeddingSettings;
    decisionModels?: DesktopDecisionModelSettings;
    /** Replaces the OpenAI Decisions account ids. Omit a field to clear it. */
    openaiDecisions?: DesktopOpenAIDecisionsSettings;
    audioTranscriptionEnabled?: boolean;
    /** Dictation backend selection (`[models] audio_transcription_provider`). */
    audioTranscriptionProvider?: DesktopAudioTranscriptionProvider;
    /** Named API key id bound to audio transcription (`null` clears). */
    audioTranscriptionApiKeyId?: string | null;
    claudeContextWindow?: ClaudeContextWindowSetting;
    /**
     * Replaces each listed agent's environment rows and custom models. An
     * agent left out keeps what it has; an empty overlay clears it.
     */
    providerEnvOverlays?: ProviderEnvOverlays;
    codex?: {
      path?: string;
      /** The Codex auth profile (which Codex home). Saved as `auth_profile`. */
      profile?: string;
      /** Shared session history across auth-profile homes. */
      authOverlay?: boolean;
      allowFast?: boolean;
      managedBuilds?: boolean;
      /** Which pwrdrvr/codex track the managed runtime follows. */
      managedBuildChannel?: DesktopUpdateChannel;
      /** Ordered process-local Codex key=value overrides; never written to CODEX_HOME. */
      configOverrides?: string[];
      /** Replaces the profile list for this PwrAgent instance. */
      skillProfiles?: CodexSkillProfile[];
      /** Exact model IDs explicitly declared to have zero local API cost. */
      localModelIds?: string[];
      /**
       * Replaces every model provider. API keys are not here: they are
       * saved with `setCodexModelProviderApiKey`.
       */
      providers?: CodexModelProviderSettings[];
    };
  };
  acpAgents?: {
    antigravity?: {
      cliPath?: string;
      enabled?: boolean;
      automationRestrictionDisabled?: boolean;
      /** Pass `null` to clear the persisted API-rate billing attestation. */
      apiBillingAttestation?: AntigravityApiBillingAttestation | null;
    };
    gemini?: {
      cliPath?: string;
      enabled?: boolean;
    };
    grok?: {
      cliPath?: string;
      enabled?: boolean;
    };
    kimi?: {
      cliPath?: string;
      enabled?: boolean;
    };
    qwen?: {
      cliPath?: string;
      enabled?: boolean;
    };
    opencode?: {
      cliPath?: string;
      enabled?: boolean;
    };
  };
  git?: {
    backgroundPrPolling?: boolean;
    prAutoDispatchAllowed?: boolean;
    defaultPrAutoDispatchEnabled?: boolean;
    watchMergeBuilds?: boolean;
    mergeConflictWorkflow?: MergeConflictWorkflowSettings;
    /** Replaces [git] github_enterprise_hosts. An empty list clears it. */
    githubEnterpriseHosts?: DesktopGithubEnterpriseHostsPatch;
    /** Update these exact hosts. An empty login clears a pin. */
    githubEnterpriseAccounts?: GithubEnterpriseAccountPin[];
    prAutoDispatchBudgetCapacity?: number;
    prAutoDispatchBudgetRefillPerMinute?: number;
    pausePrAutoDispatchWhenBudgetEmpty?: boolean;
    defaultMergeMethod?: ThreadTodoMergeMethod;
    agentTools?: {
      enabled?: boolean;
      access?: Partial<Record<ForgeAgentToolGroup, ForgeAgentToolAccess>>;
      /** Replaces the whole project rules list; `[]` removes every rule. */
      rules?: ForgeAgentToolRule[];
    };
  };
  applications?: {
    editor?: {
      preferredId?: string;
    };
    terminal?: {
      preferredId?: string;
    };
    gh?: {
      enabled?: boolean;
      path?: string;
      hostSelection?: ForgeHostSelectionMode;
      allowedHosts?: string[];
    };
    glab?: {
      enabled?: boolean;
      path?: string;
      host?: string;
      hostSelection?: ForgeHostSelectionMode;
      allowedHosts?: string[];
    };
    git?: {
      path?: string;
      /**
       * Main process only: written by the managed-Git select action after it
       * verifies the release. The generic settings write drops both keys.
       */
      managed?: string;
      managedPrevious?: string;
      /** Build track Settings offers releases from. Never changes which Git runs. */
      managedBuildChannel?: DesktopUpdateChannel;
    };
  };
  worktrees?: {
    archive?: Partial<DesktopThreadArchivePolicy>;
    hibernate?: Partial<DesktopCheckoutHibernationPolicy>;
    storage?: DesktopWorktreeStorageLocation;
    /** An absolute folder for `user-home` worktrees; null returns to the home folder. */
    baseDirectory?: string | null;
  };
};

/**
 * Wizard-issued signal that the operator picked a Codex profile model
 * and the deferred Codex `listThreads` probe may now run. The IPC handler
 * persists `onboarding.completed = true` and `onboarding.completed_source =
 * "wizard"` (idempotently) and kicks off the same thread-list prefetch the
 * app startup path would have done.
 *
 * `connect` defaults to `true`; setting `false` is reserved for skip/exit
 * paths that mark onboarding done without triggering an immediate Codex
 * connect (e.g. the operator chose to skip the wizard and we want to
 * defer the connect to the renderer's next explicit request).
 */
export type CompleteOnboardingCodexBootstrapRequest = {
  connect?: boolean;
};

export type CompleteOnboardingCodexBootstrapResponse = {
  snapshot: DesktopSettingsSnapshot;
  connectInitiated: boolean;
};

export type ReadDesktopSettingsRequest = Record<string, never>;

export type ReadDesktopSettingsResponse = {
  snapshot: DesktopSettingsSnapshot;
};

/**
 * Credential-free startup projection. Reading it is an in-memory config-store
 * lookup and must never trigger provider, application, Git, or secret
 * discovery.
 */
export type DesktopConfigBootstrapSnapshot = {
  version: number;
  configRevision: string;
  configError?: string;
  appearance: {
    theme: DesktopAppearanceTheme;
    darkTheme: DesktopDarkTheme;
    lightTheme: DesktopLightTheme;
    density: DesktopAppearanceDensity;
    sidebarTextSize: DesktopTextSize;
    transcriptTextSize: DesktopTextSize;
    calmMotion: boolean;
    fonts: DesktopAppearanceFonts;
  };
  onboarding: {
    completed: boolean;
    completedSource: DesktopOnboardingCompletedSource | "";
  };
  /** Help → Logs viewer preferences, defaults filled in. */
  logs: DesktopLogsViewerPreferences;
  /** `general.html_preview_run_scripts`, for windows without the full snapshot. */
  htmlPreviewRunScripts: boolean;
  /** Resolved `[general.markdown]` preferences for use before the full snapshot. */
  markdown?: DesktopMarkdownRenderingPreferences;
};

export type ReadDesktopConfigBootstrapResponse = {
  snapshot: DesktopConfigBootstrapSnapshot;
};

/** Credential-free messaging projection for runtime renderer surfaces. */
export type DesktopMessagingSettingsProjection = {
  fetchedAt: number;
  messaging: DesktopSettingsSnapshot["messaging"];
  runtime: DesktopSettingsSnapshot["runtime"]["messaging"];
};

export type ReadDesktopMessagingSettingsResponse = {
  snapshot: DesktopMessagingSettingsProjection;
};

/** Single-key policy projection used by every Full Access confirmation. */
export type ReadDesktopFullAccessPolicyResponse = {
  fullAccessRiskWarningDismissed: boolean;
};

export type WriteDesktopSettingsConfigRequest = {
  patch: DesktopSettingsConfigPatch;
};

export type ReplaceDesktopSettingsSecretRequest = {
  secret: DesktopSettingsSecretName;
  value: string;
};

export type ClearDesktopSettingsSecretRequest = {
  secret: DesktopSettingsSecretName;
};

export type RefreshDesktopCodexDiscoveryRequest = {
  discoveryIntent: "settings-user-action" | "setup-user-action";
  /**
   * Install or update OpenAI's Codex under the PwrAgent root before
   * discovering, so a machine with no working Codex selects it.
   */
  installOpenAiCodex?: boolean;
};

export type SetCodexModelProviderApiKeyRequest = {
  providerId: string;
  /** Omit or leave blank to remove the stored key. */
  apiKey?: string;
};

export type SetCodexModelProviderApiKeyResponse = {
  providerId: string;
  hasApiKey: boolean;
};

export type TestCodexModelProviderRequest = {
  provider: CodexModelProviderSettings;
  /** A key typed but not saved yet. Without it, the stored key is used. */
  apiKey?: string;
  /** A named vault key id chosen in the draft before saving. */
  apiKeyId?: string;
  /** False when the draft removes the saved key; test the resulting anonymous connection. */
  useStoredApiKey?: boolean;
};

export type CreateApiKeyRequest = {
  provider: ApiKeyProvider;
  name: string;
  value: string;
  note?: string;
  organizationId?: string;
  projectId?: string;
  baseUrl?: string;
  expiresAt?: string;
  expiresAtSource?: ApiKeyExpiresAtSource;
  allowedFeatures: ApiKeyFeatureId[];
  /**
   * Optional targets to bind on creation. `force` replaces an existing binding
   * (used when creating a key directly from a feature's `<ApiKeyPicker />`).
   * Without `force`, only currently unbound features are auto-bound.
   */
  bindFeatures?: Array<{
    feature: ApiKeyFeatureId;
    targetId?: string;
    force?: boolean;
  }>;
};

export type UpdateApiKeyRequest = {
  id: string;
  name?: string;
  note?: string | null;
  organizationId?: string | null;
  projectId?: string | null;
  baseUrl?: string | null;
  expiresAt?: string | null;
  expiresAtSource?: ApiKeyExpiresAtSource;
  allowedFeatures?: ApiKeyFeatureId[];
};

export type RotateApiKeyRequest = {
  id: string;
  value: string;
  expiresAt?: string | null;
  expiresAtSource?: ApiKeyExpiresAtSource;
};

export type DeleteApiKeyRequest = {
  id: string;
};

export type PromoteLegacyApiKeyRequest = {
  feature: ApiKeyFeatureId;
  /** Required when `feature === "codex_model_provider"`. */
  targetId?: string;
  name?: string;
  note?: string;
  expiresAt?: string;
  allowedFeatures?: ApiKeyFeatureId[];
};

export type TestApiKeyRequest = {
  /** Existing saved key id OR raw `value` pasted into the Add dialog. */
  id?: string;
  provider: ApiKeyProvider;
  value?: string;
  organizationId?: string;
  projectId?: string;
  baseUrl?: string;
};

export type TestApiKeyResponse = {
  ok: boolean;
  summary: string;
  detail?: string;
  detectedExpiresAt?: string;
  detectedExpiresAtSource?: ApiKeyExpiresAtSource;
  accountLabel?: string;
};

export type ApiKeyMutationResponse = {
  key?: DesktopApiKeySnapshotEntry;
  snapshot: DesktopSettingsSnapshot;
};

export type CreateDesktopCodexAuthProfileRequest = {
  profile: string;
};

export type CreateDesktopCodexAuthProfileResponse = {
  profile: string;
  codexHome: string;
  created: boolean;
};

export type StartDesktopCodexAuthProfileLoginRequest = {
  profile: string;
};

export type StartDesktopCodexAuthProfileLoginResponse = {
  profile: string;
  codexHome: string;
  started: boolean;
  authenticated?: boolean;
  pid?: number;
  loginUrl?: string;
  detail?: string;
};

export type CheckDesktopCodexAuthProfileStatusRequest = {
  profile: string;
};

export type CheckDesktopCodexAuthProfileStatusResponse = {
  profile: string;
  codexHome: string;
  authenticated: boolean;
  status: "authenticated" | "unauthenticated" | "failed";
  detail?: string;
  /** ChatGPT account email extracted from the JWT in `auth.json`,
   *  when present. The onboarding wizard surfaces this after login so
   *  the operator can confirm they signed in with the right account. */
  email?: string;
  /** ChatGPT plan type ("free", "plus", "pro", "team", "enterprise", …)
   *  pulled from the JWT's OpenAI-namespaced auth claim. Best-effort —
   *  if the claim shape changes we fall back to `undefined` rather than
   *  surfacing wrong info. */
  planType?: string;
};

/** Agents Get started reads recent projects from. */
export type RecentProjectAgent = AppServerBackendKind;

/**
 * Get started asks for each part on its own, at the same time, so a slow
 * Claude Code history read never holds back the projects the other reads
 * found. `agents` reads Codex and PwrAgent's own thread lists;
 * `claude-history` reads Claude Code's session history. A request without a
 * part runs every read and answers once. A window's newer request for a part
 * replaces only its older request for that part.
 */
export type RecentProjectDiscoveryPart = "agents" | "claude-history";

export type DiscoverRecentProjectsRequest =
  | {
    /**
     * Read this computer's Codex threads. False when the profile being set up
     * signs in to Codex on its own: that login's threads are not these.
     */
    includeCodex: boolean;
    part?: "agents";
  }
  | { part: "claude-history" };

/**
 * How one agent's discovery went. `complete` finished the work; `partial`
 * hit a budget, so older projects may be missing; `failed` could not finish
 * a read; `skipped` was not asked for or has nothing PwrAgent may read.
 * Claude Code history and PwrAgent threads share one Claude report. The
 * worst attempted status wins, and observations can survive a failed read.
 */
export type RecentProjectSourceReport = {
  agent: RecentProjectAgent;
  label: string;
  status: "complete" | "partial" | "failed" | "skipped";
  detail?: string;
};

/** One agent's evidence that a project folder was used, at its newest time. */
export type RecentProjectObservation = {
  /** The project root: a repository's primary checkout, else the folder. */
  path: string;
  agent: RecentProjectAgent;
  /** Epoch milliseconds of the newest activity there, when the agent reported it. */
  lastActiveAt?: number;
};

export type DiscoverRecentProjectsResponse = {
  sources: RecentProjectSourceReport[];
  observations: RecentProjectObservation[];
};

export type PickGhCommandResponse = {
  canceled: boolean;
  path?: string;
  error?: string;
  candidate?: DesktopGhDiscoveryCandidate;
};

export type PickGitCommandResponse = {
  canceled: boolean;
  path?: string;
  error?: string;
  candidate?: DesktopGitDiscoveryCandidate;
};

/**
 * How much a platform's code-signing system vouches for an executable,
 * ordered strongest to weakest. Rendered as a chip beside every external
 * program PwrAgent runs but does not ship.
 *
 * `adhoc` is deliberately not a warning: a Homebrew bottle is relinked at
 * install, which invalidates any upstream signature, so ad-hoc is the
 * overwhelmingly common state of a developer machine's `git`. A chip that
 * cried wolf there would teach operators to ignore the chip.
 */
export type DesktopCodeSignatureTrust =
  /** Signed by the platform vendor itself (macOS `Software Signing`). */
  | "platform"
  /** Developer ID signed and accepted by Apple's notary service. */
  | "notarized"
  /** A real publisher signature: Developer ID, or a valid Authenticode chain. */
  | "publisher"
  /** Signed with no identity — integrity only, no origin. */
  | "adhoc"
  /** No signature at all. */
  | "unsigned"
  /** A signature exists but does not verify. */
  | "invalid"
  /** The probe could not classify the file (spawn failed, timed out). */
  | "unknown"
  /** The platform has no code-signing system to report (Linux). */
  | "unsupported";

export type DesktopCodeSignature = {
  /** Absolute path the signature was read from. */
  path: string;
  trust: DesktopCodeSignatureTrust;
  /**
   * Who signed it, when the platform names them — the macOS leaf authority
   * ("Developer ID Application: Microsoft Corporation (UBF8T346G9)") or the
   * Authenticode signer's common name. Shown on hover, never in the chip.
   */
  signer?: string;
  /** macOS Team Identifier, when the signature carries one. */
  teamId?: string;
  /** Why the probe produced `unknown` or `invalid`, for the hover title. */
  detail?: string;
};

export type InspectCodeSignaturesRequest = {
  paths: string[];
};

export type InspectCodeSignaturesResponse = {
  signatures: DesktopCodeSignature[];
};

export type DesktopConfigDomainKey =
  | "general"
  | "onboarding"
  | "experimental"
  | "messaging"
  | "federation"
  | "models"
  | "research"
  | "providers"
  | "applications"
  | "git"
  | "updates"
  | "worktrees"
  | "ui"
  | "integratedTerminal"
  | "network"
  | "observability"
  | "factory"
  | "imageUploads"
  | "apiKeys";

export type DesktopSettingsConfigUpdate = {
  version: number;
  configRevision: string;
  changedDomains: readonly DesktopConfigDomainKey[];
  normalizedPatch: DesktopSettingsConfigPatch;
  scheduledProviderRefreshes: readonly string[];
};

/** Main-to-renderer notification that the normalized in-memory config store
 * advanced. The renderer re-reads the cache-backed Settings projection; the
 * notification itself carries no secrets and grants no discovery authority. */
export type DesktopSettingsRuntimeChangedEvent = {
  version: number;
  configRevision: string;
  changedDomains: readonly DesktopConfigDomainKey[];
};

export type DesktopSettingsWriteResponse = {
  update: DesktopSettingsConfigUpdate;
  snapshot: DesktopSettingsSnapshot;
};

export type DesktopSettingsSecretWriteResponse = {
  secret: DesktopSettingsSecretName;
  state: DesktopSettingsSecretState;
};

export type DesktopPwrAgentProfileSummary = {
  name: string;
  displayName?: string;
  lastUsed?: string;
  active: boolean;
  default: boolean;
  profileDir: string;
  canDelete: boolean;
  codexProfile: DesktopCodexAuthProfileCandidate;
  /**
   * Whether the Profiles menu lists this profile. A hidden profile keeps its
   * data and its place in the order, and still opens from Settings →
   * Profiles and the CLI; it only gives up its menu row and shortcut.
   */
  showInMenu: boolean;
  /**
   * Set to `true` when a shown, non-active, non-default profile outside the
   * menu recency window currently holds a live runtime heartbeat so it stays
   * in the top-level Profiles menu. Omitted when the profile is already
   * primary or hidden and no liveness probe was needed.
   */
  running?: boolean;
};

export type ListDesktopPwrAgentProfilesResponse = {
  activeProfile: string;
  defaultProfile: string;
  /** In the operator's order: creation order until they reorder it. */
  profiles: DesktopPwrAgentProfileSummary[];
};

export type ReorderDesktopPwrAgentProfilesRequest = {
  /**
   * Every listed profile name, in the new order. A list that does not name
   * exactly the current set of profiles is refused as stale.
   */
  order: string[];
};

export type ReorderDesktopPwrAgentProfilesResponse = {
  order: string[];
};

export type SetDesktopPwrAgentProfileMenuVisibilityRequest = {
  profile: string;
  showInMenu: boolean;
};

export type SetDesktopPwrAgentProfileMenuVisibilityResponse = {
  profile: string;
  showInMenu: boolean;
};

export type OpenDesktopPwrAgentProfileRequest = {
  profile: string;
};

export type OpenDesktopPwrAgentProfileResponse = {
  opened: boolean;
  profile: string;
  reason?: "active" | "focused";
};

export type CreateDesktopPwrAgentProfileRequest = {
  profile: string;
  /**
   * When `true`, seed `[onboarding] completed = true` +
   * `completed_source = "wizard"` into the newly-created profile's
   * `config.toml`. The first-run wizard uses this when provisioning
   * paired profiles so the operator doesn't get re-onboarded the
   * moment they switch into the freshly-created profile — they just
   * went through the wizard to *create* it.
   *
   * Default: false (current behavior — new profiles start ungated
   * and the wizard auto-fires on their first open per #500).
   */
  seedOnboardingCompleted?: boolean;
  /**
   * Project folders the operator checked on Get started. The new profile
   * registers each one as a sidebar directory the first time it starts,
   * through the same path as adding a folder by hand. Get started runs in
   * the throwaway bootstrap profile, so it cannot register them itself.
   */
  seedProjectPaths?: string[];
};

export type CreateDesktopPwrAgentProfileResponse = {
  profile: string;
  profileDir: string;
  created: boolean;
};

export type SetDefaultDesktopPwrAgentProfileRequest = {
  profile: string;
};

export type SetDefaultDesktopPwrAgentProfileResponse = {
  profile: string;
};

/**
 * Graduate ONLY THE CONFIG of the bootstrap profile (`.bootstrap/`)
 * into a real profile — the `config.toml` payload (theme, density,
 * messaging acknowledgment, etc) plus the registry's
 * `default_profile` pointer.
 *
 * **Does NOT graduate secrets.** The wizard buffers secrets in
 * renderer memory and graduates them via the separate
 * `writeSecretsToProfile` IPC. This IPC's name is intentionally
 * scoped (`Config`, not just `Bootstrap`) so a future caller can't
 * accidentally graduate config and lose secrets by calling only
 * this primitive. The wizard's Finish path calls
 * `writeSecretsToProfile` THEN `graduateBootstrapConfigToProfile`
 * in that order; reverse it and secrets land in `.bootstrap/`
 * before it gets reaped.
 *
 * **Does NOT close the bootstrap window or open a new window for the
 * target profile** — the caller still does that via
 * `openPwrAgentProfile`. Splitting those responsibilities keeps
 * the IPC purely about data graduation.
 *
 * Semantics:
 *   - When the main process is NOT in bootstrap mode, this is a
 *     no-op (`graduated: false`, `reason: "not-bootstrap-mode"`).
 *     The wizard can safely call it unconditionally on Finish.
 *   - When in bootstrap mode: copy the bootstrap profile's
 *     `config.toml` into `<targetProfile>/config.toml` (replacing
 *     bootstrap-only fields like `onboarding.completed`), set
 *     `profiles.toml::default_profile = targetProfile`, and mark
 *     the `.bootstrap/` dir for cleanup on the next boot.
 */
/**
 * Write one or more secrets to a specific profile's keychain. Used by
 * the onboarding wizard's Finish path in bootstrap mode: the wizard
 * collects messaging tokens in renderer memory (it
 * doesn't write to the bootstrap profile's keychain — those values
 * would be stranded on `.bootstrap/state.db` and never reach the
 * operator's chosen real profile), and at graduation it writes the
 * buffered values to each created profile's keychain via this IPC.
 *
 * Multiple-profile mode supports per-profile messaging credentials. The
 * caller invokes this IPC once per profile.
 */
export type WriteDesktopSecretsToProfileRequest = {
  /** Target PwrAgent profile name. Must exist (the wizard creates it
   *  before calling this IPC) and pass `isValidProfileName`. */
  profile: string;
  /** Secrets to write. Empty-string values are treated as "delete the
   *  secret" so the same payload can clear stale entries on Replay. */
  secrets: Record<string, string>;
};

export type WriteDesktopSecretsToProfileResponse = {
  profile: string;
  /** Names that were actually written / cleared (skips empty noop
   *  inputs for unknown secret names). Useful for telemetry. */
  written: string[];
};

/**
 * Boot info surfaced from the main process to the renderer so the
 * onboarding wizard can adjust its entry point. Returned by the
 * `getBootInfo` IPC. The `mode` distinguishes "the operator's
 * existing profile" from "the throwaway .bootstrap/ session"; the
 * optional `requestedProfileName` is populated when the boot
 * decision was `missing-named-profile` (CLI/env named a non-existent
 * profile) — the wizard surfaces it as "PwrAgent doesn't know `foo`
 * yet. Set it up, or quit?".
 */
/**
 * Wait for another PwrAgent process to be alive on a target profile.
 *
 * Used by the onboarding wizard's Finish path: after spawning the
 * new profile's Electron via `openPwrAgentProfile`, the wizard
 * polls this IPC until the spawned process writes its first runtime
 * heartbeat marker — proving its app state initialized and its
 * renderer mounted. Only then does the wizard call `quitApp` to
 * close the bootstrap window. Critical for dev mode, where the
 * parent `electron-vite` process kills the Vite dev server when
 * the bootstrap Electron exits; waiting lets the new process load
 * its renderer assets first.
 */
export type WaitForDesktopProfileAliveRequest = {
  profile: string;
  /** Maximum wait, in ms. Defaults to 10_000 in the handler.
   *  Caller should set it tight enough that a UI hang doesn't
   *  feel broken (the wizard's Done screen is showing). */
  timeoutMs?: number;
  /** When true, wait until the target profile's main window reports
   *  that its renderer is ready, avoiding any blind post-heartbeat sleep. */
  waitForRendererReady?: boolean;
};

export type WaitForDesktopProfileAliveResponse = {
  profile: string;
  alive: boolean;
  /** True when the target profile's runtime marker confirmed that its
   *  main window became visible / finished loading. */
  rendererReady?: boolean;
  /** How long we waited before the marker showed up (or the
   *  timeout fired). For telemetry / debugging only. */
  waitedMs: number;
};

export type DesktopBootInfo = {
  mode: "active-profile" | "bootstrap";
  /** Boot decision kind, mirrored to the renderer so the wizard can
   *  pick the right entry mode without rebuilding the decision
   *  tree client-side. */
  decisionKind:
    | "open"
    | "missing-named-profile"
    | "missing-default-profile"
    | "no-profile-configured";
  /** Populated when `decisionKind === "missing-named-profile"`. Echoes
   *  the name from `--profile=foo` or `PWRAGENT_PROFILE=foo` so the
   *  wizard can pre-populate the naming step. */
  requestedProfileName?: string;
  /** Populated for `missing-default-profile` only — the name the
   *  registry pointed at that no longer exists on disk. */
  configuredDefaultName?: string;
  /** Populated in `active-profile` mode — the profile this renderer
   *  is bound to. Used by the wizard's Finish path to graduate
   *  buffered messaging credentials to the right
   *  target profile when the operator picks Shared mode or runs
   *  via Help → Replay Onboarding. Bootstrap mode leaves it
   *  undefined; the wizard graduates per-profile through the
   *  Multiple/Isolated path instead. */
  activeProfileName?: string;
};

export type GraduateDesktopBootstrapConfigToProfileRequest = {
  targetProfile: string;
};

export type GraduateDesktopBootstrapConfigToProfileResponse = {
  graduated: boolean;
  /** Populated when `graduated === false` to explain why. The wizard
   *  uses this to log diagnostics; operator-facing UI just ignores
   *  it (a no-op graduation is always recoverable). */
  reason?: "not-bootstrap-mode" | "no-bootstrap-config";
  targetProfile: string;
};

export type ActivateGraduatedBootstrapProfileRequest = {
  profile: string;
};

export type ActivateGraduatedBootstrapProfileResponse = {
  profile: string;
  /**
   * - `activated`: bootstrap graduated in-process into `profile` and the main
   *   window is reloading directly into the active profile.
   * - `focused-existing`: another live PwrAgent instance already owns
   *   `profile` and was asked to focus its window.
   * - `not-bootstrap-mode`: the process is already running an active profile.
   */
  status: "activated" | "focused-existing" | "not-bootstrap-mode";
};

export type DeleteDesktopPwrAgentProfileRequest = {
  profile: string;
};

export type DeleteDesktopPwrAgentProfileResponse = {
  deleted: boolean;
  movedToTrash?: boolean;
  profile: string;
};

export type SetDesktopPwrAgentProfileCodexProfileRequest = {
  profile: string;
  codexProfile: string;
};

export type SetDesktopPwrAgentProfileCodexProfileResponse = {
  profile: string;
  codexProfile: string;
};

export type OpenDesktopApplicationRequest = {
  applicationId: string;
  federationTarget?: FederationTarget;
  kind: DesktopApplicationKind;
  targetPath: string;
  targetLine?: number;
  targetColumn?: number;
};

export type OpenDesktopApplicationResponse = {
  opened: true;
};

export type PeerApplicationWorkspaceRequest = {
  federationTarget: FederationRemoteTarget;
  targetPath: string;
};

export type ReadDesktopApplicationsRequest = {
  federationTarget?: FederationTarget;
};

export type ReadDesktopApplicationsResponse = {
  applications: DesktopApplicationsSnapshot;
};

/**
 * Open a filesystem path with the OS default handler (`shell.openPath`). The
 * fallback for "open this edited file" when no editor application is
 * configured/available. `opened` is false with an `error` message when the OS
 * could not open it.
 */
export type OpenPathRequest = {
  path: string;
};

export type OpenPathResponse = {
  opened: boolean;
  error?: string;
  /** Set when nothing exists at the path, so callers need not parse `error`. */
  missing?: true;
};

/** Only the saving window can reveal this copy. The destination stays in main. */
export type SavedMarkdownCopy = { id: string; name: string };

export type SaveMarkdownCopyRequest = {
  name: string;
  content: string;
};

export type ReadMarkdownFileRequest = {
  path: string;
  /** Automatic inline reads require an owning thread and bounded HTML. */
  inlineVisualization?: boolean;
  visualizationMessageId?: string;
  visualizationTurnId?: string;
  federationTarget?: FederationTarget;
  thread?: { backend: AppServerBackendKind; threadId: string };
};

export type ReadMarkdownFileResponse = {
  visualizationSource?: "saved" | "current";
  path: string;
  content?: string;
  error?: string;
  /**
   * The file is the thread's own work: in one of its directories or its
   * agent's scratchpad. An HTML preview runs such a page's scripts by
   * default. Set only for a local HTML file read for a thread.
   */
  threadWorkspace?: boolean;
};

/**
 * Files an HTML preview references by relative path (images, stylesheets,
 * fonts, scripts, media). Each ref resolves against the HTML file's own
 * folder and must stay inside it.
 */
export type ReadHtmlPreviewAssetsRequest = {
  path: string;
  refs: string[];
  thread?: ReadMarkdownFileRequest["thread"];
  federationTarget?: FederationTarget;
};

export type HtmlPreviewAsset = {
  ref: string;
  /** A `data:` URL: the frame has no other way to load a local file. */
  dataUrl: string;
};

export type HtmlPreviewSkippedAsset = {
  ref: string;
  reason: "missing" | "outside-folder" | "unsupported-type" | "too-large";
};

export type ReadHtmlPreviewAssetsResponse = {
  assets: HtmlPreviewAsset[];
  skipped: HtmlPreviewSkippedAsset[];
  /** Set when no asset could be read at all, such as a peer's file. */
  error?: string;
};

/** Stat inline-code references on the filesystem that owns the thread. */
export type ResolveTranscriptFilesRequest = {
  references: string[];
  thread?: ReadMarkdownFileRequest["thread"];
  projectPath?: string;
  federationTarget?: FederationTarget;
};

export type ResolvedTranscriptFile = {
  reference: string;
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
  previewable: boolean;
};

export type ResolveTranscriptFilesResponse = {
  unavailable?: { reason: "disabled" | "unsupported" | "offline" | "unavailable"; owner?: string };
  files: ResolvedTranscriptFile[];
};

export type MarkdownFileViewerFile = {
  path: string;
  label: string;
  /**
   * Set when the opener already knows the file is a PDF, such as a sent PDF
   * retained under a name without `.pdf`. The viewer still reads it only
   * through the retained-PDF read, which checks the bytes.
   */
  viewerKind?: "pdf";
  /** Artifact metadata when this file is a reviewable thread artifact. */
  artifact?: ThreadArtifactDocument;
  line?: number;
  endLine?: number;
  column?: number;
};

export type MarkdownFileViewerContext = {
  federationTarget?: FederationTarget;
  thread?: ReadMarkdownFileRequest["thread"];
  key: string;
  title: string;
  threadTitle?: string;
  projectPath?: string;
  directoryPaths?: string[];
};

export type OpenMarkdownFileViewerRequest = {
  context: MarkdownFileViewerContext;
  file: MarkdownFileViewerFile;
  /** Additional files to seed into the viewer sidebar (e.g. sibling thread artifacts). */
  files?: MarkdownFileViewerFile[];
  /** Enables the artifact reviewer chrome (inline section comments, approve, send feedback). */
  artifactReview?: boolean;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
};

export type OpenMarkdownFileViewerResponse = {
  opened: true;
};

export type MarkdownFileViewerSnapshot = {
  context: MarkdownFileViewerContext;
  files: MarkdownFileViewerFile[];
  selectedPath: string;
  artifactReview?: boolean;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
  /** Advances on each explicit open, including when the selected path is unchanged. */
  openSequence?: number;
};

export type ReadMarkdownFileViewerSnapshotRequest = {
  contextKey: string;
};

export type ReadMarkdownFileViewerSnapshotResponse = {
  snapshot?: MarkdownFileViewerSnapshot;
};

export function isDesktopChatReplyComposer(
  value: string,
): value is DesktopChatReplyComposer {
  return DESKTOP_CHAT_REPLY_COMPOSERS.includes(
    value as DesktopChatReplyComposer,
  );
}

export function isDesktopWorktreeStorageLocation(
  value: string,
): value is DesktopWorktreeStorageLocation {
  return DESKTOP_WORKTREE_STORAGE_LOCATIONS.includes(
    value as DesktopWorktreeStorageLocation,
  );
}

export function isDesktopUpdateChannel(
  value: string,
): value is DesktopUpdateChannel {
  return DESKTOP_UPDATE_CHANNELS.includes(value as DesktopUpdateChannel);
}

/**
 * Read a persisted update channel from an unvalidated source — a TOML scalar,
 * a JSON field on disk. One parser for both, so a channel that stops being
 * accepted stops being accepted everywhere at once.
 */
export function parseDesktopUpdateChannel(
  value: unknown,
): DesktopUpdateChannel | undefined {
  return typeof value === "string" && isDesktopUpdateChannel(value)
    ? value
    : undefined;
}

export function isDesktopUpdateTrain(
  value: string,
): value is DesktopUpdateTrain {
  return DESKTOP_UPDATE_TRAINS.includes(value as DesktopUpdateTrain);
}

export function isDesktopAppearanceTheme(
  value: string,
): value is DesktopAppearanceTheme {
  return DESKTOP_APPEARANCE_THEMES.includes(value as DesktopAppearanceTheme);
}

export function isDesktopDarkTheme(value: string): value is DesktopDarkTheme {
  return DESKTOP_DARK_THEMES.includes(value as DesktopDarkTheme);
}

export function isDesktopLightTheme(value: string): value is DesktopLightTheme {
  return DESKTOP_LIGHT_THEMES.includes(value as DesktopLightTheme);
}

export function isDesktopAppearanceDensity(
  value: string,
): value is DesktopAppearanceDensity {
  return DESKTOP_APPEARANCE_DENSITIES.includes(
    value as DesktopAppearanceDensity,
  );
}

export function isDesktopTextSize(value: string): value is DesktopTextSize {
  return DESKTOP_TEXT_SIZES.includes(value as DesktopTextSize);
}

export function isDesktopFontWeight(value: string): value is DesktopFontWeight {
  return DESKTOP_FONT_WEIGHTS.includes(value as DesktopFontWeight);
}

export function isDesktopContextMoonStyle(
  value: string,
): value is DesktopContextMoonStyle {
  return DESKTOP_CONTEXT_MOON_STYLES.includes(value as DesktopContextMoonStyle);
}

export function isDesktopFollowUpBehavior(
  value: string,
): value is DesktopFollowUpBehavior {
  return DESKTOP_FOLLOW_UP_BEHAVIORS.includes(value as DesktopFollowUpBehavior);
}

export function isDesktopTerminalDock(
  value: string,
): value is DesktopTerminalDock {
  return DESKTOP_TERMINAL_DOCKS.includes(value as DesktopTerminalDock);
}

export function isDesktopIntegratedTerminalWindowsShell(
  value: string,
): value is DesktopIntegratedTerminalWindowsShell {
  return DESKTOP_INTEGRATED_TERMINAL_WINDOWS_SHELLS.includes(
    value as DesktopIntegratedTerminalWindowsShell,
  );
}

export function isDesktopCodexProfileModel(
  value: string,
): value is DesktopCodexProfileModel {
  return DESKTOP_CODEX_PROFILE_MODELS.includes(
    value as DesktopCodexProfileModel,
  );
}

export function isDesktopHotCpuProfileStartDelayMs(
  value: number,
): value is DesktopHotCpuProfileStartDelayMs {
  return DESKTOP_HOT_CPU_PROFILE_START_DELAYS_MS.includes(
    value as DesktopHotCpuProfileStartDelayMs,
  );
}

export function isDesktopHotCpuProfileTriggerMode(
  value: string,
): value is DesktopHotCpuProfileTriggerMode {
  return DESKTOP_HOT_CPU_PROFILE_TRIGGER_MODES.includes(
    value as DesktopHotCpuProfileTriggerMode,
  );
}

export function isDesktopFederationMode(
  value: string,
): value is DesktopFederationMode {
  return DESKTOP_FEDERATION_MODES.includes(value as DesktopFederationMode);
}

/**
 * Credential-test surface — drives the per-credential "Test" buttons
 * on the Settings → Messaging and Settings → Models panels. Each kind
 * maps to a distinct main-process probe:
 *
 * - `telegram`  → HTTP GET https://api.telegram.org/bot<TOKEN>/getMe
 * - `discord`   → HTTP GET https://discord.com/api/v10/users/@me
 * - `codex`     → spawn `<resolved-path> --version`
 * - `claude`    → resolve Claude Code, then read `claude auth status`
 * - `mattermost` → GET <serverUrl>/api/v4/users/me with bot token
 * - `slack`     → Slack Web API `auth.test` plus Socket Mode `apps.connections.open`
 */
export const SETTINGS_CREDENTIAL_TEST_KINDS = [
  "telegram",
  "discord",
  "codex",
  "claude",
  "mattermost",
  "slack",
  "feishu",
  "line",
  "decision-local",
  "decision-jev",
  "embeddings",
] as const;

export type SettingsCredentialTestKind =
  (typeof SETTINGS_CREDENTIAL_TEST_KINDS)[number];

export type SettingsCredentialTestStatus =
  /** Probe ran cleanly. */
  | "ok"
  /** Probe ran but reported a failure (auth rejected, timeout, etc.). */
  | "failed"
  /** Required credential / path is not configured. No probe was attempted. */
  | "unset";

export type SettingsCredentialTestResult = {
  kind: SettingsCredentialTestKind;
  status: SettingsCredentialTestStatus;
  /** Wall-clock ms when the test finished. */
  testedAt: number;
  /** Saved configuration used by the probe, when the probe has one. */
  configurationId?: string;
  /** Round-trip duration in ms (subprocess wall-clock or HTTP). */
  durationMs: number;
  /** Identity returned by the probe — bot username, account name, etc.
   *  Always already-public information; never a secret. */
  account?: string;
  /** Short human-readable detail to show under the row title.
   *  e.g. the version string reported by codex. */
  detail?: string;
  /** Failure detail when `status === "failed"`. Truncated by the
   *  tester to ~240 chars so we never surface a giant stack trace. */
  errorMessage?: string;
};

export type SettingsCredentialTestRequest = {
  kind: SettingsCredentialTestKind;
  /** Bind a probe to the settings the operator saw when requesting it. */
  configurationId?: string;
};

export type LineRichMenuSetupRequest =
  | { action: "check" }
  | { action: "install" | "remove"; accountId: string };

export type LineRichMenuSetupResponse =
  | { kind: "unconfigured" }
  | { kind: "error"; reason: "busy" | "changed" | "recovery-required" | "request-failed" | "rolled-back" }
  | ({ accountId: string; preview: string; version: string; cleanupRequired: boolean } & (
    | { kind: "available" }
    | { kind: "installed"; revision: string; updateAvailable: boolean }
    | { kind: "blocked"; reason: "administrator" | "different-menu" }
  ));

/** Prepare the current Slack manifest for a new or existing app. */
export type SlackCreateAppRequest = {
  /** When true (default), also open the URL via the OS browser. */
  open?: boolean;
  /** Create a new app from the manifest, or open Slack Apps to update one. */
  mode?: "create" | "update";
  /**
   * The operator's chosen app name, for both manifest name fields. Without
   * one the manifest keeps the plain `PwrAgent` it always had.
   */
  appName?: string;
};

export type OpenSlackAppSettingsResponse = {
  url: string;
  /** False when no app-level token names the app, so Slack's app list opened. */
  appSpecific: boolean;
};

export type OpenSlackAppMessagesResponse = {
  url: string;
  /** False when Slack did not name the bot's workspace, so Slack may ask. */
  workspaceKnown: boolean;
  /** True when Slack's desktop app took a `slack:` link; false for the browser. */
  desktopApp: boolean;
};

export type SlackCreateAppResponse = {
  url: string;
  oversized: boolean;
  /** Raw official manifest JSON. Present so an oversized URL can still be pasted. */
  manifestJson: string;
  opened: boolean;
};

/**
 * Permissions PwrAgent commonly needs to post rich replies and turn a
 * user-selected Discord message into a public thread.
 */
export const DISCORD_THREAD_REPLY_PERMISSIONS = [
  {
    id: "view_channel",
    label: "View Channel",
  },
  {
    id: "send_messages",
    label: "Send Messages",
  },
  {
    id: "embed_links",
    label: "Embed Links",
  },
  {
    id: "attach_files",
    label: "Attach Files",
  },
  {
    id: "read_message_history",
    label: "Read Message History",
  },
  {
    id: "create_public_threads",
    label: "Create Public Threads",
  },
  {
    id: "send_messages_in_threads",
    label: "Send Messages in Threads",
  },
] as const;

export type DiscordThreadReplyPermissionId =
  (typeof DISCORD_THREAD_REPLY_PERMISSIONS)[number]["id"];

export type DiscordThreadPermissionStatus = "ok" | "failed" | "unset";

export type ListDiscordThreadPermissionChannelsRequest = {
  guildId: string;
};

export type ListDiscordThreadPermissionChannelsResponse = {
  channels: Array<{
    categoryName?: string;
    id: string;
    kind: "announcement" | "text";
    name: string;
  }>;
  errorMessage?: string;
  guildId: string;
  guildName?: string;
  status: DiscordThreadPermissionStatus;
};

export type InspectDiscordThreadPermissionsRequest = {
  channelId: string;
  guildId: string;
};

export type InspectDiscordThreadPermissionsResponse = {
  botId?: string;
  channelId: string;
  checkedAt: number;
  durationMs: number;
  errorMessage?: string;
  guildId: string;
  permissions: Array<{
    granted: boolean;
    id: DiscordThreadReplyPermissionId;
    label: string;
  }>;
  status: DiscordThreadPermissionStatus;
};

/**
 * Open an OAuth authorization request that includes PwrAgent's suggested
 * least-privilege Discord permissions. Discord still requires an administrator
 * to approve the request.
 */
export type OpenDiscordThreadPermissionRequest = {
  guildId?: string;
  /** When false, return the URL without opening it. */
  open?: boolean;
};

export type OpenDiscordThreadPermissionResponse = {
  opened: boolean;
  url: string;
};
