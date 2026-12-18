import { formatFilesystemPath } from "@pwragent/shared/path-display";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ClaudeContextWindowSetting } from "@pwragent/shared/contracts/settings";
import { isOneMillionModelId, modelContextBaseId } from "@pwragent/shared/model-menu";
import { SegmentedControl, SettingsField, SettingsSection } from "./SettingsLayout";

const CLAUDE_TOKEN_GUIDE_URL = "https://code.claude.com/docs/en/authentication#generate-a-long-lived-token";

/**
 * Claude Code's runtime facts and the launch choices PwrAgent makes for it.
 * Signing in, to a Claude account or an LLM gateway, is the Setup
 * checklist's Account step.
 */
export function ClaudeSettings(props: {
  backend?: BackendSummary;
  contextWindow?: ClaudeContextWindowSetting;
  onContextWindowChange?: (contextWindow: ClaudeContextWindowSetting) => Promise<unknown>;
  /** Model IDs added in Environment and models; the catalog lists them, Claude Code did not report them. */
  customModelIds?: readonly string[];
}) {
  const installation = props.backend?.claude;
  const executable = installation?.executable;
  const signedIn = installation?.authStatus === "signed-in";
  const method = signedIn ? installation?.authMethod ?? "claude-account" : undefined;
  const customIds = new Set((props.customModelIds ?? []).map((id) => id.toLowerCase()));
  const models = (props.backend?.launchpadOptions?.models ?? []).filter((model) => !customIds.has(model.id.toLowerCase()));

  if (!executable) return null;
  return (
    <SettingsSection
      title="Runtime"
      description="Uses your installed Claude Code, or the copy bundled with PwrAgent if yours is older."
    >
      <div className="settings-fields">
        <SettingsField
          layout="value"
          label="Claude Code"
          facts={
            <span title={executable}>
              Path: {formatFilesystemPath(executable)}
            </span>
          }
          control={
            <span>
              {installation?.source === "bundled" ? "Bundled with PwrAgent" : "Installed"}
              {installation?.version ? ` · ${installation.version}` : ""}
            </span>
          }
        />
        {signedIn && models.length > 0 ? (
          <SettingsField
            layout="value"
            label="Models"
            sub={method === "gateway"
              ? "What your gateway offers. Claude Code checks missing models with requests capped at one output token. Choose Check again in Setup to refresh."
              : "What Claude Code offers this sign-in. Check again in Setup to read the list now."}
            control={<span>{claudeModelSummary(models)}</span>}
          />
        ) : null}
        {props.onContextWindowChange ? (
          <SettingsField
            layout="trailing"
            label="Default context window"
            sub="Used when a thread uses Claude’s default model. Supported models offer both 200k and 1M in the model picker."
            control={
              <SegmentedControl<ClaudeContextWindowSetting>
                label="Claude default context window"
                options={[
                  { label: "1M when available", value: "1m" },
                  { label: "Standard (200k)", value: "standard" },
                ]}
                value={props.contextWindow ?? "1m"}
                onChange={props.onContextWindowChange}
              />
            }
          />
        ) : null}
        {method === "api-key" ? (
          <SettingsField
            layout="value"
            label="Billing"
            control={<span>Billed to your API key.</span>}
          />
        ) : null}
        {method === "gateway" ? (
          <SettingsField
            layout="value"
            label="Billing"
            control={<span>Billed by your gateway. Claude plan limits do not apply.</span>}
          />
        ) : null}
        {method !== "gateway" && method !== "external" ? (
          <SettingsField
            layout="trailing"
            label="Unattended CLI jobs"
            sub={<>For standalone jobs, run <code>claude setup-token</code> and set <code>CLAUDE_CODE_OAUTH_TOKEN</code> in the job’s environment. PwrAgent filters inherited credential variables.</>}
            control={
              <div className="settings-inline-actions">
                <a className="button button--secondary" href={CLAUDE_TOKEN_GUIDE_URL} target="_blank" rel="noreferrer">
                  Open token guide
                </a>
              </div>
            }
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}

/** "Opus 5.5, Sonnet 5.5, Haiku 5.5 and 9 older models" — the picker's own split. */
export function claudeModelSummary(models: readonly { id: string; label?: string; other?: boolean }[]): string {
  const baseIds = new Set(models.filter((model) => !isOneMillionModelId(model.id))
    .map((model) => modelContextBaseId(model.id).toLowerCase()));
  const deduped = models.filter((model) => !isOneMillionModelId(model.id)
    || !baseIds.has(modelContextBaseId(model.id).toLowerCase()));
  const main = deduped.filter((model) => !model.other && model.id !== "default").map((model) => model.label ?? model.id);
  const older = deduped.filter((model) => model.other).length;
  const names = main.length > 0 ? main.join(", ") : `${deduped.length} models`;
  return older > 0 ? `${names} and ${older} older ${older === 1 ? "model" : "models"}` : names;
}
