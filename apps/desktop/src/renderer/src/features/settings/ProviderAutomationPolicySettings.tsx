import { useEffect, useState, type ReactNode } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopSettingsValue } from "@pwragent/shared/contracts/settings";
import {
  PROVIDER_AUTOMATION_GLOBAL_DEFAULT,
  PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
  normalizeMaxConcurrentTurns,
  normalizeProviderAutomationGlobalDefault,
  normalizeProviderAutomationPolicies,
  providerAutomationDisplayName,
  type DesktopProviderAutomationStatus,
  type ProviderAutomationGlobalDefaultMode,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { Select, type SelectOption } from "../../components/Select";
import {
  SettingsField,
  SettingsIndexRow,
  SettingsSection,
  ToggleField,
  type SettingsChipTone,
} from "./SettingsLayout";
import { sourceBadge } from "./settings-fields";

export type ProviderAutomationPolicyExtensionProps = {
  backendId: AppServerBackendKind;
  providerLabel: string;
  configuredMode: ProviderAutomationPolicyMode;
  status?: DesktopProviderAutomationStatus;
  policies: ProviderAutomationPolicyTable;
  saving?: boolean;
  onSave: (policies: ProviderAutomationPolicyTable) => Promise<boolean>;
};

export type ProviderAutomationPolicyExtensionRenderer = (
  context: ProviderAutomationPolicyExtensionProps,
) => ReactNode;

type ProviderHandoffChoice =
  | "inherit_policy"
  | "allow"
  | "require_human_for_agent_dispatch";

function globalDefaultCompactLabel(
  mode: ProviderAutomationGlobalDefaultMode,
): string {
  switch (mode) {
    case "require_human_for_agent_dispatch":
      return "To-do cards";
    case "require_human_dispatch":
      return "Click for all";
    case "allow":
      return "Run automatically";
  }
}

function globalDefaultSectionChip(mode: ProviderAutomationGlobalDefaultMode): {
  label: string;
  tone: SettingsChipTone;
} {
  switch (mode) {
    case "require_human_for_agent_dispatch":
      return { label: "To-do cards", tone: "ok" };
    case "require_human_dispatch":
      return { label: "All background runs blocked", tone: "warn" };
    case "allow":
      return { label: "Automatic", tone: "default" };
  }
}

function overrideModeSummary(mode: ProviderAutomationPolicyMode): string {
  switch (mode) {
    case "allow":
      return "Run handoffs automatically";
    case "require_human_for_agent_dispatch":
      return "Route handoffs to To-do cards";
    case "require_human_dispatch":
      return "To-do cards + background automation blocked";
    case "inherit_policy":
      return "Follow global default";
  }
}

function providerFocusTarget(backend: AppServerBackendKind): string {
  return backend.startsWith("acp:") ? backend.slice("acp:".length) : backend;
}

function buildProviderHandoffOptions(
  globalDefault: ProviderAutomationGlobalDefaultMode,
): readonly SelectOption<ProviderHandoffChoice>[] {
  return [
    {
      value: "inherit_policy",
      label: `Follow default (${globalDefaultCompactLabel(globalDefault)})`,
      description:
        "Inherit the global Agent dispatch setting on AI Providers (still subject to any provider policy rule).",
    },
    {
      value: "allow",
      label: "Run automatically",
      description:
        "Allow agent handoffs, cross-thread messages, and steering to run directly on this provider (subject to any enforced provider policy).",
    },
    {
      value: "require_human_for_agent_dispatch",
      label: "Route to To-do cards",
      description:
        "Redirect agent handoffs, cross-thread messages, and steering into To-do cards waiting for your click. PR auto-fix, review auto-fix, monitors, and automations still run.",
    },
  ];
}

function buildNextPolicyTable(params: {
  policies: ProviderAutomationPolicyTable;
  backendId: AppServerBackendKind;
  mode: ProviderAutomationPolicyMode;
}): ProviderAutomationPolicyTable {
  const current = params.policies[params.backendId];
  const next: ProviderAutomationPolicyTable = { ...params.policies };
  // Switching away from "allow" revokes any prior allow-mode attestation so
  // re-enabling "allow" later always goes through the attestation gate again.
  const nextAttestation = params.mode === "allow" ? current?.attestation : undefined;
  const maxConcurrentTurns = normalizeMaxConcurrentTurns(current?.maxConcurrentTurns);
  if (
    params.mode === PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT
    && maxConcurrentTurns === undefined
    && !nextAttestation
  ) {
    delete next[params.backendId];
  } else {
    next[params.backendId] = {
      provider: params.backendId,
      mode: params.mode,
      ...(maxConcurrentTurns !== undefined ? { maxConcurrentTurns } : {}),
      ...(nextAttestation ? { attestation: nextAttestation } : {}),
    };
  }
  return normalizeProviderAutomationPolicies(next);
}

function buildNextConcurrencyCapPolicyTable(params: {
  policies: ProviderAutomationPolicyTable;
  backendId: AppServerBackendKind;
  maxConcurrentTurns: number | null;
}): ProviderAutomationPolicyTable {
  const current = params.policies[params.backendId];
  const next: ProviderAutomationPolicyTable = { ...params.policies };
  const mode = current?.mode ?? PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT;
  const attestation = current?.attestation;
  const normalizedCap = normalizeMaxConcurrentTurns(params.maxConcurrentTurns);
  if (
    mode === PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT
    && normalizedCap === undefined
    && !attestation
  ) {
    delete next[params.backendId];
  } else {
    next[params.backendId] = {
      provider: params.backendId,
      mode,
      ...(normalizedCap !== undefined ? { maxConcurrentTurns: normalizedCap } : {}),
      ...(attestation ? { attestation } : {}),
    };
  }
  return normalizeProviderAutomationPolicies(next);
}

function concurrencyStatusBadge(
  status: DesktopProviderAutomationStatus | undefined,
  configuredCap: number | undefined,
): string {
  const inFlight = status?.inFlightCount ?? 0;
  const queued = status?.queuedCount ?? 0;
  const effectiveCap =
    status?.effectiveCap !== undefined
      ? status.effectiveCap
      : (configuredCap ?? null);
  if (effectiveCap === null) {
    return inFlight > 0 ? `${inFlight} running · Unlimited` : "Unlimited";
  }
  const base = `${inFlight}/${effectiveCap} running`;
  return queued > 0 ? `${base} · ${queued} waiting` : base;
}

type EffectiveProviderPresentation = {
  badge: string;
  help?: string;
};

function describeEffectiveProviderDispatch(params: {
  status: DesktopProviderAutomationStatus | undefined;
  configuredMode: ProviderAutomationPolicyMode;
  globalDefault: ProviderAutomationGlobalDefaultMode;
}): EffectiveProviderPresentation {
  const { status, configuredMode, globalDefault } = params;
  const backgroundRestricted =
    status?.effectiveDecision === "require_human_dispatch"
    || (status === undefined
      && (configuredMode === "require_human_dispatch"
        || (configuredMode === "inherit_policy"
          && globalDefault === "require_human_dispatch")));
  const agentDispatchRestricted =
    status?.agentDispatchDecision === "require_human_dispatch"
    || backgroundRestricted
    || (status === undefined
      && (configuredMode === "require_human_for_agent_dispatch"
        || (configuredMode === "inherit_policy"
          && globalDefault === "require_human_for_agent_dispatch")));

  if (backgroundRestricted) {
    if (status?.source === "provider_rule") {
      return {
        badge: "Provider policy · click required",
        help:
          status.reason
          ?? "Provider policy requires direct operator dispatch. Agent handoffs and messages become To-do cards, and background runs are blocked.",
      };
    }
    const prefix =
      status?.source === "global_default"
      || (status === undefined && configuredMode === "inherit_policy")
        ? "Global default"
        : "Override";
    return {
      badge: `${prefix} · background blocked`,
      help: "Agent handoffs, cross-thread messages, and steering become To-do cards. Background automation (PR auto-fix, review auto-fix, task monitors, managed reviews, Research workers, scheduled automations, Factory) is blocked.",
    };
  }

  if (agentDispatchRestricted) {
    const prefix =
      status?.agentDispatchSource === "global_default"
      || (status === undefined && configuredMode === "inherit_policy")
        ? "Global default"
        : "Override";
    return {
      badge: `${prefix} · To-do cards`,
      help: "Agent handoffs, cross-thread messages, and steering become To-do cards waiting for your click. PR auto-fix, review auto-fix, task monitors, managed reviews, and scheduled automations still run.",
    };
  }

  if (configuredMode === "allow") {
    return { badge: "Override · automatic" };
  }
  return { badge: "Global default · automatic" };
}

/**
 * Top-level Agent dispatch section on Settings → AI Providers.
 *
 * Controls the profile-wide handoff-to-To-do preference
 * (`[models] provider_automation_default`) without disabling PR auto-fix,
 * review auto-fix, task monitors, managed reviews, or scheduled automations.
 * Surfaces any explicit per-provider overrides or active provider policy
 * restrictions so operators can inspect or reset them from one place.
 */
export function AgentDispatchDefaultsSettings(props: {
  globalDefault?: DesktopSettingsValue<ProviderAutomationGlobalDefaultMode>;
  policies: ProviderAutomationPolicyTable;
  statuses?: Record<string, DesktopProviderAutomationStatus>;
  saving?: boolean;
  onSaveGlobalDefault?: (
    mode: ProviderAutomationGlobalDefaultMode,
  ) => Promise<boolean>;
  onSavePolicies?: (policies: ProviderAutomationPolicyTable) => Promise<boolean>;
  onOpenProvider?: (focus: string) => void;
}) {
  const [updatingDefault, setUpdatingDefault] = useState(false);
  const [resettingOverrides, setResettingOverrides] = useState(false);
  const [saveError, setSaveError] = useState<string>();

  const defaultSetting: DesktopSettingsValue<ProviderAutomationGlobalDefaultMode> =
    props.globalDefault ?? {
      value: PROVIDER_AUTOMATION_GLOBAL_DEFAULT,
      source: "default",
    };
  const activeMode = normalizeProviderAutomationGlobalDefault(
    defaultSetting.value,
  );
  const handoffsToTodo = activeMode !== "allow";
  const globalBackgroundBlocked = activeMode === "require_human_dispatch";
  const chip = globalDefaultSectionChip(activeMode);

  const normalizedPolicies = normalizeProviderAutomationPolicies(props.policies);
  const explicitOverrides = Object.values(normalizedPolicies).filter(
    (entry) => entry.mode !== PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
  );
  const policyRestrictedProviders = Object.values(props.statuses ?? {})
    .filter(
      (status) =>
        status.effectiveDecision === "require_human_dispatch"
        && status.source === "provider_rule",
    )
    .sort((left, right) => left.provider.localeCompare(right.provider));

  const exceptionProviderIds = new Set<AppServerBackendKind>();
  for (const entry of explicitOverrides) {
    exceptionProviderIds.add(entry.provider);
  }
  for (const status of policyRestrictedProviders) {
    exceptionProviderIds.add(status.provider);
  }
  const orderedExceptionProviders = [...exceptionProviderIds].sort();

  const busy = props.saving || updatingDefault || resettingOverrides;

  const saveGlobalDefault = async (
    nextMode: ProviderAutomationGlobalDefaultMode,
  ) => {
    if (!props.onSaveGlobalDefault || nextMode === activeMode) return;
    setUpdatingDefault(true);
    setSaveError(undefined);
    try {
      const saved = await props.onSaveGlobalDefault(nextMode);
      if (!saved) {
        setSaveError("PwrAgent couldn't save the Agent dispatch setting.");
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdatingDefault(false);
    }
  };

  const handleResetOverrides = async () => {
    if (!props.onSavePolicies || explicitOverrides.length === 0) return;
    setResettingOverrides(true);
    setSaveError(undefined);
    try {
      const next: ProviderAutomationPolicyTable = {};
      for (const [provider, entry] of Object.entries(normalizedPolicies)) {
        const preservedCap = normalizeMaxConcurrentTurns(entry.maxConcurrentTurns);
        if (preservedCap !== undefined) {
          next[provider] = {
            provider: entry.provider,
            mode: PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
            maxConcurrentTurns: preservedCap,
          };
        }
      }
      const saved = await props.onSavePolicies(
        normalizeProviderAutomationPolicies(next),
      );
      if (!saved) {
        setSaveError("PwrAgent couldn't reset per-provider overrides.");
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setResettingOverrides(false);
    }
  };

  return (
    <SettingsSection
      eyebrow="Defaults"
      title="Agent dispatch"
      sectionId="agent-dispatch"
      chip={chip.label}
      chipKind={chip.tone}
      description="Require your click on a To-do card before agents hand off work or message other threads. Direct clicks in Desktop and Messaging are always allowed."
    >
      <div className="settings-fields">
        <ToggleField
          checked={handoffsToTodo}
          disabled={busy || !props.onSaveGlobalDefault}
          label="Route agent handoffs to To-do cards"
          switchQualifier="all providers by default"
          sub="When on, agent handoffs become Start-thread To-do cards and cross-thread messages or steering become Send-message To-do cards. PR auto-fix, review auto-fix, task monitors, managed reviews, and scheduled automations still run normally."
          source={sourceBadge(defaultSetting)}
          help={
            globalBackgroundBlocked
              ? "Your config.toml sets provider_automation_default = \"require_human_dispatch\", which also blocks PR auto-fix, review auto-fix, monitors, and background automations."
              : "Individual providers can override this on their own screen; enforced provider policies still apply."
          }
          actions={
            globalBackgroundBlocked && props.onSaveGlobalDefault ? (
              <button
                className="button button--secondary"
                disabled={busy}
                type="button"
                onClick={() => {
                  void saveGlobalDefault("require_human_for_agent_dispatch");
                }}
              >
                Keep To-do cards, allow background auto-fix
              </button>
            ) : undefined
          }
          onChange={async (checked) => {
            await saveGlobalDefault(
              checked ? "require_human_for_agent_dispatch" : "allow",
            );
          }}
        />
        {saveError ? (
          <p className="settings-row__error" role="alert">
            {saveError}
          </p>
        ) : null}

        {orderedExceptionProviders.length > 0 ? (
          <SettingsField
            layout="stacked"
            label="Provider overrides"
            sub="Providers with an explicit override or an active provider policy restriction."
            source={
              orderedExceptionProviders.length === 1
                ? "1 provider"
                : `${orderedExceptionProviders.length} providers`
            }
            control={
              <div className="settings-index" aria-label="Agent dispatch provider overrides">
                {orderedExceptionProviders.map((provider) => {
                  const override = normalizedPolicies[provider];
                  const status = props.statuses?.[provider];
                  const label = providerAutomationDisplayName(provider);
                  const policyEnforced =
                    status?.effectiveDecision === "require_human_dispatch"
                    && status.source === "provider_rule";
                  const meta = policyEnforced
                    ? `Provider policy · operator click required${
                        override && override.mode !== "inherit_policy"
                          ? ` (saved override: ${overrideModeSummary(override.mode)})`
                          : ""
                      }`
                    : override
                      ? overrideModeSummary(override.mode)
                      : "Follow global default";
                  return (
                    <SettingsIndexRow
                      key={provider}
                      name={label}
                      meta={meta}
                      chip={policyEnforced ? "Policy" : "Override"}
                      chipKind={policyEnforced ? "warn" : "default"}
                      onOpen={() => {
                        if (!busy) {
                          props.onOpenProvider?.(providerFocusTarget(provider));
                        }
                      }}
                    />
                  );
                })}
              </div>
            }
            actions={
              explicitOverrides.length > 0 && props.onSavePolicies ? (
                <button
                  className="button button--secondary"
                  disabled={busy}
                  type="button"
                  onClick={() => {
                    void handleResetOverrides();
                  }}
                >
                  Reset overrides
                </button>
              ) : undefined
            }
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}

/**
 * Per-provider agent dispatch control.
 *
 * Separates the operator's handoff-to-To-do preference (`Agent handoffs`) from
 * the strict compliance/lockdown switch (`Block background automation`), which
 * is off by default and does not get enabled by routing handoffs to To-do cards.
 *
 * Renders either as a standalone `SettingsSection` (for built-in provider
 * screens like Codex and Claude) or as inline `SettingsField` rows inside
 * `AcpAgentsSettings`. Provides a `renderProviderExtension` slot where
 * provider-specific conditional rules and attestation flows attach.
 */
export function ProviderAutomationPolicySettings(props: {
  backendId: AppServerBackendKind;
  providerLabel: string;
  globalDefault?: ProviderAutomationGlobalDefaultMode;
  policies: ProviderAutomationPolicyTable;
  status?: DesktopProviderAutomationStatus;
  saving?: boolean;
  onSave?: (policies: ProviderAutomationPolicyTable) => Promise<boolean>;
  /**
   * Optional interceptor before persisting a mode change. Return `false` to
   * cancel the immediate save (for example, to open a provider-specific
   * attestation gate).
   */
  onBeforeModeChange?: (nextMode: ProviderAutomationPolicyMode) => boolean;
  renderProviderExtension?: ProviderAutomationPolicyExtensionRenderer;
  variant?: "section" | "field";
}) {
  const [updating, setUpdating] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [capError, setCapError] = useState<string>();
  const globalDefault = normalizeProviderAutomationGlobalDefault(
    props.globalDefault,
  );
  const entry = props.policies[props.backendId];
  const configuredCap = normalizeMaxConcurrentTurns(entry?.maxConcurrentTurns);
  const [capInput, setCapInput] = useState<string>(
    configuredCap !== undefined ? String(configuredCap) : "",
  );
  useEffect(() => {
    setCapInput(configuredCap !== undefined ? String(configuredCap) : "");
  }, [configuredCap]);
  const configuredMode: ProviderAutomationPolicyMode =
    entry?.mode
    ?? props.status?.configuredMode
    ?? PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT;
  const backgroundBlockedByOverride =
    configuredMode === "require_human_dispatch";
  const handoffSelectValue: ProviderHandoffChoice = backgroundBlockedByOverride
    ? "require_human_for_agent_dispatch"
    : configuredMode;
  const presentation = describeEffectiveProviderDispatch({
    status: props.status,
    configuredMode,
    globalDefault,
  });
  const options = buildProviderHandoffOptions(globalDefault);

  const handleSaveCap = async (rawValue: string) => {
    if (!props.onSave) return;
    const trimmed = rawValue.trim();
    let parsedCap: number | null = null;
    if (trimmed !== "") {
      if (!/^\d+$/.test(trimmed)) {
        setCapError("Enter a whole number (0 or greater), or leave blank for unlimited.");
        return;
      }
      parsedCap = Number(trimmed);
    }
    const normalizedCurrent = configuredCap ?? null;
    if (parsedCap === normalizedCurrent) {
      setCapError(undefined);
      return;
    }
    setUpdating(true);
    setCapError(undefined);
    try {
      const nextPolicies = buildNextConcurrencyCapPolicyTable({
        policies: props.policies,
        backendId: props.backendId,
        maxConcurrentTurns: parsedCap,
      });
      const saved = await props.onSave(nextPolicies);
      if (!saved) {
        setCapError("PwrAgent couldn't save this concurrency cap.");
      }
    } catch (error) {
      setCapError(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdating(false);
    }
  };

  const handleModeChange = async (nextMode: ProviderAutomationPolicyMode) => {
    if (!props.onSave || nextMode === configuredMode) return;
    if (props.onBeforeModeChange?.(nextMode) === false) {
      setSaveError(undefined);
      return;
    }
    setUpdating(true);
    setSaveError(undefined);
    try {
      const nextPolicies = buildNextPolicyTable({
        policies: props.policies,
        backendId: props.backendId,
        mode: nextMode,
      });
      const saved = await props.onSave(nextPolicies);
      if (!saved) {
        setSaveError("PwrAgent couldn't save this Agent dispatch override.");
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdating(false);
    }
  };

  const extensionNode = props.onSave
    ? props.renderProviderExtension?.({
        backendId: props.backendId,
        providerLabel: props.providerLabel,
        configuredMode,
        status: props.status,
        policies: props.policies,
        saving: props.saving || updating,
        onSave: props.onSave,
      })
    : null;

  const fields = (
    <>
      <SettingsField
        layout="trailing"
        label="Agent handoffs"
        sub="Controls whether agent handoffs, cross-thread messages, and steering targeting this provider run directly or create To-do cards. Direct clicks are always allowed."
        source={presentation.badge}
        help={presentation.help}
        error={saveError}
        control={
          <Select<ProviderHandoffChoice>
            aria-label={`${props.providerLabel} agent handoffs policy`}
            className="settings-select settings-select--chip"
            disabled={
              props.saving
              || updating
              || !props.onSave
              || backgroundBlockedByOverride
            }
            options={options}
            value={handoffSelectValue}
            onChange={(nextMode) => {
              void handleModeChange(nextMode);
            }}
          />
        }
      />
      <ToggleField
        checked={backgroundBlockedByOverride}
        disabled={props.saving || updating || !props.onSave}
        label="Block background automation"
        switchQualifier={props.providerLabel}
        sub="Strict lockdown: also blocks PR auto-fix, review auto-fix, task monitors, managed reviews, Research workers, scheduled automations, and Factory on this provider. Leave off for normal use."
        source={backgroundBlockedByOverride ? "override" : "off"}
        onChange={async (checked) => {
          await handleModeChange(
            checked ? "require_human_dispatch" : "inherit_policy",
          );
        }}
      />
      <SettingsField
        layout="trailing"
        label="Max concurrent turns"
        sub="Limit simultaneous in-flight turns for this provider on this machine. Leave blank for unlimited, or set 0 to hold all new turns. Running threads can always be steered."
        source={concurrencyStatusBadge(props.status, configuredCap)}
        error={capError}
        control={
          <div className="settings-concurrency-cap">
            <input
              aria-label={`${props.providerLabel} max concurrent turns`}
              className="settings-input settings-input--inline settings-concurrency-cap__input"
              disabled={props.saving || updating || !props.onSave}
              inputMode="numeric"
              min={0}
              placeholder="Unlimited"
              step={1}
              type="number"
              value={capInput}
              onChange={(event) => {
                setCapInput(event.target.value);
                setCapError(undefined);
              }}
              onBlur={() => {
                void handleSaveCap(capInput);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur();
                }
              }}
            />
            {configuredCap !== undefined ? (
              <button
                className="button button--ghost settings-concurrency-cap__clear"
                disabled={props.saving || updating || !props.onSave}
                type="button"
                onClick={() => {
                  setCapInput("");
                  void handleSaveCap("");
                }}
              >
                Unlimited
              </button>
            ) : null}
          </div>
        }
      />
      {extensionNode}
    </>
  );

  if (props.variant === "field") {
    return fields;
  }

  return (
    <SettingsSection
      eyebrow="Dispatch"
      title="Agent dispatch"
      description={`Override the global Agent dispatch default for ${props.providerLabel}. Direct clicks in Desktop and Messaging are always allowed.`}
      sectionId={`provider-automation-${props.backendId.replace(/[^a-z0-9_-]/gi, "-")}`}
    >
      <div className="settings-fields">{fields}</div>
    </SettingsSection>
  );
}
