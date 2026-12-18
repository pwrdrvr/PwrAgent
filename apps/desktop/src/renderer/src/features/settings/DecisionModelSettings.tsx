import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  DECISION_JEV_DEFAULT_MODEL,
  DECISION_JEV_ENDPOINT,
  DECISION_LOCAL_DEFAULT_ENDPOINT,
  DECISION_LOCAL_DEFAULT_MODEL,
  DECISION_PROVIDER_IDS,
  DECISION_PROVIDER_LINKS,
  decisionImageCapabilities,
  decisionImageCapabilityLabel,
  decisionLocalEndpointProblem,
  decisionModelOptions,
  normalizeDecisionLocalEndpoint,
  resolveDecisionModelSettings,
  type DecisionModelChoice,
  type DecisionModelListing,
  type DecisionModelOption,
  type DecisionProviderId,
  type DesktopDecisionModelSettings,
} from "@pwragent/shared/decision-models";
import {
  type DesktopSettingsSecretName,
  type DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { didEndpointOriginChange } from "@pwragent/shared/api-keys";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { ApiKeyPicker } from "./ApiKeyPicker";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
} from "./SettingsLayout";
import { SettingsTestBlock } from "./SettingsTestBlock";
import { DECISION_PROVIDER_FOCUS, DECISION_PROVIDER_NAMES, decisionSecrets } from "./provider-kinds";

/** The closed pickers draw as the AI Providers page's chip pills. */
const PICKER_CLASS = "settings-select settings-select--chip";

export { DECISION_PROVIDER_FOCUS, DECISION_PROVIDER_NAMES, decisionSecrets };

type SaveDecisionModels = (settings: DesktopDecisionModelSettings) => Promise<unknown>;

function decisionSettings(snapshot: DesktopSettingsSnapshot): DesktopDecisionModelSettings {
  return snapshot.models.decisionModels ?? {};
}

/** Opens in the browser; main's window guard allows only safe external URLs. */
function LinkRow(props: { label: string; sub: ReactNode; links: { href: string; label: string }[] }) {
  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      control={
        <div className="settings-inline-actions">
          {props.links.map((link) => (
            <a key={link.href} className="button button--ghost" href={link.href} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          ))}
        </div>
      }
    />
  );
}

/**
 * Defaults → Decisions on the AI Providers page: which decision model
 * PwrAgent uses, and whether live voice sends it camera frames.
 */
export function DecisionModelDefaults(props: {
  snapshot: DesktopSettingsSnapshot;
  saving: boolean;
  onSave: SaveDecisionModels;
}) {
  const settings = decisionSettings(props.snapshot);
  const resolved = resolveDecisionModelSettings(settings);
  const secrets = decisionSecrets(props.snapshot);
  const save = (change: Partial<DesktopDecisionModelSettings>) => props.onSave({ ...settings, ...change });
  // A saved choice whose provider is off reads as Off until it is back on.
  const chosenOff = resolved.chosenModel !== "off" && resolved.model === "off";
  const modelHelp = chosenOff
    ? <>{DECISION_PROVIDER_NAMES[resolved.chosenModel as DecisionProviderId]} is off, so no decision model is in use. Turn it on under Providers to use it again.</>
    : resolved.model === "local" ? <>Runs {resolved.localModel} at {resolved.localEndpoint}.</>
      : resolved.model === "jev" ? secrets.jevApiKey.configured
        ? <>Runs {resolved.jevModel} on TypeSafe.</>
        : <>Runs {resolved.jevModel} on TypeSafe once it has an API key, under Providers → {DECISION_PROVIDER_NAMES.jev}.</>
        : "Not set up. Live voice offers camera cues once the local decision model is chosen.";
  return (
    <SettingsSection
      eyebrow="Defaults"
      title="Decisions"
      sectionId="decision-model"
      description="A decision model answers typed questions with a probability for every answer, in one pass and without writing text. Both providers speak TypeSafe's System One API. Live voice uses the local one to read camera cues."
    >
      <div className="settings-fields">
        <SettingsField
          layout="trailing"
          label="Decision model"
          control={
            <Select
              aria-label="Decision model"
              className={PICKER_CLASS}
              disabled={props.saving}
              value={resolved.model}
              options={[
                ...DECISION_PROVIDER_IDS
                  .filter((provider) => resolved.enabled[provider])
                  .map((provider) => ({ value: provider, label: DECISION_PROVIDER_NAMES[provider] })),
                { value: "off", label: "Off" },
              ]}
              onChange={(model) => { void save({ model: model as DecisionModelChoice }); }}
            />
          }
          help={modelHelp}
        />
        <ToggleField
          label="Camera cues in live voice"
          checked={resolved.cameraCues && resolved.model === "local"}
          disabled={props.saving}
          sub="Live voice can send camera frames to the decision model, so it can react to a gesture or to you stepping away."
          lockedReason={resolved.model === "local" ? undefined
            : !resolved.enabled.local ? "Turn on the local decision model to use camera cues."
            : resolved.model === "off" ? "Choose the local decision model to use camera cues."
              : "Camera frames go only to the local decision model, so they never leave this Mac."}
          onChange={async (cameraCues) => await save({ cameraCues })}
        />
      </div>
    </SettingsSection>
  );
}

function modelIdProblem(value: string): string | undefined {
  return value.length > 200 ? "Use a model id of 200 characters or fewer." : undefined;
}

/**
 * A provider section without blank keys or `enabled: true` (on is the
 * default), or undefined when nothing is left.
 */
function providerSection<T extends { enabled?: boolean; endpoint?: string; model?: string; apiKeyId?: string }>(section: T): T | undefined {
  const kept = {
    ...(section.enabled === false ? { enabled: false } : {}),
    ...(section.endpoint ? { endpoint: section.endpoint } : {}),
    ...(section.model ? { model: section.model } : {}),
    ...(section.apiKeyId ? { apiKeyId: section.apiKeyId } : {}),
  } as T;
  return Object.keys(kept).length ? kept : undefined;
}

/** The Enabled switch at the top of a decision provider's Connection section. */
function ProviderEnabledField(props: {
  provider: DecisionProviderId;
  enabled: boolean;
  saving: boolean;
  sub: ReactNode;
  onChange: (enabled: boolean) => Promise<unknown>;
}) {
  return (
    <ToggleField
      checked={props.enabled}
      disabled={props.saving}
      label="Enabled"
      switchQualifier={DECISION_PROVIDER_NAMES[props.provider]}
      sub={props.sub}
      onChange={props.onChange}
    />
  );
}

/** A text setting saved on Enter or on leaving the box, checked first. */
/** A text field that saves on Enter or blur. Escape restores the saved value. */
export function DraftTextField(props: {
  label: string;
  sub?: ReactNode;
  help?: ReactNode;
  value: string;
  placeholder: string;
  disabled?: boolean;
  validate?: (value: string) => string | undefined;
  onSave: (value: string | undefined) => Promise<unknown>;
  /** Escape leaves the field without saving; the field takes focus when given. */
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const commit = async () => {
    if (draft === undefined) return;
    const next = draft.trim();
    const issue = next ? props.validate?.(next) : undefined;
    setProblem(issue);
    if (issue) return;
    if (next !== props.value) await props.onSave(next || undefined);
    setDraft(undefined);
  };
  // Escape leaves the field or restores its saved value. A layer, so the
  // Settings sheet does not take the key and close around the field.
  const inputRef = useRef<HTMLInputElement>(null);
  useDismissableLayer({
    open: props.onCancel !== undefined || draft !== undefined,
    surfaceRef: inputRef,
    onDismiss: () => {
      if (props.onCancel) {
        props.onCancel();
        return;
      }
      setDraft(undefined);
      setProblem(undefined);
    },
  });
  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      help={props.help}
      error={problem}
      control={
        <input
          ref={inputRef}
          aria-label={props.label}
          aria-invalid={problem ? true : undefined}
          className="settings-input"
          autoFocus={props.onCancel !== undefined}
          disabled={props.disabled}
          placeholder={props.placeholder}
          spellCheck={false}
          value={draft ?? props.value}
          onBlur={() => { void commit(); }}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setProblem(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void commit();
            }
          }}
        />
      }
    />
  );
}

/** The picker's last choice, which opens a box for any other id. Ids are trimmed, so none starts with a space. */
const OTHER_MODEL = " other";

const LISTED_GROUP: Record<DecisionProviderId, string> = {
  local: "Offered by this server",
  jev: "Your TypeSafe account",
};

function modelGroup(provider: DecisionProviderId, option: DecisionModelOption): string {
  return option.source === "listed" ? LISTED_GROUP[provider]
    : option.source === "known" ? "Known models"
      : "Saved";
}

/**
 * Announces each read of the local server's model list, so the Settings nav
 * dot follows what the Local decision model screen just saw. The detail is a
 * `DecisionModelListing`.
 */
export const DECISION_LOCAL_LISTING_EVENT = "pwragent:decision-local-listing";

/**
 * The local decision server's latest model-list read, for the Settings nav
 * dot: read when Settings opens and when the address, key or Enabled switch
 * changes, then kept current by the screen's own reads. Undefined until read,
 * while the provider is off, or when this build cannot ask.
 */
export function useLocalDecisionServerListing(
  desktopApi: DesktopApi | undefined,
  snapshot: DesktopSettingsSnapshot | undefined,
): DecisionModelListing | undefined {
  const [listing, setListing] = useState<DecisionModelListing>();
  const list = desktopApi?.listDecisionModels;
  const settings = snapshot ? decisionSettings(snapshot) : undefined;
  const resolved = resolveDecisionModelSettings(settings);
  const enabled = Boolean(snapshot) && resolved.enabled.local;
  const key = enabled
    ? `${resolved.localEndpoint}:${settings?.local?.apiKeyId ?? ""}:${snapshot ? decisionSecrets(snapshot).localApiKey.configured : false}`
    : undefined;
  useEffect(() => {
    setListing(undefined);
    if (!list || key === undefined) return;
    let current = true;
    // A read the screen announced is at least as new as this probe, so a
    // probe that answers later must not replace it.
    let heard = false;
    void list({ provider: "local" })
      .catch((): DecisionModelListing => ({ ok: false, detail: "PwrAgent could not ask for the model list." }))
      .then((next) => {
        if (current && !heard) setListing(next);
      });
    const onRead = (event: Event) => {
      const next = (event as CustomEvent<DecisionModelListing>).detail;
      if (!next) return;
      heard = true;
      setListing(next);
    };
    window.addEventListener(DECISION_LOCAL_LISTING_EVENT, onRead);
    return () => {
      current = false;
      window.removeEventListener(DECISION_LOCAL_LISTING_EVENT, onRead);
    };
  }, [list, key]);
  return key === undefined ? undefined : listing;
}

/**
 * What a provider's model list says, read when the screen opens and again
 * when the endpoint or key changes. Undefined while it is being read, or
 * when this build cannot ask. Each local read is announced for the nav dot.
 */
function useDecisionModelListing(
  provider: DecisionProviderId,
  desktopApi: DesktopApi | undefined,
  refreshKey: string,
): { listing: DecisionModelListing | undefined; loading: boolean } {
  const [state, setState] = useState<{ key: string; listing: DecisionModelListing } | undefined>();
  const list = desktopApi?.listDecisionModels;
  const key = `${provider}:${refreshKey}`;
  useEffect(() => {
    if (!list) return;
    let current = true;
    void list({ provider })
      .catch((): DecisionModelListing => ({ ok: false, detail: "PwrAgent could not ask for the model list." }))
      .then((listing) => {
        if (!current) return;
        setState({ key, listing });
        if (provider === "local") {
          window.dispatchEvent(new CustomEvent(DECISION_LOCAL_LISTING_EVENT, { detail: listing }));
        }
      });
    return () => { current = false; };
  }, [list, provider, key]);
  const listing = state?.key === key ? state.listing : undefined;
  return { listing, loading: Boolean(list) && !listing };
}

/**
 * A decision provider's Model: a choice among the models the provider lists
 * for this key or server, the ones PwrAgent knows, and any other id typed in.
 */
function DecisionModelField(props: {
  provider: DecisionProviderId;
  saved: string | undefined;
  resolvedModel: string;
  defaultModel: string;
  sub: ReactNode;
  listing: DecisionModelListing | undefined;
  loading: boolean;
  saving: boolean;
  onSave: (model: string | undefined) => Promise<unknown>;
}) {
  const [typing, setTyping] = useState(false);
  const { listing, loading } = props;
  const options = decisionModelOptions({
    provider: props.provider,
    saved: props.saved,
    listed: listing?.ok ? listing.models : undefined,
  });
  const listedIds = listing?.ok ? listing.models.map((model) => model.id) : undefined;
  const source = props.provider === "local" ? "The server" : "TypeSafe";
  const status = !listing ? undefined
      : !listing.ok ? `${listing.detail} Showing the models PwrAgent knows.`
        : listing.models.length === 0 ? `${source} listed no models. Showing the models PwrAgent knows.`
          : props.provider === "local"
            ? `The server offers ${listing.models.length === 1 ? "1 model" : `${listing.models.length} models`}.`
            : "Lists the models your key can use. Pinned versions work whether or not they are listed.";
  // A local server answers only for what it serves; Jev accepts pinned ids it does not list.
  const missing = props.provider === "local" && listedIds && listedIds.length > 0 && !listedIds.includes(props.resolvedModel)
    ? `The server does not offer ${props.resolvedModel}. Choose one it offers.`
    : undefined;
  const choose = async (id: string) => {
    if (id === OTHER_MODEL) {
      setTyping(true);
      return;
    }
    setTyping(false);
    if (id !== props.resolvedModel) await props.onSave(id === props.defaultModel ? undefined : id);
  };
  return (
    <>
      <SettingsField
        layout="trailing"
        label="Model"
        sub={props.sub}
        help={status}
        error={missing}
        pending={loading}
        pendingLabel="Reading models…"
        control={
          <Select
            aria-label="Model"
            className={PICKER_CLASS}
            disabled={props.saving}
            value={typing ? OTHER_MODEL : props.resolvedModel}
            options={[
              ...options.map((option) => ({
                value: option.id,
                label: option.id === props.defaultModel ? `${option.id} (default)` : option.id,
                ...(option.description ? { description: option.description } : {}),
                group: modelGroup(props.provider, option),
              })),
              { value: OTHER_MODEL, label: "Other model id…", group: "Other" },
            ]}
            onChange={(id) => { void choose(id); }}
          />
        }
      />
      {typing ? (
        <DraftTextField
          label="Model id"
          sub="Any id the provider accepts. Enter saves it; Escape keeps the current model."
          value=""
          placeholder={props.resolvedModel}
          disabled={props.saving}
          validate={modelIdProblem}
          onCancel={() => setTyping(false)}
          onSave={async (model) => {
            if (!model) {
              setTyping(false);
              return;
            }
            await props.onSave(model === props.defaultModel ? undefined : model);
            setTyping(false);
          }}
        />
      ) : null}
    </>
  );
}

/** AI Providers → Local decision model, or → TypeSafe Jev. */
export function DecisionProviderScreen(props: {
  provider: DecisionProviderId;
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  saving: boolean;
  onSave: SaveDecisionModels;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
  onReplaceSecret?: (secret: DesktopSettingsSecretName, value: string) => Promise<boolean>;
}) {
  const settings = decisionSettings(props.snapshot);
  const resolved = resolveDecisionModelSettings(settings);
  const secrets = decisionSecrets(props.snapshot);
  const name = DECISION_PROVIDER_NAMES[props.provider];
  const inUse = resolved.model === props.provider;
  const enabled = resolved.enabled[props.provider];
  // Count key selection changes and connection tests so the model list is read again.
  const [keySaves, setKeySaves] = useState(0);
  const refreshKey = props.provider === "local"
    ? `${resolved.localEndpoint}:${settings.local?.apiKeyId ?? ""}:${secrets.localApiKey.configured}:${keySaves}`
    : `${settings.jev?.apiKeyId ?? ""}:${secrets.jevApiKey.configured}:${secrets.jevApiKey.source}:${keySaves}`;
  const { listing, loading } = useDecisionModelListing(props.provider, props.desktopApi, refreshKey);
  // Settings that look right say nothing about whether a server is running.
  const offline = props.provider === "local" && listing?.ok === false && listing.unreachable === true;
  const chip = !enabled ? "Disabled" : offline ? "Offline" : inUse ? "In use" : undefined;
  const chipKind = inUse && !offline ? "ok" : "muted";
  // The test block reports the saved result when it mounts, and again on any
  // render; only each test run after mounting reads the model list again, so
  // the screen and nav catch up.
  const lastTestRead = useRef(Date.now());
  const onLocalTest = useCallback((result: { testedAt: number } | undefined) => {
    if (!result || result.testedAt <= lastTestRead.current) return;
    lastTestRead.current = result.testedAt;
    setKeySaves((count) => count + 1);
  }, []);
  const [originUnboundNotice, setOriginUnboundNotice] = useState<string>();
  const saveLocal = (local: NonNullable<DesktopDecisionModelSettings["local"]>) => {
    const nextMerged = { ...settings.local, ...local };
    const prevOriginUrl = settings.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
    const nextOriginUrl = nextMerged.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
    if (
      "endpoint" in local
      && nextMerged.apiKeyId
      && didEndpointOriginChange(prevOriginUrl, nextOriginUrl)
    ) {
      delete nextMerged.apiKeyId;
      setOriginUnboundNotice("Endpoint origin changed — the previous API key was unbound for safety.");
    } else if ("apiKeyId" in local) {
      setOriginUnboundNotice(undefined);
    }
    return props.onSave({ ...settings, local: providerSection(nextMerged) });
  };
  const saveJev = (jev: NonNullable<DesktopDecisionModelSettings["jev"]>) =>
    props.onSave({ ...settings, jev: providerSection({ ...settings.jev, ...jev }) });
  const clearSecret = async (secret: DesktopSettingsSecretName) => {
    const cleared = await props.onClearSecret(secret);
    if (cleared) setKeySaves((count) => count + 1);
    return cleared;
  };

  if (props.provider === "local") {
    return (
      <SettingsSectionStack paneId="models-decision-local" aria-label={`${name} settings`}>
        <SettingsPanelHead
          eyebrow="AI Providers"
          title={name}
          help="A System One server on this Mac, such as Cloudflare's Clef run by PwrSuiteLab. Live voice sends it camera frames for cues, and agents can run registered decisions on it."
        />
        <SettingsSection
          title="Connection"
          sectionId="decision-local-connection"
          chip={chip}
          chipKind={chipKind}
        >
          <div className="settings-fields">
            <ProviderEnabledField
              provider="local"
              enabled={enabled}
              saving={props.saving}
              sub="Agents can run decisions on it, and live voice can send it camera frames. Turning this off keeps its address, model and key."
              onChange={async (next) => await saveLocal({ enabled: next })}
            />
            <LinkRow
              label="Suggested model"
              sub="No local model yet? Cloudflare's Clef answers camera questions on a Mac."
              links={[
                { href: DECISION_PROVIDER_LINKS.clefModel, label: "Clef on Hugging Face" },
                { href: DECISION_PROVIDER_LINKS.clefAnnouncement, label: "Announcement" },
              ]}
            />
            <DraftTextField
              label="Endpoint"
              sub="The server's address on this Mac. PwrAgent posts decisions to /v1/systemone and reads /health to see how busy it is."
              value={settings.local?.endpoint ?? ""}
              placeholder={DECISION_LOCAL_DEFAULT_ENDPOINT}
              disabled={props.saving}
              validate={decisionLocalEndpointProblem}
              onSave={async (endpoint) => await saveLocal({
                endpoint: endpoint ? normalizeDecisionLocalEndpoint(endpoint) : undefined,
              })}
            />
            <DecisionModelField
              provider="local"
              saved={settings.local?.model}
              resolvedModel={resolved.localModel}
              defaultModel={DECISION_LOCAL_DEFAULT_MODEL}
              sub={`${decisionImageCapabilityLabel(decisionImageCapabilities("local", resolved.localModel))}.`}
              listing={listing}
              loading={loading}
              saving={props.saving}
              onSave={async (model) => await saveLocal({ model })}
            />
            <ApiKeyPicker
              label="API key"
              sub="Optional. Sent as a bearer token, for a server behind a proxy that asks for one."
              feature="decision_local"
              snapshot={props.snapshot}
              desktopApi={props.desktopApi}
              selectedKeyId={settings.local?.apiKeyId}
              endpointUrl={resolved.localEndpoint}
              legacyConfigured={Boolean(props.snapshot.apiKeys?.legacySlots.decisionLocal)}
              notice={originUnboundNotice}
              disabled={props.saving}
              onApplySnapshot={props.onApplySnapshot}
              onClearLegacy={() => clearSecret("decisionLocalApiKey")}
              onSelectKeyId={async (apiKeyId) => {
                await saveLocal({ apiKeyId });
                setKeySaves((count) => count + 1);
              }}
            />
            <SettingsField
              layout="trailing"
              label="Connection test"
              sub={`Confirms the server offers ${resolved.localModel} and reads how many decisions it is running. Runs no decision.`}
              control={
                <SettingsTestBlock
                  kind="decision-local"
                  desktopApi={props.desktopApi}
                  icon={<span aria-hidden="true">D</span>}
                  defaultName={resolved.localEndpoint}
                  defaultSub="GET /v1/models"
                  onResult={onLocalTest}
                />
              }
            />
          </div>
        </SettingsSection>
      </SettingsSectionStack>
    );
  }

  return (
    <SettingsSectionStack paneId="models-decision-jev" aria-label={`${name} settings`}>
      <SettingsPanelHead
        eyebrow="AI Providers"
        title={name}
        help="Agents can run registered decisions on TypeSafe's hosted model with this key and model. Live voice camera cues run locally."
      />
      <SettingsSection
        title="Connection"
        sectionId="decision-jev-connection"
        chip={chip}
        chipKind={chipKind}
      >
        <div className="settings-fields">
          <ProviderEnabledField
            provider="jev"
            enabled={enabled}
            saving={props.saving}
            sub="Agents can run decisions on Jev. Turning this off keeps the saved key and model."
            onChange={async (next) => await saveJev({ enabled: next })}
          />
          <LinkRow
            label="Account"
            sub="Jev needs a TypeSafe API key."
            links={[
              { href: DECISION_PROVIDER_LINKS.jevConsole, label: "Get an API key" },
              { href: DECISION_PROVIDER_LINKS.jevDocs, label: "Jev docs" },
            ]}
          />
          <ApiKeyPicker
            label="API key"
            feature="decision_jev"
            snapshot={props.snapshot}
            desktopApi={props.desktopApi}
            selectedKeyId={settings.jev?.apiKeyId}
            legacyConfigured={Boolean(props.snapshot.apiKeys?.legacySlots.decisionJev)}
            disabled={props.saving}
            onApplySnapshot={props.onApplySnapshot}
            onClearLegacy={() => clearSecret("typesafeJevApiKey")}
            onSelectKeyId={async (apiKeyId) => {
              await saveJev({ apiKeyId });
              setKeySaves((count) => count + 1);
            }}
          />
          <DecisionModelField
            provider="jev"
            saved={settings.jev?.model}
            resolvedModel={resolved.jevModel}
            defaultModel={DECISION_JEV_DEFAULT_MODEL}
            sub={`${decisionImageCapabilityLabel(decisionImageCapabilities("jev", resolved.jevModel))}.`}
            listing={listing}
            loading={loading}
            saving={props.saving}
            onSave={async (model) => await saveJev({ model })}
          />
          <SettingsField
            layout="trailing"
            label="Connection test"
            sub={`Asks ${resolved.jevModel} one yes/no question with the saved key.`}
            control={
              <SettingsTestBlock
                kind="decision-jev"
                desktopApi={props.desktopApi}
                icon={<span aria-hidden="true">J</span>}
                defaultName={DECISION_JEV_ENDPOINT.replace(/^https:\/\//, "")}
                defaultSub="POST /v1/systemone"
                prerequisites={[{ label: "API key", met: secrets.jevApiKey.configured }]}
              />
            }
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
