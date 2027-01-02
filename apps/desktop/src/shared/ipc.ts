export const FEDERATION_SERVICES_CHANNEL = "federation:services";
export const FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL = "federation:set-traffic-capture";
export const FEDERATION_RESET_ACTIVITY_CHANNEL = "federation:reset-activity";
export const FEDERATION_READ_ACTIVITY_CHANNEL = "federation:read-activity";
export const FEDERATION_SET_ENABLED_CHANNEL = "federation:set-enabled";
export const FEDERATION_OPEN_ACTIVITY_CHANNEL = "federation:open-activity";
export const FEDERATION_ACTIVITY_TOPMOST_CHANNEL = "federation:activity-topmost";
export const APP_SERVER_LIST_THREADS_CHANNEL = "app-server:list-threads";
export const THREAD_SEARCH_CHANNEL = "thread-search:search";
export const THREAD_SEARCH_PROGRESS_CHANNEL = "thread-search:progress";
export const THREAD_SEARCH_CANCEL_CHANNEL = "thread-search:cancel";
export const FEDERATION_OPEN_WINDOW_CHANNEL = "federation:open-window";
export const FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL = "federation:open-all-machines-window";
export const FEDERATION_GET_HEALTH_CHANNEL = "federation:get-health";
export const FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL = "federation:read-outpost-host-policy";
export const FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL = "federation:read-outpost-model-proxies";
export const FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL = "federation:reconcile-outpost-model-proxies";
export const FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL = "federation:set-outpost-model-proxy-placeholder";
export const FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL = "federation:trigger-outpost-update";
export const FEDERATION_REMOTE_PROJECT_CHANNEL = "federation:remote-project";
export const FEDERATION_READ_INSTANCE_LOAD_CHANNEL =
  "federation:read-instance-load";
export const FEDERATION_GET_DIAGNOSTICS_CHANNEL = "federation:get-diagnostics";
export const FEDERATION_GENERATE_INVITE_CHANNEL = "federation:generate-invite";
export const FEDERATION_IMPORT_INVITE_CHANNEL = "federation:import-invite";
export const FEDERATION_SET_PEER_ROLE_CHANNEL = "federation:set-peer-role";
export const FEDERATION_REVOKE_PEER_CHANNEL = "federation:revoke-peer";
export const FEDERATION_HANDOFF_THREAD_CHANNEL = "federation:handoff-thread";
export const FEDERATION_CANCEL_HANDOFF_THREAD_CHANNEL =
  "federation:handoff-thread-cancel";
export const FEDERATION_RETRY_HANDOFF_THREAD_NOW_CHANNEL =
  "federation:handoff-thread-retry-now";
/** Stops the source turn a send waits on, and sends a transcript digest instead. */
export const FEDERATION_STOP_HANDOFF_THREAD_WAIT_CHANNEL =
  "federation:handoff-thread-stop-wait";
export const FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL =
  "federation:handoff-thread-progress";
/**
 * The rejection a handoff call ends with when the operator's Cancel stopped
 * it, so the window can tell a cancel from a failure without reading prose.
 */
export const THREAD_HANDOFF_CANCELLED_MESSAGE = "thread_handoff_cancelled";
export const FEDERATION_EVACUATION_START_CHANNEL = "federation:evacuation-start";
export const FEDERATION_EVACUATION_CANCEL_CHANNEL = "federation:evacuation-cancel";
export const FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL = "federation:evacuation-retry-failed";
export const FEDERATION_EVACUATION_SNAPSHOT_CHANNEL = "federation:evacuation-snapshot";
/** Main → this machine's windows: a Move Work to Another Machine run changed. */
export const FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL = "federation:evacuation-updated";
/** Main → one main window: open Move Work to Another Machine (the quit dialog, the app menu). */
export const WINDOW_OPEN_EVACUATION_CHANNEL = "window:open-evacuation";
export const FEDERATION_PUSH_COMPOSER_FILE_CHANNEL =
  "federation:push-composer-file";
export const FEDERATION_CANCEL_COMPOSER_FILE_PUSH_CHANNEL =
  "federation:cancel-composer-file-push";
export const FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL =
  "federation:composer-file-push-progress";
export const FEDERATION_RESET_ENROLLMENT_CHANNEL =
  "federation:reset-enrollment";
export const FEDERATION_PIN_IMPACT_CHANNEL = "federation:pin-impact";
export const FEDERATION_TAILSCALE_STATUS_CHANNEL = "federation:tailscale-status";
export const FEDERATION_CLOUDFLARE_SETUP_CHANNEL = "federation:cloudflare-setup";
export const FEDERATION_DIRECT_CONNECTIONS_CHANNEL = "federation:direct-connections";
export const FEDERATION_TAILSCALE_CONFIGURE_CHANNEL =
  "federation:tailscale-configure";
export const FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL =
  "federation:tailscale-open-link";
export const FEDERATION_PAIRING_START_CHANNEL = "federation:pairing-start";
export const FEDERATION_PAIRING_UPDATE_CHANNEL = "federation:pairing-update";
export const FEDERATION_PAIRING_CANCEL_CHANNEL = "federation:pairing-cancel";
export const FEDERATION_PAIRING_READ_CHANNEL = "federation:pairing-read";
export const FEDERATION_PAIRING_EVENT_CHANNEL = "federation:pairing-event";
export const FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL =
  "federation:pairing-list-candidates";
export const FEDERATION_PAIRING_CLAIM_CHANNEL = "federation:pairing-claim";
export const FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL =
  "federation:pairing-claim-progress";
export const FEDERATION_PAIRING_DEEP_LINK_CHANNEL =
  "federation:pairing-deep-link";
export const FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL =
  "federation:pairing-consume-deep-link";
export const FEDERATION_CHECK_ROUTES_CHANNEL = "federation:check-routes";
export const FEDERATION_SET_CELESTIAL_ICON_CHANNEL =
  "federation:set-celestial-icon";
export const FEDERATION_SET_SHORT_NAME_CHANNEL =
  "federation:set-short-name";
export const FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL =
  "federation:set-event-subscriptions";
export const FEDERATION_WATCH_DIRECTORY_SET_CHANNEL =
  "federation:watch-directory-set";
export const STAR_MAP_READ_ARRANGEMENT_CHANNEL = "star-map:read-arrangement";
export const STAR_MAP_SET_CARD_POSITION_CHANNEL = "star-map:set-card-position";
export const STAR_MAP_READ_WORKSPACE_CHANNEL = "star-map:read-workspace";
export const STAR_MAP_WRITE_WORKSPACE_CHANNEL = "star-map:write-workspace";
export const STAR_MAP_INTAKE_CHANNEL = "star-map:intake";
/**
 * Fire-and-forget IPC: opens the dedicated Federation Star Map window
 * (or focuses it if already open). The map is a separate BrowserWindow
 * with its own traffic lights and lifecycle — see `showStarMapWindow`
 * in `apps/desktop/src/main/star-map-window.ts`.
 */
export const STAR_MAP_OPEN_WINDOW_CHANNEL = "star-map:open-window";
/**
 * Renderer → main invoke from the Star Map window: focus the primary
 * (non-federation) main window and navigate it to a thread. The main
 * process resolves the target window and relays the request over
 * `WINDOW_SHOW_THREAD_CHANNEL`.
 */
export const STAR_MAP_OPEN_THREAD_IN_MAIN_CHANNEL =
  "star-map:open-thread-in-main";
/**
 * Renderer → main invoke from the Star Map window: focus the primary
 * (non-federation) main window without navigating it anywhere — the
 * local instance card's "open" action.
 */
export const STAR_MAP_FOCUS_MAIN_WINDOW_CHANNEL =
  "star-map:focus-main-window";
/**
 * Renderer → main push: the Star Map surface's current on-screen state,
 * for the `read_star_map_view` Agent tool. Cloud membership, overflow,
 * selection, camera and filters live only in the renderer, so an Agent
 * asked about "that thread" or "its cloud" has no other source.
 *
 * Push rather than pull. Main can query a renderer (`executeJavaScript`
 * elsewhere in this app does), so the reason is not impossibility: a pull
 * at tool-call time answers from whichever renderer happens to respond and
 * blocks the turn on it, while the alternative of main reimplementing the
 * clustering the renderer already does would drift from what is drawn. The
 * registry keeps the snapshot in memory only; nothing here is persisted.
 */
export const STAR_MAP_PUBLISH_VIEW_CHANNEL = "star-map:publish-view";
/**
 * Renderer → main invoke: resolve (creating on first use) the Star Map
 * manager thread the map's Manager card talks to.
 */
export const STAR_MAP_OPEN_MANAGER_CHANNEL = "star-map:open-manager";
/**
 * Main → renderer event: something an Agent tool asked the map to do, such
 * as flying the camera. The map answers once, on
 * `STAR_MAP_COMMAND_RESULT_CHANNEL`, under the command's `requestId`.
 */
export const STAR_MAP_COMMAND_CHANNEL = "star-map:command";
/** Renderer → main invoke: the map's one answer to a command. */
export const STAR_MAP_COMMAND_RESULT_CHANNEL = "star-map:command-result";
export const APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL = "app-server:inspect-token-miser-output";
export const APP_SERVER_READ_THREAD_CHANNEL = "app-server:read-thread";
export const APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL =
  "app-server:analyze-thread-tool-history";
export const APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL =
  "app-server:get-thread-file-diff";
export const APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL =
  "app-server:persist-thread-usage-activity";
export const APP_SERVER_LIST_SKILLS_CHANNEL = "app-server:list-skills";
export const APP_SERVER_GET_PR_ACTIVITY_CHANNEL = "app-server:get-pr-activity";
export const APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL =
  "app-server:get-pr-auto-dispatch-budget-status";
export const APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL =
  "app-server:resume-pr-auto-dispatch-budget";
export const PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL =
  "app-server:pr-auto-dispatch-budget-changed";
export const APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL =
  "app-server:get-codex-restart-status";
export const APP_SERVER_RESTART_CODEX_CHANNEL = "app-server:restart-codex";
export const CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL =
  "app-server:codex-restart-status-changed";
export const RESTART_GATE_STATUS_CHANNEL = "restart-gate:status";
export const RESTART_GATE_RELEASE_CHANNEL = "restart-gate:release";
export const RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL = "restart-gate:status-changed";
export const APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL =
  "app-server:get-thread-archive-sweep-status";
export const APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL =
  "app-server:run-thread-archive-sweep";
export const THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL =
  "app-server:thread-archive-sweep-status-changed";
/** The one-time notice that the hourly sweep no longer archives threads. */
export const APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL =
  "app-server:get-automatic-archive-retired-notice";
export const APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL =
  "app-server:dismiss-automatic-archive-retired-notice";
/** Thread maintenance: a reviewed scan of idle threads and archived
 * checkouts, and a run of the operator's selections from one scan. */
export const APP_SERVER_SCAN_THREAD_MAINTENANCE_CHANNEL =
  "app-server:scan-thread-maintenance";
export const APP_SERVER_APPLY_THREAD_MAINTENANCE_CHANNEL =
  "app-server:apply-thread-maintenance";
export const APP_SERVER_GET_THREAD_MAINTENANCE_RUN_CHANNEL =
  "app-server:get-thread-maintenance-run";
export const APP_SERVER_STOP_THREAD_MAINTENANCE_CHANNEL =
  "app-server:stop-thread-maintenance";
/** A scan's live position, sent only to the window that asked for the scan. */
export const THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL =
  "thread-maintenance:scan-progress";
export const THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL =
  "app-server:thread-maintenance-run-changed";
/** Main asks the focused main window to open the Thread maintenance dialog. */
export const WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL = "window:open-thread-maintenance";
export const GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL =
  "app-server:github-pr-saml-enforcement";
export const MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL =
  "managed-runtime:progress-event";
export const MANAGED_RUNTIME_PROGRESS_READ_CHANNEL =
  "managed-runtime:progress-read";
export const CODEX_USER_UPDATE_READ_CHANNEL = "codex-user-update:read";
export const CODEX_USER_UPDATE_START_CHANNEL = "codex-user-update:start";
export const CODEX_USER_UPDATE_EVENT_CHANNEL = "codex-user-update:state-event";
export const GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL =
  "app-server:github-pr-authentication-failure";
export const GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL =
  "app-server:github-pr-authentication-failure-ack";
export const GITHUB_PR_POLLING_HEALTH_READ_CHANNEL =
  "app-server:github-pr-polling-health-read";
export const GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL =
  "app-server:github-pr-polling-health";
export const BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL =
  "app-server:bundled-git-lfs-advisory";
export const BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL =
  "app-server:bundled-git-lfs-advisory-ack";
export const APP_SERVER_ARCHIVE_THREAD_CHANNEL = "app-server:archive-thread";
export const APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL =
  "app-server:resolve-missing-codex-threads";
export const APP_SERVER_RESTORE_THREAD_CHANNEL = "app-server:restore-thread";
export const APP_SERVER_ARCHIVE_WORKTREE_CHANNEL = "app-server:archive-worktree";
export const APP_SERVER_RESTORE_WORKTREE_CHANNEL = "app-server:restore-worktree";
export const APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL =
  "app-server:handoff-thread-workspace";
export const APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL =
  "app-server:recreate-thread-worktree";
export const APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL =
  "app-server:move-thread-to-main-checkout";
export const APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL =
  "app-server:read-thread-worktree-lock";
export const APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL =
  "app-server:remove-locked-thread-worktrees";
export const APP_SERVER_RENAME_THREAD_CHANNEL = "app-server:rename-thread";
export const THREAD_MIGRATION_LIST_SOURCES_CHANNEL =
  "thread-migration:list-sources";
export const THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL =
  "thread-migration:list-source-threads";
export const THREAD_MIGRATION_START_CHANNEL = "thread-migration:start";
export const THREAD_MIGRATION_RETRY_CHANNEL = "thread-migration:retry";
export const BACKEND_LIST_CHANNEL = "backend:list";
export const ACP_AGENTS_LIST_CHANNEL = "acp-agents:list";
export const ANTIGRAVITY_SETUP_CHANNEL = "antigravity:setup";
export const GROK_SETUP_CHANNEL = "grok:setup";
export const OPENCODE_SETUP_CHANNEL = "opencode:setup";
export const ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL =
  "acp-agents:acknowledge-update";
export const PROVIDER_CATALOG_REFRESH_START_CHANNEL =
  "provider-catalog-refresh:start";
export const PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL =
  "provider-catalog-refresh:cancel";
export const PROVIDER_CATALOG_REFRESH_READ_CHANNEL =
  "provider-catalog-refresh:read";
export const PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL =
  "provider-catalog-refresh:event";
export const AGENT_LIST_PENDING_THREAD_STARTS_CHANNEL = "agent:list-pending-thread-starts";
export const AGENT_START_THREAD_CHANNEL = "agent:start-thread";
export const AGENT_FORK_THREAD_CHANNEL = "agent:fork-thread";
export const AGENT_START_TURN_CHANNEL = "agent:start-turn";
export const AGENT_SUBMIT_THREAD_REPLY_CHANNEL = "agent:submit-thread-reply";
export const AGENT_READ_QUEUED_TURN_CHANNEL = "agent:read-queued-turn";
export const AGENT_CANCEL_QUEUED_TURN_CHANNEL = "agent:cancel-queued-turn";
export const AGENT_RELEASE_QUEUED_TURN_CHANNEL = "agent:release-queued-turn";
export const AGENT_CONTROL_THREAD_TURN_RECOVERY_CHANNEL = "agent:control-thread-turn-recovery";
export const AGENT_MOVE_QUEUED_TURN_CHANNEL = "agent:move-queued-turn";
export const AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL = "agent:set-queued-turn-paused";
export const SCHEDULED_ACTIONS_LIST_CHANNEL = "scheduled-actions:list";
export const SCHEDULED_ACTIONS_CREATE_CHANNEL = "scheduled-actions:create";
export const SCHEDULED_ACTIONS_UPDATE_CHANNEL = "scheduled-actions:update";
export const SCHEDULED_ACTIONS_CANCEL_CHANNEL = "scheduled-actions:cancel";
export const AGENT_NOTIFICATIONS_MANAGE_CHANNEL = "agent-notifications:manage";
export const AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL = "agent-notifications:changed";
export const SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL = "setup-proposals:changed";
export const SCHEDULED_ACTIONS_SEND_NOW_CHANNEL = "scheduled-actions:send-now";
export const THREAD_TODOS_LIST_CHANNEL = "thread-todos:list";
export const THREAD_REVIEWS_LIST_CHANNEL = "thread-reviews:list";
export const THREAD_REVIEWS_UPDATE_CHANNEL = "thread-reviews:update";
export const RESEARCH_SNAPSHOT_CHANNEL = "research:snapshot";
export const RESEARCH_UPDATE_CHANNEL = "research:update";
export const RESEARCH_CHANGED_EVENT_CHANNEL = "research:changed";
export const RESEARCH_OPEN_EVIDENCE_CHANNEL = "research:open-evidence";
export const RESEARCH_PREPARE_CHANNEL = "research:prepare";
export const RESEARCH_SEARCH_CHANNEL = "research:search";
export const RESEARCH_ITEM_CHANNEL = "research:item";
export const RESEARCH_WORK_CHANNEL = "research:work";
export const RESEARCH_HARNESS_STATUS_CHANNEL = "research:harness-status";
export const RESEARCH_HARNESS_START_CHANNEL = "research:harness-start";
export const RESEARCH_HARNESS_CHECK_CHANNEL = "research:harness-check";
export const RESEARCH_HARNESS_RECONCILE_CHANNEL = "research:harness-reconcile";
export const RESEARCH_HARNESS_REVEAL_CONFIG_CHANNEL = "research:harness-reveal-config";
export const RESEARCH_HARNESS_SETTINGS_CHECK_CHANNEL = "research:harness-settings-check";
export const RESEARCH_HARNESS_PICK_BRIDGE_CHANNEL = "research:harness-pick-bridge";
export const RESEARCH_MATHOS_TEAMS_CHANNEL = "research:mathos-teams";
export const RESEARCH_MATHOS_SWARMS_CHANNEL = "research:mathos-swarms";
export const RESEARCH_PROFILE_RUNS_CHANNEL = "research:profile-runs";
export const RESEARCH_OPEN_WINDOW_CHANNEL = "research:open-window";
export const RESEARCH_WINDOW_SELECT_EVENT_CHANNEL = "research:window-select";
export const RESEARCH_WITHDRAW_CHANNEL = "research:withdraw";
export const RESEARCH_EVENTS_CHANNEL = "research:events";
export const RESEARCH_CHANGES_CHANNEL = "research:changes";
export const RESEARCH_DECISIONS_STATUS_CHANNEL = "research:decisions-status";
export const RESEARCH_DECISIONS_CHANNEL = "research:decisions";
export const RESEARCH_DECISION_BATCH_CHANNEL = "research:decision-batch";
export const RESEARCH_DECISION_BATCH_ACTION_CHANNEL = "research:decision-batch-action";
export const RESEARCH_DECISION_OPEN_RESULTS_CHANNEL = "research:decision-open-results";
export const DECISIONS_RAIL_SNAPSHOT_CHANNEL = "decisions-rail:snapshot";
/** The strip above the composer: a thread's running and error-stopped batches, from memory. */
export const DECISIONS_RAIL_ACTIVE_CHANNEL = "decisions-rail:active";
export const DECISIONS_RAIL_BATCH_CHANNEL = "decisions-rail:batch";
export const DECISIONS_RAIL_BATCH_ACTION_CHANNEL = "decisions-rail:batch-action";
export const DECISIONS_RAIL_OPEN_RESULTS_CHANNEL = "decisions-rail:open-results";
/** Settings → AI Providers → Decisions: the profile-scope decisions, and Delete. */
export const DECISIONS_PROFILE_LIST_CHANNEL = "decisions-profile:list";
export const DECISIONS_PROFILE_DELETE_CHANNEL = "decisions-profile:delete";
/** A thread's armed reviews and Auto-fix runs, read from its owner. */
export const THREAD_REVIEWS_READ_AUTO_FIX_CHANNEL = "thread-reviews:read-auto-fix";
/** Don't auto-fix: turns Auto-fix off for one running review. */
export const THREAD_REVIEWS_DISARM_AUTO_FIX_CHANNEL = "thread-reviews:disarm-auto-fix";
export const THREAD_TODOS_RESOLVE_CHANNEL = "thread-todos:resolve";
export const THREAD_TODOS_RESOLVE_BATCH_CHANNEL = "thread-todos:resolve-batch";
export const THREAD_TODOS_RUN_ACTION_CHANNEL = "thread-todos:run-action";
export const THREAD_TODOS_LIST_PROJECTS_CHANNEL = "thread-todos:list-projects";
export const THREAD_TODOS_SET_PROJECT_CHANNEL = "thread-todos:set-project";
export const THREAD_TODOS_SET_ACCESS_CHANNEL = "thread-todos:set-access";
export const THREAD_TODOS_LIST_DISPATCH_ENVIRONMENTS_CHANNEL = "thread-todos:list-dispatch-environments";
export const THREAD_TODOS_SET_ITEM_CHECKED_CHANNEL = "thread-todos:set-item-checked";
export const THREAD_TODOS_REVIEW_CI_DEPLOYMENT_CHANNEL = "thread-todos:review-ci-deployment";
/**
 * Marker event: a thread's to-do cards changed. Review details refetch with
 * `thread-reviews:list`. A window hears only its own owner's markers.
 */
export const THREAD_TODOS_CHANGED_EVENT_CHANNEL = "thread-todos:changed";
/** The window's open cards at a revision; `thread-todos:delta` follows it. */
export const THREAD_TODOS_SNAPSHOT_CHANNEL = "thread-todos:snapshot";
/** One revision of change to the window's open cards. */
export const THREAD_TODOS_DELTA_EVENT_CHANNEL = "thread-todos:delta";
export const RESOURCE_CHECKOUTS_READ_CHANNEL = "resource-checkouts:read";
export const RESOURCE_CHECKOUTS_WINDOW_OPEN_CHANNEL = "resource-checkouts:open-window";
export const RESOURCE_CHECKOUTS_OPEN_THREAD_CHANNEL = "resource-checkouts:open-thread";
export const RESOURCE_CHECKOUTS_PERFORM_CHANNEL = "resource-checkouts:perform";
export const RESOURCE_CHECKOUTS_CHANGED_CHANNEL = "resource-checkouts:changed";
/** Main → Resources window: select this resource. */
export const RESOURCE_CHECKOUTS_FOCUS_CHANNEL = "resource-checkouts:focus";

export const OPERATOR_REQUESTS_LIST_CHANNEL = "operator-requests:list";
export const OPERATOR_QUESTIONS_LIST_DISMISSED_CHANNEL = "operator-requests:list-dismissed-questions";
export const OPERATOR_REQUESTS_MARK_SEEN_CHANNEL = "operator-requests:mark-seen";
export const OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL =
  "operator-requests:dismiss-question";
/**
 * Marker event: what local threads are waiting on the operator for, or what
 * the operator has seen, changed. Listeners refetch with
 * `operator-requests:list`. Scoped question changes also reach owner viewers.
 */
export const OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL = "operator-requests:changed";
export const AGENT_START_REVIEW_CHANNEL = "agent:start-review";
export const AGENT_COMPACT_THREAD_CHANNEL = "agent:compact-thread";
export const AGENT_CONTROL_THREAD_GOAL_CHANNEL = "agent:control-thread-goal";
export const AGENT_READ_MCP_APP_CHANNEL = "agent:read-mcp-app";
export const AGENT_CALL_MCP_APP_TOOL_CHANNEL = "agent:call-mcp-app-tool";
export const AGENT_LIST_THREAD_MCP_SERVERS_CHANNEL =
  "agent:list-thread-mcp-servers";
export const AGENT_RELOAD_CODEX_MCP_CONFIG_CHANNEL =
  "agent:reload-codex-mcp-config";
export const CODEX_MCP_SERVERS_LIST_CHANNEL = "codex-mcp-servers:list";
export const CODEX_MCP_SERVERS_RELOAD_CHANNEL = "codex-mcp-servers:reload";
export const CODEX_THREAD_MCP_SERVER_SIGN_IN_CHANNEL = "codex-mcp-server:thread-sign-in";
export const CODEX_MCP_SERVER_LOGIN_CHANNEL = "codex-mcp-server:login";
export const CODEX_MCP_SERVER_REMOVE_CHANNEL = "codex-mcp-server:remove";
export const AGENT_INTERRUPT_TURN_CHANNEL = "agent:interrupt-turn";
export const AGENT_STOP_THREAD_CHANNEL = "agent:stop-thread";
export const AGENT_STOP_SUB_AGENT_CHANNEL = "agent:stop-sub-agent";
export const AGENT_DISMISS_FAILED_SUB_AGENTS_CHANNEL = "agent:dismiss-failed-sub-agents";
export const AGENT_STEER_TURN_CHANNEL = "agent:steer-turn";
export const AGENT_REWIND_THREAD_CHANNEL = "agent:rewind-thread";
export const AGENT_PREVIEW_THREAD_REWIND_CHANNEL = "agent:preview-thread-rewind";
export const AGENT_UNDO_THREAD_REWIND_CHANNEL = "agent:undo-thread-rewind";
export const AGENT_IS_CLAUDE_RESUME_SESSION_MISSING_CHANNEL = "agent:is-claude-resume-session-missing";
export const AGENT_CONTINUE_CLAUDE_THREAD_IN_NEW_SESSION_CHANNEL =
  "agent:continue-claude-thread-in-new-session";
export const AGENT_SIGN_IN_CLAUDE_CHANNEL = "agent:sign-in-claude";
export const AGENT_CANCEL_CLAUDE_SIGN_IN_CHANNEL = "agent:cancel-claude-sign-in";
export const AGENT_CLAUDE_GATEWAY_CHANNEL = "agent:claude-gateway";
export const AGENT_SET_THREAD_EXECUTION_MODE_CHANNEL = "agent:set-thread-execution-mode";
export const AGENT_QUEUE_THREAD_EXECUTION_MODE_CHANNEL =
  "agent:queue-thread-execution-mode";
export const AGENT_CANCEL_THREAD_EXECUTION_MODE_QUEUE_CHANNEL =
  "agent:cancel-thread-execution-mode-queue";
export const AGENT_SET_ACP_SESSION_RUNTIME_OPTION_CHANNEL =
  "agent:set-acp-session-runtime-option";
export const AGENT_SET_THREAD_MODEL_SETTINGS_CHANNEL = "agent:set-thread-model-settings";
export const AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL =
  "agent:set-thread-pr-auto-dispatch";
export const AGENT_CANCEL_THREAD_PR_AUTO_DISPATCH_CHANNEL =
  "agent:cancel-thread-pr-auto-dispatch";
export const AGENT_SEND_THREAD_PR_AUTO_DISPATCH_NOW_CHANNEL =
  "agent:send-thread-pr-auto-dispatch-now";
export const AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL =
  "agent:apply-thread-model-migration";
export const AGENT_TURN_OFF_CODEX_FAST_EVERYWHERE_CHANNEL =
  "agent:turn-off-codex-fast-everywhere";
export const AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL = "agent:check-thread-branch-drift";
export const AGENT_UPDATE_THREAD_EXPECTED_BRANCH_CHANNEL =
  "agent:update-thread-expected-branch";
export const AGENT_RETAIN_THREAD_BRANCH_DRIFT_CHANNEL =
  "agent:retain-thread-branch-drift";
export const AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL =
  "agent:materialize-directory-launchpad";
export const AGENT_LAUNCHPAD_CREATION_CHANNEL = "agent:launchpad-creation";
export const CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL =
  "codex-environment:setup-progress";
export const AGENT_RUN_CODEX_ENVIRONMENT_ACTION_CHANNEL =
  "agent:run-codex-environment-action";
export const AGENT_LIST_BACKGROUND_TERMINALS_CHANNEL = "agent:list-background-terminals";
export const AGENT_TERMINATE_BACKGROUND_TERMINAL_CHANNEL = "agent:terminate-background-terminal";
export const AGENT_APPROVE_GUARDIAN_DENIED_ACTION_CHANNEL = "agent:approve-guardian-denied-action";
export const AGENT_LIST_CODEX_HOOKS_CHANNEL = "agent:list-codex-hooks";
export const AGENT_READ_TOKEN_MISER_HOOK_CONSENT_CHANNEL = "agent:read-token-miser-hook-consent";
export const AGENT_DECIDE_TOKEN_MISER_HOOK_CONSENT_CHANNEL = "agent:decide-token-miser-hook-consent";
export const AGENT_STOP_CODEX_ENVIRONMENT_ACTION_CHANNEL =
  "agent:stop-codex-environment-action";
export const AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL =
  "agent:set-codex-thread-environment";
export const CODEX_ENVIRONMENT_EDITOR_LIST_PROJECTS_CHANNEL =
  "codex-environment-editor:list-projects";
export const CODEX_ENVIRONMENT_EDITOR_LIST_FILES_CHANNEL =
  "codex-environment-editor:list-files";
export const CODEX_ENVIRONMENT_EDITOR_READ_CHANNEL =
  "codex-environment-editor:read";
export const CODEX_ENVIRONMENT_EDITOR_SAVE_CHANNEL =
  "codex-environment-editor:save";
export const AGENT_SUBMIT_SERVER_REQUEST_CHANNEL = "agent:submit-server-request";
export const AGENT_TRUST_CODEX_PROJECT_CHANNEL = "agent:trust-codex-project";
export const AGENT_LATEST_CODEX_CONFIG_WARNING_CHANNEL =
  "agent:latest-codex-config-warning";
export const AGENT_PLAN_STREAM_CHANNEL = "agent:planStream";
export const AGENT_EVENT_CHANNEL = "agent:event";
export const MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL =
  "mcp-connection:pwrsnap-status";
export const MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL =
  "mcp-connection:pwrsnap-connect";
export const MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL =
  "mcp-connection:pwrsnap-open";
export const MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL =
  "mcp-connection:pwrsnap-download";
export const MCP_CONNECTION_PWRGIT_STATUS_CHANNEL =
  "mcp-connection:pwrgit-status";
export const MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL =
  "mcp-connection:pwrgit-connect";
export const MCP_CONNECTION_PWRGIT_OPEN_CHANNEL =
  "mcp-connection:pwrgit-open";
export const MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL =
  "mcp-connection:pwrgit-download";
export const PWRSUITE_INSTALLER_READ_CHANNEL = "pwrsuite-installer:read";
export const PWRSUITE_INSTALLER_START_CHANNEL = "pwrsuite-installer:start";
export const PWRSUITE_INSTALLER_CANCEL_CHANNEL = "pwrsuite-installer:cancel";
export const PWRSUITE_INSTALLER_OPEN_CHANNEL = "pwrsuite-installer:open";
export const PWRSUITE_INSTALLER_REVEAL_CHANNEL = "pwrsuite-installer:reveal";
export const PWRSUITE_INSTALLER_EVENT_CHANNEL = "pwrsuite-installer:event";
export const MCP_CONNECTION_LIST_CHANNEL = "mcp-connection:list";
export const MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL = "mcp-connections:changed";
export const MCP_CONNECTION_CREATE_CHANNEL = "mcp-connection:create";
export const MCP_CONNECTION_AUTHORIZE_CHANNEL = "mcp-connection:authorize";
export const MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL =
  "mcp-connection:submit-authorize-callback";
export const MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL =
  "mcp-connection:cancel-authorize";
export const MCP_CONNECTION_DISCONNECT_CHANNEL = "mcp-connection:disconnect";
export const MCP_CONNECTION_REMOVE_CHANNEL = "mcp-connection:remove";
export const MCP_CONNECTION_UPDATE_CHANNEL = "mcp-connection:update";
export const MCP_CONNECTION_PROBE_CHANNEL = "mcp-connection:probe";
export const MCP_CONNECTION_RESOLVE_ICONS_CHANNEL = "mcp-connection:resolve-icons";
export const MCP_CONNECTION_TEST_STDIO_CHANNEL = "mcp-connection:test-stdio";
export const MCP_CONNECTION_GITHUB_INSPECT_CHANNEL = "mcp-connection:github-inspect";
export const MCP_CONNECTION_GITHUB_TEST_CHANNEL = "mcp-connection:github-test";
export const MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL =
  "mcp-connection:scan-agent-imports";
export const MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL =
  "mcp-connection:copy-agent-import";
export const MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL =
  "mcp-connection:copy-agent-imports-batch";
export const MCP_CONNECTION_SET_ENABLED_CHANNEL =
  "mcp-connection:set-enabled";
export const MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL =
  "mcp-connection:set-select-for-new-threads";
export const MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL =
  "mcp-connection:set-tool-approval";
export const MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL =
  "mcp-connection:set-project-tool-approval";
export const MCP_CONNECTION_BOAT_CONNECT_CHANNEL = "mcp-connection:boat-connect";
export const MCP_CONNECTION_BOAT_OPEN_CHANNEL = "mcp-connection:boat-open";
export const MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL = "mcp-connection:boat-sign-in";
export const MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL = "mcp-connection:boat-sign-in-cancel";
export const MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL = "mcp-connection:boat-sign-in-open";
export const MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL = "mcp-connection:boat-thread-sandboxes";
export const MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL = "mcp-connection:boat-thread-sandbox-change";
export const MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL =
  "mcp-connection:set-boat-sandbox-policy";
export const MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL =
  "mcp-connection:set-boat-cleanup-on-pr-close";
export const MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL =
  "mcp-connection:set-linear-paste-images";
export const MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL =
  "mcp-connection:fetch-linear-pasted-images";
export const MCP_CONNECTION_LIST_TOOLS_CHANNEL = "mcp-connection:list-tools";
export const MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL =
  "mcp-connection:read-ipc-bearer-token-state";
export const MCP_CONNECTION_SET_THREAD_CHANNEL =
  "mcp-connection:set-thread";
export const MCP_CONNECTION_READ_THREAD_CHANNEL =
  "mcp-connection:read-thread";
export const MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL =
  "mcp-connection:describe-thread";
export const OWNER_REQUEST_CHANNEL = "owner:request";
export const NAVIGATION_SNAPSHOT_CHANNEL = "navigation:get-snapshot";
export const NAVIGATION_QUERY_RELEASE_CHANNEL = "navigation:release-query";
export const NAVIGATION_PROJECT_PROOF_CHANNEL = "navigation:project-proof";
export const NAVIGATION_SET_BROWSE_MODE_CHANNEL =
  "navigation:set-browse-mode";
export const NAVIGATION_SET_RESUME_STATE_CHANNEL = "navigation:set-resume-state";
export const NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL =
  "navigation:set-pinned-group-collapsed";
export const NAVIGATION_MARK_THREAD_SEEN_CHANNEL = "navigation:mark-thread-seen";
export const NAVIGATION_SET_THREAD_REACTION_CHANNEL =
  "navigation:set-thread-reaction";
export const NAVIGATION_SET_THREAD_LOCK_CHANNEL = "navigation:set-thread-lock";
export const NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL = "navigation:set-thread-checkout-hibernation";
export const NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL =
  "navigation:recent-thread-lock-notes";
export const NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL =
  "navigation:remember-thread-lock-note";
export const NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL =
  "navigation:forget-thread-lock-note";
export const NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL =
  "navigation:set-thread-tool-incident-notice";
export const NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL = "navigation:pending-thread-spend-alerts";
export const NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL =
  "navigation:acknowledge-thread-spend-alert";
export const NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL =
  "navigation:acknowledge-thread-environment-failure";
export const NAVIGATION_SET_THREAD_PIN_CHANNEL =
  "navigation:set-thread-pin";
export const NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL = "navigation:undo-thread-placement";
export const NAVIGATION_SET_THREAD_SETTLED_CHANNEL =
  "navigation:set-thread-settled";
export const NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL =
  "navigation:settle-directory-unpinned";
export const NAVIGATION_SET_THREAD_SNOOZE_CHANNEL =
  "navigation:set-thread-snooze";
export const AGENT_MEMORY_CHANNEL = "agent-memory:access";
export const AGENT_PRESETS_CHANNEL = "agent-presets:manage";
export const NAVIGATION_SET_THREAD_AGENT_CHANNEL =
  "navigation:set-thread-agent";
export const NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL =
  "navigation:set-thread-token-miser";
export const NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL =
  "navigation:set-thread-monitor-job-suggestions";
export const NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL =
  "navigation:set-thread-job-monitor-creation";
export const NAVIGATION_REORDER_THREAD_PINS_CHANNEL =
  "navigation:reorder-thread-pins";
export const NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL =
  "navigation:add-remote-thread-pin";
export const NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL =
  "navigation:has-remote-thread-pin";
export const NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL =
  "navigation:remove-remote-thread-pin";
export const NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL =
  "navigation:set-remote-thread-local-pin";
export const FEDERATION_JUMP_SEARCH_CHANNEL = "federation:jump-search";
export const FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL =
  "federation:jump-search-progress";
export const NAVIGATION_SET_THREAD_PARENT_CHANNEL =
  "navigation:set-thread-parent";
export const NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL =
  "navigation:update-subthread-order";
export const NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL =
  "navigation:set-subthreads-collapsed";
/**
 * Directory pin IPC (plan 2026-05-09-002, Unit G). Mirror of the
 * thread-pin channels with the per-backend dimension dropped —
 * directory keys are globally unique, so pin order is global. The
 * main-process handler validates that the directoryKey corresponds
 * to a `kind: "directory"` summary (workspace / unlinked pseudo-
 * directories are rejected) before writing to the overlay store.
 */
export const NAVIGATION_SET_DIRECTORY_PIN_CHANNEL =
  "navigation:set-directory-pin";
export const NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL =
  "navigation:set-project-checkout-group";
export const NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL =
  "navigation:preflight-move-project";
export const NAVIGATION_MOVE_PROJECT_CHANNEL =
  "navigation:move-project";
export const NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL =
  "navigation:reorder-directory-pins";
export const NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL =
  "navigation:set-directory-threads-collapsed";
/**
 * Per-project Forge Automation (pause, Auto-fix kinds, PR watches, and the
 * while-paused policies). Local `directory:` keys only; the owner enforces.
 */
export const NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL =
  "navigation:set-project-forge-automation";
export const NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL =
  "navigation:list-project-held-wakeups";
export const NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL =
  "navigation:resolve-project-held-wakeups";
export const NAVIGATION_REFRESH_THREAD_PRS_CHANNEL =
  "navigation:refresh-thread-prs";
export const NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL =
  "navigation:refresh-thread-git-working-state";
export const NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL =
  "navigation:set-pr-polling-focus";
export const TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL = "transcript:set-pull-requests";
export const TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL = "transcript:pull-request-statuses";
export const TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL = "transcript:set-forge-references";
export const TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL = "transcript:forge-reference-statuses";
export const NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL =
  "navigation:probe-pr-polling-after-reconnect";
export const NAVIGATION_DETACH_THREAD_PR_CHANNEL =
  "navigation:detach-thread-pr";
export const NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL =
  "navigation:attach-directory-to-thread";
export const NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL =
  "navigation:detach-directory-from-thread";
export const NAVIGATION_GET_GH_STATUS_CHANNEL =
  "navigation:get-gh-status";
export const NAVIGATION_GET_GLAB_STATUS_CHANNEL =
  "navigation:get-glab-status";
export const NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL =
  "navigation:refresh-directory-git-statuses";
export const NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL =
  "navigation:resolve-edit-commit-states";
export const NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL =
  "navigation:list-worktree-other-changes";
export const NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL =
  "navigation:get-worktree-other-change-diff";
export const NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL =
  "navigation:list-worktree-unpublished-commits";
export const NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL =
  "navigation:get-worktree-unpublished-commit-diff";
export const NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL =
  "navigation:read-worktree-image";
export const WORKTREE_REFLINK_CAPABILITIES_CHANNEL = "worktree-reflink:capabilities";
export const WORKTREE_REFLINK_RUN_CHANNEL = "worktree-reflink:run";
export const PROJECT_FORGE_LINKS_READ_CHANNEL = "project-forge-links:read";
export const THREAD_GIT_SWITCH_BRANCH_CHANNEL = "thread-git:switch-branch";
export const THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL = "thread-git:read-commit-push-plan";
export const THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL = "thread-git:draft-commit-message";
export const THREAD_GIT_COMMIT_AND_PUSH_CHANNEL = "thread-git:commit-and-push";
export const MESSAGING_GET_PLATFORM_STATUSES_CHANNEL =
  "messaging:get-platform-statuses";
export const MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL =
  "messaging:platform-status-event";
export const MESSAGING_UNBIND_THREAD_CHANNEL = "messaging:unbind-thread";
export const MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL =
  "messaging:reset-tool-update-bindings";
export const MESSAGING_LIST_ROUTES_CHANNEL = "messaging:list-routes";
export const MESSAGING_SET_DEFAULT_AGENT_CHANNEL =
  "messaging:set-default-agent";
export const MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL =
  "messaging:clear-default-agent";
export const MESSAGING_SET_ENABLED_CHANNEL = "messaging:set-enabled";
export const MESSAGING_LIST_ACTIVITY_CHANNEL = "messaging:list-activity";
export const MESSAGING_RBAC_READ_POLICY_CHANNEL = "messaging:rbac-read-policy";
export const MESSAGING_RBAC_READ_SUBJECTS_CHANNEL =
  "messaging:rbac-read-subjects";
export const MESSAGING_RBAC_WRITE_ROLE_CHANNEL = "messaging:rbac-write-role";
export const MESSAGING_RBAC_DELETE_ROLE_CHANNEL = "messaging:rbac-delete-role";
export const MESSAGING_RBAC_WRITE_ATTACHMENT_CHANNEL =
  "messaging:rbac-write-attachment";
export const MESSAGING_RBAC_DELETE_ATTACHMENT_CHANNEL =
  "messaging:rbac-delete-attachment";
export const MESSAGING_RBAC_SET_ENFORCED_CHANNEL =
  "messaging:rbac-set-enforced";
export const MESSAGING_GET_ACTIVITY_SUMMARY_CHANNEL =
  "messaging:get-activity-summary";
export const MESSAGING_GENERATE_PAIRING_TOKEN_CHANNEL =
  "messaging:generate-pairing-token";
export const MESSAGING_LIST_PAIRING_REQUESTS_CHANNEL =
  "messaging:list-pairing-requests";
export const MESSAGING_APPROVE_PAIRING_CHANNEL = "messaging:approve-pairing";
export const MESSAGING_REJECT_PAIRING_CHANNEL = "messaging:reject-pairing";
export const MESSAGING_REVOKE_TELEGRAM_PAIRING_GRANT_CHANNEL = "messaging:revoke-telegram-pairing-grant";
export const MESSAGING_READ_TELEGRAM_PAIRING_GRANTS_CHANNEL = "messaging:read-telegram-pairing-grants";
export const MESSAGING_LIST_TELEGRAM_CONNECTION_CONVERSATIONS_CHANNEL =
  "messaging:list-telegram-connection-conversations";
export const MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL =
  "messaging:pairing-changed";
export const AUTOMATIONS_OPEN_CHANNEL = "automations:open";
export const AUTOMATIONS_READY_CHANNEL = "automations:ready";
export const AUTOMATIONS_LINK_CHANNEL = "automations:link";
export const AUTOMATIONS_LIST_CHANNEL = "automations:list";
export const AUTOMATIONS_CREATE_CHANNEL = "automations:create";
export const AUTOMATIONS_UPDATE_CHANNEL = "automations:update";
export const AUTOMATIONS_DELETE_CHANNEL = "automations:delete";
export const AUTOMATIONS_PAUSE_CHANNEL = "automations:pause";
export const AUTOMATIONS_RESUME_CHANNEL = "automations:resume";
export const AUTOMATIONS_RUN_NOW_CHANNEL = "automations:run-now";
export const AUTOMATIONS_LIST_RUNS_CHANNEL = "automations:list-runs";
export const AUTOMATIONS_SEARCH_SENDERS_CHANNEL = "automations:search-senders";
export const AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL =
  "automations:allocate-workspace";
export const AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL =
  "automations:list-replay-candidates";
export const AUTOMATIONS_REPLAY_INBOUND_CHANNEL = "automations:replay-inbound";
export const AUTOMATION_RUN_WINDOW_OPEN_CHANNEL = "automation-run:open-window";
export const AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL =
  "automations:get-run-artifact";
export const AUTOMATIONS_LOAD_ISSUES_CHANNEL = "automations:load-issues";
export const AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL =
  "automations:scheduling-status";
export const AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL =
  "automations:scheduling-status-changed";
export const AUTOMATIONS_DRAFT_PROMPT_CHANNEL = "automations:draft-prompt";
/**
 * Fire-and-forget IPC: opens the dedicated Messaging Activity window
 * (or focuses it if already open). The activity surface is a separate
 * BrowserWindow with its own traffic lights and lifecycle, NOT a
 * settings section. See `showMessagingActivityWindow` in
 * `apps/desktop/src/main/messaging-activity-window.ts`.
 */
export const MESSAGING_OPEN_ACTIVITY_WINDOW_CHANNEL =
  "messaging:open-activity-window";
/**
 * Stop the messaging runtime in *this* process. Used by the wizard's
 * graduation path: the bootstrap process is about to spawn a child
 * Electron pointed at the operator's chosen profile, and both
 * processes would otherwise compete for the same long-poll (Telegram
 * `getUpdates` returns 409 when two processes ask at once). Calling
 * this before the spawn lets the bootstrap release the polling slot
 * cleanly; the child then comes up without colliding.
 *
 * Idempotent — calling it when no runtime is running is a no-op.
 */
export const MESSAGING_SHUTDOWN_RUNTIME_CHANNEL =
  "messaging:shutdown-runtime";
/**
 * Drives the per-credential "Test" button on Settings → Messaging
 * and Settings → Models. Request payload: `{ kind: "telegram" |
 * "discord" | "codex" }`. Response: `SettingsCredentialTestResult`.
 *
 * The probe runs entirely in the main process — secrets never leave
 * it. The result returned to the renderer contains only public
 * identity (bot username, model IDs, codex version), never the
 * token or API key.
 */
export const SETTINGS_TEST_CREDENTIALS_CHANNEL =
  "settings:test-credentials";
export const SETTINGS_LINE_RICH_MENU_CHANNEL = "settings:line-rich-menu";
/**
 * Sibling channel for "what was the last result?" — driven on
 * settings-pane mount so the test block can render the previous
 * status without auto-firing a fresh probe.
 */
export const SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL =
  "settings:last-credential-test";
/**
 * Lists the models a decision provider offers (`GET /v1/models`), with the
 * saved key, for Settings' Model picker. Request: `{ provider }`. Response:
 * `DecisionModelListing`. Runs no decision; the key stays in main.
 */
export const SETTINGS_LIST_DECISION_MODELS_CHANNEL =
  "settings:list-decision-models";
export const SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL =
  "settings:resolve-messaging-contact";
/**
 * Prepares the official Slack manifest and opens either create-from-manifest
 * or existing-app management. Request: `SlackCreateAppRequest`.
 * Response: `SlackCreateAppResponse`. The renderer never opens the
 * Slack login page itself.
 */
export const SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL =
  "settings:open-slack-create-app";
/**
 * Opens the connected Slack app's Basic Information page, found from the app
 * ID inside the stored app-level token, or Slack's app list without one.
 * Response: `OpenSlackAppSettingsResponse`.
 */
export const SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL =
  "settings:open-slack-app-settings";
/**
 * Opens a direct message with the connected Slack app (its Messages tab)
 * through Slack's app redirect. Main reads the app ID from the stored
 * app-level token and the workspace ID from auth.test.
 * Response: `OpenSlackAppMessagesResponse`.
 */
export const SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL =
  "settings:open-slack-app-messages";
/**
 * Fire-and-forget (`send`, not `invoke`): starts a native drag of PwrAgent's
 * app icon file from the sender window, so it can be dropped into another
 * app's upload field. Must arrive during the renderer's `dragstart`.
 */
export const SETTINGS_START_APP_ICON_DRAG_CHANNEL =
  "settings:start-app-icon-drag";
/**
 * List Discord text channels available for the selected authorized server.
 * The main process owns the bot token; the renderer receives display labels
 * and validated channel IDs only.
 */
export const SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL =
  "settings:list-discord-thread-permission-channels";
/**
 * Inspect the Discord bot's effective permissions for a selected guild channel.
 * The main process reads the bot token and returns only permission booleans.
 */
export const SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL =
  "settings:inspect-discord-thread-permissions";
/**
 * Build the Discord OAuth authorization request containing PwrAgent's
 * suggested thread-reply permissions and optionally open it in the OS browser.
 */
export const SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL =
  "settings:open-discord-thread-permission";
/**
 * Fired main → renderer whenever the messaging store has had bindings or
 * default Agent assignments created, changed, or revoked. The
 * payload is intentionally minimal — receivers should refetch the
 * navigation snapshot rather than try to apply per-binding diffs from
 * the event itself. See `useThreadNavigation` for the renderer-side
 * subscription, and `MessagingController.bindChannelToThread` /
 * `syncConversationName` / `refreshBindingFromInbound` /
 * `detachBinding` plus the `messaging:unbind-thread` IPC handler for
 * the emit sites.
 */
export const MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL =
  "messaging:bindings-changed";
export const MESSAGING_START_INBOUND_PREVIEW_CHANNEL =
  "messaging:start-inbound-preview";
export const MESSAGING_STOP_INBOUND_PREVIEW_CHANNEL =
  "messaging:stop-inbound-preview";
export const MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL =
  "messaging:inbound-preview-event";
export const MESSAGING_LIST_INBOUND_TOPICS_CHANNEL =
  "messaging:list-inbound-topics";
export const MESSAGING_SEARCH_DIRECTORY_ACTORS_CHANNEL =
  "messaging:search-directory-actors";
export const NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL =
  "navigation:ensure-directory-launchpad";
export const NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL =
  "navigation:update-directory-launchpad";
export const NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL =
  "navigation:set-eligible-threads-pr-auto-dispatch";
export const NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL =
  "navigation:reset-directory-launchpad";
/**
 * IPC channels backing the project-directory picker (issue #223). The
 * renderer first asks the main process to open the OS dialog (`pick`)
 * and, on a confirmed pick, follows up with `register` so the main
 * process can validate the path and seed a launchpad in one round-trip.
 * Splitting them keeps the dialog itself uncancelable from the renderer
 * while letting the picker surface validation errors inline.
 */
export const NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL =
  "navigation:pick-directory-from-disk";
export const NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL =
  "navigation:register-directory-from-disk";
/**
 * Main → renderer invalidation after a successful project registration.
 * Dedicated Star Map and main renderers have separate module caches, so this
 * tells each subscribed window to refetch instead of relying on the cache TTL.
 */
export const NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL =
  "navigation:mention-sources-changed";
/**
 * File variant of the picker above, used by the composer's file
 * reference flows ("Add file…" in the @ popover / + menu). No register
 * step — files are referenced by path, not tracked like directories.
 */
export const NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL =
  "navigation:pick-file-from-disk";
/**
 * Combined file-or-directory variant used by the composer's reference
 * picker on macOS, where one OS dialog can offer both kinds. The main
 * process classifies each pick via `fs.stat` so the renderer can route
 * files to the attachment tray and directories to reference chips.
 */
export const NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL =
  "navigation:pick-reference-from-disk";
export const NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL =
  "navigation:inspect-pdf-reference-paths";
export const NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL =
  "navigation:render-composer-pdf-preview";
/** Cover image for a PDF the owner retained when it was sent in a turn. */
export const NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL = "navigation:read-transcript-audio";
export const NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL =
  "navigation:render-transcript-pdf-cover";
/** Open a retained sent PDF in the default app; never an arbitrary path. */
export const NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL =
  "navigation:open-transcript-pdf";
/** Bytes of a PDF the owner retained when it was sent, for the Files window. */
export const NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL =
  "navigation:read-transcript-pdf";
/**
 * Recently referenced files for the reference picker's Files tab —
 * `list` reads the persisted most-recent-first list; `record` is a
 * fire-and-forget append whenever the composer commits file references.
 */
export const NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL =
  "navigation:list-recent-file-references";
export const NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL =
  "navigation:record-recent-file-references";
/**
 * Recently picked provider/model/reasoning combinations, scoped per picker —
 * `list` reads the persisted most-recent-first list; `record` is a
 * fire-and-forget append whenever a picked combination is actually run.
 */
export const NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL =
  "navigation:list-model-settings-recents";
export const NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL =
  "navigation:record-model-settings-recent";
export const COMPOSER_DRAFT_SAVE_CHANNEL = "composer-draft:save";
export const COMPOSER_DRAFT_RECORD_HISTORY_CHANNEL =
  "composer-draft:record-history";
export const COMPOSER_DRAFT_CLEAR_CHANNEL = "composer-draft:clear";
export const COMPOSER_DRAFT_LIST_CANDIDATES_CHANNEL =
  "composer-draft:list-candidates";
export const COMPOSER_DRAFT_LIST_LATEST_CHANNEL = "composer-draft:list-latest";
export const COMPOSER_DRAFT_LIST_SENT_CHANNEL = "composer-draft:list-sent";
export const RENDERER_ERROR_REPORT_CHANNEL = "renderer:error-report";
export const IMAGE_UPLOAD_FALLBACK_CHANNEL = "image-upload:fallback";
export const TRANSCRIPT_IMAGE_READ_CHANNEL = "transcript-image:read";
export const IMAGE_UPLOAD_NORMALIZATION_LOG_CHANNEL =
  "image-upload:normalization-log";
export const PRELOAD_LOG_CHANNEL = "preload:log";
export const STARTUP_PROFILE_EVENT_CHANNEL = "startup-profile:event";
export const WINDOW_FOCUS_SYNC_CHANNEL = "window:focus-sync";
/**
 * Main → renderer push: fired on `enter-full-screen` / `leave-full-screen`
 * for the main window. macOS hides the traffic-light stoplights in native
 * fullscreen, so the renderer toggles `<html data-fullscreen>` to drop the
 * reserved stoplight inset (the dead gap that would otherwise remain where
 * the lights used to be).
 */
export const WINDOW_FULLSCREEN_SYNC_CHANNEL = "window:fullscreen-sync";
export const WINDOW_POINTER_SNAPSHOT_CHANNEL = "window:pointer-snapshot";
/**
 * Main → renderer push: fired on the window's own `maximize` / `unmaximize`
 * events. Linux-only in practice — see `window-frame-sync.ts` for why the
 * glyph and the hairline follow the window rather than the last button press.
 */
export const WINDOW_FRAME_SYNC_CHANNEL = "window:frame-sync";
/**
 * Renderer → main: run one caption-button action on the calling window.
 * Linux paints its own min/max/close (`WindowControls.tsx`) because a
 * frameless window there gets neither macOS stoplights nor a Windows
 * controls overlay, so this is the only path from those buttons to the
 * window.
 */
export const WINDOW_CONTROL_CHANNEL = "window:control";
/** What a painted caption button asks the main process to do. */
export type WindowControlAction = "minimize" | "toggle-maximize" | "close";
/**
 * What the maximize button has to draw, and whether the window still has an
 * edge to paint. The window manager maximizes windows behind our back — a
 * double-click on the drag strip, Super+Up, a tiling keybind — so this
 * reports the window's own state rather than whatever a button last asked
 * for.
 */
export type WindowFrameState = { maximized: boolean };
/**
 * Main → renderer push: fired when the user invokes File → New Thread
 * or presses the native `CmdOrCtrl+N` accelerator. The renderer's
 * `App` shell listens on this channel and routes into the existing
 * `navigation.createThread()` launchpad flow.
 */
export const WINDOW_OPEN_NEW_THREAD_CHANNEL = "window:open-new-thread";
/**
 * Main → renderer push: fired from View → Search Threads and View →
 * Automations. The renderer's `App` shell switches `mainView` to the named
 * screen. Like Settings, both are in-renderer screens, so main can only ask.
 */
export const WINDOW_UNDO_THREAD_ACTION_CHANNEL = "window:undo-thread-action";
export const WINDOW_OPEN_MAIN_VIEW_CHANNEL = "window:open-main-view";
/** The screens `WINDOW_OPEN_MAIN_VIEW_CHANNEL` can open. */
export type WindowOpenMainViewRequest = "automations" | "search";
/**
 * Main -> renderer push: fired when an out-of-app surface, such as a
 * native approval notification, asks the main window to focus a known thread.
 */
export const WINDOW_SHOW_THREAD_CHANNEL = "window:show-thread";
/**
 * Renderer → main: show one of this machine's threads in the main window,
 * from a window that serves another instance.
 */
export const WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL = "window:open-thread-in-main";
/**
 * Main → renderer push: fired when the user invokes the app's
 * "Settings…" menu item (PwrAgent → Settings… on macOS, File → ...
 * on Linux/Windows), or a menu item that lands on one section. The
 * payload is `(section?, subsection?)`. The renderer's `App` shell listens on this
 * channel and switches `mainView` to the Settings overlay, mirroring
 * what the sidebar gear-icon button does. Settings is an in-renderer
 * overlay (not a separate BrowserWindow) so the menu can't open it
 * directly from the main process.
 */
export const WINDOW_OPEN_SETTINGS_CHANNEL = "window:open-settings";
/**
 * Main → renderer push: re-open the first-run onboarding wizard from
 * the Help menu. Does NOT touch the per-profile `onboarding.completed`
 * flag — re-entry is transient.
 */
export const WINDOW_REPLAY_ONBOARDING_CHANNEL = "window:replay-onboarding";
/** Main → renderer push: copy the selected thread's local diagnostics info. */
export const WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL =
  "window:copy-local-diagnostics-info";
export const RUNTIME_IDENTITY_CHANNEL = "runtime:get-identity";
export const LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL =
  "launchpad-access-notice:read";
export const LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL =
  "launchpad-access-notice:dismiss";
export const SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL = "settings:discover-github-enterprise";
export const SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL = "settings:discover-forge-hosts";
export const SETTINGS_READ_CHANNEL = "settings:read";
export const TOKEN_MISER_READ_USAGE_CHANNEL = "token-miser:read-usage";
export const SETTINGS_READ_BOOTSTRAP_CHANNEL = "settings:read-bootstrap";
export const SETTINGS_READ_MESSAGING_CHANNEL = "settings:read-messaging";
export const MESSAGING_LIST_TELEGRAM_CONNECTIONS_CHANNEL = "messaging:list-telegram-connections";
export const MESSAGING_SAVE_TELEGRAM_CONNECTION_CHANNEL = "messaging:save-telegram-connection";
export const SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL =
  "settings:read-full-access-policy";
export const SETTINGS_WRITE_CONFIG_CHANNEL = "settings:write-config";
export const SETTINGS_MANAGED_EMBEDDINGS_CHANNEL = "settings:managed-embeddings";
export const SETTINGS_REPLACE_SECRET_CHANNEL = "settings:replace-secret";
export const SETTINGS_CLEAR_SECRET_CHANNEL = "settings:clear-secret";
export const SETTINGS_API_KEY_CREATE_CHANNEL = "settings:api-key-create";
export const SETTINGS_API_KEY_UPDATE_CHANNEL = "settings:api-key-update";
export const SETTINGS_API_KEY_ROTATE_CHANNEL = "settings:api-key-rotate";
export const SETTINGS_API_KEY_DELETE_CHANNEL = "settings:api-key-delete";
export const SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL = "settings:api-key-promote-legacy";
export const SETTINGS_API_KEY_TEST_CHANNEL = "settings:api-key-test";
export const SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL =
  "settings:set-codex-model-provider-key";
export const SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL =
  "settings:test-codex-model-provider";
export const SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL =
  "settings:refresh-codex-model-provider-catalogs";
export const SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL =
  "settings:scan-codex-model-provider-imports";
export const SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL =
  "settings:read-managed-codex-track-tags";
export const SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL =
  "settings:refresh-codex-discovery";
export const SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL =
  "settings:create-codex-auth-profile";
export const SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL =
  "settings:start-codex-auth-profile-login";
export const SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL =
  "settings:cancel-codex-auth-profile-login";
export const SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL =
  "settings:check-codex-auth-profile-status";
export const SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL =
  "settings:discover-recent-projects";
export const SETTINGS_PICK_GH_COMMAND_CHANNEL =
  "settings:pick-gh-command";
export const SETTINGS_PICK_GLAB_COMMAND_CHANNEL =
  "settings:pick-glab-command";
export const SETTINGS_PICK_GIT_COMMAND_CHANNEL =
  "settings:pick-git-command";
export const SETTINGS_RECEIVING_FOLDER_CHANNEL = "settings:receiving-folder";
export const SETTINGS_WORKTREE_FOLDER_CHECK_CHANNEL = "settings:worktree-folder-check";
export const SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL =
  "settings:refresh-git-discovery";
export const SETTINGS_MANAGED_GIT_ACTION_CHANNEL =
  "settings:managed-git-action";
export const SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL =
  "settings:inspect-code-signatures";
export const ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL =
  "onboarding:complete-codex-bootstrap";
export const APPLICATION_WORKSPACE_EXISTS_CHANNEL = "applications:workspace-exists";
export const APPLICATIONS_READ_CHANNEL = "applications:read";
export const APPLICATION_OPEN_CHANNEL = "application:open";
export const PATH_OPEN_CHANNEL = "path:open";
export const PATH_REVEAL_CHANNEL = "path:reveal";
export const MARKDOWN_COPY_REVEAL_CHANNEL = "markdown-file:reveal-copy";
export const MARKDOWN_COPY_SAVE_CHANNEL = "markdown-file:save-copy";
export const MARKDOWN_FILE_READ_CHANNEL = "markdown-file:read";
export const THREAD_ARTIFACTS_LIST_CHANNEL = "thread-artifacts:list";
export const PLAN_SAVE_TO_WORKSPACE_CHANNEL = "plan:save-to-workspace";
export const HTML_PREVIEW_ASSETS_READ_CHANNEL = "html-preview:assets:read";
export const TRANSCRIPT_FILES_RESOLVE_CHANNEL = "transcript-files:resolve";
export const MARKDOWN_FILE_VIEWER_OPEN_CHANNEL = "markdown-file-viewer:open";
export const MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL =
  "markdown-file-viewer:read-snapshot";
export const MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL =
  "markdown-file-viewer:snapshot-changed";
export const SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL =
  "sub-agent-transcript:open-window";
export const TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL =
  "tool-output-incident-explorer:open-window";
export const TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL =
  "tool-output-incident-explorer:refresh";
export const TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL =
  "tool-output-incident-explorer:show-thread";
export const INTEGRATED_TERMINAL_CREATE_CHANNEL =
  "integrated-terminal:create";
export const INTEGRATED_TERMINAL_WRITE_CHANNEL = "integrated-terminal:write";
export const INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL =
  "integrated-terminal:context-menu";
export const INTEGRATED_TERMINAL_RESIZE_CHANNEL =
  "integrated-terminal:resize";
export const INTEGRATED_TERMINAL_CLOSE_CHANNEL = "integrated-terminal:close";
export const INTEGRATED_TERMINAL_OUTPUT_CHANNEL = "integrated-terminal:output";
export const INTEGRATED_TERMINAL_EXIT_CHANNEL = "integrated-terminal:exit";
export const INTEGRATED_TERMINAL_ERROR_CHANNEL = "integrated-terminal:error";
export const DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL =
  "diagnostics:capture-heap-snapshot";
export const DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL =
  "diagnostics:heap-snapshot-captured";
export const DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL =
  "diagnostics:pending-heap-snapshot";
export const DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL =
  "diagnostics:codex-protocol-capture-status";
export const DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL =
  "diagnostics:start-codex-protocol-capture";
export const DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL =
  "diagnostics:stop-codex-protocol-capture";
export const DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL =
  "diagnostics:telemetry-export-status";
export const INTEGRATED_TERMINAL_LIST_CHANNEL = "integrated-terminal:list";
export const INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL =
  "integrated-terminal:set-panel-hidden";
export const INTEGRATED_TERMINAL_SESSIONS_CHANNEL =
  "integrated-terminal:sessions";
export const INTEGRATED_TERMINAL_REVEAL_CHANNEL = "integrated-terminal:reveal";
export const APP_METADATA_READ_CHANNEL = "app:read-metadata";
export const APP_LICENSE_DOCUMENT_READ_CHANNEL = "app:read-license-document";
export const APP_CHANGELOG_DOCUMENT_READ_CHANNEL = "app:read-changelog-document";
export const APP_CHANGELOG_WINDOW_OPEN_CHANNEL = "app:open-changelog-window";
export const APP_THIRD_PARTY_NOTICES_WINDOW_OPEN_CHANNEL =
  "app:open-third-party-notices-window";
export const APP_LOG_SNAPSHOT_READ_CHANNEL = "app:read-log-snapshot";
export const APP_LOG_ENTRY_EVENT_CHANNEL = "app:log-entry-event";
export const APP_LOG_DEBUG_COLLECTION_SET_CHANNEL =
  "app:set-log-debug-collection";
export const APP_LOG_WINDOW_OPEN_CHANNEL = "app:open-log-window";
export const APP_UPDATE_CHECK_CHANNEL = "app:check-for-updates";
export const APP_UPDATE_STATUS_READ_CHANNEL = "app:read-update-status";
export const APP_UPDATE_NOTICE_AGENTS_CHANNEL = "app:list-update-notice-agents";
export const APP_UPDATE_NOTICE_AGENT_SET_CHANNEL = "app:set-update-notice-agent";
export const APP_UPDATE_STATUS_EVENT_CHANNEL = "app:update-status-event";
/**
 * Main → renderer push: the outcome of a check the *operator* asked for.
 *
 * Deliberately separate from `APP_UPDATE_STATUS_EVENT_CHANNEL`, which every
 * check moves — including the hourly background poll. This one is emitted
 * from the app-menu check alone, so it is the only thing that distinguishes
 * "someone is waiting for this answer" from "the hour hand looked again".
 * Collapsing the two would either silence the menu check or make a background
 * download raise UI nobody asked for. Settings' own Check for Update button
 * does not emit it either: that surface answers inline, and a toast repeating
 * the answer beside it would say the same thing twice.
 */
export const APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL =
  "app:update-check-result-event";
export const HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL =
  "hot-cpu-profile:captured";
export const HOT_CPU_POST_CAP_EVENT_CHANNEL = "hot-cpu-profile:post-cap";
export const HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL = "hot-cpu-profile:final-capture-failed";
export const MAIN_PROCESS_ERROR_EVENT_CHANNEL = "app:main-process-error";
export const HOT_CPU_PROFILE_REARMABLE_CHANNEL = "hot-cpu-profile:list-rearmable";
export const HOT_CPU_PROFILE_REARM_CHANNEL = "hot-cpu-profile:rearm";
/** Main → renderer push: appearance (theme + density) was written to
 *  the per-profile config.toml by a settings update. Every BrowserWindow
 *  subscribes so secondary windows (changelog, app-log, license,
 *  messaging activity) can re-apply `<html data-theme/data-density>`
 *  live. Payload is `{ theme: DesktopAppearanceTheme; density:
 *  DesktopAppearanceDensity }`. */
export const APPEARANCE_CHANGED_EVENT_CHANNEL = "appearance:changed";
export const SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL =
  "settings:runtime-changed";
export const APP_UPDATE_INSTALL_CHANNEL = "app:install-update";
export const APP_UPDATE_RELEASES_READ_CHANNEL = "app:read-update-releases";
export const APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL =
  "app:cancel-update-download";
/** Renderer → main: stop waiting for the system package manager before a
 *  Linux update install asks for a password. */
export const APP_UPDATE_CANCEL_INSTALL_CHANNEL = "app:cancel-update-install";
/** Main → renderer push: `AppUpdateInstallProgress | null` while a Linux
 *  package install runs after Restart. */
export const APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL =
  "app:update-install-progress-event";
/** Renderer → main: the install progress now, for a window that mounts
 *  after the install started. */
export const APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL =
  "app:read-update-install-progress";
export const PROFILES_LIST_CHANNEL = "profiles:list";
export const PROFILES_OPEN_CHANNEL = "profiles:open";
export const PROFILES_CREATE_CHANNEL = "profiles:create";
export const PROFILES_SET_DEFAULT_CHANNEL = "profiles:set-default";
export const PROFILES_DELETE_CHANNEL = "profiles:delete";
export const PROFILES_SET_CODEX_PROFILE_CHANNEL = "profiles:set-codex-profile";
export const PROFILES_REORDER_CHANNEL = "profiles:reorder";
export const PROFILES_SET_MENU_VISIBILITY_CHANNEL = "profiles:set-menu-visibility";
export const PROFILES_GRADUATE_BOOTSTRAP_CONFIG_CHANNEL =
  "profiles:graduate-bootstrap-config";
export const PROFILES_ACTIVATE_GRADUATED_BOOTSTRAP_CHANNEL =
  "profiles:activate-graduated-bootstrap";
export const APP_GET_BOOT_INFO_CHANNEL = "app:get-boot-info";
export const APP_QUIT_CHANNEL = "app:quit";
export const QUIT_BLOCKERS_READ_CHANNEL = "quit-blockers:read";
export const QUIT_BLOCKER_REVEAL_CHANNEL = "quit-blockers:reveal";
export const WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL = "window:show-quit-blockers";
export const APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL = "app:wait-for-profile-alive";
export const PROFILES_WRITE_SECRETS_CHANNEL = "profiles:write-secrets";
// Windows custom title-bar menu bar (see shared/app-menu.ts). `model` returns
// the top-level entries for the renderer's painted bar; `popup` pops the real
// native submenu at a button. Unused on macOS/Linux.
export const APP_MENU_MODEL_CHANNEL = "app-menu:model";
export const APP_MENU_POPUP_CHANNEL = "app-menu:popup";

// Clipboard writes run in the main process: the sandboxed preload's `electron`
// module does not expose `clipboard`, so preload-side calls throw and the
// renderer would silently degrade to browser clipboard fallbacks.
export const CLIPBOARD_WRITE_TEXT_CHANNEL = "clipboard:write-text";
export const CLIPBOARD_WRITE_RICH_TEXT_CHANNEL = "clipboard:write-rich-text";

export const NAVIGATION_REMOVE_DIRECTORY_CHANNEL = "navigation:remove-directory";

export const NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL = "navigation:mark-directory-seen";

export const NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL = "navigation:release-attention-view";

export const SCRIPT_WORKBENCH_CHANNEL = "app-server:script-workbench";
export const WORKFLOW_CHANNEL = "app-server:workflow";
export const DREAMING_CHANNEL = "usage-activity:dreaming";
export const DREAMING_SCHEDULE_CHANNEL = "usage-activity:dreamingSchedule";
export const AUTOMATION_SAVINGS_CHANNEL = "usage-activity:automationSavings";
export const USAGE_ACTIVITY_READ_CHANNEL = "usage-activity:readUsageActivity";
export const FACTORY_MERGE_PR_CHANNEL = "factory:mergeFactoryPullRequest";
export const FACTORY_LIST_SNOOZES_CHANNEL = "factory:list-snoozes";
export const FACTORY_SNOOZE_PR_CHANNEL = "factory:snooze-pr";
export const FACTORY_UNSNOOZE_PR_CHANNEL = "factory:unsnooze-pr";
export const FACTORY_READY_PR_CHANNEL = "factory:markFactoryPullRequestReady";
export const FACTORY_PROJECTS_BATCH_CHANNEL = "factory:readFactoryProjectsBatch";
export const FACTORY_REMOTE_PR_SEARCH_CHANNEL = "factory:searchRemotePullRequests";
export const FACTORY_PROJECT_READ_CHANNEL = "factory:readProject";
export const FACTORY_SELECT_DREAMING_CHANNEL = "factory:selectDreaming";
export const FACTORY_OPEN_WINDOW_CHANNEL = "factory:openWindow";
/**
 * Factory window → main: open a Settings section in the main window. A tracker
 * request connects that tracker and holds Factory's place; a destination
 * request (Director voice) opens its section with no way back.
 */
export const FACTORY_OPEN_SETTINGS_CHANNEL = "factory:openSettings";
/** Main window → main: the Factory place the Settings "Back to Factory" bar returns to, if any. */
export const FACTORY_READ_SETTINGS_RETURN_CHANNEL = "factory:readSettingsReturn";
/** Main window → main: return to Factory (`true`) or forget the way back (`false`). */
export const FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL = "factory:completeSettingsReturn";
/** Factory window → main: the place to restore after a Settings detour, exactly once. */
export const FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL = "factory:takeSettingsRestore";
/** Main → an already-open Factory window: a Settings place is ready to take (raising a window fires no focus event). */
export const FACTORY_SETTINGS_RESTORE_READY_CHANNEL = "factory:settingsRestoreReady";
export const FACTORY_PROJECTS_CHANNEL = "factory:projects";
export const FACTORY_READ_STAGE_HISTORY_CHANNEL = "factory:readStageHistory";
export const FACTORY_OPEN_THREAD_CHANNEL = "factory:openThread";
export const FACTORY_UI_COMMAND_CHANNEL = "factory:uiCommand";
export const FACTORY_UI_COMMAND_RESULT_CHANNEL = "factory:uiCommandResult";

/** Stored pricing totals for a thread and every sub-thread under it. */
export const THREAD_FAMILY_PRICING_READ_CHANNEL = "pricing:readThreadFamilyPricing";

export const USAGE_ACTIVITY_ANALYZE_CHANNEL = "usage-activity:analyzeUsageActivity";
/** Spawn or focus the dedicated Usage Activity window. */
export const USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL = "usage-activity:openWindow";
/** To an open Usage Activity window: focus a provider's account limits. */
export const USAGE_ACTIVITY_FOCUS_PROVIDER_EVENT_CHANNEL = "usage-activity:focusProvider";
/** From the Usage Activity window: focus the main window and open a thread there. */
export const USAGE_ACTIVITY_OPEN_THREAD_CHANNEL = "usage-activity:openThreadInMainWindow";

// Keyboard shortcuts (see shared/keybindings.ts). `read` returns the stored
// overrides, `write` applies one change from Settings → Keyboard, and
// `changed` pushes the new snapshot to every window whenever the file
// changes, including from another profile's process.
export const KEYBINDINGS_READ_CHANNEL = "keybindings:read";
export const KEYBINDINGS_WRITE_CHANNEL = "keybindings:write";
export const KEYBINDINGS_CHANGED_CHANNEL = "keybindings:changed";

// Saved prompts (see @pwragent/shared/saved-prompts). `list` reads the
// operator's prompts for a project plus the project's `.agents/prompts`;
// `save` writes one of the operator's own.
export const FACTORY_PROMPT_CHANNEL = "factory:prompt";
export const FACTORY_ROUTING_CHANNEL = "factory:routing";
export const SAVED_PROMPTS_LIST_CHANNEL = "saved-prompts:list";
export const SAVED_PROMPTS_SAVE_CHANNEL = "saved-prompts:save";
export const SAVED_PROMPTS_DELETE_CHANNEL = "saved-prompts:delete";

export const INTEGRATED_TERMINAL_RENAME_CHANNEL = "integrated-terminal:rename";

export const NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL =
  "navigation:continue-thread-environment-startup";
/** The merge method a thread's PR card starts on. */
export const THREAD_PULL_REQUEST_READ_MERGE_CHANNEL = "thread-pull-request:read-merge";
/** Merges one of a local thread's attached PRs from its PR card. */
export const THREAD_PULL_REQUEST_MERGE_CHANNEL = "thread-pull-request:merge";

export const FACTORY_LANDING_CHANNEL = "factory:landing";
export const FACTORY_ADMISSION_CHANNEL = "factory:admission";
export const FACTORY_AUTOPILOT_CHANNEL = "factory:autopilot";
export const FACTORY_DELIVERY_LOOP_CHANNEL = "factory:delivery-loop";
export const FACTORY_FLEET_CHANNEL = "factory:fleet";
export const FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL = "factory:linear-scope-options";
export const FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL = "factory:atlassian-scope-options";
export const FACTORY_READ_LOCAL_ITEMS_CHANNEL = "factory:readLocalItems";
export const FACTORY_ADVANCE_LOCAL_STEP_CHANNEL = "factory:advanceLocalStep";
export const FACTORY_LAUNCH_UX_ACTION_CHANNEL = "factory:launchUxAction";
export const FACTORY_OPEN_LOCAL_PR_CHANNEL = "factory:openLocalPullRequest";
export const FACTORY_PUBLICATION_HANDBACK_CHANNEL = "factory:publicationHandback";
export const FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL = "factory:controlThreadContinuation";
export const FACTORY_LIST_PROJECT_SKILLS_CHANNEL = "factory:listProjectSkills";
export const FACTORY_PROJECT_SETUP_CHANNEL = "factory:projectSetup";
export const FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL = "factory:readWorkflowLibrary";
export const FACTORY_READ_PORTFOLIOS_CHANNEL = "factory:readPortfolios";
export const FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL = "factory:saveWorkflowLibrary";
export const FACTORY_READ_FEDERATION_POLICIES_CHANNEL = "factory:readFederationPolicies";
export const FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL = "factory:setPeerAutopilotMode";
export const FACTORY_SET_REFINERY_HOST_CHANNEL = "factory:setRefineryHost";
