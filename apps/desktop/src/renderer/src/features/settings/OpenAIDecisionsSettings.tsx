import type {
  DesktopOpenAIDecisionsSettings,
  DesktopSettingsSecretName,
  DesktopSettingsSecretState,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { decisionImageCapabilities, decisionImageCapabilityLabel } from "@pwragent/shared/decision-models";
import type { DesktopApi } from "../../lib/desktop-api";
import { ApiKeyPicker } from "./ApiKeyPicker";
import { DraftTextField } from "./DecisionModelSettings";
import {
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
} from "./SettingsLayout";

export const OPENAI_DECISIONS_FOCUS = "openai-decisions";

const UNSET_SECRET: DesktopSettingsSecretState = { configured: false, source: "unset", writable: false };

export function openAIDecisionsKeyState(snapshot: DesktopSettingsSnapshot): DesktopSettingsSecretState {
  return snapshot.models.openaiDecisions?.apiKey ?? UNSET_SECRET;
}

/** Whether agents may run decisions on OpenAI. On unless turned off. */
export function openAIDecisionsEnabled(snapshot: DesktopSettingsSnapshot): boolean {
  return snapshot.models.openaiDecisions?.enabled !== false;
}

/** Where the key comes from: an env override is not a saved key. */
export function openAIDecisionsKeyLabel(state: DesktopSettingsSecretState): string {
  if (!state.configured) return "No API key";
  return state.source === "env" ? "Key from environment" : "Key saved";
}

/** OpenAI dashboard ids are short and contain no whitespace. They are not keys. */
export function openAIDecisionsIdProblem(value: string): string | undefined {
  return value.length > 64 || /\s/.test(value)
    ? "Paste the id from the OpenAI dashboard: up to 64 characters, no spaces."
    : undefined;
}

/**
 * AI Providers → OpenAI Decisions. Separate from the Decisions choice
 * (Off, local Clef, Jev) and from Codex model providers: agents register
 * decisions with PwrAgent and PwrAgent runs them on OpenAI's API.
 */
export function OpenAIDecisionsScreen(props: {
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  saving: boolean;
  onSave: (settings: DesktopOpenAIDecisionsSettings) => Promise<unknown>;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
  onReplaceSecret?: (secret: DesktopSettingsSecretName, value: string) => Promise<boolean>;
}) {
  const settings = props.snapshot.models.openaiDecisions;
  const accountIds: DesktopOpenAIDecisionsSettings = {
    ...(settings?.organizationId ? { organizationId: settings.organizationId } : {}),
    ...(settings?.projectId ? { projectId: settings.projectId } : {}),
    ...(settings?.apiKeyId ? { apiKeyId: settings.apiKeyId } : {}),
  };
  // Every save sends the whole section, so an id edit keeps the switch and key binding.
  const ids: DesktopOpenAIDecisionsSettings = {
    ...(settings?.enabled === false ? { enabled: false } : {}),
    ...accountIds,
  };
  const keyState = openAIDecisionsKeyState(props.snapshot);
  const enabled = openAIDecisionsEnabled(props.snapshot);
  const legacyConfigured = Boolean(props.snapshot.apiKeys?.legacySlots.openaiDecisions);
  return (
    <SettingsSectionStack paneId="models-openai-decisions" aria-label="OpenAI Decisions settings">
      <SettingsPanelHead
        eyebrow="AI Providers"
        title="OpenAI Decisions"
        help={`Agents can register a decision once and run it again on new evidence. OpenAI decisions run on gpt-6-luna. ${decisionImageCapabilityLabel(decisionImageCapabilities("openai"))}.`}
      />
      <SettingsSection
        title="Connection"
        sectionId="openai-decisions-connection"
        chip={enabled ? openAIDecisionsKeyLabel(keyState) : "Disabled"}
        chipKind={enabled && keyState.configured ? "ok" : "muted"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={enabled}
            disabled={props.saving}
            label="Enabled"
            switchQualifier="OpenAI Decisions"
            sub="Agents can register and run decisions on OpenAI. Turning this off keeps the saved key and IDs."
            onChange={async (next) => await props.onSave({ ...accountIds, ...(next ? {} : { enabled: false }) })}
          />
          <ApiKeyPicker
            label="API key"
            sub="An OpenAI platform API key from a project that can call POST /v1/decisions. Signing in to ChatGPT or Codex does not provide one. Each run bills that API project, not your subscription."
            feature="openai_decisions"
            snapshot={props.snapshot}
            desktopApi={props.desktopApi}
            selectedKeyId={settings?.apiKeyId}
            envOverrideName="PWRAGENT_OPENAI_DECISIONS_API_KEY"
            envOverrideActive={keyState.source === "env"}
            legacyConfigured={legacyConfigured}
            disabled={props.saving}
            onApplySnapshot={props.onApplySnapshot}
            onClearLegacy={() => props.onClearSecret("openaiDecisionsApiKey")}
            onSelectKeyId={async (apiKeyId) => await props.onSave({ ...ids, apiKeyId })}
          />
          <DraftTextField
            label="Project ID"
            sub="Optional. Sent as OpenAI-Project when the key can reach more than one project."
            value={ids.projectId ?? ""}
            placeholder="proj_…"
            disabled={props.saving}
            validate={openAIDecisionsIdProblem}
            onSave={async (projectId) => await props.onSave({ ...ids, projectId })}
          />
          <DraftTextField
            label="Organization ID"
            sub="Optional. Sent as OpenAI-Organization when the key belongs to more than one organization."
            value={ids.organizationId ?? ""}
            placeholder="org-…"
            disabled={props.saving}
            validate={openAIDecisionsIdProblem}
            onSave={async (organizationId) => await props.onSave({ ...ids, organizationId })}
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
