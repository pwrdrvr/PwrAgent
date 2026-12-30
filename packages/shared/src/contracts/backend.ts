import type { AppServerBackendKind, ThreadExecutionMode } from "./normalized-app-server";
import type { FederationTarget } from "./federation";
import type { DesktopProviderModelDefaults } from "./settings";

export type AntigravityQuotaPool = "gemini" | "claude-gpt";

export type BackendSourceKind = "builtin" | "acp";

export type BackendAcpDistributionKind = "npx" | "uvx" | "binary" | "local";
export type BackendAcpInstallStatus =
  | "not-installed"
  | "installed"
  | "installing"
  | "install-failed"
  | "unavailable";
export type BackendAcpAuthStatus =
  | "not-required"
  | "required"
  | "in-progress"
  | "authenticated"
  | "failed";
export type BackendAcpVerificationStatus =
  | "verified"
  | "unverified-allowed"
  | "unverified-blocked"
  | "not-applicable";

export type BackendAcpRuntimeDiscoveryStatus =
  | "never-discovered"
  | "discovered"
  | "stale"
  | "failed";

export type BackendAcpRuntimeOptionSource = "configOption" | "mode" | "model";

export type BackendAcpRuntimeConfigOptionValue = {
  value: string;
  label?: string;
  description?: string;
};

export type BackendAcpRuntimeConfigOption = {
  id: string;
  label: string;
  description?: string;
  type: "select";
  category?: "mode" | "model" | "thought_level" | string;
  currentValue?: string;
  values: BackendAcpRuntimeConfigOptionValue[];
};

export type BackendAcpRuntimeMode = {
  id: string;
  label: string;
  description?: string;
};

export type BackendAcpRuntimeModeState = {
  currentModeId?: string;
  availableModes: BackendAcpRuntimeMode[];
};

export type BackendAcpRuntimeModel = {
  id: string;
  label?: string;
  description?: string;
  current?: boolean;
  /**
   * Tokens the model's context window holds, when the agent advertises it
   * (Grok Build: the model's `_meta.totalContextTokens`).
   */
  contextWindow?: number;
  defaultReasoningEffort?: string;
  reasoningEfforts?: string[];
  supportsReasoning?: boolean;
};

export type BackendAcpRuntimeModelState = {
  currentModelId?: string;
  availableModels: BackendAcpRuntimeModel[];
};

export type BackendAcpAuthMethod = {
  id: string;
  name: string;
  description?: string;
  type?: string;
  args?: string[];
  /** Environment variable names advertised by this auth method (values omitted for safety). */
  envKeys?: string[];
};

export type BackendAcpRuntimeAgentCapabilities = {
  loadSession?: boolean;
  sessionHistoryReplay?: boolean;
  session?: {
    list?: boolean;
    resume?: boolean;
    close?: boolean;
    delete?: boolean;
    fork?: boolean;
    cancel?: boolean;
    additionalDirectories?: boolean;
  };
  prompt?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcp?: {
    http?: boolean;
    sse?: boolean;
    acp?: boolean;
    stdio?: boolean;
  };
  auth?: {
    logout?: boolean;
  };
  providers?: boolean;
  raw?: unknown;
};

export type BackendAcpRuntimeCapabilities = {
  schemaVersion: 1;
  status: BackendAcpRuntimeDiscoveryStatus;
  discoveredAt?: number;
  checkedAt?: number;
  source?: "initialize" | "session-new" | "session-load" | "local-probe" | "models-update";
  protocolVersion?: number;
  protocolGeneration?: 1 | 2;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  agentCapabilities?: BackendAcpRuntimeAgentCapabilities;
  authMethods?: BackendAcpAuthMethod[];
  configOptions?: BackendAcpRuntimeConfigOption[];
  modes?: BackendAcpRuntimeModeState;
  models?: BackendAcpRuntimeModelState;
  lastError?: string;
};

export type BackendAcpSessionRuntimeState = {
  configValues?: Record<string, string>;
  currentModeId?: string;
  currentModelId?: string;
  reasoningEffort?: string;
  updatedAt?: number;
};

export type BackendAcpSummary = {
  registryId: string;
  version?: string;
  license?: string;
  distributionKinds: BackendAcpDistributionKind[];
  installStatus: BackendAcpInstallStatus;
  authStatus: BackendAcpAuthStatus;
  verificationStatus: BackendAcpVerificationStatus;
  installedAt?: number;
  updatedAt?: number;
  repositoryUrl?: string;
  websiteUrl?: string;
  allowlistRuleId?: string;
  runtime?: BackendAcpRuntimeCapabilities;
};

export type BackendCapabilities = {
  listThreads: boolean;
  createThread: boolean;
  forkThread?: boolean;
  resumeThread: boolean;
  archiveThread?: boolean;
  restoreThread?: boolean;
  archiveWorktree?: boolean;
  restoreWorktree?: boolean;
  renameThread: boolean;
  readThread: boolean;
  startTurn: boolean;
  startReview?: boolean;
  /**
   * This backend can run a PwrAgent-managed review on behalf of a thread that
   * lives on a different provider, so it can be offered as a reviewer
   * override. Doubles as the feature probe for the override itself: an
   * instance that predates reviewer overrides never sets it, so a viewer
   * federated to an older owner sees no eligible reviewers and keeps the
   * picker hidden rather than sending a `reviewBackend` the owner would
   * silently ignore.
   */
  reviewRunner?: boolean;
  /**
   * This thread owner understands and honors the explicit `runMode` on a
   * review-start request. Older federation owners omit this capability and
   * continue to use their configured review behavior.
   */
  reviewRunMode?: boolean;
  /**
   * This thread owner honors `afterReview: "auto-fix"` on a review-start
   * request. An owner that predates it omits the capability, so viewers hide
   * the choice rather than promise a fix the owner would never send.
   */
  reviewAutoFix?: boolean;
  /** Viewer-only. The owner whose negotiated route carries the review's next step. */
  reviewContinuationOwner?: string;
  /** Native review/start with inline delivery (Codex's internal reviewer). */
  reviewCodexSubAgent?: boolean;
  /**
   * This thread owner takes a `pullRequests` target: several attached pull
   * requests in one review. An owner that predates it omits the capability,
   * so viewers hide the choice; one asked anyway refuses on the separate
   * extended-review Federation routes rather than reviewing one of them.
   */
  reviewPullRequestSet?: boolean;
  /**
   * This backend runs a review as Claude Code's `/code-review` in the thread
   * itself (`runMode: "claude-code-review"`), with the `branch` and `path`
   * targets that only it takes.
   */
  reviewClaudeCodeReview?: boolean;
  interruptTurn: boolean;
  steerTurn: boolean;
  /**
   * A steer can carry `delivery: "now"`: the backend abandons the response it
   * is streaming and reads the message at once, inside the same turn. Only
   * Claude does this today (`priority: "now"`). Optional so an owner that
   * predates it never advertises it, and a viewer never sends a delivery the
   * owner would ignore.
   */
  interruptSteerTurn?: boolean;
  transcriptPagination: boolean;
  toolUse: boolean;
  approvalRequests: boolean;
  multiDirectoryThreads: boolean;
  /**
   * This backend can rewind a thread to before one of its prompts. Absent
   * when it cannot, and on federation owners that predate generic rewind,
   * so a viewer never offers a rewind the owner would refuse.
   */
  threadRewind?: ThreadRewindSupport;
  /**
   * Which replies a fork can start from (`ForkThreadRequest.lastTurnId` /
   * `beforeTurnId`). Absent on backends that cannot fork, and on federation
   * owners that predate mid-thread fork, which still fork at the tip when
   * `forkThread` is set. A viewer never sends a turn boundary the owner would
   * refuse.
   */
  threadForkFromTurn?: ThreadForkFromTurnSupport;
};

/** Where in a thread's history a fork can start. */
export type ThreadForkFromTurnSupport = {
  /**
   * `any-turn`: the fork can end at any completed turn. `latest-turn`: only
   * at the thread's tip, so a fork from an earlier reply is refused (ACP
   * `session/fork` takes no turn boundary; Codex App Servers before 0.144
   * have no `lastTurnId`).
   */
  scope: "any-turn" | "latest-turn";
};

/** What a provider can put back when it rewinds a thread. */
export type ThreadRewindSupport = {
  /** The provider can restore files its own edit tools changed. */
  files: boolean;
  /** The provider keeps the removed branch, so a rewind can be undone. */
  undo: boolean;
};

export type ModelOptionSelections = Record<string, string | boolean>;

export type ModelOptionDescriptor = { id: string; label: string } & (
  | { kind: "select"; choices: { value: string; label: string }[]; defaultValue?: string }
  | { kind: "boolean"; defaultValue?: boolean }
);

export type BackendModelOption = {
  options?: ModelOptionDescriptor[];
  availableAccessPrograms?: import("../codex-daybreak").ModelAccessPrograms;
  id: string;
  label?: string;
  /**
   * The Codex model provider that serves this model, when it is not Codex's
   * default. The id is then qualified as `@<providerId>/<model>`. Absent on
   * older peers, which list such models as plain options.
   */
  providerId?: string;
  /** Display name of `providerId`, such as `Refuseless`. */
  providerLabel?: string;
  /** Discovered serving capacity, separate from a provider's execution cap. */
  contextWindow?: number;
  current?: boolean;
  /**
   * Of a Claude model's paired `X[200k]` and `X[1m]` rows, the one the
   * Default context window runs, which a saved bare `X` therefore selects.
   */
  defaultContextVariant?: boolean;
  /** Older or secondary catalog models shown in the Other Models submenu. */
  other?: boolean;
  defaultReasoningEffort?: string;
  reasoningEfforts?: string[];
  supportsReasoning?: boolean;
  supportsFast?: boolean;
  /** Additional service tiers advertised by this model's runtime catalog. */
  serviceTiers?: string[];
  supportsSteering?: boolean;
  /**
   * Whether this model accepts image input. `undefined` means "assume
   * supported" (backward compatible); only an explicit `false` blocks image
   * attachments in the composer. Codex Spark reports `false`; ACP agents that
   * advertise `agentCapabilities.prompt.image: false` are gated separately on
   * the runtime capability.
   */
  supportsImage?: boolean;
  /** True only when the ordinary-turn catalog explicitly advertises audio. */
  supportsAudio?: boolean;
};

/**
 * What one Codex model provider's catalog read found. Built by the owner
 * from the provider's own `GET /models`, with the provider's own key.
 */
export type CodexModelProviderCatalogState = {
  /** The provider id, the `@<id>/` model-id prefix. */
  id: string;
  /** The operator's display name for it, such as `MathOS`. */
  name: string;
  /**
   * `ready`: the last read succeeded. `unavailable`: it failed, and `error`
   * says why. `off`: the operator turned discovery off, so only the listed
   * models are offered. `pending`: no read has finished yet.
   */
  status: "ready" | "unavailable" | "off" | "pending";
  /** Models the operator listed in Settings. */
  listedCount: number;
  /** Models the last successful read returned. */
  discoveredCount?: number;
  /** The read stopped at PwrAgent's model limit while the endpoint had more. */
  truncated?: boolean;
  /** A short reason for `unavailable`, with the key redacted. */
  error?: string;
  /** When the last successful read finished, in epoch milliseconds. */
  readAt?: number;
  /** Last explicit connection-test verdict for harness compatibility, kept in memory. */
  harnessSupport?: "both" | "codex-only" | "opencode-only";
  /** Short note explaining `harnessSupport`, e.g. why one harness failed at the last test. */
  harnessSupportNote?: string;
};

/**
 * What one OpenCode third-party provider's catalog read found, whether it came
 * from a saved model provider or a standalone API key in the vault.
 */
export type OpenCodeModelProviderCatalogState = CodexModelProviderCatalogState & {
  source: "provider" | "vault";
  /** Vault record id for standalone entries or linked providers (never the secret). */
  apiKeyId?: string;
  /** Vault record display name, when `source === "vault"` (never the secret). */
  apiKeyName?: string;
  /** Normalized endpoint base URL (secret-free). */
  baseUrl?: string;
  /** Display label already formatted as `OC <name>`. */
  label: string;
};

/**
 * A vault API key opted into model providers that OpenCode did not turn into a
 * standalone provider, and why.
 */
export type OpenCodeSkippedVaultKey = {
  apiKeyName: string;
  /**
   * `covered`: another entry already uses its endpoint. `no-base-url`: a custom
   * key without one. `incompatible`: not an OpenAI-compatible provider.
   * `origin-mismatch`: the key is pinned to another origin than the endpoint.
   */
  reason: "covered" | "no-base-url" | "incompatible" | "origin-mismatch";
  coveredBy?: string;
};

export type BackendLaunchpadOptions = {
  models?: BackendModelOption[];
  reasoningEfforts?: string[];
  serviceTiers?: string[];
  supportsFastMode?: boolean;
};

export type BackendAccountSummary = {
  type?: "apiKey" | "chatgpt" | "provider";
  /** Stable provider account/workspace identity reported by its protocol. */
  accountId?: string;
  label?: string;
  email?: string;
  planType?: string;
  requiresOpenaiAuth?: boolean;
};

export type BackendRateLimitSummary = {
  name: string;
  limitId?: string;
  /** Provider label retained so a sparse update cannot erase it. */
  limitName?: string;
  /** `resetAt` ends the allowance (a credit grant) instead of renewing it. */
  expires?: boolean;
  /** Provider slot used to merge sparse rolling updates with a full snapshot. */
  windowKey?: "primary" | "secondary" | "individual" | "credits";
  remaining?: number;
  limit?: number;
  used?: number;
  usedPercent?: number;
  resetAt?: number;
  windowSeconds?: number;
  windowMinutes?: number;
  /**
   * Codex CreditsSnapshot.hasCredits. Set only on the account credits row.
   * Sparse updates omit this object rather than clearing a previously observed
   * balance, so a false value is an explicit "no credits" observation.
   */
  hasCredits?: boolean;
  /**
   * Codex CreditsSnapshot.unlimited. Set only on the account credits row.
   */
  unlimited?: boolean;
};

/**
 * Which channel published the provider runtime PwrAgent is talking to.
 * `vendor` is the provider's own release; `pwragent` is a build PwrAgent
 * downloads, verifies and installs itself.
 *
 * Two products can answer to one provider name — an OpenAI Codex release and a
 * `-pwragent` Codex build carry different version strings and different
 * release pages — so a surface that cannot tell them apart ends up describing
 * one in the other's terms.
 */
export type BackendRuntimeBuildChannel = "vendor" | "pwragent";

export type BackendRuntimeBuild = {
  channel: BackendRuntimeBuildChannel;
  /** Who publishes this channel's builds, e.g. `OpenAI` or `PwrDrvr`. */
  publisher: string;
};

export type BackendSummary = {
  /** Owner settings for the per-thread Token Miser control; absent on older peers. */
  tokenMiser?: { enabled: boolean; defaultEnabled: boolean };
  /** Owner preferences used by federated composer controls. */
  modelDefaults?: DesktopProviderModelDefaults;
  /** Owner defaults keyed by provider-picker identity, including Codex endpoints. */
  modelProviderDefaults?: Record<string, DesktopProviderModelDefaults>;
  codexFastAllowed?: boolean;
  /** False when the owner disables the built-in OpenAI provider. Absent means enabled. */
  codexOpenAiProviderEnabled?: false;
  /**
   * The Codex model providers this owner registered, with each one's
   * catalog state, so a picker can name a provider that offers no model and
   * say why. Codex only. Absent on owners that predate it.
   */
  codexModelProviders?: CodexModelProviderCatalogState[];
  /**
   * Third-party OpenAI-compatible providers exposed through OpenCode ACP,
   * including both configured model providers and standalone vault entries.
   * OpenCode only. Absent on owners that predate it.
   */
  openCodeModelProviders?: OpenCodeModelProviderCatalogState[];
  /**
   * Vault API keys opted into model providers that OpenCode skipped when
   * deriving standalone providers (duplicate endpoint, missing base URL, or
   * non-OpenAI-compatible provider). OpenCode only.
   */
  openCodeSkippedKeys?: OpenCodeSkippedVaultKey[];
  kind: AppServerBackendKind;
  source?: BackendSourceKind;
  label: string;
  available: boolean;
  /**
   * This backend is unavailable only because the one permitted startup
   * discovery has not published a selection yet. A surface that decides
   * whether the profile has any usable provider must keep that decision
   * pending instead of reading `available: false` as "not configured" — the
   * durable last-known-good it is derived from is legitimately empty on a cold
   * profile and for the whole window between process start and first
   * discovery. Never set alongside `available: true`.
   */
  discoveryPending?: boolean;
  claude?: {
    executable?: string;
    source?: "system" | "bundled";
    version?: string;
    loginCommand?: string;
    /** Session expiry is observed by a turn and can outlast a positive local credential check. */
    authStatus: "signed-in" | "sign-in-required" | "session-expired" | "unknown";
    authMethod?: "api-key" | "claude-account" | "gateway" | "external";
    /** The LLM gateway Claude Code's user settings name for sign-in. */
    gatewayUrl?: string;
    /** This Claude Code can run an interactive gateway sign-in for PwrAgent. */
    gatewaySignIn?: boolean;
    message?: string;
  };
  acp?: BackendAcpSummary;
  /**
   * Provenance of the executable serving this backend. Absent until PwrAgent
   * has resolved one — never guessed, because "vendor" is a claim about a
   * specific binary, not a default.
   */
  runtimeBuild?: BackendRuntimeBuild;
  account?: BackendAccountSummary;
  rateLimits?: BackendRateLimitSummary[];
  /** When the owner observed these limits, including an unchanged reading. */
  rateLimitsObservedAt?: number;
  /** Opaque account group captured by the request that observed these limits. */
  rateLimitsAccountKey?: string;
  /** Epoch milliseconds when the owning provider account can dispatch again. */
  quotaHeldUntil?: number;
  /** Effective AGY deadlines, including any account-wide hold. An absent pool in this map is available. */
  quotaHeldUntilByPool?: Partial<Record<AntigravityQuotaPool, number>>;
  serverName?: string;
  serverVersion?: string;
  methods: string[];
  capabilities: BackendCapabilities;
  executionModes: Array<{
    mode: ThreadExecutionMode;
    label: string;
    available: boolean;
    isDefault?: boolean;
    unavailableReason?: string;
  }>;
  launchpadOptions?: BackendLaunchpadOptions;
  unavailableReason?: string;
};

export type ListBackendsRequest = {
  /** Refresh quotas that support background reads. */
  refreshRateLimits?: boolean;
  /** A visible, focused viewer requested Antigravity usage and awaits the result. */
  refreshAntigravityQuota?: true;
  includeUnavailable?: boolean;
  /**
   * Re-read model capabilities before describing providers. A backend id
   * refreshes one provider; `true` refreshes every provider.
   */
  refreshModels?: true | AppServerBackendKind;
  /** Required when `refreshModels` can launch provider model discovery. */
  discoveryIntent?: ProviderDiscoveryUserIntent;
  federationTarget?: FederationTarget;
};

/**
 * The provider thread refresh an owner runs once at startup. `checking` until
 * it ends; then `ready`, or `degraded` with the count of providers that failed.
 */
export type StartupProviderRefreshStatus = {
  state: "checking" | "degraded" | "ready";
  failedProviders?: number;
};

export type ListBackendsResponse = {
  fetchedAt: number;
  backends: BackendSummary[];
  /**
   * The owner's startup provider refresh. Absent before it starts and from
   * owners that predate the field. A viewer that subscribed after the owner's
   * `navigation/providerThreads/refreshed` reads here whether it already ran.
   */
  providerRefresh?: StartupProviderRefreshStatus;
};

/**
 * Whether PwrAgent stopped restarting a Codex app server that kept exiting on
 * its own. Restarts resume only when the operator asks for one.
 */
export type CodexAppServerRestartStatus =
  | { stopped: false }
  | {
      stopped: true;
      stoppedAt: number;
      exits: number;
      windowMs: number;
      lastExit: { code: number | null; signal: string | null };
    };

export type CodexAppServerRestartResult = {
  status: CodexAppServerRestartStatus;
  /** Why the requested restart did not start Codex. */
  error?: string;
};

export type AcpAgentSettingsEntry = {
  backendId: AppServerBackendKind;
  registryId: string;
  name: string;
  description?: string;
  version?: string;
  license?: string;
  authors: string[];
  repositoryUrl?: string;
  websiteUrl?: string;
  distributionKind: BackendAcpDistributionKind;
  distributionSource: string;
  installable: boolean;
  installed: boolean;
  installStatus: BackendAcpInstallStatus;
  authStatus: BackendAcpAuthStatus;
  verificationStatus: BackendAcpVerificationStatus;
  allowlistRuleId?: string;
  installedAt?: number;
  updatedAt?: number;
  unavailableReason?: string;
  lastError?: string;
  lastDiscoveredAt?: number;
  lastDiscoveryError?: string;
  runtime?: BackendAcpRuntimeCapabilities;
  update?: AcpAgentUpdateStatus;
  // Multi-install (Wave 2 / agent-acp). Every installed executable of this
  // agent found on the machine (PATH matches + fallbacks + a passing override),
  // the one currently in effect, the user's enable toggle, and their path
  // preference. Populated from the kit's `discoverLocalAcpAgentInstances`.
  instances?: AcpAgentInstance[];
  /** Executables that matched the provider command but belong to an
   *  unsupported predecessor product. They are shown for remediation but are
   *  never eligible for launch or model discovery. */
  incompatibleInstances?: AcpAgentInstance[];
  /** Detected executables that did not pass the Agent Kit ACP discovery probe.
   *  They are diagnostic-only and must never be offered as launch targets.
   *  `probe-timed-out` is retryable; the other reasons are definitive failures. */
  rejectedInstances?: AcpRejectedAgentInstance[];
  activeCommand?: string;
  /** The active install is PwrAgent's managed install rather than a separate
   *  PATH/manual install, so external vendor update notices do not apply. */
  pwrAgentManagedRuntime?: boolean;
  enabled?: boolean;
  preference?: AcpAgentPreference;
};

export type AcpAgentUpdateStatus = {
  status: "available" | "up-to-date" | "failed";
  checkedAt: number;
  currentVersion: string;
  latestVersion?: string;
  channel?: string;
  installer?: string;
  autoUpdate?: boolean;
  error?: string;
  dismissedAt?: number;
  snoozedUntil?: number;
};

/** How a discovered ACP instance's executable path was located. Mirrors the
 *  kit's `AcpAgentInstanceSource`. */
export type AcpAgentInstanceSource = "override" | "path" | "fallback";

/** One installed executable of an ACP agent that passed discovery. A single
 *  agent can have several (e.g. `qwen` under nvm AND Homebrew), each a distinct
 *  binary the user can pick between. */
export type AcpAgentInstance = {
  /** Resolved command/path that passed the probe. */
  command: string;
  /** Parsed CLI version, when the version probe yielded one. */
  version?: string;
  /** How the path was found: user override, a `PATH` match, or a fallback path. */
  source: AcpAgentInstanceSource;
};

/** An executable that was found but did not pass ACP discovery. A timed-out
 *  probe is retryable, unlike the other definitive verification failures. */
export type AcpRejectedAgentInstance = AcpAgentInstance & {
  reason:
    | "version-probe-failed"
    | "acp-probe-failed"
    | "acp-help-mismatch"
    | "probe-timed-out";
};

/** A user's per-agent path choice. `overridePath` is a manual absolute path
 *  (highest priority — probed even if outside `PATH`/fallbacks). `selectedPath`
 *  is a discovered instance command the user clicked to pin. Both unset = auto
 *  (first discovered instance). */
export type AcpAgentPreference = {
  overridePath?: string;
  selectedPath?: string;
};

export type ProviderDiscoveryUserIntent =
  | "settings-user-action"
  | "setup-user-action";

export type ListAcpAgentSettingsRequest = {
  refresh?: boolean;
  /** Required when `refresh` can launch local provider discovery. */
  discoveryIntent?: ProviderDiscoveryUserIntent;
  /**
   * Restrict local discovery and capability probing to these provider ids.
   * Omit for every configured provider. Used by explicit onboarding login
   * actions so starting Gemini never starts another CLI as a side effect.
   */
  registryIds?: string[];
  /**
   * When false, refresh executable paths and versions without launching an
   * ACP runtime. Safe for background discovery surfaces such as onboarding,
   * where an agent launch can begin an interactive browser login.
   */
  probeCapabilities?: boolean;
  /**
   * Force a re-probe of every discovered agent's runtime capabilities,
   * bypassing the freshness window. The "Discover new" button sets this so a
   * user can always re-probe on demand. When omitted, a refresh only launches
   * the (expensive) capability probe for agents that are undiscovered, stale,
   * or whose CLI version changed — otherwise cached capabilities are reused.
   */
  force?: boolean;
};

export type ListAcpAgentSettingsResponse = {
  fetchedAt: number;
  entries: AcpAgentSettingsEntry[];
  error?: string;
};

export type ProviderCatalogRefreshStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped";

/** One provider's part of an all-provider model catalog refresh. */
export type ProviderCatalogRefreshProviderState = {
  /** `codex`, or an ACP registry id such as `grok`. */
  id: string;
  label: string;
  status: ProviderCatalogRefreshStepStatus;
  /** What the provider is doing now, or why it was skipped. */
  detail?: string;
  startedAt?: number;
  finishedAt?: number;
  modelCount?: number;
  error?: string;
};

/**
 * The Settings "Refresh all providers" run. Main owns it, so a window that
 * opens Settings mid-run reads the same progress the initiating window sees.
 */
export type ProviderCatalogRefreshState = {
  runId: number;
  /**
   * Increases with every published change, across runs, so a reader holding
   * a newer snapshot can drop an older one that arrives late.
   */
  revision: number;
  status: "running" | "completed" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  /** Shared step the ACP providers wait on, while it runs. */
  phase?: string;
  providers: ProviderCatalogRefreshProviderState[];
};

export type ReadProviderCatalogRefreshResponse = {
  state?: ProviderCatalogRefreshState;
};

export type CancelProviderCatalogRefreshRequest = {
  runId: number;
};

export type AcknowledgeAcpAgentUpdateRequest = {
  action: "dismiss" | "snooze";
  backendId: AppServerBackendKind;
  latestVersion: string;
};

export type AcknowledgeAcpAgentUpdateResponse = {
  applied: boolean;
  update?: AcpAgentUpdateStatus;
};
