import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  OUTPOST_MODEL_PROXY_LIMIT,
  isValidOutpostModelProxyId,
  parseLegacyOutpostModelProxyInput,
  suggestOutpostModelProxyId,
  validateOutpostModelProxyListenHost,
  validateOutpostModelProxyListenPort,
  validateOutpostModelProxyPlaceholder,
  validateOutpostModelProxyUpstreamUrl,
  type DesktopOutpostModelProxySnapshotEntry,
  type OutpostModelProxyConfig,
  type OutpostModelProxyRuntimeSnapshot,
  type OutpostModelProxyStatusEntry,
} from "@pwragent/shared/outpost-model-proxy";
import {
  formatFederationPeerDisplayLabel,
  isFederationInstanceId,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type {
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { ApiKeyPicker } from "./ApiKeyPicker";
import { SegmentedControl, SettingsField, SettingsSection } from "./SettingsLayout";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { scrollUnderPinnedHeader } from "./settings-reveal";
import { SettingsSwitch } from "./SettingsSwitch";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";

type ProxyDraft = {
  existingId?: string;
  name: string;
  id: string;
  idEdited: boolean;
  enabled: boolean;
  authorizedPeerId: string;
  upstreamUrl: string;
  listenHost: string;
  listenPort: string;
  apiKeyId?: string;
  /** Write-only placeholder input (cleared after save; never persisted in config.toml). */
  placeholderInput: string;
  placeholderMode: "keep" | "set" | "generate";
  hasStoredPlaceholder: boolean;
  storedPlaceholderFingerprint?: string;
  migrationInput: string;
  migrationWarnings: string[];
  migrationOpen: boolean;
};

type GeneratedSnippet = {
  proxyId: string;
  proxyName: string;
  listenPort: number;
  placeholder: string;
  copied: boolean;
};

function emptyDraft(peers: readonly FederationPeerSummary[], openMigration = false): ProxyDraft {
  const defaultOutpost = peers.find((peer) =>
    peer.status !== "revoked" && peer.host?.outpost?.kind === "outpost")
    ?? peers.find((peer) => peer.status !== "revoked");
  return {
    name: "",
    id: "",
    idEdited: false,
    enabled: true,
    authorizedPeerId: defaultOutpost?.id ?? "",
    upstreamUrl: "",
    listenHost: DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
    listenPort: String(DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT),
    placeholderInput: "",
    placeholderMode: openMigration ? "set" : "generate",
    hasStoredPlaceholder: false,
    migrationInput: "",
    migrationWarnings: [],
    migrationOpen: openMigration,
  };
}

function draftFromEntry(entry: DesktopOutpostModelProxySnapshotEntry): ProxyDraft {
  return {
    existingId: entry.id,
    name: entry.name,
    id: entry.id,
    idEdited: true,
    enabled: entry.enabled !== false,
    authorizedPeerId: entry.authorizedPeerId,
    upstreamUrl: entry.upstreamUrl,
    listenHost: entry.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
    listenPort: String(entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT),
    apiKeyId: entry.apiKeyId,
    placeholderInput: "",
    placeholderMode: entry.hasPlaceholder ? "keep" : "generate",
    hasStoredPlaceholder: entry.hasPlaceholder,
    storedPlaceholderFingerprint: entry.placeholderFingerprint,
    migrationInput: "",
    migrationWarnings: [],
    migrationOpen: false,
  };
}

function proxyChips(
  entry: DesktopOutpostModelProxySnapshotEntry,
  status: OutpostModelProxyStatusEntry | undefined,
): SettingsPathRowChip[] {
  const chips: SettingsPathRowChip[] = [];
  if (status?.state === "listening") {
    chips.push({ label: `Listening :${status.boundPort ?? status.listenPort}`, tone: "ok" });
  } else if (status?.state === "degraded") {
    chips.push({ label: "Action needed", tone: "err" });
  } else if (entry.enabled === false) {
    chips.push({ label: "Disabled" });
  } else if (status?.code === "standby") {
    chips.push({ label: "Standby" });
  } else {
    chips.push({ label: "Stopped" });
  }
  if (status?.authorizedPeerRole === "contained") {
    chips.push({ label: "Contained" });
  }
  if (!entry.hasApiKey) {
    chips.push({ label: "No key", tone: "err" });
  }
  if (!entry.hasPlaceholder) {
    chips.push({ label: "No placeholder", tone: "err" });
  }
  return chips;
}

function buildOutpostSnippet(snippet: GeneratedSnippet): string {
  const safeId = snippet.proxyId;
  const safeName = snippet.proxyName.replace(/"/gu, "\\\"");
  return [
    `[[models.codex.providers]]`,
    `id = "${safeId}"`,
    `name = "${safeName} (host proxy)"`,
    `base_url = "http://pwragent-outpost-egress:${snippet.listenPort}/${snippet.placeholder}/v1"`,
  ].join("\n");
}

export function OutpostModelProxiesSettings(props: {
  desktopApi?: DesktopApi;
  snapshot: DesktopSettingsSnapshot;
  peers: readonly FederationPeerSummary[];
  initialRuntime?: OutpostModelProxyRuntimeSnapshot;
  saving: boolean;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
  onSettingsChanged: () => Promise<void>;
}) {
  const proxies = useMemo(
    () => props.snapshot.federation.outpostModelProxies ?? [],
    [props.snapshot.federation.outpostModelProxies],
  );
  const [runtime, setRuntime] = useState<OutpostModelProxyRuntimeSnapshot | undefined>(
    props.initialRuntime,
  );
  const [draft, setDraft] = useState<ProxyDraft>();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  const [generatedSnippet, setGeneratedSnippet] = useState<GeneratedSnippet>();
  // What takes the screen once the form closes. The form runs well past one
  // screen, so closing it collapses the pane under the pointer; without this
  // the pane settles wherever the shorter content leaves it (often the
  // Activity card below) and focus drops to <body> with the Save button.
  const [revealAfterClose, setRevealAfterClose] = useState<{ proxyId?: string }>();
  const listRef = useRef<HTMLDivElement>(null);
  const formId = useId();

  useEffect(() => {
    if (!revealAfterClose) return;
    setRevealAfterClose(undefined);
    const list = listRef.current;
    if (!list) return;
    // Matched by value, not an attribute selector: an id from a hand-edited
    // config.toml can hold characters a selector would choke on.
    const entry = revealAfterClose.proxyId
      ? [...list.querySelectorAll<HTMLElement>("[data-outpost-proxy-id]")]
        .find((element) => element.dataset.outpostProxyId === revealAfterClose.proxyId)
      : undefined;
    const target = entry ?? list.querySelector<HTMLElement>("[data-outpost-proxy-actions]");
    if (!target) return;
    scrollUnderPinnedHeader(target);
    // The snippet's Copy button when a save made one, else the entry's Edit,
    // else the first action that can take focus (Add is disabled at the limit).
    const focusTarget = target.querySelector<HTMLElement>("[data-outpost-proxy-focus]:enabled")
      ?? target.querySelector<HTMLElement>("button.settings-pathrow__action:enabled")
      ?? target.querySelector<HTMLElement>("button:enabled");
    focusTarget?.focus({ preventScroll: true });
  }, [revealAfterClose]);

  function closeDraft(revealProxyId: string | undefined): void {
    setDraft(undefined);
    setError(undefined);
    setRevealAfterClose({ proxyId: revealProxyId });
  }

  useEffect(() => {
    if (props.initialRuntime) {
      setRuntime(props.initialRuntime);
    }
  }, [props.initialRuntime]);

  const readRuntime = props.desktopApi?.readOutpostModelProxies;
  useEffect(() => {
    if (!readRuntime) return;
    let active = true;
    void readRuntime()
      .then((next) => {
        if (active) setRuntime(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readRuntime, proxies]);

  useUnsavedSettingsChanges(
    draft
      ? {
          label: "Outpost Model Proxy",
          save: async () => await saveDraft(),
          discard: () => {
            setDraft(undefined);
            setError(undefined);
          },
        }
      : undefined,
  );

  const statusById = useMemo(
    () => new Map((runtime?.proxies ?? []).map((entry) => [entry.id, entry])),
    [runtime?.proxies],
  );

  const activePeers = useMemo(
    () => props.peers.filter((peer) => peer.status !== "revoked"),
    [props.peers],
  );

  const peerOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = activePeers.map((peer) => {
      const label = formatFederationPeerDisplayLabel(peer);
      const roleNote = peer.permissionRole === "contained" ? "Contained" : "Full";
      const kindNote = peer.host?.outpost?.kind === "outpost" ? "Outpost" : "Peer";
      return {
        value: peer.id,
        label,
        description: `${kindNote} · ${roleNote} · ${peer.id}`,
      };
    });
    if (draft?.authorizedPeerId && !options.some((opt) => opt.value === draft.authorizedPeerId)) {
      options.unshift({
        value: draft.authorizedPeerId,
        label: draft.authorizedPeerId,
        description: "Configured peer ID (not currently listed)",
      });
    }
    return options;
  }, [activePeers, draft?.authorizedPeerId]);

  const disabled = busy || props.saving;
  const atLimit = proxies.length >= OUTPOST_MODEL_PROXY_LIMIT;

  async function saveDraft(): Promise<boolean> {
    if (!draft) return true;
    setError(undefined);
    const taken = new Set(
      proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
    );
    const id = draft.existingId
      ?? (draft.idEdited ? draft.id.trim() : suggestOutpostModelProxyId(draft.name, taken));
    if (!isValidOutpostModelProxyId(id)) {
      setError("Proxy ID must start with a lowercase letter and use only lowercase letters, digits, _ or -.");
      return false;
    }
    if (taken.has(id)) {
      setError(`Proxy ID "${id}" is already used.`);
      return false;
    }
    const peerId = draft.authorizedPeerId.trim();
    if (!isFederationInstanceId(peerId)) {
      setError(peerOptions.length > 0
        ? "Select an enrolled Outpost."
        : "Enter the Outpost's Federation instance ID.");
      return false;
    }
    let upstreamUrl: string;
    let listenHost: string;
    let listenPort: number;
    try {
      upstreamUrl = validateOutpostModelProxyUpstreamUrl(draft.upstreamUrl);
      listenHost = validateOutpostModelProxyListenHost(draft.listenHost);
      listenPort = validateOutpostModelProxyListenPort(Number(draft.listenPort.trim()));
    } catch (validationError) {
      setError(validationError instanceof Error ? validationError.message : String(validationError));
      return false;
    }

    let placeholderToSave: string | undefined;
    if (draft.placeholderMode === "set") {
      try {
        placeholderToSave = validateOutpostModelProxyPlaceholder(draft.placeholderInput);
      } catch (validationError) {
        setError(validationError instanceof Error ? validationError.message : String(validationError));
        return false;
      }
    }

    const nextEntry: OutpostModelProxyConfig = {
      id,
      name: draft.name.trim() || id,
      enabled: draft.enabled,
      authorizedPeerId: peerId,
      upstreamUrl,
      listenHost,
      listenPort,
      ...(draft.apiKeyId ? { apiKeyId: draft.apiKeyId } : {}),
      ...(draft.placeholderMode === "keep" && draft.storedPlaceholderFingerprint
        ? { placeholderFingerprint: draft.storedPlaceholderFingerprint }
        : {}),
    };

    const nextList: OutpostModelProxyConfig[] = draft.existingId
      ? proxies.map((entry) => (entry.id === draft.existingId ? nextEntry : toConfig(entry)))
      : [...proxies.map(toConfig), nextEntry];

    setBusy(true);
    try {
      const ok = await props.onWriteConfig({
        federation: { outpostModelProxies: nextList },
      });
      if (!ok) {
        setError("Could not save Outpost model proxy configuration.");
        return false;
      }

      // The proxy is now saved under `id`. Switch the open draft into edit mode
      // before saving the placeholder so a failed Secure Storage call does not
      // leave a duplicate "new" card or trigger a duplicate-ID error on retry.
      if (!draft.existingId) {
        setDraft((current) =>
          current ? { ...current, existingId: id, id, idEdited: true } : current,
        );
      }

      // A snippet from an earlier Generate names the placeholder this save
      // replaces, so it would hand the Outpost a token the host now rejects.
      if (draft.placeholderMode === "set") {
        setGeneratedSnippet((current) => (current?.proxyId === id ? undefined : current));
      }

      if (draft.placeholderMode === "set" && placeholderToSave && props.desktopApi?.setOutpostModelProxyPlaceholder) {
        const res = await props.desktopApi.setOutpostModelProxyPlaceholder({
          proxyId: id,
          mode: "set",
          placeholder: placeholderToSave,
        });
        setRuntime(res.runtime);
        await props.onSettingsChanged();
      } else if (draft.placeholderMode === "generate" && props.desktopApi?.setOutpostModelProxyPlaceholder) {
        const res = await props.desktopApi.setOutpostModelProxyPlaceholder({
          proxyId: id,
          mode: "generate",
        });
        setRuntime(res.runtime);
        if (res.generatedPlaceholder) {
          setGeneratedSnippet({
            proxyId: id,
            proxyName: nextEntry.name,
            listenPort,
            placeholder: res.generatedPlaceholder,
            copied: false,
          });
        }
        await props.onSettingsChanged();
      } else if (props.desktopApi?.reconcileOutpostModelProxies) {
        setRuntime(await props.desktopApi.reconcileOutpostModelProxies());
      }

      closeDraft(id);
      return true;
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function removeProxy(proxyId: string): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const nextList = proxies
        .filter((entry) => entry.id !== proxyId)
        .map(toConfig);
      const ok = await props.onWriteConfig({
        federation: { outpostModelProxies: nextList },
      });
      if (!ok) {
        setError("Could not remove Outpost model proxy.");
        return;
      }
      if (generatedSnippet?.proxyId === proxyId) {
        setGeneratedSnippet(undefined);
      }
      if (props.desktopApi?.reconcileOutpostModelProxies) {
        setRuntime(await props.desktopApi.reconcileOutpostModelProxies());
      }
      closeDraft(undefined);
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : String(removeError));
    } finally {
      setBusy(false);
    }
  }

  async function retryProxies(): Promise<void> {
    if (!props.desktopApi?.reconcileOutpostModelProxies) return;
    setRetrying(true);
    setError(undefined);
    try {
      const next = await props.desktopApi.reconcileOutpostModelProxies();
      setRuntime(next);
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : String(retryError));
    } finally {
      setRetrying(false);
    }
  }

  function applyMigrationParse(): void {
    if (!draft) return;
    const parsed = parseLegacyOutpostModelProxyInput(draft.migrationInput);
    const taken = new Set(
      proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
    );
    const nextName = parsed.name ?? draft.name;
    const nextId = draft.existingId
      ?? (parsed.id ?? (nextName ? suggestOutpostModelProxyId(nextName, taken) : draft.id));
    setDraft({
      ...draft,
      name: nextName,
      id: nextId,
      idEdited: Boolean(parsed.id) || draft.idEdited,
      upstreamUrl: parsed.upstreamUrl ?? draft.upstreamUrl,
      listenHost: parsed.listenHost ?? draft.listenHost,
      listenPort: parsed.listenPort !== undefined ? String(parsed.listenPort) : draft.listenPort,
      placeholderInput: parsed.placeholder ?? draft.placeholderInput,
      placeholderMode: parsed.placeholder ? "set" : draft.placeholderMode,
      migrationWarnings: parsed.warnings,
    });
  }

  const degradedCount = (runtime?.proxies ?? []).filter((entry) => entry.state === "degraded").length;
  const listeningCount = (runtime?.proxies ?? []).filter((entry) => entry.state === "listening").length;

  const editor = draft ? (
    <div className="settings-fields codex-provider-editor" aria-labelledby={`${formId}-heading`}>
      <p className="settings-field__help" id={`${formId}-heading`}>
        Host PwrAgent keeps the upstream API key and placeholder token in Secure Storage and serves
        this proxy directly while Federation is active. The Outpost container never sees the real key.
      </p>

      {draft.migrationOpen ? (
        <SettingsField
          layout="stacked"
          label="Migrate existing proxy"
          help="Paste legacy .env lines (MODEL_PROXY_UPSTREAM, MODEL_PROXY_PLACEHOLDER, MODEL_PROXY_LISTEN) or the Outpost's existing [[models.codex.providers]] base_url. Plaintext API keys in pasted text are ignored."
          control={(
            <>
              <textarea
                className="settings-input"
                rows={4}
                aria-label="Legacy proxy configuration"
                placeholder={"MODEL_PROXY_UPSTREAM=https://api.example.com/v1\nMODEL_PROXY_PLACEHOLDER=ph_...\nMODEL_PROXY_LISTEN=127.0.0.1:8787"}
                value={draft.migrationInput}
                onChange={(event) => setDraft({ ...draft, migrationInput: event.target.value })}
              />
              <div className="settings-inline-actions">
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={!draft.migrationInput.trim()}
                  onClick={applyMigrationParse}
                >
                  Parse legacy config
                </button>
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => setDraft({ ...draft, migrationOpen: false })}
                >
                  Hide import
                </button>
              </div>
              {draft.migrationWarnings.map((warning) => (
                <p key={warning} className="settings-error" role="status">{warning}</p>
              ))}
            </>
          )}
        />
      ) : (
        <div className="settings-inline-actions outpost-proxy-editor__import">
          <button
            className="button button--ghost"
            type="button"
            onClick={() => setDraft({ ...draft, migrationOpen: true })}
          >
            Import existing .env or Outpost base_url
          </button>
        </div>
      )}

      <SettingsField
        layout="trailing"
        label="Display name"
        control={(
          <input
            className="settings-input"
            type="text"
            placeholder="Refuseless"
            value={draft.name}
            onChange={(event) => {
              const name = event.target.value;
              const taken = new Set(
                proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
              );
              setDraft({
                ...draft,
                name,
                id: draft.existingId || draft.idEdited
                  ? draft.id
                  : suggestOutpostModelProxyId(name, taken),
              });
            }}
          />
        )}
      />

      {!draft.existingId ? (
        <SettingsField
          layout="trailing"
          label="Proxy ID"
          help="Lowercase letters, digits, _ or -. Matches the provider id used on the Outpost."
          control={(
            <input
              className="settings-input"
              type="text"
              placeholder="refuseless"
              value={draft.id}
              onChange={(event) => setDraft({ ...draft, id: event.target.value, idEdited: true })}
            />
          )}
        />
      ) : null}

      <SettingsField
        layout="trailing"
        label="Authorized Outpost"
        help="Only this enrolled Federation peer is authorized to use this proxy. Revoking the peer immediately blocks requests."
        control={peerOptions.length > 0 ? (
          <Select
            aria-label="Authorized Outpost"
            className="settings-input"
            options={peerOptions}
            value={draft.authorizedPeerId}
            onChange={(value) => setDraft({ ...draft, authorizedPeerId: value })}
            placeholder="Select an enrolled Outpost"
          />
        ) : (
          // No enrolled peer to pick from yet: the instance ID is the only way
          // to name one. One control either way, so the row keeps its slot.
          <input
            className="settings-input"
            type="text"
            placeholder="Outpost Federation instance ID"
            aria-label="Authorized Outpost instance ID"
            value={draft.authorizedPeerId}
            onChange={(event) => setDraft({ ...draft, authorizedPeerId: event.target.value })}
          />
        )}
      />

      <SettingsField
        layout="stacked"
        label="Upstream base URL"
        help="OpenAI Responses-compatible endpoint (e.g. https://api.example.com/v1). Never include credentials in the URL."
        control={(
          <input
            className="settings-input"
            type="url"
            placeholder="https://api.example.com/v1"
            value={draft.upstreamUrl}
            onChange={(event) => setDraft({ ...draft, upstreamUrl: event.target.value })}
          />
        )}
      />

      <SettingsField
        layout="trailing"
        label="Host listen address"
        help="Loopback (127.0.0.1 for Docker Desktop via host.docker.internal) or an explicit Docker bridge IP on Linux. Wildcards (0.0.0.0, ::) are refused."
        control={(
          <div className="settings-control-row outpost-proxy-listen">
            <input
              className="settings-input"
              type="text"
              aria-label="Host listen IP"
              placeholder="127.0.0.1"
              value={draft.listenHost}
              onChange={(event) => setDraft({ ...draft, listenHost: event.target.value })}
            />
            <input
              className="settings-input"
              type="number"
              min={1}
              max={65535}
              aria-label="Host listen port"
              placeholder="8787"
              value={draft.listenPort}
              onChange={(event) => setDraft({ ...draft, listenPort: event.target.value })}
            />
          </div>
        )}
      />

      <ApiKeyPicker
        label="Upstream API key"
        help="Stored in host Secure Storage and injected only on upstream requests. The Outpost never sees this key."
        feature="outpost_model_proxy"
        snapshot={props.snapshot}
        desktopApi={props.desktopApi}
        selectedKeyId={draft.apiKeyId}
        endpointUrl={draft.upstreamUrl || undefined}
        preferredProvider="custom"
        deferBind
        onSelectKeyId={(apiKeyId) => setDraft({ ...draft, apiKeyId })}
        onApplySnapshot={() => void props.onSettingsChanged()}
      />

      <SettingsField
        layout="trailing"
        label="Outpost placeholder token"
        help={draft.hasStoredPlaceholder
          ? `Stored in Secure Storage (${draft.storedPlaceholderFingerprint ?? "present"}). Keep it for zero-change Outpost recovery, enter an existing placeholder to migrate, or generate a new one.`
          : "Generate a fresh random placeholder or import the placeholder already configured in your Outpost's config.toml."}
        control={(
          <SegmentedControl
            label="Outpost placeholder token"
            options={[
              ...(draft.hasStoredPlaceholder ? [{ label: "Keep stored", value: "keep" as const }] : []),
              { label: "Generate new", value: "generate" as const },
              { label: "Enter existing", value: "set" as const },
            ]}
            value={draft.placeholderMode}
            onChange={(placeholderMode) => setDraft({
              ...draft,
              placeholderMode,
              placeholderInput: placeholderMode === "set" ? draft.placeholderInput : "",
            })}
          />
        )}
      />

      {draft.placeholderMode === "set" ? (
        <SettingsField
          layout="trailing"
          label="Existing placeholder"
          help="The ph_ token already in the Outpost's config.toml. Stored only in host Secure Storage."
          control={(
            <input
              className="settings-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="ph_..."
              aria-label="Existing placeholder token"
              value={draft.placeholderInput}
              onChange={(event) => setDraft({ ...draft, placeholderInput: event.target.value })}
            />
          )}
        />
      ) : null}

      <SettingsField
        layout="trailing"
        label="Enabled"
        control={(
          <SettingsSwitch
            checked={draft.enabled}
            label="Serve this proxy while host Federation is active"
            onChange={(checked) => setDraft({ ...draft, enabled: checked })}
          />
        )}
      />

      {/* Sticky to the pane's bottom edge while the card is on screen, as the
          Codex provider form's bar is, so Save stays in reach. */}
      <div className="codex-provider-editor__footer">
        {error ? <p className="settings-error" role="alert">{error}</p> : null}
        <div className="settings-inline-actions">
          <button
            className="button button--primary"
            type="button"
            disabled={disabled}
            onClick={() => void saveDraft()}
          >
            {busy ? "Saving…" : "Save proxy"}
          </button>
          <button
            className="button button--secondary"
            type="button"
            disabled={disabled}
            onClick={() => closeDraft(draft.existingId)}
          >
            Cancel
          </button>
          {draft.existingId ? (
            <button
              className="button button--ghost"
              type="button"
              disabled={disabled}
              onClick={() => void removeProxy(draft.existingId!)}
            >
              Remove
            </button>
          ) : null}
        </div>
      </div>
    </div>
  ) : null;

  const editingListed = Boolean(draft?.existingId && proxies.some((entry) => entry.id === draft.existingId));

  return (
    <SettingsSection
      sectionId="outpost-proxies"
      eyebrow="Contained Outposts"
      title="Outpost Model Proxies"
      chip={
        degradedCount > 0
          ? `${degradedCount} action needed`
          : listeningCount > 0
            ? `${listeningCount} listening`
            : `${proxies.length}`
      }
      description="Host PwrAgent owns upstream model credentials in Secure Storage and serves the key proxy directly for contained Outposts, surviving host and container restarts without worktree files."
    >
      <div className="settings-paths" aria-label="Outpost model proxies" role="group" ref={listRef}>
        {proxies.length === 0 && !draft ? (
          <p className="settings-empty">
            No host-owned Outpost model proxies configured. Add one or migrate an existing proxy
            so contained Outposts keep model access across restarts.
          </p>
        ) : null}

        {proxies.map((entry) => {
          const status = statusById.get(entry.id);
          const listenAddress = `${entry.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST}:${status?.boundPort ?? entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT}`;
          const editing = draft?.existingId === entry.id;
          // The token comes from the save that generated it; the name and port
          // come from the proxy as it is now, so a later rename or port change
          // under Keep stored doesn't leave the Outpost a stale entry.
          const result = generatedSnippet?.proxyId === entry.id
            ? {
                ...generatedSnippet,
                proxyName: entry.name,
                listenPort: entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
              }
            : undefined;
          const row = (
            <SettingsPathRow
              title={entry.name}
              meta={`${entry.id} · ${listenAddress}`}
              path={`${entry.upstreamUrl} · peer ${status?.authorizedPeerLabel ?? entry.authorizedPeerId}`}
              chips={proxyChips(entry, status)}
              selected={false}
              useLabel="Edit"
              disabled={disabled || Boolean(draft)}
              onUse={editing ? undefined : () => {
                setDraft(draftFromEntry(entry));
                setError(undefined);
              }}
            />
          );
          const showActionable = status && status.state !== "listening";
          const statusLine = status ? (
            <p
              className={
                showActionable && status.state === "degraded"
                  ? "outpost-proxy-entry__status settings-error"
                  : "outpost-proxy-entry__status"
              }
              role={showActionable ? (status.state === "degraded" ? "alert" : "status") : undefined}
            >
              {status.actionableMessage}
              {!showActionable && status.requestCount > 0 ? ` · ${status.requestCount} forwarded` : ""}
              {!showActionable && status.rejectedCount > 0 ? ` · ${status.rejectedCount} rejected` : ""}
            </p>
          ) : null;
          // The accent-bordered card is the editing drawer, as on Codex model
          // providers. At rest a proxy is one plain entry: its row, its status,
          // and the one-time Outpost snippet right after a save made one.
          if (editing) {
            return (
              <div key={entry.id} className="codex-provider-card" data-outpost-proxy-id={entry.id}>
                {row}
                {statusLine}
                {editor}
              </div>
            );
          }
          return (
            <div key={entry.id} className="outpost-proxy-entry" data-outpost-proxy-id={entry.id}>
              {row}
              {statusLine}
              {result ? (
                <div className="outpost-proxy-entry__result" role="status">
                  <p>
                    Generated a new placeholder for <strong>{result.proxyName}</strong> and stored it in
                    host Secure Storage. Copy this provider entry into the Outpost&apos;s{" "}
                    <code>config.toml</code> once (never paste it into thread transcripts or logs):
                  </p>
                  <pre className="outpost-proxy-snippet" aria-label="Outpost provider entry">
                    {buildOutpostSnippet(result)}
                  </pre>
                  <div className="settings-inline-actions">
                    <button
                      className="button button--secondary"
                      data-outpost-proxy-focus=""
                      type="button"
                      onClick={() => {
                        void copyText(buildOutpostSnippet(result)).then(() => {
                          setGeneratedSnippet((current) => (current ? { ...current, copied: true } : undefined));
                        });
                      }}
                    >
                      {result.copied ? "Copied" : "Copy Outpost config"}
                    </button>
                    <button
                      className="button button--ghost"
                      type="button"
                      onClick={() => {
                        setGeneratedSnippet(undefined);
                        setRevealAfterClose({ proxyId: entry.id });
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}

        {draft && !editingListed ? (
          <div className="codex-provider-card">
            <SettingsPathRow
              title={draft.name.trim() || (draft.migrationOpen ? "Migrate Outpost model proxy" : "New Outpost model proxy")}
              selected={false}
            />
            {editor}
          </div>
        ) : null}

        {!draft ? (
          <div className="settings-inline-actions" data-outpost-proxy-actions="">
            <button
              className="button button--secondary"
              data-outpost-proxy-focus=""
              disabled={disabled || atLimit}
              type="button"
              onClick={() => {
                setDraft(emptyDraft(props.peers, false));
                setError(undefined);
              }}
            >
              Add Outpost proxy
            </button>
            <button
              className="button button--secondary"
              disabled={disabled || atLimit}
              type="button"
              onClick={() => {
                setDraft(emptyDraft(props.peers, true));
                setError(undefined);
              }}
            >
              Migrate existing proxy
            </button>
            {proxies.length > 0 && props.desktopApi?.reconcileOutpostModelProxies ? (
              <button
                className="button button--ghost"
                disabled={disabled || retrying}
                type="button"
                onClick={() => void retryProxies()}
              >
                {retrying ? "Retrying…" : "Retry listeners"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}

function toConfig(entry: DesktopOutpostModelProxySnapshotEntry): OutpostModelProxyConfig {
  return {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled !== false,
    authorizedPeerId: entry.authorizedPeerId,
    upstreamUrl: entry.upstreamUrl,
    listenHost: entry.listenHost,
    listenPort: entry.listenPort,
    ...(entry.apiKeyId ? { apiKeyId: entry.apiKeyId } : {}),
    ...(entry.placeholderFingerprint ? { placeholderFingerprint: entry.placeholderFingerprint } : {}),
  };
}
