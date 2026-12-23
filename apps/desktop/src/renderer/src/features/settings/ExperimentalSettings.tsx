import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  type DesktopSettingsConfigPatch,
  type DesktopSettingsSecretName,
  type DesktopSettingsSnapshot,
  type DesktopTokenMiserUsage,
} from "@pwragent/shared/contracts/settings";
import type { DesktopHelperModelSettings } from "@pwragent/shared/helper-models";
import { useEffect, useState } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionGroup,
  SettingsSectionStack,
  ToggleField,
  settingsChipClassName,
} from "./SettingsLayout";
import { sourceBadge } from "./settings-fields";
import { DirectConnectionsSettings } from "./DirectConnectionsSettings";
import { FederationProtocolSettings } from "./FederationProtocolSettings";
import { ResearchHarnessSettings } from "./ResearchHarnessSettings";
import {
  TokenMiserLegacySettings,
  TokenMiserV2Settings,
  useTokenMiserLegacyState,
} from "./TokenMiserSettings";

const DEFAULT_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT = {
  value: false,
  source: "default" as const,
};

export function ExperimentalSettings(props: {
  desktopApi?: DesktopApi;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  /** The owner's backend catalog, for the Token Miser (v2) model pickers. */
  backends?: readonly BackendSummary[];
  onSaveHelperModels?: (helperModels: DesktopHelperModelSettings) => Promise<unknown>;
  onTokenMiserEnabledChange: (enabled: boolean) => Promise<void>;
  onTokenMiserFocusedSummariesEnabledChange: (enabled: boolean) => Promise<void>;
  onTokenMiserDiagnosticsEnabledChange: (enabled: boolean) => Promise<void>;
  onTokenMiserPollingReviewsEnabledChange: (enabled: boolean) => Promise<void>;
  onTokenMiserDefaultEnabledChange: (enabled: boolean) => Promise<void>;
  onCodexAgentToolsMcpChange: (enabled: boolean) => Promise<void>;
  onCodexAgentToolsNativeIpcChange: (enabled: boolean) => Promise<void>;
  onResearchEnabledChange: (enabled: boolean) => Promise<void>;
  onWriteConfig: (patch: DesktopSettingsConfigPatch, onError?: (message: string) => void) => Promise<boolean>;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
  onReplaceSecret: (secret: DesktopSettingsSecretName, value: string) => Promise<boolean>;
  onCodexDefaultModeRequestUserInputChange: (
    enabled: boolean,
  ) => Promise<void>;
}) {
  const codexAgentToolsMcp = props.snapshot.experimental.codexAgentToolsMcp
    ?? { value: false, source: "default" as const };
  const codexAgentToolsNativeIpc = props.snapshot.experimental.codexAgentToolsNativeIpc
    ?? { value: false, source: "default" as const, supported: false };
  const nativeIpcRestartPending = codexAgentToolsNativeIpc.active !== undefined
    && codexAgentToolsNativeIpc.active !== codexAgentToolsNativeIpc.value;
  const researchEnabled = props.snapshot.experimental.researchEnabled
    ?? { value: false, source: "default" as const };
  const fileOutlineEnabled = props.snapshot.experimental.fileOutlineEnabled
    ?? { value: false, source: "default" as const };
  const tokenMiserLegacy = useTokenMiserLegacyState(props.snapshot);
  const [tokenMiserUsage, setTokenMiserUsage] = useState<DesktopTokenMiserUsage>();
  useEffect(() => {
    let cancelled = false;
    void props.desktopApi?.readTokenMiserUsage?.().then((usage) => {
      if (!cancelled) setTokenMiserUsage(usage);
    }).catch(() => {
      // Unavailable accounting must not block configuration or imply zero usage.
    });
    return () => { cancelled = true; };
  }, [props.desktopApi]);
  const codexDefaultModeRequestUserInput =
    props.snapshot.experimental.codexDefaultModeRequestUserInput ??
    DEFAULT_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT;

  return (
    <SettingsSectionStack paneId="experimental" aria-label="Experimental settings">
      <SettingsPanelHead
        eyebrow="Experimental"
        title="Experimental features"
        help="Features that may change shape or be removed without notice."
      />

      <SettingsSection
        eyebrow="Experimental"
        title="PwrAgent Tools via MCP"
        description="Expose PwrAgent tools through the pwragent_apps server in new Codex threads."
        chip={codexAgentToolsMcp.value ? "On" : "Off"}
        chipKind={codexAgentToolsMcp.value ? "ok" : "default"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={codexAgentToolsMcp.value}
            disabled={props.saving}
            label="Use MCP for PwrAgent tools"
            help="Applies to new Codex threads. Each thread keeps the tool transport it started with."
            source={sourceBadge(codexAgentToolsMcp)}
            onChange={props.onCodexAgentToolsMcpChange}
          />
          <ToggleField
            checked={codexAgentToolsNativeIpc.value}
            disabled={props.saving}
            label="Use native IPC for PwrAgent tools"
            sub="New Codex threads use native IPC only when both switches are on. Takes effect after the owner restarts."
            help="To roll back, turn this off and restart the owner: threads already on native IPC resume over HTTP, even when MCP is off for new threads."
            source={sourceBadge(codexAgentToolsNativeIpc)}
            // An unsupported owner can still turn a saved opt-in off.
            lockedReason={!codexAgentToolsNativeIpc.supported && !codexAgentToolsNativeIpc.value
              ? "Native IPC needs an owner on macOS or Linux."
              : undefined}
            actions={!codexAgentToolsNativeIpc.supported && codexAgentToolsNativeIpc.value ? (
              // A hand-edited opt-in fails every new MCP thread on this owner.
              <span className={settingsChipClassName("err")} data-testid="codex-agent-tools-native-ipc-unsupported">
                Not supported on this owner
              </span>
            ) : nativeIpcRestartPending ? (
              <span className={settingsChipClassName("warn")} data-testid="codex-agent-tools-native-ipc-restart">
                {codexAgentToolsNativeIpc.value ? "On after owner restart" : "Off after owner restart"}
              </span>
            ) : undefined}
            onChange={props.onCodexAgentToolsNativeIpcChange}
          />
        </div>
      </SettingsSection>

      <SettingsSection title="Source file outlines" eyebrow="Experimental">
        <div className="settings-fields">
          <ToggleField
            checked={fileOutlineEnabled.value}
            disabled={props.saving}
            label="Enable file outlines"
            help="Give new threads a tool to find symbols and line ranges in JavaScript, TypeScript, Python, Go, and Rust files."
            source={sourceBadge(fileOutlineEnabled)}
            onChange={async (enabled) => {
              await props.onWriteConfig({ experimental: { fileOutlineEnabled: enabled } });
            }}
          />
        </div>
      </SettingsSection>

      <SettingsSection
        eyebrow="Experimental"
        title="Research runs"
        description="Coordinate workers from any local thread, track findings and review research in the thread’s Research panel. Disabled by default."
        chip={researchEnabled.value ? "On" : "Off"}
        chipKind={researchEnabled.value ? "ok" : "default"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={researchEnabled.value}
            disabled={props.saving}
            label="Enable research runs"
            sub="Works in Codex, Claude and ACP threads."
            help="Turning this off hides the Research panel, removes its tools and stops active research runs. Saved findings remain available when re-enabled. New threads and runtimes with tool refresh pick up changes on their next turn."
            source={sourceBadge(researchEnabled)}
            onChange={props.onResearchEnabledChange}
          />
        </div>
      </SettingsSection>

      <ResearchHarnessSettings
        desktopApi={props.desktopApi}
        saving={props.saving}
        snapshot={props.snapshot}
        onApplySnapshot={props.onApplySnapshot}
        onWriteConfig={props.onWriteConfig}
        onClearSecret={props.onClearSecret}
        onReplaceSecret={props.onReplaceSecret}
      />

      <TokenMiserV2Settings
        desktopApi={props.desktopApi}
        saving={props.saving}
        snapshot={props.snapshot}
        backends={props.backends ?? []}
        onWriteConfig={props.onWriteConfig}
        onSaveHelperModels={async (helperModels) => await props.onSaveHelperModels?.(helperModels)}
        onTokenMiserDefaultEnabledChange={props.onTokenMiserDefaultEnabledChange}
      />

      <SettingsSection
        eyebrow="Experimental"
        title="Codex Skill Questions"
        description="Allow Codex skills to pause ordinary turns for structured questions when the installed Codex build supports default-mode request_user_input."
        chip={codexDefaultModeRequestUserInput.value ? "On" : "Off"}
        chipKind={codexDefaultModeRequestUserInput.value ? "ok" : "default"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={codexDefaultModeRequestUserInput.value}
            disabled={props.saving}
            label="Enable Codex skill questions"
            sub="Let Codex skills pause turns to ask questions."
            help="Enables Codex's default-mode request_user_input feature for Codex threads."
            source={sourceBadge(codexDefaultModeRequestUserInput)}
            onChange={(enabled) => {
              return props.onCodexDefaultModeRequestUserInputChange(enabled);
            }}
          />
        </div>
      </SettingsSection>

      <FederationProtocolSettings
        saving={props.saving}
        snapshot={props.snapshot}
        onWriteConfig={props.onWriteConfig}
      />

      <DirectConnectionsSettings
        desktopApi={props.desktopApi}
        saving={props.saving}
        snapshot={props.snapshot}
        onWriteConfig={props.onWriteConfig}
      />

      <SettingsSectionGroup
        groupId="experimental-discontinued"
        eyebrow="Deprecated"
        title="Soon to be removed"
        description="Replaced by newer features and planned for removal. These keep working until then."
        chip={tokenMiserLegacy.enabled ? "Legacy on" : "All off"}
        chipKind={tokenMiserLegacy.enabled ? "warn" : "default"}
        defaultCollapsed={!tokenMiserLegacy.enabled}
        aria-label="Soon to be removed experimental settings"
      >
        <TokenMiserLegacySettings
          desktopApi={props.desktopApi}
          saving={props.saving}
          snapshot={props.snapshot}
          legacy={tokenMiserLegacy}
          usage={tokenMiserUsage}
          onTokenMiserEnabledChange={props.onTokenMiserEnabledChange}
          onTokenMiserFocusedSummariesEnabledChange={props.onTokenMiserFocusedSummariesEnabledChange}
          onTokenMiserDiagnosticsEnabledChange={props.onTokenMiserDiagnosticsEnabledChange}
          onTokenMiserPollingReviewsEnabledChange={props.onTokenMiserPollingReviewsEnabledChange}
        />
      </SettingsSectionGroup>
    </SettingsSectionStack>
  );
}
