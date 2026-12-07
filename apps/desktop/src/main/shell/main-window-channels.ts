import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  AGENT_EVENT_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
  OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  KEYBINDINGS_CHANGED_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
  MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
  MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
  MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  WINDOW_OPEN_MAIN_VIEW_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  WINDOW_REPLAY_ONBOARDING_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
} from "../../shared/ipc";

/**
 * The push channels a main window's renderer subscribes to. A federation
 * viewer hosts the same app shell, so it takes the same list minus what
 * belongs to this machine. See `window-channels.ts`.
 */
export function mainWindowEventChannels(
  federationTarget?: FederationRemoteTarget,
): string[] {
  const viewer = federationTarget !== undefined;
  return [
    AGENT_EVENT_CHANNEL,
    APPEARANCE_CHANGED_EVENT_CHANNEL,
    DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
    GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
    GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
    // Local main windows receive CPU capture notices. Federation viewers
    // must not.
    ...(viewer ? [] : [
      HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
      HOT_CPU_POST_CAP_EVENT_CHANNEL,
      HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
    ]),
    // This machine's Codex process; a remote peer's window must not offer to
    // restart it.
    ...(viewer ? [] : [CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL]),
    // This machine's quiet-restart gate; a peer's window cannot open it.
    ...(viewer ? [] : [RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL]),
    ...(viewer ? [] : [THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL]),
    // Thread maintenance archives and removes this machine's checkouts only.
    ...(viewer ? [] : [THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL, WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL]),
    // To-dos and operator requests live on the owner, but a viewer lists the
    // owner's queue and must hear when it changes, or a question answered
    // from the viewer keeps its chip. Each broadcaster delivers a viewer
    // only its own owner's events.
    THREAD_TODOS_CHANGED_EVENT_CHANNEL,
    ...(viewer ? [] : [RESEARCH_CHANGED_EVENT_CHANNEL]),
    THREAD_TODOS_DELTA_EVENT_CHANNEL,
    OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
    // A peer's agent notices: every main window shows the notices of the
    // owners it can see.
    AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
    INTEGRATED_TERMINAL_REVEAL_CHANNEL,
    INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
    KEYBINDINGS_CHANGED_CHANNEL,
    // Managed runtime downloads (Codex, Antigravity, Grok, Git) run on this
    // machine only; remote viewer windows must not show their progress.
    ...(viewer ? [] : [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL]),
    // Moving this machine's threads elsewhere: only its own windows run it.
    ...(viewer ? [] : [FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL, WINDOW_OPEN_EVACUATION_CHANNEL]),
    // Updates this machine's Codex, so only its own windows hear about it.
    ...(viewer ? [] : [CODEX_USER_UPDATE_EVENT_CHANNEL]),
    // This machine's desktop app updater; remote viewer windows and auxiliary
    // windows must neither receive update broadcasts nor trigger a local restart.
    ...(viewer ? [] : [
      APP_UPDATE_STATUS_EVENT_CHANNEL,
      APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
    ]),
    MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
    MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
    MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
    MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
    NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
    PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
    PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
    // The launchpad tiles download installers onto this machine only.
    ...(viewer ? [] : [PWRSUITE_INSTALLER_EVENT_CHANNEL]),
    // This machine's MCP connections. A viewer's launchpad and Settings read
    // its owner's, which this machine does not announce.
    ...(viewer ? [] : [MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL]),
    // Whether this machine runs scheduled automations; a viewer's owner
    // decides that for itself.
    ...(viewer ? [] : [AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL]),
    SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
    WINDOW_OPEN_MAIN_VIEW_CHANNEL,
    WINDOW_OPEN_NEW_THREAD_CHANNEL,
    WINDOW_OPEN_SETTINGS_CHANNEL,
    WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
    WINDOW_REPLAY_ONBOARDING_CHANNEL,
    WINDOW_SHOW_THREAD_CHANNEL,
  ];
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
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
] as const;
