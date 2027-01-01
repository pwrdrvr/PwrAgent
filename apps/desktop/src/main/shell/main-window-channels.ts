import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { DICTATION_EVENT_CHANNEL } from "../../shared/audio-transcription";
import { HTML_PREVIEW_NAVIGATION_CHANNEL } from "../../shared/html-preview";
import {
  AGENT_EVENT_CHANNEL,
  AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
  APP_LOG_ENTRY_EVENT_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
  CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  FACTORY_SELECT_DREAMING_CHANNEL,
  FACTORY_SETTINGS_RESTORE_READY_CHANNEL,
  AUTOMATIONS_OPEN_CHANNEL,
  FACTORY_UI_COMMAND_CHANNEL,
  FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL,
  FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  FEDERATION_PAIRING_EVENT_CHANNEL,
  GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  INTEGRATED_TERMINAL_ERROR_CHANNEL,
  INTEGRATED_TERMINAL_EXIT_CHANNEL,
  INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  KEYBINDINGS_CHANGED_CHANNEL,
  MAIN_PROCESS_ERROR_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
  MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
  MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
  MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  RESEARCH_WINDOW_SELECT_EVENT_CHANNEL,
  RESOURCE_CHECKOUTS_CHANGED_CHANNEL,
  RESOURCE_CHECKOUTS_FOCUS_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL,
  STAR_MAP_COMMAND_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL,
  THREAD_SEARCH_PROGRESS_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL,
  TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL,
  TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL,
  USAGE_ACTIVITY_FOCUS_PROVIDER_EVENT_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  WINDOW_FOCUS_SYNC_CHANNEL,
  WINDOW_FRAME_SYNC_CHANNEL,
  WINDOW_FULLSCREEN_SYNC_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  WINDOW_OPEN_MAIN_VIEW_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  WINDOW_REPLAY_ONBOARDING_CHANNEL,
  WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
  WINDOW_UNDO_THREAD_ACTION_CHANNEL,
} from "../../shared/ipc";
import { NATIVE_VOICE_EVENT_CHANNEL } from "../../shared/native-voice";
import { PASTE_WITHOUT_FORMATTING_CHANNEL } from "../../shared/plain-text-paste";
import { STORAGE_MAINTENANCE_EVENT } from "../../shared/storage-maintenance";

/**
 * Delivery scope of a main-window push channel (`Main -> Renderer`):
 *
 * - `"local_only"`: describes or acts on this machine / local profile only.
 *   Never subscribed by a Federation remote viewer window and filtered out by
 *   `window-channels.ts` as defense-in-depth.
 * - `"viewer_scoped"`: subscribed by both local main windows and remote viewer
 *   windows; each broadcaster filters or routes events per `federationTarget`.
 * - `"shared"`: applies identically to every main window (local and viewer).
 */
export type MainWindowEventChannelScope =
  | "local_only"
  | "viewer_scoped"
  | "shared";

/**
 * Delivery scope of push channels not subscribed through `mainWindowEventChannels`:
 *
 * - `"auxiliary_window"`: subscribed only by dedicated auxiliary BrowserWindows.
 * - `"per_window_direct"`: sent directly to a single owning/requesting WebContents.
 */
export type NonMainWindowPushChannelScope =
  | "auxiliary_window"
  | "per_window_direct";

export type DesktopPushChannelScope =
  | MainWindowEventChannelScope
  | NonMainWindowPushChannelScope;

/**
 * Compile-time exhaustive scope policy for every push channel subscribed by
 * the main window. Adding a new main-window push channel requires choosing an
 * explicit scope instead of silently inheriting remote-viewer delivery.
 */
export const MAIN_WINDOW_EVENT_CHANNEL_SCOPES = {
  // This machine's desktop app updater; remote viewer windows must neither
  // receive update broadcasts nor trigger a local restart.
  [APP_UPDATE_STATUS_EVENT_CHANNEL]: "local_only",
  [APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL]: "local_only",
  [APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL]: "local_only",
  // Whether this machine runs scheduled automations; a viewer's owner decides
  // that for itself.
  [AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL]: "local_only",
  // This machine's bundled Git LFS advisory and GitHub CLI / polling health notices.
  [BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL]: "local_only",
  [GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL]: "local_only",
  [GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL]: "local_only",
  [GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL]: "local_only",
  // This machine's Codex process, updater, and quiet-restart gate.
  [CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL]: "local_only",
  [CODEX_USER_UPDATE_EVENT_CHANNEL]: "local_only",
  [RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL]: "local_only",
  // Local Settings diagnostics captures and CPU profiler notices.
  [DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL]: "local_only",
  [HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL]: "local_only",
  [HOT_CPU_POST_CAP_EVENT_CHANNEL]: "local_only",
  [HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL]: "local_only",
  // Local main-process uncaught exceptions and disk-full errors.
  [MAIN_PROCESS_ERROR_EVENT_CHANNEL]: "local_only",
  // Moving this machine's threads elsewhere: only its own windows run it.
  [FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL]: "local_only",
  [WINDOW_OPEN_EVACUATION_CHANNEL]: "local_only",
  // Local short-code pairing sessions and claim progress belong strictly to
  // this machine's own main windows; remote viewers must never see open codes.
  [FEDERATION_PAIRING_EVENT_CHANNEL]: "local_only",
  [FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL]: "local_only",
  [FEDERATION_PAIRING_DEEP_LINK_CHANNEL]: "local_only",
  // Managed runtime downloads (Codex, Antigravity, Grok, Git) and launchpad
  // installers run on this machine only.
  [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL]: "local_only",
  [PWRSUITE_INSTALLER_EVENT_CHANNEL]: "local_only",
  // This machine's MCP connections and provider-catalog refreshes.
  [MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL]: "local_only",
  [PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL]: "local_only",
  // This machine's messaging adapter health, pairing, and inbound preview.
  [MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL]: "local_only",
  [MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL]: "local_only",
  [MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL]: "local_only",
  // Local disk project directory registrations and PR auto-dispatch budget.
  [NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL]: "local_only",
  [PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL]: "local_only",
  // Local profile research, archive sweep, and thread maintenance.
  [RESEARCH_CHANGED_EVENT_CHANNEL]: "local_only",
  [THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL]: "local_only",
  [THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL]: "local_only",
  [WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL]: "local_only",
  // Local-only app-menu surfaces (Settings, Onboarding, local New Thread).
  // Opening a remote viewer with an initial new thread sends directly to that
  // window's webContents in `federation-window.ts` rather than via broadcast.
  [WINDOW_OPEN_NEW_THREAD_CHANNEL]: "local_only",
  [WINDOW_OPEN_SETTINGS_CHANNEL]: "local_only",
  [WINDOW_REPLAY_ONBOARDING_CHANNEL]: "local_only",

  // Viewer-scoped: each broadcaster filters or routes per window target.
  [AGENT_EVENT_CHANNEL]: "viewer_scoped",
  [CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL]: "viewer_scoped",
  [INTEGRATED_TERMINAL_REVEAL_CHANNEL]: "viewer_scoped",
  [INTEGRATED_TERMINAL_SESSIONS_CHANNEL]: "viewer_scoped",
  [OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL]: "viewer_scoped",
  [SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL]: "viewer_scoped",
  [THREAD_TODOS_CHANGED_EVENT_CHANNEL]: "viewer_scoped",
  [THREAD_TODOS_DELTA_EVENT_CHANNEL]: "viewer_scoped",
  [WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL]: "viewer_scoped",
  [WINDOW_OPEN_MAIN_VIEW_CHANNEL]: "viewer_scoped",
  [WINDOW_SHOW_THREAD_CHANNEL]: "viewer_scoped",

  // Shared: applies identically across local and remote viewer main windows.
  [AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL]: "shared",
  [APPEARANCE_CHANGED_EVENT_CHANNEL]: "shared",
  [KEYBINDINGS_CHANGED_CHANNEL]: "shared",
  [MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL]: "shared",
  [SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL]: "shared",
} as const satisfies Record<string, MainWindowEventChannelScope>;

/**
 * Scope classification for every preload `ipcRenderer.on` push channel outside
 * `MAIN_WINDOW_EVENT_CHANNEL_SCOPES`. Kept exhaustive by policy matrix tests so
 * newly added push channels cannot escape classification.
 */
export const NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES = {
  [APP_LOG_ENTRY_EVENT_CHANNEL]: "auxiliary_window",
  [FACTORY_SELECT_DREAMING_CHANNEL]: "auxiliary_window",
  [FACTORY_SETTINGS_RESTORE_READY_CHANNEL]: "auxiliary_window",
  [AUTOMATIONS_OPEN_CHANNEL]: "auxiliary_window",
  [FACTORY_UI_COMMAND_CHANNEL]: "auxiliary_window",
  [MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL]: "auxiliary_window",
  [RESEARCH_WINDOW_SELECT_EVENT_CHANNEL]: "auxiliary_window",
  [RESOURCE_CHECKOUTS_CHANGED_CHANNEL]: "auxiliary_window",
  [RESOURCE_CHECKOUTS_FOCUS_CHANNEL]: "auxiliary_window",
  [STAR_MAP_COMMAND_CHANNEL]: "auxiliary_window",
  [STORAGE_MAINTENANCE_EVENT]: "auxiliary_window",
  [TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL]: "auxiliary_window",
  [USAGE_ACTIVITY_FOCUS_PROVIDER_EVENT_CHANNEL]: "auxiliary_window",

  [DICTATION_EVENT_CHANNEL]: "per_window_direct",
  [FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL]: "per_window_direct",
  [FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL]: "per_window_direct",
  [FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL]: "per_window_direct",
  [HTML_PREVIEW_NAVIGATION_CHANNEL]: "per_window_direct",
  [INTEGRATED_TERMINAL_ERROR_CHANNEL]: "per_window_direct",
  [INTEGRATED_TERMINAL_EXIT_CHANNEL]: "per_window_direct",
  [INTEGRATED_TERMINAL_OUTPUT_CHANNEL]: "per_window_direct",
  [NATIVE_VOICE_EVENT_CHANNEL]: "per_window_direct",
  [PASTE_WITHOUT_FORMATTING_CHANNEL]: "per_window_direct",
  [THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL]: "per_window_direct",
  [THREAD_SEARCH_PROGRESS_CHANNEL]: "per_window_direct",
  [TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL]: "per_window_direct",
  [TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL]: "per_window_direct",
  [WINDOW_FOCUS_SYNC_CHANNEL]: "per_window_direct",
  [WINDOW_FRAME_SYNC_CHANNEL]: "per_window_direct",
  [WINDOW_FULLSCREEN_SYNC_CHANNEL]: "per_window_direct",
  [WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL]: "per_window_direct",
  [WINDOW_UNDO_THREAD_ACTION_CHANNEL]: "per_window_direct",
} as const satisfies Record<string, NonMainWindowPushChannelScope>;

export const DESKTOP_PUSH_CHANNEL_SCOPES = {
  ...MAIN_WINDOW_EVENT_CHANNEL_SCOPES,
  ...NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES,
} as const satisfies Record<string, DesktopPushChannelScope>;

export type MainWindowEventChannel = keyof typeof MAIN_WINDOW_EVENT_CHANNEL_SCOPES;

export type LocalOnlyMainWindowEventChannel = {
  [Channel in MainWindowEventChannel]:
    (typeof MAIN_WINDOW_EVENT_CHANNEL_SCOPES)[Channel] extends "local_only"
      ? Channel
      : never;
}[MainWindowEventChannel];

const MAIN_WINDOW_EVENT_CHANNEL_ENTRIES = Object.entries(
  MAIN_WINDOW_EVENT_CHANNEL_SCOPES,
) as Array<[MainWindowEventChannel, MainWindowEventChannelScope]>;

const LOCAL_MAIN_WINDOW_EVENT_CHANNELS: readonly MainWindowEventChannel[] =
  MAIN_WINDOW_EVENT_CHANNEL_ENTRIES.map(([channel]) => channel);

const REMOTE_VIEWER_MAIN_WINDOW_EVENT_CHANNELS: readonly MainWindowEventChannel[] =
  MAIN_WINDOW_EVENT_CHANNEL_ENTRIES
    .filter(([, scope]) => scope !== "local_only")
    .map(([channel]) => channel);

export function mainWindowEventChannelScope(
  channel: string,
): MainWindowEventChannelScope | undefined {
  return Object.prototype.hasOwnProperty.call(MAIN_WINDOW_EVENT_CHANNEL_SCOPES, channel)
    ? MAIN_WINDOW_EVENT_CHANNEL_SCOPES[channel as MainWindowEventChannel]
    : undefined;
}

export function isLocalOnlyMainWindowEventChannel(
  channel: string,
): channel is LocalOnlyMainWindowEventChannel {
  return mainWindowEventChannelScope(channel) === "local_only";
}

export function desktopPushChannelScope(
  channel: string,
): DesktopPushChannelScope | undefined {
  return Object.prototype.hasOwnProperty.call(DESKTOP_PUSH_CHANNEL_SCOPES, channel)
    ? DESKTOP_PUSH_CHANNEL_SCOPES[channel as keyof typeof DESKTOP_PUSH_CHANNEL_SCOPES]
    : undefined;
}

/**
 * The push channels a main window's renderer subscribes to. A federation
 * viewer hosts the same app shell, so it takes every `"viewer_scoped"` and
 * `"shared"` channel and never any `"local_only"` channel. See `window-channels.ts`.
 */
export function mainWindowEventChannels(
  federationTarget?: FederationRemoteTarget,
): MainWindowEventChannel[] {
  return federationTarget !== undefined
    ? [...REMOTE_VIEWER_MAIN_WINDOW_EVENT_CHANNELS]
    : [...LOCAL_MAIN_WINDOW_EVENT_CHANNELS];
}

/**
 * Push channels subscribed by the Factory auxiliary window: agent events
 * (including Factory review-coverage updates and Director Voice turns),
 * appearance theme updates, live Project to-dos changes, and runtime settings
 * updates (such as a custom worktree base directory).
 */
export const FACTORY_WINDOW_EVENT_CHANNELS = [
  AGENT_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
] as const;
