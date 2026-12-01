import { useEffect, useState, type ReactNode } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
  normalizeMaxConcurrentTurns,
  normalizeProviderAutomationPolicies,
  type DesktopProviderAutomationStatus,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { Select, type SelectOption } from "../../components/Select";
import { SettingsField, SettingsSection } from "./SettingsLayout";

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

const POLICY_MODE_OPTIONS: readonly SelectOption<ProviderAutomationPolicyMode>[] = [
  {
    value: "inherit_policy",
    label: "Follow provider policy",
    description: "Use PwrAgent's default or provider-specific conditional rule.",
  },
  {
    value: "require_human_dispatch",
    label: "Require operator click",
    description: "Block automated runs; redirect agent handoffs and messages to To-Do cards.",
  },
  {
    value: "allow",
    label: "Allow automated runs",
    description: "Permit agents, monitors, managed reviews, and automations to invoke this provider.",
  },
];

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

function effectiveStatusBadge(
  status: DesktopProviderAutomationStatus | undefined,
  configuredMode: ProviderAutomationPolicyMode,
): string {
  const restricted =
    status?.effectiveDecision === "require_human_dispatch"
    || (status === undefined && configuredMode === "require_human_dispatch");
  if (restricted) {
    return status?.source === "provider_rule"
      ? "Provider policy · operator click required"
      : "Operator click required";
  }
  if (configuredMode === "allow") return "Allowed (override)";
  return "Allowed (default)";
}

/**
 * Per-provider automated invocation restriction control.
 *
 * Renders either as a standalone `SettingsSection` (for built-in provider
 * screens like Codex and Claude) or as an inline `SettingsField` inside
 * `AcpAgentsSettings`. Provides a `renderProviderExtension` slot where
 * provider-specific conditional rules and attestation flows (PWR-271) attach.
 */
export function ProviderAutomationPolicySettings(props: {
  backendId: AppServerBackendKind;
  providerLabel: string;
  policies: ProviderAutomationPolicyTable;
  status?: DesktopProviderAutomationStatus;
  saving?: boolean;
  onSave?: (policies: ProviderAutomationPolicyTable) => Promise<boolean>;
  /**
   * Optional interceptor before persisting a mode change. Return `false` to
   * cancel the immediate save (for example, to open Antigravity's API-rate
   * billing attestation gate when switching to `"allow"`).
   */
  onBeforeModeChange?: (nextMode: ProviderAutomationPolicyMode) => boolean;
  renderProviderExtension?: ProviderAutomationPolicyExtensionRenderer;
  variant?: "section" | "field";
}) {
  const [updating, setUpdating] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [capError, setCapError] = useState<string>();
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
  const restricted =
    props.status?.effectiveDecision === "require_human_dispatch"
    || (props.status === undefined && configuredMode === "require_human_dispatch");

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
        setSaveError("PwrAgent couldn't save this automation policy.");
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

  const field = (
    <>
      <SettingsField
        label="Automated invocations"
        sub="Controls whether agents, sub-agents, managed reviews, and background automations can launch or message this provider. Direct clicks in Desktop and Messaging are always allowed."
        source={effectiveStatusBadge(props.status, configuredMode)}
        help={
          restricted
            ? (props.status?.reason
              ?? "Agent handoffs and cross-thread messages targeting this provider are redirected into To-Do cards for direct operator dispatch.")
            : undefined
        }
        error={saveError}
        control={
          <Select<ProviderAutomationPolicyMode>
            aria-label={`${props.providerLabel} automated invocations policy`}
            className="settings-select settings-select--chip"
            disabled={props.saving || updating || !props.onSave}
            options={POLICY_MODE_OPTIONS}
            value={configuredMode}
            onChange={(nextMode) => {
              void handleModeChange(nextMode);
            }}
          />
        }
      />
      <SettingsField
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
    return field;
  }

  return (
    <SettingsSection
      eyebrow="Automation"
      title="Automated invocations"
      description={`Control whether ${props.providerLabel} may be invoked automatically by agents or background jobs.`}
      sectionId={`provider-automation-${props.backendId.replace(/[^a-z0-9_-]/gi, "-")}`}
    >
      <div className="settings-fields">{field}</div>
    </SettingsSection>
  );
}
