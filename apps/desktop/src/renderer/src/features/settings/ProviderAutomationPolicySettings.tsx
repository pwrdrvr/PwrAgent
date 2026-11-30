import { useState, type ReactNode } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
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
  if (
    params.mode === PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT
    && !nextAttestation
  ) {
    delete next[params.backendId];
  } else {
    next[params.backendId] = {
      provider: params.backendId,
      mode: params.mode,
      ...(nextAttestation ? { attestation: nextAttestation } : {}),
    };
  }
  return normalizeProviderAutomationPolicies(next);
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
  const entry = props.policies[props.backendId];
  const configuredMode: ProviderAutomationPolicyMode =
    entry?.mode
    ?? props.status?.configuredMode
    ?? PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT;
  const restricted =
    props.status?.effectiveDecision === "require_human_dispatch"
    || (props.status === undefined && configuredMode === "require_human_dispatch");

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
