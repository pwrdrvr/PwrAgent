import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { isValidAntigravityApiBillingAttestation } from "@pwragent/shared/antigravity-billing";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type {
  DesktopSettingsSnapshot,
  DesktopSettingsValue,
} from "@pwragent/shared/contracts/settings";
import type {
  DesktopProviderAutomationStatus,
  ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import type { DesktopApi } from "../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import {
  ProviderAutomationPolicySettings,
  type ProviderAutomationPolicyExtensionRenderer,
} from "./ProviderAutomationPolicySettings";
import {
  SettingsField,
  SettingsSection,
  ToggleField,
} from "./SettingsLayout";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { AntigravitySetup, type AntigravityComplianceUpdate } from "./AntigravitySetup";
import { GrokSetup } from "./GrokSetup";
import {
  acpManualPathFieldId,
  acpPathsFieldId,
  AcpSetupChecklist,
} from "./HarnessSetupPanels";
import { acpSetupStatus } from "./harness-setup-status";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { acpSignInRequired } from "./acp-agent-copy";
import {
  acpAgentEnabledInSnapshot,
  displayOrderedAcpEntries,
} from "./useAcpAgentCatalog";

const KIMI_CODE_INSTALL_GUIDE_URL =
  "https://www.kimi.com/help/kimi-code/cli-getting-started";
const KIMI_CODE_INSTALL_COMMAND =
  "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash";
const KIMI_CODE_WINDOWS_INSTALL_COMMAND =
  "irm https://code.kimi.com/kimi-code/install.ps1 | iex";

type AcpCliPathUpdateResult =
  | { saved: false }
  | {
      saved: true;
      verification: "verified" | "failed" | "deferred";
    };

/** Look up the persisted CLI-path override for an agent by its registry id. */
function cliPathSnapshotFor(
  snapshot: DesktopSettingsSnapshot | undefined,
  registryId: string,
): DesktopSettingsValue<string> | undefined {
  const agents = snapshot?.acpAgents as
    | Record<string, { cliPath?: DesktopSettingsValue<string> } | undefined>
    | undefined;
  return agents?.[registryId]?.cliPath;
}

/**
 * Renders each discovered ACP agent (Gemini / Grok / Kimi / Qwen) as its own
 * `SettingsSection`, styled identically to the Codex section (SettingsField
 * rows + the shared SettingsPathRow install list). Returns a FRAGMENT — no
 * stack/header of its own — so the caller (ModelsSettings) renders these as
 * siblings of the Codex section inside one "Backends & credentials" stack.
 */
export function AcpAgentsSettings(props: {
  catalogRefreshing?: boolean;
  desktopApi?: DesktopApi;
  /** Render only the agent with this registry id — the focused
   *  per-provider screen. Omitted = every discovered agent. */
  only?: string;
  saving?: boolean;
  snapshot?: DesktopSettingsSnapshot;
  /** Persist a per-agent CLI-path override (also used to "pin" a discovered
   *  install — picking an install writes its command as the override). */
  onCliPathChange?: (registryId: string, cliPath: string) => Promise<boolean>;
  /** Persist a per-agent enabled flag (off = hidden from the model picker). */
  onEnabledChange?: (registryId: string, enabled: boolean) => Promise<void>;
  /** Persist the per-provider automated invocation policy table. */
  onSaveProviderAutomationPolicies?: (
    policies: ProviderAutomationPolicyTable,
  ) => Promise<boolean>;
  /** Persist Antigravity's automated-invocation attestation and override state. */
  onSaveAntigravityCompliance?: (
    update: AntigravityComplianceUpdate,
  ) => Promise<boolean>;
  /** Optional provider-specific automation policy extension slot (used by PWR-271). */
  renderAutomationPolicyExtension?: ProviderAutomationPolicyExtensionRenderer;
  /** The focused screen's other sections, shown between the Setup
   *  checklist and the agent's runtime details. Only with `only`. */
  children?: ReactNode;
}) {
  const [entries, setEntries] = useState<AcpAgentSettingsEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function refresh(
    refreshRegistry = false,
    force = false,
  ): Promise<boolean> {
    if (!props.desktopApi?.listAcpAgents) {
      setError("ACP registry controls are unavailable in this build.");
      setLoading(false);
      return false;
    }
    if (!refreshRegistry && entries.length === 0) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    try {
      const response = await props.desktopApi.listAcpAgents({
        ...(refreshRegistry
          ? { discoveryIntent: "settings-user-action" as const }
          : {}),
        refresh: refreshRegistry,
        ...(force ? { force: true } : {}),
        ...(refreshRegistry && props.only
          ? { registryIds: [props.only] }
          : {}),
      });
      setEntries(response.entries);
      setError(response.error);
      if (refreshRegistry) {
        window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      }
      return true;
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
      return false;
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  // Run the initial cache read exactly once. Mounting or focusing a provider
  // must never probe or launch it; Setup's Check again and the row's Save own
  // that provider-scoped discovery budget. The ref only collapses StrictMode's
  // double-invoked mount effect.
  const didInitialLoad = useRef(false);
  useEffect(() => {
    if (didInitialLoad.current) {
      return;
    }
    if (!props.desktopApi?.listAcpAgents) {
      void refresh(false);
      return;
    }
    didInitialLoad.current = true;
    void refresh(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.desktopApi]);

  const visibleEntries = props.only
    ? entries.filter((entry) => entry.registryId === props.only)
    : displayOrderedAcpEntries(entries);
  const focused = props.only ? visibleEntries[0] : undefined;
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const checkFocused = async (): Promise<void> => {
    setChecking(true);
    setCheckError(undefined);
    try {
      if (!await refresh(true, true)) {
        setCheckError("PwrAgent couldn't check this agent. Try again.");
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      {props.only && (focused || !loading) ? (
        <AcpSetupChecklist
          entry={focused}
          registryId={props.only}
          name={focused?.name ?? props.only}
          enabled={acpAgentEnabledInSnapshot(props.snapshot, props.only)}
          desktopApi={props.desktopApi}
          busy={props.saving === true || props.catalogRefreshing === true}
          checking={checking || refreshing}
          checkError={checkError}
          onCheck={() => void checkFocused()}
          onEnable={props.onEnabledChange
            ? async () => {
                const registryId = props.only;
                if (!registryId) return;
                await props.onEnabledChange?.(registryId, true);
                await checkFocused();
              }
            : undefined}
        />
      ) : null}
      {props.only ? props.children : null}
      {visibleEntries.map((entry) => (
        <Fragment key={entry.backendId}>
          {entry.registryId === "kimi"
          && entry.incompatibleInstances?.length ? (
            <LegacyKimiCompatibilityCard
              desktopApi={props.desktopApi}
              entry={entry}
            />
          ) : null}
          <AcpAgentSection
            entry={entry}
            desktopApi={props.desktopApi}
            cliPathSnapshot={cliPathSnapshotFor(props.snapshot, entry.registryId)}
            enabled={acpAgentEnabledInSnapshot(props.snapshot, entry.registryId)}
            underSetup={Boolean(props.only)}
            saving={props.saving}
            refreshing={refreshing || loading || props.catalogRefreshing}
            onCliPathChange={
              props.onCliPathChange
                ? async (registryId, cliPath) => {
                    const saved = await props.onCliPathChange?.(
                      registryId,
                      cliPath,
                    );
                    if (!saved) {
                      return { saved: false };
                    }
                    if (!acpAgentEnabledInSnapshot(props.snapshot, registryId)) {
                      return { saved: true, verification: "deferred" };
                    }
                    return {
                      saved: true,
                      verification: await refresh(true, true)
                        ? "verified"
                        : "failed",
                    };
                  }
                : undefined
            }
            onEnabledChange={props.onEnabledChange}
            providerAutomationPolicies={
              props.snapshot?.models?.providerAutomationPolicies ?? {}
            }
            providerAutomationStatus={
              props.snapshot?.models?.providerAutomationStatus?.[entry.backendId]
            }
            antigravitySnapshot={
              entry.registryId === "antigravity"
                ? props.snapshot?.acpAgents?.antigravity
                : undefined
            }
            onSaveProviderAutomationPolicies={props.onSaveProviderAutomationPolicies}
            onSaveAntigravityCompliance={props.onSaveAntigravityCompliance}
            renderAutomationPolicyExtension={props.renderAutomationPolicyExtension}
            onSetupChanged={() => {
              void refresh(false);
              window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
            }}
          />
        </Fragment>
      ))}
      {!loading && visibleEntries.length === 0 ? (
        <SettingsSection
          eyebrow="Models"
          title="AI providers"
          sectionId="acp-unavailable"
        >
          <p className="settings-empty">
            {error
              ?? (props.only
                ? "This provider is unavailable right now."
                : "No AI providers are available right now.")}
          </p>
        </SettingsSection>
      ) : null}
    </>
  );
}

function LegacyKimiCompatibilityCard(props: {
  desktopApi?: DesktopApi;
  entry: AcpAgentSettingsEntry;
}) {
  const incompatibleInstances = props.entry.incompatibleInstances ?? [];
  const hasCurrentKimiCode = props.entry.installed;
  const installCommand = /Windows/i.test(window.navigator.userAgent)
    ? KIMI_CODE_WINDOWS_INSTALL_COMMAND
    : KIMI_CODE_INSTALL_COMMAND;

  return (
    <SettingsSection
      eyebrow="Compatibility"
      title={
        hasCurrentKimiCode
          ? "Legacy Python kimi-cli ignored"
          : "Current Kimi Code required"
      }
      sectionId="kimi-compatibility"
      chip={hasCurrentKimiCode ? "Legacy ignored" : "Action required"}
      chipKind="warn"
    >
      <div className="settings-fields">
        <SettingsField
          label="Provider collision"
          sub={
            hasCurrentKimiCode
              ? "PwrAgent found the supported Kimi Code install and will not launch these older Python binaries."
              : "The detected kimi command is the retired Python kimi-cli. Its ACP models are incompatible with current Kimi Code and are excluded from model discovery."
          }
          source={`${incompatibleInstances.length} ignored`}
          control={
            <div
              className="settings-paths"
              aria-label="Ignored legacy Kimi installs"
            >
              {incompatibleInstances.map((instance) => (
                <SettingsPathRow
                  key={instance.command}
                  path={instance.command}
                  chips={[
                    { label: "legacy Python", tone: "muted" },
                    {
                      label: instance.version
                        ? `v${instance.version}`
                        : "version unknown",
                      tone: "muted",
                    },
                  ]}
                  selected={false}
                  disabled
                />
              ))}
            </div>
          }
        />
        {!hasCurrentKimiCode ? (
          <SettingsField
            label="Install Kimi Code"
            sub="Install the current TypeScript-based CLI, then select Check again in Setup. PwrAgent also checks the official ~/.kimi-code/bin location automatically."
            control={
              <div className="settings-fields">
                <SettingsCopyValue
                  value={installCommand}
                  desktopApi={props.desktopApi}
                  label="Kimi Code install command"
                />
                <div className="settings-inline-actions">
                  <a
                    className="button button--secondary"
                    href={KIMI_CODE_INSTALL_GUIDE_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open install guide
                  </a>
                </div>
              </div>
            }
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}

function UnmanagedAcpSetup({ children }: { children: ReactNode }) {
  return children;
}

function AcpAgentSection(props: {
  entry: AcpAgentSettingsEntry;
  cliPathSnapshot: DesktopSettingsValue<string> | undefined;
  desktopApi?: DesktopApi;
  enabled: boolean;
  /** Setup sits above this section and states the agent's status. */
  underSetup?: boolean;
  saving?: boolean;
  refreshing?: boolean;
  onCliPathChange?: (
    registryId: string,
    cliPath: string,
  ) => Promise<AcpCliPathUpdateResult>;
  onEnabledChange?: (registryId: string, enabled: boolean) => Promise<void>;
  providerAutomationPolicies?: ProviderAutomationPolicyTable;
  providerAutomationStatus?: DesktopProviderAutomationStatus;
  antigravitySnapshot?: DesktopSettingsSnapshot["acpAgents"]["antigravity"];
  onSaveProviderAutomationPolicies?: (
    policies: ProviderAutomationPolicyTable,
  ) => Promise<boolean>;
  onSaveAntigravityCompliance?: (
    update: AntigravityComplianceUpdate,
  ) => Promise<boolean>;
  renderAutomationPolicyExtension?: ProviderAutomationPolicyExtensionRenderer;
  onSetupChanged: () => void;
}) {
  const { entry, enabled } = props;
  const hasAntigravitySetup = entry.registryId === "antigravity" && Boolean(props.desktopApi?.antigravitySetup);
  const hasGrokSetup = entry.registryId === "grok" && Boolean(props.desktopApi?.grokSetup);
  const [antigravityGateOpen, setAntigravityGateOpen] = useState(false);
  const instances = entry.instances ?? [];
  const rejectedInstances = entry.rejectedInstances ?? [];
  const savedPath = props.cliPathSnapshot?.value ?? "";
  const [draft, setDraft] = useState(savedPath);
  const [pathUpdating, setPathUpdating] = useState(false);
  const [pathActionError, setPathActionError] = useState<string | undefined>();
  // A saved path that could not be verified; any later check of this agent,
  // such as Setup's Check again, supersedes it.
  const [pathUnverified, setPathUnverified] = useState(false);
  useEffect(() => {
    if (props.refreshing) setPathUnverified(false);
  }, [props.refreshing]);
  useEffect(() => {
    setDraft(savedPath);
  }, [savedPath]);

  const detail =
    entry.lastDiscoveryError ?? entry.lastError ?? entry.unavailableReason;
  const signInRequired = acpSignInRequired(entry);
  // Setup above states some diagnostics word for word; this section does not
  // repeat those under Detected paths, and keeps every other one.
  const shownBySetup = new Set(props.underSetup
    ? acpSetupStatus(entry, { enabled }).steps.flatMap((step) => step.detail ?? [])
    : []);
  const accountActionRequired = entry.installed && Boolean(entry.unavailableReason);
  const normalizedSavedPath = savedPath.trim();
  const envForced = props.cliPathSnapshot?.source === "env";
  const checkingPath = pathUpdating || props.refreshing === true;
  const overrideActive =
    enabled
    && normalizedSavedPath !== ""
    && entry.activeCommand === normalizedSavedPath;
  const activeOverrideInstance = overrideActive
    ? instances.find((instance) => instance.command === normalizedSavedPath)
    : undefined;
  const overrideHelp = normalizedSavedPath === ""
    ? undefined
    : !enabled
      ? "Turn this agent on in Setup to verify the saved path before use."
      : checkingPath
        ? "Checking this path and provider capabilities…"
        : overrideActive
          ? `${accountActionRequired ? "Selected path" : "Active for new threads"}${activeOverrideInstance?.version
            ? ` · v${activeOverrideInstance.version}`
            : ""}.`
          : undefined;
  const inactiveOverrideError =
    enabled
    && normalizedSavedPath !== ""
    && !checkingPath
    && !overrideActive
      ? entry.activeCommand
        ? `Saved override is not active. New threads currently use ${entry.activeCommand}.`
        : "Saved override is not active. This provider cannot launch new threads."
      : undefined;

  async function commitPath(nextPath: string): Promise<void> {
    if (!props.onCliPathChange) {
      return;
    }
    setDraft(nextPath);
    setPathActionError(undefined);
    setPathUnverified(false);
    setPathUpdating(true);
    try {
      const result = await props.onCliPathChange(entry.registryId, nextPath);
      if (!result.saved) {
        setDraft(savedPath);
        setPathActionError("PwrAgent couldn't save this path.");
      } else if (result.verification === "failed") {
        setPathUnverified(true);
      }
    } catch (error) {
      setDraft(savedPath);
      setPathActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPathUpdating(false);
    }
  }

  const pathUnverifiedError = pathUnverified
    ? "Path was saved, but PwrAgent couldn't verify it. Select Check again in Setup to try again."
    : undefined;

  const pathControlsDisabled =
    props.saving || pathUpdating || props.refreshing || envForced;

  return (
    // The Setup section above carries this agent's status; this one holds
    // the controls that change it.
    <SettingsSection
      eyebrow="Runtime"
      title={entry.name}
      sectionId={`acp-${entry.registryId}`}
    >
      <div className="settings-fields">
        {props.onEnabledChange ? (
          <ToggleField
            checked={enabled}
            disabled={props.saving || pathUpdating || props.refreshing}
            label="Enabled"
            switchQualifier={entry.name}
            sub="Show this agent in the model picker and launch threads with it."
            onChange={(next) => {
              // Guarded above, but the optional call still types as possibly
              // undefined and the row needs a promise to hold pending on.
              return props.onEnabledChange?.(entry.registryId, next)
                ?? Promise.resolve();
            }}
          />
        ) : null}

        {props.onSaveProviderAutomationPolicies ? (
          <ProviderAutomationPolicySettings
            variant="field"
            backendId={entry.backendId}
            providerLabel={entry.name}
            policies={props.providerAutomationPolicies ?? {}}
            status={props.providerAutomationStatus}
            saving={props.saving}
            onSave={props.onSaveProviderAutomationPolicies}
            onBeforeModeChange={
              entry.backendId === "acp:antigravity"
                ? (nextMode) => {
                    if (nextMode !== "allow") return true;
                    const attestation =
                      props.antigravitySnapshot?.apiBillingAttestation
                      ?? props.providerAutomationPolicies?.["acp:antigravity"]?.attestation
                      ?? props.providerAutomationStatus?.attestation;
                    // Persisting `mode: "allow"` in config.toml always requires
                    // a valid API-rate attestation, even if the current session
                    // detected API billing (because `inherit_policy` already
                    // permits API billing for the current session without
                    // persisting an unattested override across restarts).
                    if (isValidAntigravityApiBillingAttestation(attestation)) {
                      return true;
                    }
                    setAntigravityGateOpen(true);
                    return false;
                  }
                : undefined
            }
            renderProviderExtension={props.renderAutomationPolicyExtension}
          />
        ) : null}

        {(() => {
          const detectedPathsField = (
            <SettingsField
          label="Detected paths"
          fieldId={acpPathsFieldId(entry.registryId)}
          sub={
            enabled
              ? accountActionRequired
                ? "Binaries detected on this machine. Click Use to change the selected path."
                : "Binaries detected on this machine. The active one runs new threads — click Use to pick another."
              : "Previously detected binaries. Turn this agent on in Setup to check them again."
          }
          source={`${instances.length + rejectedInstances.length} found`}
          error={(props.underSetup && signInRequired)
            || (hasAntigravitySetup && (!entry.installed || entry.unavailableReason))
            || (detail !== undefined && shownBySetup.has(detail))
            ? undefined
            : detail}
          control={
            <div className="settings-paths" aria-label={`${entry.name} installs`}>
              {instances.length === 0 && rejectedInstances.length === 0 ? (
                <p className="settings-empty">Not installed.</p>
              ) : (
                <>
                  {instances.map((instance) => {
                    const active =
                      enabled && instance.command === entry.activeCommand;
                    const chips: SettingsPathRowChip[] = [
                      {
                        key: "source",
                        label: instance.source === "override" ? "override" : "path",
                        tone: "muted",
                      },
                      {
                        key: "version",
                        label: instance.version
                          ? `v${instance.version}`
                          : "version unknown",
                        tone: "muted",
                      },
                    ];
                    if (!active) {
                      chips.push({
                        key: "availability",
                        label: "available",
                        tone: "muted",
                      });
                    }
                    return (
                      <SettingsPathRow
                        key={instance.command}
                        path={instance.command}
                        chips={chips}
                        selected={active}
                        selectedLabel={entry.unavailableReason ? "Selected" : "Using"}
                        selectedTone={entry.unavailableReason ? "muted" : "ok"}
                        useLabel="Use"
                        disabled={pathControlsDisabled}
                        onUse={
                          props.onCliPathChange
                            ? () => {
                                void commitPath(instance.command);
                              }
                            : undefined
                        }
                      />
                    );
                  })}
                  {rejectedInstances.map((instance) => (
                    <SettingsPathRow
                      key={instance.command}
                      path={instance.command}
                      chips={[
                        {
                          label: instance.source === "override" ? "override" : "path",
                          tone: "muted",
                        },
                        {
                          label: instance.version
                            ? `v${instance.version}`
                            : "version unknown",
                          tone: "muted",
                        },
                        {
                          label: rejectedAcpInstanceLabel(instance.reason),
                          tone: "muted",
                        },
                      ]}
                      selected={false}
                    />
                  ))}
                </>
              )}
            </div>
          }
            />
          );
          if (hasAntigravitySetup) {
            return (
              <AntigravitySetup
                desktopApi={props.desktopApi}
                entry={entry}
                onChanged={props.onSetupChanged}
                automationRestrictionDisabled={
                  props.antigravitySnapshot?.automationRestrictionDisabled
                }
                apiBillingAttestation={
                  props.antigravitySnapshot?.apiBillingAttestation
                }
                billingStatus={props.antigravitySnapshot?.billingStatus}
                providerAutomationPolicies={props.providerAutomationPolicies}
                providerAutomationStatus={props.providerAutomationStatus}
                saving={props.saving}
                attestationGateOpen={antigravityGateOpen}
                onAttestationGateOpenChange={setAntigravityGateOpen}
                onSaveAntigravityCompliance={props.onSaveAntigravityCompliance}
              >
                {detectedPathsField}
              </AntigravitySetup>
            );
          }
          if (hasGrokSetup) {
            return (
              <GrokSetup
                desktopApi={props.desktopApi}
                entry={entry}
                onChanged={props.onSetupChanged}
              >
                {detectedPathsField}
              </GrokSetup>
            );
          }
          return <UnmanagedAcpSetup>{detectedPathsField}</UnmanagedAcpSetup>;
        })()}

        {props.onCliPathChange ? (
          <SettingsField
            label="Manual path"
            fieldId={acpManualPathFieldId(entry.registryId)}
            sub={
              envForced
                ? "This path is controlled by an environment override set before PwrAgent launched."
                : enabled
                  ? accountActionRequired
                    ? "Enter an absolute path. Save checks it immediately and updates the selected binary."
                    : "Enter an absolute path. Save checks it immediately and updates the binary used by new threads."
                  : "Save an absolute path now. Turning this agent on in Setup verifies it before use."
            }
            source={
              envForced
                ? "env override"
                : overrideActive
                  ? accountActionRequired ? "selected override" : "active override"
                  : normalizedSavedPath
                    ? "saved override"
                    : undefined
            }
            help={overrideHelp}
            error={pathActionError ?? pathUnverifiedError ?? inactiveOverrideError}
            control={
              <div className="settings-secret">
                <input
                  aria-label={`${entry.name} manual path`}
                  aria-invalid={Boolean(pathActionError ?? pathUnverifiedError ?? inactiveOverrideError)}
                  className="settings-input"
                  disabled={pathControlsDisabled}
                  placeholder="Manual path — e.g. /Users/you/.local/bin/agent"
                  type="text"
                  value={draft}
                  onChange={(event) => setDraft(event.currentTarget.value)}
                />
                <button
                  className="button button--secondary"
                  disabled={
                    pathControlsDisabled
                    || draft.trim() === normalizedSavedPath
                  }
                  type="button"
                  onClick={() => void commitPath(draft.trim())}
                >
                  {pathUpdating ? "Checking…" : "Save"}
                </button>
                <button
                  className="button button--ghost"
                  disabled={pathControlsDisabled || draft === ""}
                  type="button"
                  onClick={() => void commitPath("")}
                >
                  Clear
                </button>
              </div>
            }
          />
        ) : null}

      </div>
    </SettingsSection>
  );
}

function rejectedAcpInstanceLabel(
  reason: NonNullable<AcpAgentSettingsEntry["rejectedInstances"]>[number]["reason"],
): string {
  switch (reason) {
    case "probe-timed-out":
      return "ACP check timed out";
    case "version-probe-failed":
      return "version check failed";
    case "acp-help-mismatch":
      return "not recognized as ACP";
    default:
      return "ACP check failed";
  }
}
