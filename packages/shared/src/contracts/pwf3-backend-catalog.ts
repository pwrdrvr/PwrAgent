import type { ListBackendsResponse } from "./backend";
import { decimal } from "./pwf3-history-entry";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u53, union, type Schema } from "./pwf3-schema";
import { backend } from "./pwf3-navigation-fields";
import { keyed } from "./pwf3-selected-detail";

// Fixed, append-only field numbers. No implicit expansion when a desktop type grows.
const label = text(32768);

export const listBackendsRequest = row({
  refreshRateLimits: opt(bool),
  refreshAntigravityQuota: opt(lit(true)),
  includeUnavailable: opt(bool),
  refreshModels: opt(union(lit(true), backend)),
  discoveryIntent: opt(one("settings-user-action", "setup-user-action")),
});

const tokenMiserFields = row({
  enabled: bool,
  defaultEnabled: bool,
});

const desktopProviderModelDefaults = row({
  model: opt(label),
  reasoningEffortsByModel: keyed(label),
  executionMode: opt(one("auto", "default", "full-access")),
});

const codexModelProviderCatalogState = row({
  id: label,
  name: label,
  status: one("pending", "ready", "unavailable", "off"),
  listedCount: u53,
  discoveredCount: opt(u53),
  truncated: opt(bool),
  error: opt(label),
  readAt: opt(u53),
  harnessSupport: opt(one("both", "codex-only", "opencode-only")),
  harnessSupportNote: opt(label),
});

const openCodeModelProviderCatalogState = row({
  id: label,
  name: label,
  status: one("pending", "ready", "unavailable", "off"),
  listedCount: u53,
  discoveredCount: opt(u53),
  truncated: opt(bool),
  error: opt(label),
  readAt: opt(u53),
  harnessSupport: opt(one("both", "codex-only", "opencode-only")),
  harnessSupportNote: opt(label),
  source: one("provider", "vault"),
  apiKeyId: opt(label),
  apiKeyName: opt(label),
  baseUrl: opt(label),
  label,
});

const openCodeSkippedVaultKey = row({
  apiKeyName: label,
  reason: one("covered", "no-base-url", "incompatible", "origin-mismatch"),
  coveredBy: opt(label),
});

const claudeFields = row({
  executable: opt(label),
  source: opt(one("system", "bundled")),
  version: opt(label),
  loginCommand: opt(label),
  authStatus: one("unknown", "signed-in", "sign-in-required", "session-expired"),
  authMethod: opt(one("api-key", "claude-account", "gateway", "external")),
  gatewayUrl: opt(label),
  gatewaySignIn: opt(bool),
  message: opt(label),
});

const agentInfoFields = row({
  name: opt(label),
  title: opt(label),
  version: opt(label),
});

const sessionFields = row({
  list: opt(bool),
  resume: opt(bool),
  close: opt(bool),
  delete: opt(bool),
  fork: opt(bool),
  cancel: opt(bool),
  additionalDirectories: opt(bool),
});

const promptFields = row({
  image: opt(bool),
  audio: opt(bool),
  embeddedContext: opt(bool),
});

const mcpFields = row({
  http: opt(bool),
  sse: opt(bool),
  acp: opt(bool),
  stdio: opt(bool),
});

const authFields = row({
  logout: opt(bool),
});

const backendAcpRuntimeAgentCapabilities = row({
  loadSession: opt(bool),
  sessionHistoryReplay: opt(bool),
  session: opt(sessionFields),
  prompt: opt(promptFields),
  mcp: opt(mcpFields),
  auth: opt(authFields),
  providers: opt(bool),
  // Provider-native negotiation details remain on the owning host.
});

const backendAcpAuthMethod = row({
  id: label,
  name: label,
  description: opt(label),
  type: opt(label),
  args: opt(array(label, 1024)),
  envKeys: opt(array(label, 1024)),
});

const backendAcpRuntimeConfigOptionValue = row({
  value: label,
  label: opt(label),
  description: opt(label),
});

const backendAcpRuntimeConfigOption = row({
  id: label,
  label,
  description: opt(label),
  type: lit("select"),
  category: opt(label),
  currentValue: opt(label),
  values: array(backendAcpRuntimeConfigOptionValue, 1024),
});

const backendAcpRuntimeMode = row({
  id: label,
  label,
  description: opt(label),
});

const backendAcpRuntimeModeState = row({
  currentModeId: opt(label),
  availableModes: array(backendAcpRuntimeMode, 1024),
});

const backendAcpRuntimeModel = row({
  id: label,
  label: opt(label),
  description: opt(label),
  current: opt(bool),
  contextWindow: opt(u53),
  defaultReasoningEffort: opt(label),
  reasoningEfforts: opt(array(label, 1024)),
  supportsReasoning: opt(bool),
});

const backendAcpRuntimeModelState = row({
  currentModelId: opt(label),
  availableModels: array(backendAcpRuntimeModel, 1024),
});

const backendAcpRuntimeCapabilities = row({
  schemaVersion: lit(1),
  status: one("failed", "never-discovered", "discovered", "stale"),
  discoveredAt: opt(u53),
  checkedAt: opt(u53),
  source: opt(one("initialize", "session-new", "session-load", "local-probe", "models-update")),
  protocolVersion: opt(u53),
  protocolGeneration: opt(union(lit(1), lit(2))),
  agentInfo: opt(agentInfoFields),
  agentCapabilities: opt(backendAcpRuntimeAgentCapabilities),
  authMethods: opt(array(backendAcpAuthMethod, 1024)),
  configOptions: opt(array(backendAcpRuntimeConfigOption, 1024)),
  modes: opt(backendAcpRuntimeModeState),
  models: opt(backendAcpRuntimeModelState),
  lastError: opt(label),
});

const backendAcpSummary = row({
  registryId: label,
  version: opt(label),
  license: opt(label),
  distributionKinds: array(one("local", "npx", "uvx", "binary"), 1024),
  installStatus: one("unavailable", "not-installed", "installed", "installing", "install-failed"),
  authStatus: one("failed", "not-required", "required", "in-progress", "authenticated"),
  verificationStatus: one("verified", "unverified-allowed", "unverified-blocked", "not-applicable"),
  installedAt: opt(u53),
  updatedAt: opt(u53),
  repositoryUrl: opt(label),
  websiteUrl: opt(label),
  allowlistRuleId: opt(label),
  runtime: opt(backendAcpRuntimeCapabilities),
});

const backendRuntimeBuild = row({
  channel: one("vendor", "pwragent"),
  publisher: label,
});

const backendAccountSummary = row({
  type: opt(one("provider", "apiKey", "chatgpt")),
  accountId: opt(label),
  label: opt(label),
  email: opt(label),
  planType: opt(label),
  requiresOpenaiAuth: opt(bool),
});

const backendRateLimitSummary = row({
  name: label,
  limitId: opt(label),
  limitName: opt(label),
  expires: opt(bool),
  windowKey: opt(one("primary", "secondary", "individual", "credits")),
  remaining: opt(decimal),
  limit: opt(decimal),
  used: opt(decimal),
  usedPercent: opt(decimal),
  resetAt: opt(u53),
  windowSeconds: opt(decimal),
  windowMinutes: opt(decimal),
  hasCredits: opt(bool),
  unlimited: opt(bool),
});

const quotaHeldUntilByPoolFields = row({
  gemini: opt(u53),
  "claude-gpt": opt(u53),
});

const threadRewindSupport = row({
  files: bool,
  undo: bool,
});

const threadForkFromTurnSupport = row({
  scope: one("any-turn", "latest-turn"),
});

const backendCapabilities = row({
  listThreads: bool,
  createThread: bool,
  forkThread: opt(bool),
  resumeThread: bool,
  archiveThread: opt(bool),
  restoreThread: opt(bool),
  archiveWorktree: opt(bool),
  restoreWorktree: opt(bool),
  renameThread: bool,
  readThread: bool,
  startTurn: bool,
  startReview: opt(bool),
  reviewRunner: opt(bool),
  reviewRunMode: opt(bool),
  reviewAutoFix: opt(bool),
  reviewCodexSubAgent: opt(bool),
  reviewPullRequestSet: opt(bool),
  reviewClaudeCodeReview: opt(bool),
  interruptTurn: bool,
  steerTurn: bool,
  interruptSteerTurn: opt(bool),
  transcriptPagination: bool,
  toolUse: bool,
  approvalRequests: bool,
  multiDirectoryThreads: bool,
  threadRewind: opt(threadRewindSupport),
  threadForkFromTurn: opt(threadForkFromTurnSupport),
});

const executionModesEntryFields = row({
  mode: one("auto", "default", "full-access"),
  label,
  available: bool,
  isDefault: opt(bool),
  unavailableReason: opt(label),
});

const choicesEntryFields = row({
  value: label,
  label,
});

const selectOption = row({
  id: label,
  label,
  kind: lit("select"),
  choices: array(choicesEntryFields, 1024),
  defaultValue: opt(label),
});

const booleanOption = row({
  id: label,
  label,
  kind: lit("boolean"),
  defaultValue: opt(bool),
});

const modelAccessPrograms = row({
  cyber: array(one("standard", "daybreakBlue", "daybreakRed"), 1024),
  daybreakAvailability: opt(one("default", "available", "enrollmentRequired", "unavailableForModel")),
});

const backendModelOption = row({
  options: opt(array(union(selectOption, booleanOption), 1024)),
  availableAccessPrograms: opt(modelAccessPrograms),
  id: label,
  label: opt(label),
  providerId: opt(label),
  providerLabel: opt(label),
  contextWindow: opt(u53),
  current: opt(bool),
  defaultContextVariant: opt(bool),
  other: opt(bool),
  defaultReasoningEffort: opt(label),
  reasoningEfforts: opt(array(label, 1024)),
  supportsReasoning: opt(bool),
  supportsFast: opt(bool),
  serviceTiers: opt(array(label, 1024)),
  supportsSteering: opt(bool),
  supportsImage: opt(bool),
  supportsAudio: opt(bool),
});

const backendLaunchpadOptions = row({
  models: opt(array(backendModelOption, 4096)),
  reasoningEfforts: opt(array(label, 1024)),
  serviceTiers: opt(array(label, 1024)),
  supportsFastMode: opt(bool),
});

const backendSummary = row({
  tokenMiser: opt(tokenMiserFields),
  modelDefaults: opt(desktopProviderModelDefaults),
  modelProviderDefaults: opt(keyed(desktopProviderModelDefaults)),
  codexFastAllowed: opt(bool),
  codexOpenAiProviderEnabled: opt(lit(false)),
  codexModelProviders: opt(array(codexModelProviderCatalogState, 1024)),
  openCodeModelProviders: opt(array(openCodeModelProviderCatalogState, 1024)),
  openCodeSkippedKeys: opt(array(openCodeSkippedVaultKey, 1024)),
  kind: backend,
  source: opt(one("builtin", "acp")),
  label,
  available: bool,
  discoveryPending: opt(bool),
  claude: opt(claudeFields),
  acp: opt(backendAcpSummary),
  runtimeBuild: opt(backendRuntimeBuild),
  account: opt(backendAccountSummary),
  rateLimits: opt(array(backendRateLimitSummary, 1024)),
  rateLimitsObservedAt: opt(u53),
  rateLimitsAccountKey: opt(label),
  quotaHeldUntil: opt(u53),
  quotaHeldUntilByPool: opt(quotaHeldUntilByPoolFields),
  serverName: opt(label),
  serverVersion: opt(label),
  methods: array(label, 1024),
  capabilities: backendCapabilities,
  executionModes: array(executionModesEntryFields, 1024),
  launchpadOptions: opt(backendLaunchpadOptions),
  unavailableReason: opt(label),
});

const startupProviderRefreshStatus = row({
  state: one("ready", "degraded", "checking"),
  failedProviders: opt(u53),
});

export const listBackendsResponse: Schema<ListBackendsResponse> = row({
  fetchedAt: u53,
  backends: array(backendSummary, 1024),
  providerRefresh: opt(startupProviderRefreshStatus),
});
