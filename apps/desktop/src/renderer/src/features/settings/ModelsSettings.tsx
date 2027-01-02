import type { OutpostModelProxyConfig } from "@pwragent/shared/outpost-model-proxy";
import type { CodexSkillProfile } from "@pwragent/shared/contracts/codex-skill-profiles";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { CodexSkillProfilesSettings, type SkillProfileDirectory } from "./CodexSkillProfilesSettings";
import { CodexSharedHistoryField } from "./CodexProfileFields";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  buildProviderPickerEntries,
  codexModelProviderLabels,
  openCodeModelProviderLabels,
  parseProviderPickerValue,
  providerPickerValue,
} from "@pwragent/shared/provider-picker";
import { DECISION_PROVIDER_IDS, resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import { formatFilesystemPath } from "@pwragent/shared/path-display";
import {
  isValidatedDiscoveryCandidate,
  MANAGED_CODEX_BUILD_CHANNEL_DEFAULT,
} from "@pwragent/shared/contracts/settings";
import {
  resolveDefaultLaunchpadExecutionMode,
  supportsProviderExecutionModeDefault,
} from "@pwragent/shared/contracts/navigation";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import type {
  ClaudeContextWindowSetting,
  DesktopAppleSpeechStatus,
  DesktopAudioTranscriptionProvider,
  DesktopCodexAuthProfileCandidate,
  DesktopCodexDiscoveryCandidate,
  DesktopOpenAIDecisionsSettings,
  DesktopProviderModelDefaults,
  DesktopProviderThreadModelMigration,
  DesktopSettingsSecretName,
  DesktopSettingsSnapshot,
  DesktopUpdateChannel,
  ManagedCodexTrackLookup,
} from "@pwragent/shared/contracts/settings";
import type {
  DesktopHelperModelSettings,
  DesktopTaskMonitorModelChoice,
} from "@pwragent/shared/helper-models";
import type { DesktopDecisionModelSettings } from "@pwragent/shared/decision-models";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { highestExecutionModeAtOrBelow } from "@pwragent/shared/thread-execution-mode";
import { Select, type SelectOption } from "../../components/Select";
import { ModelSettingsPicker } from "../composer/ModelSettingsPicker";
import { splitEffortChoices } from "../composer/model-settings-picker-model";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  describeExecutionModeForBackend,
  formatExecutionModeLabel,
} from "../../lib/execution-mode";
import { useNavigationSettingsPreview, isNavigationPreviewCancelled } from "../../lib/navigation-settings-preview";
import {
  BACKEND_SUMMARIES_REFRESH_EVENT,
  createBackendSummariesRefreshEvent,
} from "../../lib/useBackendSummaries";
import { useModalDialog } from "../../lib/useModalDialog";
import {
  SettingsContextStrip,
  SettingsField,
  SettingsIndexRow,
  SettingsPanelHead,
  SettingsPendingIndicator,
  SegmentedField,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
  useSettingsFieldPending,
} from "./SettingsLayout";
import {
  SettingsPathRow,
  type SettingsPathRowChip,
} from "./SettingsPathRow";
import { sourceBadge } from "./settings-fields";
import {
  checkForManagedCodexUpdates,
  refreshManagedCodexModelCatalog,
} from "./managed-codex-actions";
import {
  CodexAuthProfileCreateButton,
  CodexAuthProfileLoginButton,
} from "./CodexAuthProfileSelect";
import { ClaudeSettings } from "./ClaudeSettings";
import type { ClaudeSignInControls } from "../notifications/useClaudeSignIn";
import { claudeProviderStatus } from "./claude-provider-status";
import {
  acpSetupStatus,
  codexSetupStatus,
  openCodeProvidersAttentionSummary,
} from "./harness-setup-status";
import {
  ClaudeSetupChecklist,
  CODEX_AUTH_PROFILE_FIELD_ID,
  CODEX_PATH_FIELD_ID,
  CodexSetupChecklist,
  OPENCODE_MODEL_PROVIDERS_SECTION_ID,
} from "./HarnessSetupPanels";
import { AcpAgentsSettings } from "./AcpAgentsSettings";
import { ProviderEnvironmentSettings } from "./ProviderEnvironmentSettings";
import { isProviderEnvOverlayBackend, type ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import { HelperModelSettings } from "./HelperModelSettings";
import { TaskMonitorModelSettings } from "./TaskMonitorModelSettings";
import { AutoCompactionSettings } from "./AutoCompactionSettings";
import type { DesktopAutoCompactionRule } from "@pwragent/shared/auto-compaction";
import type {
  ProviderAutomationGlobalDefaultMode,
  ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { findModelOption, findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import {
  AgentDispatchDefaultsSettings,
  ProviderAutomationPolicySettings,
  type ProviderAutomationPolicyExtensionRenderer,
} from "./ProviderAutomationPolicySettings";
import { UsageAccountSettings } from "./UsageAccountSettings";
import { ModelProvidersSettings } from "./CodexModelProvidersSettings";
import { AddApiKeyDialog } from "./AddApiKeyDialog";
import { RotateApiKeyDialog } from "./ApiKeyDialogs";
import type { DesktopApiKeySnapshotEntry } from "@pwragent/shared/api-keys";
import {
  ManagedRuntimeProgressStrip,
  useManagedRuntimeProgress,
} from "./ManagedRuntimeProgress";
import { useOpenAiCodexInstall } from "./useOpenAiCodexInstall";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import {
  ProviderCatalogRefreshPanel,
  useProviderCatalogRefresh,
} from "./ProviderCatalogRefresh";
import {
  acpRelativeTime,
  MANAGED_BUILD_TRACK_SUB,
  managedBuildTrackOptions,
} from "./acp-agent-copy";
import {
  acpAgentEnabledInSnapshot,
  displayOrderedAcpEntries,
  useAcpAgentCatalog,
} from "./useAcpAgentCatalog";
import { SettingsSwitch } from "./SettingsSwitch";
import {
  DICTATION_PRICE,
  describeAudioTranscriptionIndexRow,
} from "../../../../shared/audio-transcription";
import {
  API_KEYS_FOCUS,
  ApiKeysScreen,
  apiKeysNavSummary,
  OPENCODE_STANDALONE_KEY_PROVIDERS,
} from "./ApiKeysSettings";
import { ApiKeyPicker } from "./ApiKeyPicker";
import {
  DECISION_PROVIDER_FOCUS,
  DecisionModelDefaults,
  DecisionProviderScreen,
} from "./DecisionModelSettings";
import {
  OPENAI_DECISIONS_FOCUS,
  OpenAIDecisionsScreen,
  openAIDecisionsEnabled,
  openAIDecisionsKeyLabel,
  openAIDecisionsKeyState,
} from "./OpenAIDecisionsSettings";
import { ProfileDecisionsSettings } from "./ProfileDecisionsSettings";
import {
  EmbeddingsScreen,
  embeddingProviderLabel,
  embeddingProviderNeedsKey,
} from "./EmbeddingsSettings";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { GuidedSetupButton } from "./guided-setup/GuidedSetupLauncher";
import { PlusIcon } from "../../icons/PlusIcon";
import {
  AUDIO_TRANSCRIPTION_FOCUS,
  EMBEDDINGS_FOCUS,
  modelServicesByKind,
  PROVIDER_KINDS,
  THIRD_PARTY_MODELS,
  type ModelServiceEntry,
  type ProviderKindEntry,
} from "./provider-kinds";
import {
  commandDiscoveryFailureDetail,
  describeCommandDiscoveryFailure,
} from "./command-discovery-failure";

const UNSPECIFIED_SOURCE_MODEL_KEY = "\0unspecified";

type ThreadMigrationSourceGroup = {
  acknowledgedCurrentRevisionCount: number;
  count: number;
  key: string;
  label: string;
  model?: string;
};

type PendingThreadMigration = {
  backend: BackendSummary;
  providerKey: string;
  justScheduled?: boolean;
  model: string;
  reasoningEffort?: string;
  selectedSourceKeys: string[];
  sourceGroups: ThreadMigrationSourceGroup[];
};

function migrationMatchesSelection(
  migration: DesktopProviderThreadModelMigration | undefined,
  pending: PendingThreadMigration,
): boolean {
  if (
    !migration
    || migration.model !== pending.model
    || migration.reasoningEffort !== pending.reasoningEffort
    || migration.sourceModels === undefined
  ) {
    return false;
  }
  const selectedKeys = new Set(pending.selectedSourceKeys);
  const selectedModels = pending.sourceGroups
    .filter((group) => group.model && selectedKeys.has(group.key))
    .map((group) => group.model as string)
    .sort();
  const migrationModels = [...migration.sourceModels].sort();
  return (
    selectedModels.length === migrationModels.length
    && selectedModels.every((model, index) => model === migrationModels[index])
    && selectedKeys.has(UNSPECIFIED_SOURCE_MODEL_KEY)
      === (migration.includeThreadsWithoutModel === true)
  );
}

export function ModelsSettings(props: {
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  skillProfileDirectories?: readonly SkillProfileDirectory[];
  skillProfileThreads?: readonly NavigationThreadSummary[];
  onSaveCodexSkillProfiles?: (profiles: CodexSkillProfile[]) => Promise<boolean>;
  cachedBackends?: BackendSummary[];
  claudeSignIn?: ClaudeSignInControls;
  desktopApi?: DesktopApi;
  /** Focused provider screen: "codex" or an ACP registry id. Omitted =
   *  the AI Providers hub (new-thread defaults + provider index). */
  focus?: string;
  /** Route within AI Providers — undefined returns to the hub. */
  onFocusChange?: (focus?: string) => void;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
  onReplaceSecret: (
    secret: DesktopSettingsSecretName,
    value: string,
  ) => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onSaveCodexPath: (path: string) => Promise<void>;
  onSaveCodexProfile: (profile: string) => Promise<void>;
  onSaveCodexAuthOverlay?: (enabled: boolean) => Promise<unknown>;
  onSaveProviderDefaults: (
    defaults: Record<string, DesktopProviderModelDefaults>,
  ) => Promise<void>;
  onSaveProviderThreadMigrations: (
    migrations: Record<string, DesktopProviderThreadModelMigration>,
  ) => Promise<boolean>;
  /** Persist the Helper model row on Settings → AI Providers. */
  onSaveHelperModels?: (
    helperModels: DesktopHelperModelSettings,
  ) => Promise<unknown>;
  /** Persist a provider screen's Task monitors row (the whole map). */
  onSaveTaskMonitorModels?: (
    taskMonitorModels: Record<string, DesktopTaskMonitorModelChoice>,
  ) => Promise<unknown>;
  onSaveUsageAccountGroups?: (groups: Record<string, string>) => Promise<unknown>;
  /** Persist a provider screen's Auto-compaction rules (every saved rule). */
  onSaveAutoCompaction?: (rules: DesktopAutoCompactionRule[]) => Promise<boolean>;
  /** Replaces one agent's Settings environment rows and custom models. */
  onSaveProviderEnvOverlay?: (backendId: string, overlay: ProviderEnvOverlay) => Promise<boolean>;
  /** Persist the global default Agent dispatch policy. */
  onSaveProviderAutomationDefault?: (
    mode: ProviderAutomationGlobalDefaultMode,
  ) => Promise<boolean>;
  /** Persist the per-provider automated invocation policy table. */
  onSaveProviderAutomationPolicies?: (
    policies: ProviderAutomationPolicyTable,
  ) => Promise<boolean>;
  /** Optional provider-specific automation policy extension slot. */
  renderAutomationPolicyExtension?: ProviderAutomationPolicyExtensionRenderer;
  onSaveCodexFastAllowed: (allowed: boolean) => Promise<boolean>;
  /** Persist Settings → Codex → Model providers. */
  onSaveCodexModelProviders?: (providers: CodexModelProviderSettings[], proxies?: OutpostModelProxyConfig[]) => Promise<boolean>;
  /** Persist Defaults → Decisions and the decision provider screens. */
  onSaveDecisionModels?: (settings: DesktopDecisionModelSettings) => Promise<unknown>;
  /** Persist AI Providers → OpenAI Decisions account ids. */
  onSaveOpenAIDecisions?: (settings: DesktopOpenAIDecisionsSettings) => Promise<unknown>;
  /** Persist AI Providers → Embeddings. A config write only; no provider request. */
  onSaveEmbeddings?: (settings: EmbeddingSettings, onError?: (message: string) => void) => Promise<boolean>;
  onAudioTranscriptionEnabledChange?: (enabled: boolean) => Promise<unknown>;
  onAudioTranscriptionProviderChange?: (provider: DesktopAudioTranscriptionProvider) => Promise<unknown>;
  onAudioTranscriptionApiKeyIdChange?: (apiKeyId: string | null) => Promise<unknown>;
  /** Saves `[models.claude] context_window`; main re-reads Claude's models. */
  onClaudeContextWindowChange?: (contextWindow: ClaudeContextWindowSetting) => Promise<unknown>;
  /** Persist whether PwrAgent downloads and prefers its own Codex build. */
  onManagedCodexBuildsChange?: (enabled: boolean) => Promise<boolean>;
  /** Persist which pwrdrvr/codex track the managed runtime follows. */
  onManagedCodexBuildChannelChange?: (
    channel: DesktopUpdateChannel,
  ) => Promise<DesktopSettingsSnapshot | undefined>;
  /** Jump to Experimental, where Token Miser is switched. */
  onOpenTokenMiser?: () => void;
  /** Persist a per-ACP-agent CLI-path override (also pins a discovered install). */
  onAcpCliPathChange: (registryId: string, cliPath: string) => Promise<boolean>;
  /** Persist a per-ACP-agent enabled flag (off = hidden from the model picker). */
  onAcpEnabledChange: (registryId: string, enabled: boolean) => Promise<void>;
}) {
  const [codexPath, setCodexPath] = useState(props.snapshot.models.codex.path.value);
  const [backends, setBackends] = useState<BackendSummary[]>(
    props.cachedBackends ?? [],
  );
  const claude = backends.find((backend) => backend.kind === "claude");
  const claudeStatus = claudeProviderStatus(claude?.claude);
  const decision = resolveDecisionModelSettings(
    props.snapshot.models.decisionModels,
  );
  const [catalogError, setCatalogError] = useState<string | undefined>();
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [checkingManagedCodex, setCheckingManagedCodex] = useState(false);
  const [managedCodexCheckError, setManagedCodexCheckError] =
    useState<string | undefined>();
  const catalogRefresh = useProviderCatalogRefresh(props.desktopApi);
  const catalogBusy = refreshingCatalog || catalogRefresh.running;
  const codex = props.snapshot.models.codex;
  const audioTranscriptionEnabled = props.snapshot.models.audioTranscriptionEnabled?.value ?? true;
  const audioTranscriptionProvider = props.snapshot.models.audioTranscriptionProvider?.value ?? "auto";
  const appleSpeechStatus = props.snapshot.models.audioTranscriptionAppleStatus;
  const [installingAppleSpeech, setInstallingAppleSpeech] = useState(false);
  const [appleSpeechInstallError, setAppleSpeechInstallError] = useState<string | undefined>();
  const [appleSpeechStatusOverride, setAppleSpeechStatusOverride] = useState<DesktopAppleSpeechStatus | undefined>();
  const [openCodeNewDraftSignal, setOpenCodeNewDraftSignal] = useState(0);
  const [openCodeAddKeyOpen, setOpenCodeAddKeyOpen] = useState(false);
  const [openCodeRotateKey, setOpenCodeRotateKey] = useState<DesktopApiKeySnapshotEntry | undefined>();
  const effectiveAppleSpeechStatus = appleSpeechStatusOverride ?? appleSpeechStatus;
  useEffect(() => {
    if (!appleSpeechStatusOverride || !appleSpeechStatus) return;
    if (
      appleSpeechStatus.availability === "ready"
      || appleSpeechStatus.availability === appleSpeechStatusOverride.availability
    ) {
      setAppleSpeechStatusOverride(undefined);
    }
  }, [appleSpeechStatus, appleSpeechStatusOverride]);
  const envForced = codex.path.source === "env";
  const managedCodexProgress = useManagedRuntimeProgress(props.desktopApi, "codex");
  const codexStatus = codexSetupStatus({
    codex,
    backend: backends.find((backend) => backend.kind === "codex"),
    managedProgress: managedCodexProgress,
  });
  const managedCodexRuntime = props.snapshot.runtime.tokenMiser?.managedCodex;
  const managedCodexRequiredBy = codex.managedBuildsRequiredBy;
  const managedCodexOn =
    managedCodexRequiredBy !== undefined
    || (codex.managedBuilds?.value ?? false);
  const showCodexTrack = managedCodexOn && props.focus === "codex";
  const [publishedCodexTrackTags, setPublishedCodexTrackTags] =
    useState<ManagedCodexTrackLookup>();
  const managedCodexCheckedAt = managedCodexRuntime?.checkedAt;
  const checkingCodexReleaseList = managedCodexProgress?.phase === "checking";
  useEffect(() => {
    setPublishedCodexTrackTags(undefined);
    if (!showCodexTrack || checkingCodexReleaseList) return;

    let current = true;
    void props.desktopApi?.readManagedCodexTrackTags?.().then((tags) => {
      if (current) setPublishedCodexTrackTags(tags);
    }).catch(() => {
      // An unavailable release list leaves the last known tags visible.
    });
    return () => { current = false; };
  }, [checkingCodexReleaseList, managedCodexCheckedAt, props.desktopApi, showCodexTrack]);
  // Atom may have verified a prerelease more recently than the cached REST
  // list. A current list owns both slots, including a missing release.
  const managedCodexTrackTags = publishedCodexTrackTags
    && publishedCodexTrackTags.observedAt >= (managedCodexCheckedAt ?? 0)
    ? publishedCodexTrackTags
    : managedCodexRuntime ?? {};
  const managedCodexInstalledAt =
    managedCodexProgress?.phase === "ready"
      ? managedCodexProgress.updatedAt
      : undefined;
  const onRefreshRef = useRef(props.onRefresh);
  onRefreshRef.current = props.onRefresh;
  const suppressSelfRefreshRef = useRef(false);
  const catalogInFlightCountRef = useRef(0);
  const catalogRequestIdRef = useRef(0);
  const appliedCatalogRequestIdRef = useRef(0);
  const appliedCatalogFetchedAtRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    // A background check finished an install; the snapshot still names the
    // old build. Keyed on the event, not the callback, so it cannot loop.
    if (managedCodexInstalledAt !== undefined) void onRefreshRef.current();
  }, [managedCodexInstalledAt]);
  // Automatic sources, plus any fixed candidate that failed. An operator who
  // pins a path needs to see why it was rejected — filtering config/env rows
  // out unconditionally hid the failure reason from the only person who could
  // act on it, including the "PowerShell shim" diagnostic, which is only ever
  // emitted for a path someone typed.
  // Automatic sources always list. A fixed (env/config) row lists when it
  // failed, so the operator can see why the path they pinned was rejected,
  // and when it is the current selection, so there is a "Using" row to point
  // at. Gate on the same predicate the row and the main process use: keying
  // on `failureReason` alone missed the most common rejection shape, which
  // upstream reports as executable:true with the reason in
  // `versionFailureReason`.
  const autoCandidates = codex.discovery.candidates.filter(
    (candidate) =>
      candidate.source === "path"
      || candidate.source === "application"
      || candidate.selected
      || !isValidatedDiscoveryCandidate(candidate),
  );
  // Per-field source pill text — shows where the effective value
  // comes from (config / env override / default). Used on both the
  // "Codex selection" and "Available paths" rows so the metadata is
  // visible exactly where it applies. The card header used to carry
  // a duplicate of this same chip; that's gone now.
  const codexSource =
    codex.path.source === "default" ? "auto" : sourceBadge(codex.path);
  const codexProfileSource =
    codex.profile.source === "default" ? "default" : sourceBadge(codex.profile);

  useEffect(() => {
    setCodexPath(codex.path.value);
  }, [codex.path.value, envForced]);

  useEffect(() => {
    if (props.cachedBackends) {
      setBackends(props.cachedBackends);
    }
  }, [props.cachedBackends]);

  // The all-provider refresh runs in main (`useProviderCatalogRefresh`); this
  // reads the catalog cache, or refreshes Codex alone from its own screen.
  const refreshCatalog = async (
    refreshModels: "codex" | false = false,
  ): Promise<boolean> => (await readCatalog(refreshModels)) === undefined;

  /** Re-read the provider catalog; the failure's message when it fails.
   *  A caller that shows the failure itself passes `reportsFailure`, so the
   *  models strip does not say it a second time. */
  const readCatalog = async (
    refreshModels: "codex" | false,
    options: { reportsFailure?: boolean; discovered?: boolean } = {},
  ): Promise<string | undefined> => {
    const requestId = ++catalogRequestIdRef.current;
    const fail = (message: string): string => {
      if (requestId >= appliedCatalogRequestIdRef.current) {
        appliedCatalogRequestIdRef.current = requestId;
        setCatalogError(options.reportsFailure ? undefined : message);
      }
      return message;
    };
    if (!props.desktopApi?.listBackends) {
      return fail("Provider model discovery is unavailable in this build.");
    }
    catalogInFlightCountRef.current += 1;
    setRefreshingCatalog(true);
    try {
      if (refreshModels && !options.discovered) {
        if (!props.desktopApi.refreshCodexDiscovery) {
          throw new Error("Codex executable discovery is unavailable in this build.");
        }
        await props.desktopApi.refreshCodexDiscovery({
          discoveryIntent: "settings-user-action",
        });
      }
      const response = await props.desktopApi.listBackends({
        includeUnavailable: true,
        ...(refreshModels
          ? {
              discoveryIntent: "settings-user-action" as const,
              refreshModels,
            }
          : {}),
      });
      if (
        requestId < appliedCatalogRequestIdRef.current
        || (
          typeof response.fetchedAt === "number"
          && appliedCatalogFetchedAtRef.current !== undefined
          && response.fetchedAt < appliedCatalogFetchedAtRef.current
        )
      ) {
        return undefined;
      }
      appliedCatalogRequestIdRef.current = requestId;
      if (typeof response.fetchedAt === "number") {
        appliedCatalogFetchedAtRef.current = response.fetchedAt;
      }
      setBackends(response.backends);
      setCatalogError(undefined);
      if (refreshModels) {
        // Notify shell/composer listeners without re-triggering this screen's
        // own cache-read listener (we already applied `response.backends`) or
        // the unrelated ACP catalog.
        suppressSelfRefreshRef.current = true;
        try {
          window.dispatchEvent(
            createBackendSummariesRefreshEvent({ provider: refreshModels }),
          );
        } finally {
          suppressSelfRefreshRef.current = false;
        }
        await props.onRefresh();
      }
      return undefined;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    } finally {
      catalogInFlightCountRef.current = Math.max(
        0,
        catalogInFlightCountRef.current - 1,
      );
      setRefreshingCatalog(catalogInFlightCountRef.current > 0);
    }
  };

  // OpenAI's Codex that PwrAgent installed: its daily update check and any
  // install report here, so a checksum failure or an offline backoff is not
  // silent. Retry asks for the install again, then rediscovers.
  const openAiCodexInstall = useOpenAiCodexInstall({
    desktopApi: props.desktopApi,
    discoveryIntent: "settings-user-action",
    // The install's discovery already selected the new Codex: read its
    // models, which the catalog cache does not have yet. A failure here shows
    // in the models strip, not as an install failure.
    onInstalled: async () => {
      await readCatalog("codex", { discovered: true });
    },
  });

  const checkManagedCodexUpdates = async (): Promise<void> => {
    setManagedCodexCheckError(undefined);
    setCheckingManagedCodex(true);
    try {
      await checkForManagedCodexUpdates(props.desktopApi, managedCodexRuntime?.version);
      await props.onRefresh();
      await refreshCatalog();
    } catch (error) {
      setManagedCodexCheckError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setCheckingManagedCodex(false);
    }
  };

  const changeManagedCodexTrack = async (
    channel: DesktopUpdateChannel,
  ): Promise<void> => {
    setManagedCodexCheckError(undefined);
    // Main can discover a new release while saving the track. Use the
    // installed version from the write response to decide whether to probe.
    const saved = await props.onManagedCodexBuildChannelChange?.(channel);
    const installedVersion = saved?.runtime.tokenMiser?.managedCodex?.version;
    if (installedVersion === undefined || installedVersion === managedCodexRuntime?.version) {
      return;
    }
    try {
      // The track's build is a different Codex, and its models can differ.
      await refreshManagedCodexModelCatalog(props.desktopApi);
      await refreshCatalog();
    } catch (error) {
      setManagedCodexCheckError(
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  useEffect(() => {
    void refreshCatalog();
    // Mount is a cache-only read. Provider discovery belongs to the explicit
    // all-provider Refresh action at the top of the Providers list, not
    // navigation into Settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.desktopApi]);

  useEffect(() => {
    const refresh = (): void => {
      if (suppressSelfRefreshRef.current) {
        return;
      }
      void refreshCatalog();
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, refresh);
    return () => {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.desktopApi]);

  // A Claude check or sign-in re-inspected Claude in main; read back the
  // summary it left so this list, the nav, and the composer agree with it.
  const readClaudeSummary = async (): Promise<void> => {
    if (!props.desktopApi?.listBackends) return;
    const result = await props.desktopApi.listBackends({ includeUnavailable: true });
    setBackends(result.backends);
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  };

  const saveCodexPath = (path: string): void => {
    // Skip a no-op write. Without this, blur alone flips `saving` true
    // synchronously, which disables the button being clicked before mouseup
    // and Chromium then dispatches no click at all — so clicking Use while
    // focus is in this field silently does nothing. It also stops a plain
    // tab-through from rewriting config.toml and re-running discovery.
    if (path.trim() === codex.path.value.trim()) {
      return;
    }
    void props.onSaveCodexPath(path.trim());
  };

  // Names and status for the hub index + focused-screen titles. This is a
  // cache-only catalog read; explicit Refresh/Verify actions own discovery.
  const acpCatalog = useAcpAgentCatalog(props.desktopApi);
  const orderedAcpEntries = displayOrderedAcpEntries(acpCatalog.entries);
  const focusedAcpEntry =
    props.focus && props.focus !== "codex"
      ? acpCatalog.entries.find((entry) => entry.registryId === props.focus)
      : undefined;
  const editDefaults = (): void => props.onFocusChange?.(undefined);

  const checklistShowsOpenAiInstall =
    (props.focus === "codex" || props.focus === "codex-skill-profiles")
    && codexStatus.action === "install"
    && !envForced
    && props.desktopApi?.refreshCodexDiscovery !== undefined;

  const codexSection = (
      <SettingsSection eyebrow="Models" title="Codex">
        <div className="settings-fields">
          {(openAiCodexInstall.progress || openAiCodexInstall.error)
            && !checklistShowsOpenAiInstall ? (
            <SettingsField
              layout="stacked"
              label="OpenAI Codex"
              sub="PwrAgent installs OpenAI's Codex release and keeps it up to date."
              source="openai/codex"
              error={openAiCodexInstall.progress?.phase === "failed" ? undefined : openAiCodexInstall.error}
              control={openAiCodexInstall.progress ? (
                <ManagedRuntimeProgressStrip
                  progress={openAiCodexInstall.progress}
                  onRetry={openAiCodexInstall.installing
                    ? undefined
                    : () => void openAiCodexInstall.install()}
                />
              ) : (
                <div className="settings-inline-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={() => void openAiCodexInstall.install()}
                  >
                    Try again
                  </button>
                </div>
              )}
            />
          ) : null}
          {props.onManagedCodexBuildsChange ? (
            <ToggleField
              checked={managedCodexOn}
              disabled={props.saving || catalogBusy}
              label="PwrAgent build"
              switchQualifier="Codex"
              // The write holds until the verified download finishes, so
              // "Saving…" alone would name only the shortest part of the wait.
              pendingLabel="Downloading and installing…"
              source={managedCodexOn ? "pwrdrvr/codex" : undefined}
              sub="PwrAgent downloads, verifies and installs its own Codex build from pwrdrvr/codex and uses it for new threads."
              lockedReason={
                managedCodexRequiredBy === "token-miser" ? (
                  <>
                    <strong>Can't be turned off while Token Miser is on.</strong>{" "}
                    Token Miser only works on PwrAgent's Codex build. Turn
                    Token Miser off to change this.
                  </>
                ) : undefined
              }
              lockedAction={
                managedCodexRequiredBy === "token-miser"
                && props.onOpenTokenMiser ? (
                  <div className="settings-inline-actions">
                    <button
                      className="button button--ghost"
                      type="button"
                      onClick={props.onOpenTokenMiser}
                    >
                      Open Token Miser
                    </button>
                  </div>
                ) : undefined
              }
              actions={
                managedCodexProgress ? (
                  <ManagedRuntimeProgressStrip
                    progress={managedCodexProgress}
                    waitingForIdle={managedCodexRuntime?.state === "pending-switch"}
                    onRetry={() => void checkManagedCodexUpdates()}
                  />
                ) : managedCodexOn ? (
                  <ManagedCodexStatus
                    busy={props.saving === true || catalogBusy || checkingManagedCodex}
                    refreshing={checkingManagedCodex}
                    runtime={managedCodexRuntime}
                    error={managedCodexCheckError}
                    onCheckForUpdates={() => void checkManagedCodexUpdates()}
                  />
                ) : null
              }
              onChange={(next) => {
                return props.onManagedCodexBuildsChange?.(next).then((saved) => {
                  if (saved) {
                    return props.onRefresh();
                  }
                }) ?? Promise.resolve();
              }}
            />
          ) : null}
          {managedCodexOn && props.onManagedCodexBuildChannelChange ? (
            <SegmentedField
              label="Build track"
              sub={MANAGED_BUILD_TRACK_SUB}
              disabled={props.saving || catalogBusy || checkingManagedCodex}
              options={managedBuildTrackOptions(managedCodexTrackTags)}
              // Same wait as the switch above: the config write, then the
              // release check that installs and activates the track's build.
              pendingLabel="Downloading and installing…"
              value={
                codex.managedBuildChannel?.value
                ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT
              }
              onChange={changeManagedCodexTrack}
            />
          ) : null}
          <SettingsField
            layout="stacked"
            label="Codex path"
            fieldId={CODEX_PATH_FIELD_ID}
            sub="Absolute path to the Codex binary. Leave blank to use auto discovery."
            source={codexSource}
            control={
              <>
                <input
                  aria-label="Codex path"
                  className="settings-input"
                  disabled={props.saving || envForced}
                  placeholder="Auto discovery"
                  value={codexPath}
                  // Blur still commits, so tabbing away or closing Settings
                  // does not silently discard a typed path. Path actions settle
                  // the pending value themselves: saving here would flip
                  // `saving` before mouseup, disable the action, and swallow
                  // its click. Unrelated buttons still need the blur commit.
                  onBlur={(event) => {
                    if (
                      event.relatedTarget instanceof HTMLButtonElement
                      && event.relatedTarget.closest("[data-codex-path-actions]")
                    ) {
                      return;
                    }
                    saveCodexPath(codexPath);
                  }}
                  onChange={(event) => setCodexPath(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      saveCodexPath(codexPath);
                    }
                  }}
                />
                <div
                  className="settings-inline-actions"
                  data-codex-path-actions
                >
                  <button
                    className="button button--primary"
                    disabled={
                      props.saving
                      || envForced
                      || codexPath.trim() === codex.path.value.trim()
                    }
                    type="button"
                    onClick={() => saveCodexPath(codexPath)}
                  >
                    Save path
                  </button>
                  <button
                    className="button button--secondary"
                    disabled={
                      props.saving || envForced || !codex.path.value.trim()
                    }
                    type="button"
                    onClick={() => {
                      setCodexPath("");
                      saveCodexPath("");
                    }}
                  >
                    Use auto discovery
                  </button>
                </div>
              </>
            }
            help={
              envForced
                ? "PWRAGENT_CODEX_COMMAND controls this path for the current process."
                : undefined
            }
          />

          <SettingsField
            layout="stacked"
            label="Available paths"
            sub="Detected on this machine. The newest supported version is used automatically."
            source={codexSource}
            control={
              <>
                <div
                  className="settings-paths"
                  aria-label="Codex discovery"
                  data-codex-path-actions
                >
                  {autoCandidates.length === 0 ? (
                    <p className="settings-empty">No Codex candidates found.</p>
                  ) : (
                    autoCandidates.map((candidate) => (
                      <CodexCandidateRow
                        key={`${candidate.source}:${candidate.command}`}
                        candidate={candidate}
                        disabled={props.saving || envForced}
                        onUse={(command) => {
                          setCodexPath(command);
                          saveCodexPath(command);
                        }}
                      />
                    ))
                  )}
                </div>
              </>
            }
          />
          <SettingsField
            layout="stacked"
            label="Auth profile"
            fieldId={CODEX_AUTH_PROFILE_FIELD_ID}
            sub="Select the Codex home used for auth, config, sessions, skills, and state on the next app launch."
            source={codexProfileSource}
            error={codex.profiles.error}
            control={
              <div
                className="settings-paths"
                aria-label="Codex auth profiles"
              >
                <div className="settings-inline-actions">
                  <CodexAuthProfileCreateButton
                    desktopApi={props.desktopApi}
                    disabled={props.saving}
                    existingProfiles={codex.profiles.profiles}
                    onCreated={props.onSaveCodexProfile}
                  />
                </div>
                {codex.profiles.profiles.map((profile) => (
                  <CodexProfileRow
                    key={profile.name || "default"}
                    profile={profile}
                    desktopApi={props.desktopApi}
                    disabled={props.saving}
                    onAuthenticated={props.onRefresh}
                    onUse={(profileName) => {
                      void props.onSaveCodexProfile(profileName);
                    }}
                  />
                ))}
              </div>
            }
          />
          {props.onSaveCodexAuthOverlay ? (
            <CodexSharedHistoryField
              disabled={props.saving}
              setting={codex.authOverlay ?? { value: false, source: "default" }}
              status={codex.authOverlayStatus}
              onChange={props.onSaveCodexAuthOverlay}
            />
          ) : null}
        </div>
      </SettingsSection>
  );

  const saveDecisionModels = async (settings: DesktopDecisionModelSettings) =>
    await props.onSaveDecisionModels?.(settings);
  const decisionProvider = DECISION_PROVIDER_IDS.find((id) => DECISION_PROVIDER_FOCUS[id] === props.focus);
  const applySnapshot = (nextSnapshot: DesktopSettingsSnapshot) => {
    if (props.onApplySnapshot) props.onApplySnapshot(nextSnapshot);
    else void props.onRefresh();
  };
  if (decisionProvider) {
    return (
      <DecisionProviderScreen
        provider={decisionProvider}
        snapshot={props.snapshot}
        desktopApi={props.desktopApi}
        saving={props.saving}
        onSave={saveDecisionModels}
        onApplySnapshot={applySnapshot}
        onClearSecret={props.onClearSecret}
      />
    );
  }

  const refreshProviderCatalogs = props.desktopApi?.refreshCodexModelProviderCatalogs
    ? async (providerIds?: string[]) => {
        await props.desktopApi?.refreshCodexModelProviderCatalogs?.(
          providerIds?.length ? { providerIds } : undefined,
        );
        if (!await refreshCatalog(false)) {
          throw new Error("The model list was read, but this window could not load it. Reopen Settings to see it.");
        }
      }
    : undefined;
  const providerProps = {
    backends,
    desktopApi: props.desktopApi,
    snapshot: props.snapshot,
    providers: codex.providers ?? [],
    saving: props.saving,
    onApplySnapshot: applySnapshot,
    onRefresh: props.onRefresh,
    onRefreshCatalogs: refreshProviderCatalogs
      ? (providerId: string) => refreshProviderCatalogs([providerId])
      : undefined,
    onManageApiKeys: props.onFocusChange ? () => props.onFocusChange?.(API_KEYS_FOCUS) : undefined,
  };

  if (props.focus === "model-providers" || props.focus?.startsWith("model-providers/")) {
    return (
      <SettingsSectionStack paneId="models-providers" aria-label="Model providers settings">
        {props.onSaveCodexModelProviders ? (
          <ModelProvidersSettings
            harness="all"
            initialAction={props.focus.slice("model-providers/".length)}
            codexHomesKey={[
              codex.profiles.effectiveCodexHome,
              ...codex.profiles.profiles.map((profile) => profile.codexHome),
            ].join("\n")}
            {...providerProps}
            onSave={props.onSaveCodexModelProviders}
          />
        ) : null}
      </SettingsSectionStack>
    );
  }

  if (props.focus === API_KEYS_FOCUS) {
    return (
      <ApiKeysScreen
        onAddProvider={(id) => props.onFocusChange?.("model-providers/key/" + id)}
        snapshot={props.snapshot}
        backends={backends}
        desktopApi={props.desktopApi}
        saving={props.saving}
        onApplySnapshot={applySnapshot}
      />
    );
  }

  if (props.focus === OPENAI_DECISIONS_FOCUS) {
    return (
      <OpenAIDecisionsScreen
        snapshot={props.snapshot}
        desktopApi={props.desktopApi}
        saving={props.saving}
        onSave={async (settings) => await props.onSaveOpenAIDecisions?.(settings)}
        onApplySnapshot={applySnapshot}
        onClearSecret={props.onClearSecret}
      />
    );
  }

  if (props.focus === EMBEDDINGS_FOCUS) {
    return (
      <EmbeddingsScreen
        snapshot={props.snapshot}
        desktopApi={props.desktopApi}
        saving={props.saving}
        onSave={async (settings, onError) => await props.onSaveEmbeddings?.(settings, onError) ?? false}
        onApplySnapshot={applySnapshot}
      />
    );
  }

  if (props.focus === AUDIO_TRANSCRIPTION_FOCUS) {
    const providerOptions: SelectOption<DesktopAudioTranscriptionProvider>[] = [
      { value: "auto", label: "Automatic (Apple on-device, then OpenAI)" },
      { value: "apple", label: "Apple on-device (macOS 26+)" },
      { value: "openai", label: "OpenAI Realtime" },
    ];
    const showAppleSpeechStatus = effectiveAppleSpeechStatus !== undefined
      && effectiveAppleSpeechStatus.availability !== "unsupported";
    const appleStatusSub = !effectiveAppleSpeechStatus
      ? ""
      : effectiveAppleSpeechStatus.availability === "ready"
        ? `Ready on this Mac (${effectiveAppleSpeechStatus.locales.length} ${effectiveAppleSpeechStatus.locales.length === 1 ? "locale" : "locales"} installed). Runs locally with no API key or network.`
        : effectiveAppleSpeechStatus.availability === "assets-missing"
          ? "Apple on-device Speech is supported on this Mac, but no speech language model is installed yet."
          : effectiveAppleSpeechStatus.availability === "needs-macos-26"
            ? "Requires macOS 26 or later."
            : "The Apple speech helper is unavailable in this build.";
    const installAppleSpeechAssets = async (): Promise<void> => {
      const install = props.desktopApi?.dictation?.installAppleAssets;
      if (!install || installingAppleSpeech) return;
      setInstallingAppleSpeech(true);
      setAppleSpeechInstallError(undefined);
      try {
        const nextStatus = await install();
        setAppleSpeechStatusOverride(nextStatus);
      } catch (error) {
        setAppleSpeechInstallError(
          error instanceof Error
            ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
            : "Could not download the Apple speech model.",
        );
      } finally {
        setInstallingAppleSpeech(false);
      }
    };
    return (
      <SettingsSectionStack paneId="models-audio-transcription" aria-label="Audio transcription settings">
        <SettingsPanelHead
          eyebrow="AI Providers"
          title="Audio transcription"
          help={`Use the composer microphone to dictate into your draft. On macOS 26+, Apple on-device Speech runs locally for free with no API key. OpenAI gpt-live-transcribe bills your API project ${DICTATION_PRICE} of audio.`}
        />
        <SettingsSection title="Connection" sectionId="audio-transcription-connection">
          <div className="settings-fields">
            {props.onAudioTranscriptionEnabledChange ? (
              <ToggleField
                checked={audioTranscriptionEnabled}
                disabled={props.saving}
                label="Enabled"
                switchQualifier="Audio transcription"
                sub="Show the composer microphone when a transcription engine is ready. Turning this off keeps saved keys."
                onChange={props.onAudioTranscriptionEnabledChange}
              />
            ) : null}
            {props.onAudioTranscriptionProviderChange ? (
              <SettingsField
                layout="trailing"
                label="Transcription engine"
                sub="Automatic prefers Apple on-device Speech on macOS 26+ when installed, and falls back to OpenAI when an API key is saved."
                control={
                  <Select
                    aria-label="Transcription engine"
                    className="settings-select"
                    disabled={props.saving}
                    value={audioTranscriptionProvider}
                    options={providerOptions}
                    onChange={(nextProvider) => {
                      if (nextProvider === audioTranscriptionProvider) return;
                      void props.onAudioTranscriptionProviderChange?.(nextProvider);
                    }}
                  />
                }
              />
            ) : null}
            {showAppleSpeechStatus ? (
              <SettingsField
                layout="trailing"
                label="Apple on-device Speech"
                sub={appleStatusSub}
                error={appleSpeechInstallError}
                control={
                  effectiveAppleSpeechStatus.availability === "assets-missing"
                    && props.desktopApi?.dictation?.installAppleAssets ? (
                    <button
                      type="button"
                      className="settings-button"
                      disabled={props.saving || installingAppleSpeech}
                      onClick={() => void installAppleSpeechAssets()}
                    >
                      {installingAppleSpeech ? "Downloading speech model…" : "Download speech model"}
                    </button>
                  ) : (
                    <span className="settings-field-value">
                      {effectiveAppleSpeechStatus.availability === "ready"
                        ? "Ready"
                        : effectiveAppleSpeechStatus.availability === "assets-missing"
                          ? "Model needed"
                          : effectiveAppleSpeechStatus.availability === "needs-macos-26"
                            ? "Requires macOS 26+"
                            : "Unavailable"}
                    </span>
                  )
                }
              />
            ) : null}
            <ApiKeyPicker
              label="OpenAI project API key"
              sub="Use an OpenAI Platform project key with Realtime API access. Billing is separate from your ChatGPT or Codex subscription."
              feature="audio_transcription"
              snapshot={props.snapshot}
              desktopApi={props.desktopApi}
              selectedKeyId={props.snapshot.models.audioTranscriptionApiKeyId}
              legacyConfigured={Boolean(props.snapshot.apiKeys?.legacySlots.audioTranscription)}
              disabled={props.saving}
              onApplySnapshot={applySnapshot}
              onClearLegacy={() => props.onClearSecret("openaiTranscriptionApiKey")}
              onSelectKeyId={async (apiKeyId) => {
                await props.onAudioTranscriptionApiKeyIdChange?.(apiKeyId ?? null);
              }}
            />
          </div>
        </SettingsSection>
      </SettingsSectionStack>
    );
  }

  if (props.focus === "claude") {
    return (
      <SettingsSectionStack paneId="models-claude" aria-label="Claude provider settings">
        <SettingsPanelHead
          eyebrow="AI Providers"
          title="Claude"
          help="PwrAgent runs Claude Code with your CLI sign-in."
        />
        <ClaudeSetupChecklist
          backend={claude}
          desktopApi={props.desktopApi}
          claudeSignIn={props.claudeSignIn}
          onChecked={readClaudeSummary}
        />
        <ProviderDefaultsStrip
          backendKind="claude"
          backends={backends}
          defaults={props.snapshot.models.providerDefaults ?? {}}
          error={catalogError}
          onEditDefaults={editDefaults}
        />
        {props.onSaveTaskMonitorModels ? (
          <TaskMonitorModelSettings
            backendId="claude"
            providerLabel="Claude"
            backends={backends}
            helperModels={props.snapshot.models.helperModels ?? { helpers: {} }}
            choices={props.snapshot.models.taskMonitorModels ?? {}}
            catalogReading={refreshingCatalog}
            saving={props.saving}
            onSave={props.onSaveTaskMonitorModels}
          />
        ) : null}
        {props.onSaveAutoCompaction ? (
          <AutoCompactionSettings
            backendId="claude"
            providerLabel="Claude"
            backends={backends}
            saved={props.snapshot.models.autoCompaction ?? []}
            saving={props.saving}
            onSave={props.onSaveAutoCompaction}
          />
        ) : null}
        {props.onSaveProviderAutomationPolicies ? (
          <ProviderAutomationPolicySettings
            backendId="claude"
            providerLabel="Claude"
            globalDefault={props.snapshot.models.providerAutomationDefault?.value}
            policies={props.snapshot.models.providerAutomationPolicies ?? {}}
            status={props.snapshot.models.providerAutomationStatus?.claude}
            saving={props.saving}
            onSave={props.onSaveProviderAutomationPolicies}
            renderProviderExtension={props.renderAutomationPolicyExtension}
          />
        ) : null}
        <ClaudeSettings
          backend={claude}
          contextWindow={props.snapshot.models.claudeContextWindow?.value}
          onContextWindowChange={props.onClaudeContextWindowChange}
          customModelIds={props.snapshot.models.providerEnvOverlays?.claude?.customModels.map((model) => model.id)}
        />
        {props.onSaveProviderEnvOverlay ? (
          <ProviderEnvironmentSettings
            backendId="claude"
            providerLabel="Claude Code"
            snapshot={props.snapshot}
            desktopApi={props.desktopApi}
            saving={props.saving === true}
            onApplySnapshot={applySnapshot}
            onSave={async (overlay) => await props.onSaveProviderEnvOverlay?.("claude", overlay) ?? false}
          />
        ) : null}
      </SettingsSectionStack>
    );
  }

  if (props.focus === "codex" || props.focus === "codex-skill-profiles") {
    return (
      <SettingsSectionStack
        paneId="models-codex"
        aria-label="Codex provider settings"
        focusSectionId={props.focus === "codex-skill-profiles" ? "skill-profiles" : undefined}
      >
        <SettingsPanelHead
          eyebrow="AI Providers"
          title="Codex"
          help="Setup and sign-in, the Codex binary, auth profiles, and models for OpenAI threads."
        />
        <CodexSetupChecklist
          codex={codex}
          backend={backends.find((backend) => backend.kind === "codex")}
          desktopApi={props.desktopApi}
          managedProgress={managedCodexProgress}
          openAiCodexInstall={openAiCodexInstall}
          busy={props.saving === true || catalogBusy}
          onRefreshCodex={() => readCatalog("codex", { reportsFailure: true })}
          onUseAutoDiscovery={envForced ? undefined : () => {
            setCodexPath("");
            saveCodexPath("");
          }}
          onSignedIn={async () => {
            const failure = await readCatalog("codex", { discovered: true });
            if (failure !== undefined) {
              await props.onRefresh();
            }
          }}
        />
        <ProviderDefaultsStrip
          backendKind="codex"
          backends={backends}
          codexFastAllowed={props.snapshot.models.codex.allowFast?.value ?? true}
          defaults={props.snapshot.models.providerDefaults ?? {}}
          error={catalogError}
          onEditDefaults={editDefaults}
        />
        {codexSection}
        {props.onSaveAutoCompaction ? (
          <AutoCompactionSettings
            backendId="codex"
            providerLabel="Codex"
            backends={backends}
            saved={props.snapshot.models.autoCompaction ?? []}
            saving={props.saving}
            onSave={props.onSaveAutoCompaction}
          />
        ) : null}
        {props.onSaveProviderAutomationPolicies ? (
          <ProviderAutomationPolicySettings
            backendId="codex"
            providerLabel="Codex"
            globalDefault={props.snapshot.models.providerAutomationDefault?.value}
            policies={props.snapshot.models.providerAutomationPolicies ?? {}}
            status={props.snapshot.models.providerAutomationStatus?.codex}
            saving={props.saving}
            onSave={props.onSaveProviderAutomationPolicies}
            renderProviderExtension={props.renderAutomationPolicyExtension}
          />
        ) : null}
        {props.onSaveCodexModelProviders ? (
          <ModelProvidersSettings
            harness="codex"
            onAllProviders={() => props.onFocusChange?.("model-providers")}
            codexHomesKey={[
              codex.profiles.effectiveCodexHome,
              ...codex.profiles.profiles.map((profile) => profile.codexHome),
            ].join("\n")}
            {...providerProps}
            onSave={props.onSaveCodexModelProviders}
          />
        ) : null}
        {props.onSaveCodexSkillProfiles ? (
          <CodexSkillProfilesSettings
            profiles={props.snapshot.models.codex.skillProfiles ?? []}
            desktopApi={props.desktopApi}
            directories={props.skillProfileDirectories}
            threads={props.skillProfileThreads}
            onSave={props.onSaveCodexSkillProfiles}
          />
        ) : null}
        {props.onSaveUsageAccountGroups ? (
          <UsageAccountSettings
            backend="codex"
            groups={props.snapshot.models.usageAccountGroups ?? {}}
            saving={props.saving}
            onSave={props.onSaveUsageAccountGroups}
          />
        ) : null}
      </SettingsSectionStack>
    );
  }

  if (props.focus) {
    const isOpenCodeFocus = props.focus === "opencode" || focusedAcpEntry?.registryId === "opencode";
    const openCodeBackend = isOpenCodeFocus
      ? backends.find((backend) => backend.kind === "acp:opencode")
      : undefined;
    const openCodeProviders = openCodeBackend?.openCodeModelProviders;
    const openCodeTokenMiserEnabled = isOpenCodeFocus
      && (props.snapshot.runtime?.tokenMiser?.activation?.state === "active"
        || openCodeBackend?.tokenMiser?.enabled === true);
    const openCodeModelCount = openCodeBackend?.launchpadOptions?.models?.length;
    const openReplaceKeyForId = (apiKeyId: string | undefined) => {
      const record = apiKeyId
        ? props.snapshot.apiKeys?.keys.find((entry) => entry.id === apiKeyId)
        : undefined;
      if (record) {
        setOpenCodeRotateKey(record);
      } else {
        props.onFocusChange?.(API_KEYS_FOCUS);
      }
    };
    return (
      <SettingsSectionStack
        paneId={`models-${props.focus}`}
        aria-label={`${focusedAcpEntry?.name ?? "Provider"} settings`}
      >
        <SettingsPanelHead
          eyebrow="AI Providers"
          title={focusedAcpEntry?.name ?? "Provider"}
          help={isOpenCodeFocus
            ? "Runs third-party models over Chat Completions with keys PwrAgent holds. No OpenCode account needed."
            : "Setup and sign-in, detected binaries, and models for this agent."}
        />
        <AcpAgentsSettings
          catalogRefreshing={catalogBusy}
          desktopApi={props.desktopApi}
          only={props.focus}
          saving={props.saving}
          snapshot={props.snapshot}
          openCodeProviders={openCodeProviders}
          openCodeTokenMiserEnabled={openCodeTokenMiserEnabled}
          openCodeModelCount={openCodeModelCount}
          onAddOpenCodeProvider={isOpenCodeFocus && props.onSaveCodexModelProviders
            ? () => setOpenCodeNewDraftSignal((value) => value + 1)
            : undefined}
          onAddOpenCodeApiKey={isOpenCodeFocus
            ? () => setOpenCodeAddKeyOpen(true)
            : undefined}
          onReplaceOpenCodeKey={isOpenCodeFocus
            ? (provider) => openReplaceKeyForId(provider.apiKeyId)
            : undefined}
          onRefreshOpenCodeProviders={isOpenCodeFocus && refreshProviderCatalogs
            ? async () => {
                const ids = (openCodeProviders ?? [])
                  .filter((provider) => provider.source === "provider")
                  .map((provider) => provider.id);
                await refreshProviderCatalogs(ids.length > 0 ? ids : undefined);
              }
            : undefined}
          onSaveProviderAutomationPolicies={props.onSaveProviderAutomationPolicies}
          renderAutomationPolicyExtension={props.renderAutomationPolicyExtension}
          onCliPathChange={props.onAcpCliPathChange}
          onEnabledChange={props.onAcpEnabledChange}
        >
          <ProviderDefaultsStrip
            backendKind={focusedAcpEntry?.backendId}
            backends={backends}
            defaults={props.snapshot.models.providerDefaults ?? {}}
            error={catalogError}
            onEditDefaults={editDefaults}
          />
          {isOpenCodeFocus && props.onSaveCodexModelProviders ? (
            <ModelProvidersSettings
              harness="opencode"
              onAllProviders={() => props.onFocusChange?.("model-providers")}
              anchorId={OPENCODE_MODEL_PROVIDERS_SECTION_ID}
              openNewDraftSignal={openCodeNewDraftSignal}
              {...providerProps}
              onReplaceVaultKey={(apiKeyId) => openReplaceKeyForId(apiKeyId)}
              onSave={props.onSaveCodexModelProviders}
            />
          ) : null}
          {focusedAcpEntry && props.onSaveTaskMonitorModels ? (
            <TaskMonitorModelSettings
              backendId={focusedAcpEntry.backendId}
              providerLabel={focusedAcpEntry.name}
              backends={backends}
              helperModels={props.snapshot.models.helperModels ?? { helpers: {} }}
              choices={props.snapshot.models.taskMonitorModels ?? {}}
              catalogReading={refreshingCatalog}
              saving={props.saving}
              onSave={props.onSaveTaskMonitorModels}
            />
          ) : null}
          {focusedAcpEntry && props.onSaveAutoCompaction ? (
            <AutoCompactionSettings
              backendId={focusedAcpEntry.backendId}
              providerLabel={focusedAcpEntry.name}
              backends={backends}
              saved={props.snapshot.models.autoCompaction ?? []}
              saving={props.saving}
              onSave={props.onSaveAutoCompaction}
            />
          ) : null}
          {focusedAcpEntry && props.onSaveProviderEnvOverlay && isProviderEnvOverlayBackend(focusedAcpEntry.backendId) ? (
            <ProviderEnvironmentSettings
              backendId={focusedAcpEntry.backendId}
              providerLabel={focusedAcpEntry.name}
              snapshot={props.snapshot}
              desktopApi={props.desktopApi}
              saving={props.saving === true}
              onApplySnapshot={applySnapshot}
              onSave={async (overlay) => await props.onSaveProviderEnvOverlay?.(focusedAcpEntry.backendId, overlay) ?? false}
            />
          ) : null}
          {focusedAcpEntry && props.onSaveUsageAccountGroups ? (
            <UsageAccountSettings
              backend={focusedAcpEntry.backendId}
              groups={props.snapshot.models.usageAccountGroups ?? {}}
              saving={props.saving}
              onSave={props.onSaveUsageAccountGroups}
            />
          ) : null}
        </AcpAgentsSettings>
        {openCodeAddKeyOpen ? (
          <AddApiKeyDialog
            snapshot={props.snapshot}
            desktopApi={props.desktopApi}
            initialProvider="mathos"
            // An OpenAI or Anthropic key added here would land in Keys not used.
            allowedProviders={OPENCODE_STANDALONE_KEY_PROVIDERS}
            onCreated={(_key, nextSnapshot) => {
              applySnapshot(nextSnapshot);
              void refreshCatalog(false);
            }}
            onClose={() => setOpenCodeAddKeyOpen(false)}
          />
        ) : null}
        {openCodeRotateKey ? (
          <RotateApiKeyDialog
            entry={openCodeRotateKey}
            desktopApi={props.desktopApi}
            onRotated={(nextSnapshot) => {
              applySnapshot(nextSnapshot);
              void refreshCatalog(false);
            }}
            onClose={() => setOpenCodeRotateKey(undefined)}
          />
        ) : null}
      </SettingsSectionStack>
    );
  }

  return (
    <SettingsSectionStack paneId="models" aria-label="Model settings">
      <SettingsPanelHead
        eyebrow="Models"
        title="AI providers"
        help="Choose models for new threads and for work PwrAgent starts on its own, inspect discovered models, and configure provider credentials."
      />

      <SettingsSection
        eyebrow="Models"
        title="Providers"
        sectionId="provider-index"
        description="Each provider has its own screen for paths, auth, and connection checks."
        searchKeywords={["refresh all providers", "model catalog", "discovered models", "set up an agent"]}
      >
        <ProviderCatalogRefreshPanel
          controller={catalogRefresh}
          disabled={refreshingCatalog || props.saving}
          catalogError={catalogError}
          onShowNotice={props.onShowNotice}
          action={
            <GuidedSetupButton request={{ flow: "agents" }} variant="primary">
              <PlusIcon size={14} />
              Set up an agent
            </GuidedSetupButton>
          }
        />
        <div className="settings-index" aria-label="Provider index">
          <ProviderKindGroup kind={THIRD_PARTY_MODELS}>
            <SettingsIndexRow
              name={THIRD_PARTY_MODELS.name}
              chip={String(providerProps.providers.length)}
              onOpen={() => props.onFocusChange?.(THIRD_PARTY_MODELS.focus)}
            />
          </ProviderKindGroup>
          <ProviderKindGroup kind={PROVIDER_KINDS[0]}>
            {(() => {
              const codexProviders = [...codexModelProviderLabels(backends).values()];
              const codexMeta = codexProviders.length > 0
                ? ["OpenAI", ...codexProviders].join(" · ")
                : codex.discovery.selectedCommand ?? "No executable selected";
              return (
                <SettingsIndexRow
                  name="Codex"
                  meta={codexMeta}
                  chip={codexStatus.label}
                  chipKind={codexStatus.tone}
                  onOpen={() => props.onFocusChange?.("codex")}
                />
              );
            })()}
            <SettingsIndexRow
              name="Claude"
              meta={claude?.claude?.executable
                ?? (claude?.claude ? "Claude Code not found" : "Not checked yet")}
              chip={claudeStatus.label}
              chipKind={claudeStatus.tone}
              onOpen={() => props.onFocusChange?.("claude")}
            />
            {orderedAcpEntries.map((entry) => {
              const enabled = acpAgentEnabledInSnapshot(
                props.snapshot,
                entry.registryId,
              );
              const isOpenCode = entry.registryId === "opencode";
              const openCodeBackend = isOpenCode
                ? backends.find((backend) => backend.kind === "acp:opencode")
                : undefined;
              const openCodeProviders = openCodeBackend?.openCodeModelProviders;
              const openCodeAttention = isOpenCode
                ? openCodeProvidersAttentionSummary(openCodeProviders)
                : undefined;
              const status = acpSetupStatus(entry, {
                enabled,
                registryId: entry.registryId,
                ...(isOpenCode
                  ? {
                      openCodeProviders,
                      openCodeModelCount: openCodeBackend?.launchpadOptions?.models?.length,
                    }
                  : {}),
              });
              const openCodeLabels = isOpenCode
                ? [...openCodeModelProviderLabels(backends).values()]
                : [];
              const meta = isOpenCode && openCodeLabels.length > 0
                ? openCodeLabels.join(" · ")
                : isOpenCode && entry.activeCommand
                  ? formatFilesystemPath(entry.activeCommand)
                  : entry.version ? `v${entry.version}` : undefined;
              const chip = openCodeAttention ? openCodeAttention.hubChip : status.label;
              const chipKind = openCodeAttention ? "warn" : status.tone;
              return (
                <SettingsIndexRow
                  key={entry.registryId}
                  name={entry.name}
                  meta={meta}
                  chip={chip}
                  chipKind={chipKind}
                  off={!enabled}
                  onOpen={() => props.onFocusChange?.(entry.registryId)}
                />
              );
            })}
            {orderedAcpEntries.length === 0 ? (
              <p className="settings-empty">
                {acpCatalog.unavailable
                  ? "ACP registry controls are unavailable in this build."
                  : acpCatalog.error
                    ?? (acpCatalog.loaded
                      ? "No AI providers are available right now."
                      : "Discovering AI providers…")}
              </p>
            ) : null}
          </ProviderKindGroup>
          {modelServicesByKind(props.snapshot).map((group) => (
            <ProviderKindGroup key={group.kind.kind} kind={group.kind}>
              {group.services.map((service) => (
                <ModelServiceIndexRow
                  key={service.focus}
                  service={service}
                  decision={decision}
                  snapshot={props.snapshot}
                  onOpen={() => props.onFocusChange?.(service.focus)}
                />
              ))}
            </ProviderKindGroup>
          ))}
          {(() => {
            const summary = apiKeysNavSummary(props.snapshot);
            const keyCount = props.snapshot.apiKeys?.keys.length ?? 0;
            return (
              <ProviderKindGroup kind={PROVIDER_KINDS[3]}>
                <SettingsIndexRow
                  name="API Keys"
                  meta="Named provider keys, expiration tracking, and feature permissions"
                  chip={
                    summary.hasWarning
                      ? summary.chip
                      : keyCount > 0
                        ? `${keyCount} ${keyCount === 1 ? "key" : "keys"}`
                        : summary.chip ?? "None"
                  }
                  chipKind={summary.dot === "bad" ? "warn" : keyCount > 0 ? "ok" : "muted"}
                  onOpen={() => props.onFocusChange?.(API_KEYS_FOCUS)}
                />
              </ProviderKindGroup>
            );
          })()}
        </div>
      </SettingsSection>

      <ProviderModelDefaultsSettings
        backends={backends}
        desktopApi={props.desktopApi}
        defaults={props.snapshot.models.providerDefaults ?? {}}
        migrations={props.snapshot.models.providerThreadMigrations ?? {}}
        codexFastAllowed={props.snapshot.models.codex.allowFast?.value ?? true}
        saving={props.saving}
        onSave={props.onSaveProviderDefaults}
        onSaveMigrations={props.onSaveProviderThreadMigrations}
        onSaveCodexFastAllowed={props.onSaveCodexFastAllowed}
      />

      {props.onSaveProviderAutomationDefault || props.onSaveProviderAutomationPolicies ? (
        <AgentDispatchDefaultsSettings
          globalDefault={props.snapshot.models.providerAutomationDefault}
          policies={props.snapshot.models.providerAutomationPolicies ?? {}}
          statuses={props.snapshot.models.providerAutomationStatus}
          saving={props.saving}
          onSaveGlobalDefault={props.onSaveProviderAutomationDefault}
          onSavePolicies={props.onSaveProviderAutomationPolicies}
          onOpenProvider={props.onFocusChange}
        />
      ) : null}

      <HelperModelSettings
        backends={backends}
        settings={props.snapshot.models.helperModels ?? { helpers: {} }}
        catalogReading={refreshingCatalog}
        saving={props.saving}
        onSave={async (helperModels) => await props.onSaveHelperModels?.(helperModels)}
      />

      <DecisionModelDefaults
        snapshot={props.snapshot}
        saving={props.saving}
        onSave={saveDecisionModels}
      />

      <ProfileDecisionsSettings desktopApi={props.desktopApi} />
    </SettingsSectionStack>
  );
}

/** One kind of provider in the index: a heading saying what its rows
 *  share, which also names them as a group for a screen reader. The nav's
 *  AI Providers sublist uses the same headings in the same order. */
function ProviderKindGroup(props: {
  kind: Pick<ProviderKindEntry, "label" | "description">;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <div
      aria-labelledby={headingId}
      className="settings-index__group"
      role="group"
    >
      <p className="settings-index__kind" id={headingId}>
        <span className="settings-index__kind-label">{props.kind.label}</span>
        <span className="settings-index__kind-description">
          {props.kind.description}
        </span>
      </p>
      {props.children}
    </div>
  );
}

/** An index row for a provider that runs no threads. */
function ModelServiceIndexRow(props: {
  service: ModelServiceEntry;
  decision: ReturnType<typeof resolveDecisionModelSettings>;
  snapshot: DesktopSettingsSnapshot;
  onOpen: () => void;
}) {
  const { decision, service } = props;
  if (service.focus === AUDIO_TRANSCRIPTION_FOCUS) {
    const enabled = props.snapshot.models.audioTranscriptionEnabled?.value ?? true;
    const provider = props.snapshot.models.audioTranscriptionProvider?.value ?? "auto";
    const appleStatus = props.snapshot.models.audioTranscriptionAppleStatus;
    const { meta, chip, chipKind } = describeAudioTranscriptionIndexRow({
      enabled,
      provider,
      appleAvailability: appleStatus?.availability,
      hasOpenAiKey: service.keyReady,
    });
    return (
      <SettingsIndexRow
        name={service.name}
        meta={meta}
        chip={chip}
        chipKind={chipKind}
        off={!enabled}
        onOpen={props.onOpen}
      />
    );
  }
  if (service.focus === EMBEDDINGS_FOCUS) {
    const embeddings = props.snapshot.models.embeddings;
    const provider = embeddings?.provider ?? "off";
    const off = provider === "off";
    return (
      <SettingsIndexRow
        name={service.name}
        meta={off ? "Text to vectors" : `${embeddingProviderLabel(provider)} · ${embeddings?.model ?? ""}`}
        chip={off
          ? "Off"
          : embeddingProviderNeedsKey(provider) && !service.keyReady ? "No API key" : embeddingProviderLabel(provider)}
        chipKind={!off && service.keyReady ? "ok" : "muted"}
        off={off}
        onOpen={props.onOpen}
      />
    );
  }
  if (service.decisionProvider) {
    const enabled = decision.enabled[service.decisionProvider];
    const inUse = decision.model === service.decisionProvider;
    return (
      <SettingsIndexRow
        name={service.name}
        meta={service.decisionProvider === "local"
          ? decision.localEndpoint
          : decision.jevModel}
        chip={!enabled
          ? "Disabled"
          : inUse
            ? "In use"
            : service.keyReady ? "Decision model" : "No API key"}
        chipKind={inUse ? "ok" : "muted"}
        off={!enabled}
        onOpen={props.onOpen}
      />
    );
  }
  const keyState = openAIDecisionsKeyState(props.snapshot);
  const enabled = openAIDecisionsEnabled(props.snapshot);
  return (
    <SettingsIndexRow
      name={service.name}
      meta="Registered decisions on gpt-6-luna"
      chip={enabled ? openAIDecisionsKeyLabel(keyState) : "Disabled"}
      chipKind={enabled && keyState.configured ? "ok" : "muted"}
      off={!enabled}
      onOpen={props.onOpen}
    />
  );
}

/**
 * Compute the ordered summary chips for `ProviderDefaultsStrip`, surfacing
 * per-provider defaults (`codex-provider:*`, `opencode-provider:*`) alongside
 * the native backend default.
 */
export function describeProviderDefaultsStrip(params: {
  backendKind?: string;
  backends: readonly BackendSummary[];
  codexFastAllowed?: boolean;
  defaults: Readonly<Record<string, DesktopProviderModelDefaults>>;
}): string[] {
  const { backendKind, backends, codexFastAllowed, defaults } = params;
  const backend = backends.find(
    (candidate) => candidate.kind === backendKind,
  );
  const pickerEntries = backend ? buildProviderPickerEntries([backend]) : [];
  const allBackendModels = backend?.launchpadOptions?.models ?? [];

  type EntryDefault = {
    key: string;
    label?: string;
    model: string;
    effort?: string;
    models: readonly BackendModelOption[];
  };

  const entryDefaults: EntryDefault[] = [];
  const seenKeys = new Set<string>();
  for (const entry of pickerEntries) {
    const pref = defaults[entry.value];
    if (!pref?.model) continue;
    seenKeys.add(entry.value);
    entryDefaults.push({
      key: entry.value,
      label: entry.label,
      model: pref.model,
      effort: pref.reasoningEffortsByModel?.[pref.model],
      models: entry.models.length > 0 ? entry.models : allBackendModels,
    });
  }
  if (backendKind) {
    for (const [key, pref] of Object.entries(defaults)) {
      if (seenKeys.has(key) || !pref?.model) continue;
      if (parseProviderPickerValue(key).backend !== backendKind) continue;
      seenKeys.add(key);
      const parsed = parseProviderPickerValue(key);
      const fallbackLabel = parsed.openCodeProviderId
        ? openCodeModelProviderLabels(backends).get(parsed.openCodeProviderId) ?? `OC ${parsed.openCodeProviderId}`
        : parsed.codexModelProviderId
          ? codexModelProviderLabels(backends).get(parsed.codexModelProviderId) ?? parsed.codexModelProviderId
          : undefined;
      entryDefaults.push({
        key,
        label: fallbackLabel,
        model: pref.model,
        effort: pref.reasoningEffortsByModel?.[pref.model],
        models: allBackendModels,
      });
    }
  }

  // A new thread on this backend opens on its own entry, so only that entry's
  // default leads. Choosing a model provider's entry in the picker applies
  // that entry's own default, which the count stands for; leading with one of
  // them would claim new threads start on it.
  const primary = entryDefaults.find((candidate) => candidate.key === backendKind);
  const otherOwnDefaultsCount = entryDefaults.filter((candidate) => candidate !== primary).length;

  const items: string[] = [];
  if (primary) {
    if (primary.label) {
      items.push(primary.label);
    }
    const modelLabel = findModelOption(primary.models, primary.model)?.label ?? primary.model;
    items.push(modelLabel);
    if (primary.effort) {
      items.push(`${primary.effort} effort`);
    }
  } else {
    items.push(
      backendKind === "acp:opencode"
        ? "OpenCode · built-in default model"
        : "Catalog default model",
    );
  }
  const executionModes = backend?.executionModes ?? [];
  if (
    backend
    && supportsProviderExecutionModeDefault(backend.kind)
    && (
      backend.kind === "codex"
      || backend.kind === "claude"
      || executionModes.some((mode) => mode.mode === "full-access")
    )
  ) {
    const preferred = resolveDefaultLaunchpadExecutionMode(backend.kind, defaults);
    const offered = executionModes
      .filter((mode) => mode.available)
      .map((mode) => mode.mode);
    const access: ThreadExecutionMode = (executionModes.length === 0
      ? preferred
      : offered.length > 0
        ? highestExecutionModeAtOrBelow(offered, preferred)
        : highestExecutionModeAtOrBelow(
            executionModes.map((mode) => mode.mode),
            preferred,
          )) ?? preferred;
    // "Default Access" and "Full Access" already name themselves.
    items.push(access === "auto" ? "Auto access" : formatExecutionModeLabel(access));
  }
  if (codexFastAllowed !== undefined) {
    items.push(codexFastAllowed ? "Faster speeds allowed" : "Standard speed only");
  }
  if (otherOwnDefaultsCount > 0) {
    items.push(`+${otherOwnDefaultsCount} with own defaults`);
  }
  return items;
}

/**
 * Defaults cross-link strip for focused provider screens. Editing a
 * provider's paths must not strand the operator away from the model
 * defaults, so each screen leads with the hub's current answer for
 * this provider and one action back to the full editor.
 */
export function ProviderDefaultsStrip(props: {
  backendKind?: string;
  backends: BackendSummary[];
  /** Codex only: surface the Fast-mode master switch state. */
  codexFastAllowed?: boolean;
  defaults: Record<string, DesktopProviderModelDefaults>;
  /** Model-catalog load failure — without it the strip silently falls
   *  back to "Catalog default model" as if nothing went wrong. */
  error?: string;
  onEditDefaults: () => void;
}) {
  const items = describeProviderDefaultsStrip({
    backendKind: props.backendKind,
    backends: props.backends,
    codexFastAllowed: props.codexFastAllowed,
    defaults: props.defaults,
  });
  return (
    <>
      <SettingsContextStrip
        actionLabel="Edit defaults"
        eyebrow="Defaults"
        items={items}
        label="New thread defaults"
        onAction={props.onEditDefaults}
      />
      {props.error ? (
        <p className="settings-row__error" role="alert">
          Last refresh failed: {props.error}
        </p>
      ) : null}
    </>
  );
}

function ProviderModelDefaultsSettings(props: {
  backends: BackendSummary[];
  desktopApi?: DesktopApi;
  defaults: Record<string, DesktopProviderModelDefaults>;
  migrations: Record<string, DesktopProviderThreadModelMigration>;
  codexFastAllowed: boolean;
  saving: boolean;
  onSave: (
    defaults: Record<string, DesktopProviderModelDefaults>,
  ) => Promise<void>;
  onSaveMigrations: (
    migrations: Record<string, DesktopProviderThreadModelMigration>,
  ) => Promise<boolean>;
  onSaveCodexFastAllowed: (allowed: boolean) => Promise<boolean>;
}) {
  const previews = useNavigationSettingsPreview(props.desktopApi);
  const [pendingMigration, setPendingMigration] =
    useState<PendingThreadMigration>();
  const [pendingFastAction, setPendingFastAction] = useState<{
    kind: "disable" | "turn-off";
    threadCount: number;
  }>();
  const [applying, setApplying] = useState(false);
  const [status, setStatus] = useState<string | undefined>();
  const providers = buildProviderPickerEntries(props.backends).flatMap((entry) => {
    const backend = props.backends.find((candidate) => candidate.kind === entry.backend);
    if (!backend || (entry.models.length === 0 && !entry.codexModelProviderId && !entry.openCodeProviderId)) return [];
    return [{
      key: entry.value,
      backend: {
        ...backend,
        label: entry.label ?? backend.label,
        launchpadOptions: { ...backend.launchpadOptions, models: entry.models },
      },
    }];
  });

  const saveProvider = (
    providerKey: string,
    next: DesktopProviderModelDefaults | undefined,
  ): void => {
    const updated = { ...props.defaults };
    if (next) {
      updated[providerKey] = next;
    } else {
      delete updated[providerKey];
    }
    void props.onSave(updated);
  };

  const previewThreadMigration = async (
    backend: BackendSummary,
    providerKey: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<void> => {
    if (!props.desktopApi?.getNavigationQueryPage) {
      setStatus("Thread migration is unavailable in this build.");
      return;
    }
    const inventory = await previews.readModelInventory(backend.kind).catch((error: unknown) => {
      if (isNavigationPreviewCancelled(error)) return undefined;
      setStatus(error instanceof Error ? error.message : String(error));
      return undefined;
    });
    if (!inventory) return;
    const groups = inventory.filter((group) => providerPickerValue(backend.kind, group.model) === providerKey);
    if (groups.length === 0) {
      setStatus(`No existing ${backend.label} threads need a migration.`);
      return;
    }
    const modelLabels = new Map(
      (backend.launchpadOptions?.models ?? []).map((option) => [
        option.id,
        option.label ?? option.id,
      ]),
    );
    const currentMigration = props.migrations[providerKey];
    const sourceCounts = new Map<string, {
      acknowledgedCurrentRevisionCount: number;
      count: number;
    }>();
    for (const group of groups) {
      const key = group.model?.trim() || UNSPECIFIED_SOURCE_MODEL_KEY;
      const current = sourceCounts.get(key) ?? {
        acknowledgedCurrentRevisionCount: 0,
        count: 0,
      };
      sourceCounts.set(key, {
        acknowledgedCurrentRevisionCount:
          current.acknowledgedCurrentRevisionCount
          + (
            group.modelMigrationRevision === currentMigration?.revision
              ? group.threadCount
              : 0
          ),
        count: current.count + group.threadCount,
      });
    }
    const sourceGroups = [...sourceCounts.entries()]
      .map(([key, counts]): ThreadMigrationSourceGroup => {
        if (key === UNSPECIFIED_SOURCE_MODEL_KEY) {
          return {
            ...counts,
            key,
            label: "Provider default / unknown",
          };
        }
        return {
          ...counts,
          key,
          label: modelLabels.get(key) ?? key,
          model: key,
        };
      })
      .sort((left, right) => left.label.localeCompare(right.label));
    const currentMigrationTargetsSelection =
      currentMigration?.model === model
      && currentMigration.reasoningEffort === reasoningEffort
      && currentMigration.sourceModels !== undefined;
    const currentSourceModels = new Set(currentMigration?.sourceModels ?? []);
    setStatus(undefined);
    setPendingFastAction(undefined);
    setPendingMigration({
      backend,
      providerKey,
      model,
      reasoningEffort,
      selectedSourceKeys: currentMigrationTargetsSelection
        ? sourceGroups
            .filter((group) =>
              group.model
                ? currentSourceModels.has(group.model)
                : currentMigration?.includeThreadsWithoutModel === true
            )
            .map((group) => group.key)
        : sourceGroups
            .filter((group) => group.model !== model)
            .map((group) => group.key),
      sourceGroups,
    });
  };

  const createThreadMigration = async (): Promise<void> => {
    if (!pendingMigration) return;
    const selectedSourceKeys = new Set(pendingMigration.selectedSourceKeys);
    const selectedGroups = pendingMigration.sourceGroups.filter(
      (group) => selectedSourceKeys.has(group.key),
    );
    const threadCount = selectedGroups.reduce(
      (count, group) => count + group.count,
      0,
    );
    if (threadCount === 0) return;
    if (
      migrationMatchesSelection(
        props.migrations[pendingMigration.providerKey],
        pendingMigration,
      )
    ) {
      setStatus(
        `This ${pendingMigration.backend.label} migration is already scheduled. `
        + "Pending threads will adopt it when next opened.",
      );
      setPendingMigration(undefined);
      return;
    }
    setApplying(true);
    try {
      const createdAt = Date.now();
      const saved = await props.onSaveMigrations({
        ...props.migrations,
        [pendingMigration.providerKey]: {
          revision: `${createdAt}-${crypto.randomUUID()}`,
          model: pendingMigration.model,
          ...(pendingMigration.reasoningEffort
            ? { reasoningEffort: pendingMigration.reasoningEffort }
            : {}),
          sourceModels: selectedGroups.flatMap((group) =>
            group.model ? [group.model] : [],
          ),
          ...(selectedSourceKeys.has(UNSPECIFIED_SOURCE_MODEL_KEY)
            ? { includeThreadsWithoutModel: true }
            : {}),
          createdAt,
        },
      });
      if (!saved) {
        setStatus("Could not save the thread migration.");
        return;
      }
      setStatus(
        `Scheduled ${threadCount} ${pendingMigration.backend.label} thread${
          threadCount === 1 ? "" : "s"
        } to adopt ${pendingMigration.model} when next opened.`,
      );
      setPendingMigration((current) =>
        current
          ? {
              ...current,
              justScheduled: true,
              sourceGroups: current.sourceGroups.map((group) => ({
                ...group,
                acknowledgedCurrentRevisionCount: 0,
              })),
            }
          : current,
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setApplying(false);
    }
  };

  const previewFastAction = async (
    kind: "disable" | "turn-off",
  ): Promise<void> => {
    if (!props.desktopApi?.getNavigationQueryPage) {
      setStatus("Codex Fast cleanup is unavailable in this build.");
      return;
    }
    const groups = await previews.readModelInventory("codex").catch((error: unknown) => {
      if (isNavigationPreviewCancelled(error)) return undefined;
      setStatus(error instanceof Error ? error.message : String(error));
      return undefined;
    });
    if (!groups) return;
    setStatus(undefined);
    setPendingMigration(undefined);
    setPendingFastAction({
      kind,
      threadCount: groups.reduce((count, group) => count + group.fastThreadCount, 0),
    });
  };

  const applyFastAction = async (): Promise<void> => {
    if (!pendingFastAction || !props.desktopApi?.turnOffCodexFastEverywhere) {
      return;
    }
    setApplying(true);
    try {
      if (pendingFastAction.kind === "disable") {
        const saved = await props.onSaveCodexFastAllowed(false);
        if (!saved) {
          setStatus("Could not save the Codex Fast policy.");
          return;
        }
      }
      const result = await props.desktopApi.turnOffCodexFastEverywhere();
      setStatus(
        `Fast is off for ${result.threadCount} Codex thread${
          result.threadCount === 1 ? "" : "s"
        } and ${result.launchpadCount} saved launchpad${
          result.launchpadCount === 1 ? "" : "s"
        }. Future Codex launchpads will also start non-Fast.`,
      );
      setPendingFastAction(undefined);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setApplying(false);
    }
  };

  return (
    <SettingsSection
      eyebrow="Defaults"
      title="New thread defaults"
      description="Changing a model, reasoning, or access updates all launchpads for that provider in this profile. Existing threads keep their settings."
    >
      <div className="settings-fields">
        {providers.map(({ backend, key }) => {
          const providerPendingMigration =
            pendingMigration?.providerKey === key
              ? pendingMigration
              : undefined;
          const fastMode =
            key === "codex"
              ? {
                  allowed: props.codexFastAllowed,
                  pending: pendingFastAction,
                  onAllowChange: (allowed: boolean) => {
                    if (allowed) {
                      return props.onSaveCodexFastAllowed(true).then((saved) => {
                        if (!saved) {
                          setStatus("Could not save the Codex Fast policy.");
                        }
                      });
                    }
                    // Turning it off writes nothing, but it is not instant:
                    // the confirmation cannot render until an IPC navigation
                    // snapshot comes back with the affected thread count, and
                    // the switch is neither disabled nor changed while it is
                    // out. Hold pending across that with wording that names
                    // the count rather than a save.
                    return previewFastAction("disable");
                  },
                  onCancel: () => setPendingFastAction(undefined),
                  onConfirm: () => void applyFastAction(),
                  onTurnOffEverywhere: () => void previewFastAction("turn-off"),
                }
              : undefined;
          return (
            <ProviderModelDefaultField
              key={key}
              backend={backend}
              defaults={props.defaults[key]}
              disabled={
                props.saving
                || applying
                || Boolean(providerPendingMigration)
              }
              applying={applying}
              fastMode={fastMode}
              onMigrate={(model, reasoningEffort) => {
                void previewThreadMigration(backend, key, model, reasoningEffort);
              }}
              onChange={(next) => saveProvider(key, next)}
            />
          );
        })}
        {providers.length === 0 ? (
          <p className="settings-empty">
            No provider has reported a model catalog yet. Refresh all providers in the Providers list to read them.
          </p>
        ) : null}
        {status ? <p className="settings-empty">{status}</p> : null}
      </div>
      {pendingMigration ? (
        <ThreadMigrationDialog
          applying={applying}
          currentMigration={props.migrations[pendingMigration.providerKey]}
          migration={pendingMigration}
          onCancel={() => setPendingMigration(undefined)}
          onConfirm={() => void createThreadMigration()}
          onSelectionChange={(selectedSourceKeys) => {
            setPendingMigration((current) =>
              current
                ? { ...current, justScheduled: false, selectedSourceKeys }
                : current,
            );
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function ThreadMigrationDialog(props: {
  applying: boolean;
  currentMigration?: DesktopProviderThreadModelMigration;
  migration: PendingThreadMigration;
  onCancel: () => void;
  onConfirm: () => void;
  onSelectionChange: (selectedSourceKeys: string[]) => void;
}) {
  // The pane hands this a fresh onCancel on every render, and toggling an
  // option re-renders it. The hook reads the latest one on Escape without
  // re-running its focus effect, which sent focus from the option back to
  // the dialog on every toggle.
  const dialogRef = useModalDialog({
    onClose: () => {
      if (!props.applying) props.onCancel();
    },
    initialFocus: "dialog",
  });
  const selectionAnchorRef = useRef<number | undefined>(undefined);
  const selectedSourceKeys = new Set(props.migration.selectedSourceKeys);
  const selectedThreadCount = props.migration.sourceGroups.reduce(
    (count, group) =>
      count + (selectedSourceKeys.has(group.key) ? group.count : 0),
    0,
  );
  const alreadyScheduled =
    props.migration.justScheduled === true
    || migrationMatchesSelection(props.currentMigration, props.migration);
  const selectedAcknowledgedThreadCount =
    props.migration.sourceGroups.reduce(
      (count, group) =>
        count
        + (
          selectedSourceKeys.has(group.key)
            ? group.acknowledgedCurrentRevisionCount
            : 0
        ),
      0,
    );
  const acknowledgedThreadCount = props.migration.sourceGroups.reduce(
    (count, group) =>
      count + group.acknowledgedCurrentRevisionCount,
    0,
  );
  const pendingThreadCount =
    Math.max(0, selectedThreadCount - selectedAcknowledgedThreadCount);

  const toggleSourceGroup = (index: number, shiftKey: boolean): void => {
    const group = props.migration.sourceGroups[index];
    if (!group) return;
    const next = new Set(selectedSourceKeys);
    const shouldSelect = !next.has(group.key);
    if (shiftKey && selectionAnchorRef.current !== undefined) {
      const start = Math.min(selectionAnchorRef.current, index);
      const end = Math.max(selectionAnchorRef.current, index);
      for (
        const rangeGroup of
        props.migration.sourceGroups.slice(start, end + 1)
      ) {
        if (shouldSelect) {
          next.add(rangeGroup.key);
        } else {
          next.delete(rangeGroup.key);
        }
      }
    } else if (shouldSelect) {
      next.add(group.key);
    } else {
      next.delete(group.key);
    }
    selectionAnchorRef.current = index;
    props.onSelectionChange([...next]);
  };

  return (
    <div className="settings-confirm-modal" role="presentation">
      <div
        ref={dialogRef}
        aria-describedby="thread-migration-description"
        aria-labelledby="thread-migration-heading"
        aria-modal="true"
        className="settings-confirm-dialog settings-thread-migration-dialog"
        role="dialog"
        tabIndex={-1}
      >
        <h2 id="thread-migration-heading">
          Choose {props.migration.backend.label} threads to update
        </h2>
        <p id="thread-migration-description">
          Select the models currently used by threads that should adopt{" "}
          <strong>{props.migration.model}</strong>
          {props.migration.reasoningEffort
            ? ` with ${props.migration.reasoningEffort} reasoning`
            : ""}
          . This schedules a one-time change when each selected thread is next
          opened. Newer threads and unselected models stay unchanged.
        </p>
        {alreadyScheduled ? (
          <p className="settings-thread-migration-dialog__scheduled">
            This exact migration is already scheduled. {pendingThreadCount} thread
            {pendingThreadCount === 1 ? " is" : "s are"} still pending;{" "}
            {acknowledgedThreadCount} already acknowledged this revision.
          </p>
        ) : null}
        <div className="settings-thread-migration-dialog__toolbar">
          <span>
            {alreadyScheduled
              ? `${pendingThreadCount} pending`
              : `${selectedThreadCount} selected`}{" "}
            of{" "}
            {props.migration.sourceGroups.reduce(
              (count, group) => count + group.count,
              0,
            )}{" "}
            threads
          </span>
          <div className="settings-inline-actions">
            <button
              className="button button--ghost"
              disabled={props.applying}
              type="button"
              onClick={() => props.onSelectionChange(
                props.migration.sourceGroups.map((group) => group.key),
              )}
            >
              Select all
            </button>
            <button
              className="button button--ghost"
              disabled={props.applying}
              type="button"
              onClick={() => props.onSelectionChange([])}
            >
              Clear
            </button>
          </div>
        </div>
        <div
          aria-label="Current thread models"
          aria-multiselectable="true"
          className="settings-thread-migration-dialog__list"
          role="listbox"
        >
          {props.migration.sourceGroups.map((group, index) => {
            const selected = selectedSourceKeys.has(group.key);
            return (
              <button
                key={group.key}
                aria-selected={selected}
                className="settings-thread-migration-dialog__option"
                disabled={props.applying}
                role="option"
                type="button"
                onClick={(event) => toggleSourceGroup(index, event.shiftKey)}
              >
                <span
                  aria-hidden="true"
                  className="settings-thread-migration-dialog__check"
                >
                  {selected ? "✓" : ""}
                </span>
                <span className="settings-thread-migration-dialog__model">
                  {group.label}
                  {group.model === props.migration.model ? (
                    <small>destination model</small>
                  ) : null}
                </span>
                <span className="settings-thread-migration-dialog__count">
                  {group.count} thread{group.count === 1 ? "" : "s"}
                </span>
              </button>
            );
          })}
        </div>
        <p className="settings-thread-migration-dialog__hint">
          Click or ⌘-click to toggle a model. Shift-click selects a range.
        </p>
        <div className="settings-confirm-dialog__actions">
          {alreadyScheduled ? (
            <button
              className="button button--primary"
              type="button"
              onClick={props.onCancel}
            >
              Done
            </button>
          ) : (
            <>
              <button
                className="button button--secondary"
                disabled={props.applying}
                type="button"
                onClick={props.onCancel}
              >
                Cancel
              </button>
              <button
                className="button button--primary"
                disabled={props.applying || selectedThreadCount === 0}
                type="button"
                onClick={props.onConfirm}
              >
                {props.applying
                  ? "Creating migration…"
                  : `Schedule ${selectedThreadCount} thread${
                      selectedThreadCount === 1 ? "" : "s"
                    }`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ProviderModelDefaultField(props: {
  backend: BackendSummary;
  defaults?: DesktopProviderModelDefaults;
  disabled: boolean;
  applying: boolean;
  fastMode?: {
    allowed: boolean;
    pending?: {
      kind: "disable" | "turn-off";
      threadCount: number;
    };
    onAllowChange: (allowed: boolean) => Promise<unknown>;
    onCancel: () => void;
    onConfirm: () => void;
    onTurnOffEverywhere: () => void;
  };
  onMigrate: (model: string, reasoningEffort?: string) => void;
  onChange: (defaults: DesktopProviderModelDefaults | undefined) => void;
}) {
  const { pending: fastAllowPending, track: trackFastAllow } =
    useSettingsFieldPending();
  const models = props.backend.launchpadOptions?.models ?? [];
  const selectedModel = props.defaults?.model ?? "";
  const modelOption = findOfferedModelOption(models, selectedModel);
  const reasoningOptions = reasoningOptionsFor(
    modelOption,
    props.backend.launchpadOptions?.reasoningEfforts,
  );
  const selectedReasoning = selectedModel
    ? props.defaults?.reasoningEffortsByModel[selectedModel] ?? ""
    : "";
  const selectionAvailable =
    Boolean(modelOption)
    && (
      !selectedReasoning
      || reasoningOptions.includes(selectedReasoning)
    );
  const { stops: effortStops } = splitEffortChoices(reasoningOptions);

  return (
    <SettingsField
      layout="stacked"
      label={props.backend.label}
      sub={
        props.backend.available
          ? `${models.length} discovered model${models.length === 1 ? "" : "s"}`
          : props.backend.unavailableReason ?? "Provider unavailable"
      }
      control={
        <div className="settings-paths">
          <div className="settings-provider-defaults__selectors">
            <ModelSettingsPicker
              ariaLabel={`${props.backend.label} default model`}
              disabled={props.disabled}
              size="setting"
              provider={{ label: props.backend.label, note: "New thread default" }}
              model={{
                value: selectedModel,
                label: modelOption?.label ?? (selectedModel || "Provider default"),
                kind: props.backend.kind,
                models,
                leadingOptions: [
                  {
                    value: "",
                    label: "Provider default",
                    description: `Whatever ${props.backend.label} advertises.`,
                  },
                  ...(selectedModel && !modelOption
                    ? [{
                        value: selectedModel,
                        label: selectedModel,
                        description: "Not in this provider's catalog.",
                        disabled: true,
                      }]
                    : []),
                ],
                onChange: (model) => {
                  if (!model) {
                    props.onChange(withoutModel(props.defaults));
                    return;
                  }
                  const option = models.find((candidate) => candidate.id === model);
                  const reasoningEffortsByModel = {
                    ...(props.defaults?.reasoningEffortsByModel ?? {}),
                  };
                  if (
                    option?.defaultReasoningEffort
                    && !reasoningEffortsByModel[model]
                  ) {
                    reasoningEffortsByModel[model] = option.defaultReasoningEffort;
                  }
                  props.onChange({
                    ...props.defaults,
                    model,
                    reasoningEffortsByModel,
                  });
                },
              }}
              {...(reasoningOptions.length > 0 || selectedReasoning ? {
                effort: {
                  stops: effortStops,
                  value: selectedReasoning,
                  defaultOption: { value: "", label: "Provider default" },
                  // A saved effort belongs to a saved model.
                  disabled: !selectedModel,
                  onChange: (effort: string) => {
                    const reasoningEffortsByModel = {
                      ...(props.defaults?.reasoningEffortsByModel ?? {}),
                    };
                    if (effort) {
                      reasoningEffortsByModel[selectedModel] = effort;
                    } else {
                      delete reasoningEffortsByModel[selectedModel];
                    }
                    props.onChange({
                      ...props.defaults,
                      model: selectedModel,
                      reasoningEffortsByModel,
                    });
                  },
                },
              } : {})}
            />
          </div>
          {selectedModel ? (
            <div className="settings-inline-actions">
              <button
                className="button button--secondary"
                disabled={props.disabled || !selectionAvailable}
                type="button"
                onClick={() => props.onMigrate(
                  selectedModel,
                  selectedReasoning || undefined,
                )}
              >
                Schedule existing threads…
              </button>
              <button
                className="button button--ghost"
                disabled={props.disabled}
                type="button"
                onClick={() => props.onChange(withoutModel(props.defaults))}
              >
                Reset
              </button>
            </div>
          ) : null}
          {supportsProviderExecutionModeDefault(props.backend.kind)
            && (
              props.backend.kind === "codex"
              || props.backend.kind === "claude"
              || (props.backend.executionModes ?? []).some((mode) => mode.mode === "full-access")
            ) ? (
            <ProviderAccessDefault
              backend={props.backend}
              defaults={props.defaults}
              disabled={props.disabled}
              onChange={props.onChange}
            />
          ) : null}
          {props.fastMode ? (
            <div className="settings-provider-defaults__fast">
              <div className="settings-provider-defaults__fast-copy">
                <strong>Fast and Ultrafast</strong>
                <span>
                  {props.fastMode.allowed
                    ? "Allowed for this profile. Existing threads keep their own choice."
                    : "Prohibited for this profile. Codex uses Standard speed."}
                </span>
              </div>
              {props.fastMode.pending ? (
                <InlineActionConfirmation
                  applying={props.applying}
                  confirmLabel="Use Standard speed"
                  label={
                    props.fastMode.pending.kind === "disable"
                      ? "Prohibit Fast and Ultrafast for this profile?"
                      : "Use Standard speed everywhere?"
                  }
                  sub={`This will set ${props.fastMode.pending.threadCount} existing Codex thread${
                    props.fastMode.pending.threadCount === 1 ? "" : "s"
                  } and future launchpads to Standard speed. Models, reasoning, prompts, and access settings stay unchanged.`}
                  onCancel={props.fastMode.onCancel}
                  onConfirm={props.fastMode.onConfirm}
                />
              ) : (
                <div className="settings-inline-actions">
                  <SettingsSwitch
                    checked={props.fastMode.allowed}
                    disabled={props.disabled}
                    label="Allow Codex Fast and Ultrafast"
                    pending={fastAllowPending}
                    onChange={(allowed) =>
                      trackFastAllow(
                        props.fastMode?.onAllowChange(allowed)
                          ?? Promise.resolve(),
                      )}
                  />
                  <button
                    aria-label="Use Standard speed everywhere"
                    className="button button--secondary"
                    disabled={props.disabled || !props.fastMode.allowed}
                    type="button"
                    onClick={props.fastMode.onTurnOffEverywhere}
                  >
                    Turn off everywhere
                  </button>
                  {/* A sibling of the row rather than a `.settings-control-row`
                      wrapper: `.settings-inline-actions` wraps and centers, so
                      wrapping the switch would top-align it and could push
                      "Turn off everywhere" to a second line mid-save. Last in
                      the row, the indicator has nothing to displace. */}
                  <SettingsPendingIndicator
                    label={
                      props.fastMode.allowed ? "Checking…" : undefined
                    }
                    pending={fastAllowPending}
                  />
                </div>
              )}
            </div>
          ) : null}
        </div>
      }
    />
  );
}

/** Clears the model choice; the provider's access default stays. */
function withoutModel(
  defaults: DesktopProviderModelDefaults | undefined,
): DesktopProviderModelDefaults | undefined {
  return defaults?.executionMode
    ? { reasoningEffortsByModel: {}, executionMode: defaults.executionMode }
    : undefined;
}

const ACCESS_DEFAULT_MODES: readonly ThreadExecutionMode[] = [
  "default",
  "auto",
  "full-access",
];

/**
 * Access for new threads on this provider. Full Access is the built-in
 * default; every explicit selection is stored in `config.toml` so downgrade
 * behavior and explicit overrides stay clear. Choosing Full Access asks first
 * because saving overwrites the access saved for existing local projects.
 */
function ProviderAccessDefault(props: {
  backend: BackendSummary;
  defaults?: DesktopProviderModelDefaults;
  disabled: boolean;
  onChange: (defaults: DesktopProviderModelDefaults | undefined) => void;
}) {
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const preferred = resolveDefaultLaunchpadExecutionMode(
    props.backend.kind,
    props.defaults ? { [props.backend.kind]: props.defaults } : undefined,
  );
  const backendExecutionModes = props.backend.executionModes ?? [];
  const advertisedModes = ACCESS_DEFAULT_MODES.filter((mode) =>
    backendExecutionModes.some((candidate) => candidate.mode === mode),
  );
  const visibleModes = advertisedModes.length > 0 ? advertisedModes : ACCESS_DEFAULT_MODES;
  const availableVisibleModes = visibleModes.filter((mode) => {
    const advertised = backendExecutionModes.find((candidate) => candidate.mode === mode);
    return advertised ? advertised.available : true;
  });
  const unavailableAuto = preferred === "auto"
    ? backendExecutionModes.find(
      (mode) => mode.mode === "auto" && !mode.available,
    )
    : undefined;
  // Clamp to the highest available advertised mode at or below preferred so
  // policies omitting Full Access, Antigravity (no Auto), or older Codex CLI
  // builds never render an unadvertised or unavailable Select value.
  const selected: ThreadExecutionMode =
    (availableVisibleModes.length > 0
      ? highestExecutionModeAtOrBelow(availableVisibleModes, preferred)
      : highestExecutionModeAtOrBelow(visibleModes, preferred))
    ?? visibleModes[0]
    ?? "default";
  const options: SelectOption<ThreadExecutionMode>[] = visibleModes.map(
    (mode) => {
      const advertised = backendExecutionModes.find(
        (candidate) => candidate.mode === mode,
      );
      const unavailable = advertised ? !advertised.available : false;
      return {
        value: mode,
        label: formatExecutionModeLabel(mode),
        description: unavailable
          ? advertised?.unavailableReason ?? "Unavailable"
          : describeExecutionModeForBackend(props.backend.kind, mode),
        disabled: unavailable && mode !== selected,
      };
    },
  );
  const save = (mode: ThreadExecutionMode): void => {
    const { executionMode: _previous, ...rest } = props.defaults ?? {
      reasoningEffortsByModel: {},
    };
    const next: DesktopProviderModelDefaults = { ...rest, executionMode: mode };
    props.onChange(next);
  };
  return (
    <div className="settings-provider-defaults__fast">
      <div className="settings-provider-defaults__fast-copy">
        <strong>Access</strong>
        <span>
          {unavailableAuto
            ? `${unavailableAuto.unavailableReason ?? "Auto is unavailable."} New threads start on Default Access.`
            : describeExecutionModeForBackend(props.backend.kind, selected)}
        </span>
      </div>
      {confirmingFullAccess ? (
        <InlineActionConfirmation
          applying={props.disabled}
          confirmLabel="Use Full Access"
          label={`Start new ${props.backend.label} threads with Full Access?`}
          sub={`${props.backend.label} will run without permission prompts in every launchpad that uses it. This also replaces the access saved for your projects. Existing threads keep their access.`}
          onCancel={() => setConfirmingFullAccess(false)}
          onConfirm={() => {
            setConfirmingFullAccess(false);
            save("full-access");
          }}
        />
      ) : (
        <div className="settings-inline-actions">
          <Select
            aria-label={`${props.backend.label} access for new threads`}
            className="settings-select settings-select--chip"
            disabled={props.disabled}
            value={selected}
            options={options}
            onChange={(mode) => {
              if (mode === selected) return;
              if (mode === "full-access") {
                setConfirmingFullAccess(true);
                return;
              }
              save(mode);
            }}
          />
        </div>
      )}
    </div>
  );
}

function InlineActionConfirmation(props: {
  applying: boolean;
  confirmLabel: string;
  label: string;
  sub: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      aria-live="polite"
      className="settings-action-confirmation"
    >
      <div className="settings-action-confirmation__copy">
        <strong>{props.label}</strong>
        <span>{props.sub}</span>
      </div>
      <div className="settings-inline-actions">
        <button
          className="button button--primary"
          disabled={props.applying}
          type="button"
          onClick={props.onConfirm}
        >
          {props.applying ? "Updating…" : props.confirmLabel}
        </button>
        <button
          className="button button--ghost"
          disabled={props.applying}
          type="button"
          onClick={props.onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function reasoningOptionsFor(
  model: BackendModelOption | undefined,
  fallback: string[] | undefined,
): string[] {
  if (model?.supportsReasoning === false) return [];
  return model?.reasoningEfforts ?? fallback ?? [];
}

function CodexProfileRow(props: {
  desktopApi?: DesktopApi;
  profile: DesktopCodexAuthProfileCandidate;
  disabled?: boolean;
  onAuthenticated: () => Promise<void>;
  onUse: (profile: string) => void;
}) {
  const profile = props.profile;
  const chips: SettingsPathRowChip[] = [
    { label: profile.source === "default" ? "default" : "profile", tone: "muted" },
    {
      label: profile.authenticationRequired ? "Logged out" : profile.hasAuthFile ? "auth" : "no auth",
      tone: !profile.authenticationRequired && profile.hasAuthFile ? "muted" : "err",
    },
  ];

  if (profile.hasConfigFile) {
    chips.push({ label: "config", tone: "muted" });
  }
  if (!profile.exists) {
    chips.push({ label: "missing", tone: "err" });
  }

  return (
    <SettingsPathRow
      title={
        <span className="settings-pathrow__title-line">
          <span>{profile.displayName}</span>
          {profile.accountEmail ? (
            <span className="settings-pathrow__meta">{profile.accountEmail}</span>
          ) : null}
        </span>
      }
      path={profile.codexHome}
      chips={chips}
      selected={profile.selected}
      selectedLabel="Next launch"
      disabled={props.disabled || !profile.exists}
      extraAction={
        profile.authenticationRequired || !profile.hasAuthFile ? (
          <CodexAuthProfileLoginButton
            desktopApi={props.desktopApi}
            disabled={props.disabled}
            displayName={profile.displayName}
            profile={profile.name}
            onAuthenticated={props.onAuthenticated}
          />
        ) : undefined
      }
      onUse={() => props.onUse(profile.name)}
    />
  );
}

function CodexCandidateRow(props: {
  candidate: DesktopCodexDiscoveryCandidate;
  disabled?: boolean;
  onUse: (command: string) => void;
}) {
  const candidate = props.candidate;
  const reason = candidate.failureReason ?? candidate.versionFailureReason;

  // One chip per fact: where it came from, and either its version or the one
  // reason it cannot be used. The old row emitted the failure twice — once as
  // the version and again as the status — which is what put `spawn EPERM`
  // on the same row two ways.
  // `executable` is not a usability test on Windows: it comes from
  // fs.access(X_OK), which succeeds for any existing file, so an sh shim
  // scores true. Gate on the same predicate the main process selects with.
  const usable = isValidatedDiscoveryCandidate(candidate);

  const chips: SettingsPathRowChip[] = [
    { key: "source", label: candidate.source, tone: "muted" },
  ];
  // A version is worth showing whenever we have one, including on a rejected
  // candidate — "Codex too old" without a number leaves the operator unable
  // to tell how far behind they are.
  if (candidate.version) {
    chips.push({ key: "version", label: candidate.version, tone: "muted" });
  }
  if (usable) {
    if (!candidate.selected) {
      chips.push({ key: "status", label: "Available", tone: "muted" });
    }
  } else {
    chips.push({
      key: "status",
      label: describeCommandDiscoveryFailure(reason) ?? "Not executable",
      tone: "err",
    });
  }

  return (
    <SettingsPathRow
      title={formatFilesystemPath(candidate.command)}
      path={commandDiscoveryFailureDetail(reason)}
      pathIsDetail
      chips={chips}
      selected={candidate.selected}
      selectedLabel="Using"
      disabled={props.disabled || !usable}
      onUse={usable ? () => props.onUse(candidate.command) : undefined}
    />
  );
}

/**
 * Where PwrAgent's own Codex build stands once nothing is downloading. Shaped
 * like the Grok build status beside it, so the two providers read the same.
 */
function ManagedCodexStatus(props: {
  busy: boolean;
  error?: string;
  refreshing: boolean;
  runtime: NonNullable<DesktopSettingsSnapshot["runtime"]["tokenMiser"]>["managedCodex"];
  onCheckForUpdates: () => void;
}) {
  const { runtime } = props;
  const waiting = runtime?.state === "pending-switch";
  const failed = runtime?.state === "unavailable";
  return (
    <div className="acp-build">
      <p className="acp-build__line">
        {runtime?.version ? (
          <>
            <span
              className={`status-dot${waiting ? " status-dot--warning" : " status-dot--ok"}`}
              aria-hidden="true"
            />
            <span className="acp-build__tag">{runtime.version}</span>
            <span className="acp-build__state">
              {waiting
                ? "installed and verified · takes over after active turns finish"
                : "installed · newest verified build"}
              {runtime.checkedAt !== undefined
                ? ` · checked ${acpRelativeTime(runtime.checkedAt)}`
                : ""}
            </span>
          </>
        ) : (
          <>
            <span
              className={`status-dot${failed ? " status-dot--error" : ""}`}
              aria-hidden="true"
            />
            <span className="acp-build__state">
              {failed
                ? runtime?.reason ?? "The build could not be installed."
                : "No verified build downloaded yet."}
            </span>
          </>
        )}
      </p>
      <div className="settings-inline-actions">
        <button
          className="button button--secondary"
          disabled={props.busy}
          type="button"
          onClick={props.onCheckForUpdates}
        >
          {props.refreshing ? "Checking…" : "Check for updates"}
        </button>
      </div>
      {props.error ? (
        <p className="settings-row__error" role="alert">{props.error}</p>
      ) : null}
    </div>
  );
}
